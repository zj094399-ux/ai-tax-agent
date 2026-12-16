import crypto from 'node:crypto';
import { attachEntryProtocolBusinessCase } from '../entry-gateway/index.js';
import { tenantBrandingFor } from '../platform/admin.js';
import { buildTrustedAccessContext, canAccessEnterprise } from '../security/access-context.js';

const CALLBACK_TOKEN_ENV = 'WECOM_CALLBACK_TOKEN';
const CALLBACK_AES_KEY_ENV = 'WECOM_CALLBACK_ENCODING_AES_KEY';
const CORP_TENANT_MAP_ENV = 'WECOM_CORP_TENANT_MAP';
const GROUP_COMPANY_MAP_ENV = 'WECOM_GROUP_COMPANY_MAP';
const INTERNAL_GROUP_CHAT_TYPES = new Set(['group', 'group_chat', 'internal_group', 'single_chat_tools']);

export function verifyWecomUrl(query, env = process.env) {
  const token = readRequiredEnv(env, CALLBACK_TOKEN_ENV);
  const aesKey = readEncodingAesKey(env);
  const msgSignature = queryValue(query, 'msg_signature');
  const timestamp = queryValue(query, 'timestamp');
  const nonce = queryValue(query, 'nonce');
  const echo = queryValue(query, 'echostr');
  verifySignature({ token, timestamp, nonce, encrypted: echo, msgSignature });
  return decryptWecomPayload(echo, aesKey).message;
}

export async function processWecomCallback({
  store,
  rawBody,
  query,
  env = process.env,
  orchestrate,
  fallbackHandler,
  replayGuard
}) {
  const token = readRequiredEnv(env, CALLBACK_TOKEN_ENV);
  const aesKey = readEncodingAesKey(env);
  const msgSignature = queryValue(query, 'msg_signature');
  const timestamp = queryValue(query, 'timestamp');
  const nonce = queryValue(query, 'nonce');
  const encrypted = parseXml(rawBody).Encrypt;
  if (!encrypted) throw codedError('WECOM_ENCRYPT_REQUIRED');
  verifySignature({ token, timestamp, nonce, encrypted, msgSignature });
  const decrypted = decryptWecomPayload(encrypted, aesKey);
  const payload = parseWecomMessage(decrypted.message, decrypted.receiveId);
  const route = resolveWecomRoute(store, payload, env);
  const context = buildWecomAccessContext(store, route, payload);
  const claim = await claimReplay(replayGuard, {
    organizationId: context.organizationId,
    platform: 'wecom',
    eventId: payload.messageId,
    nonce,
    timestamp,
    payloadHash: crypto.createHash('sha256').update(String(rawBody || '')).digest('hex')
  });
  if (!claim.claimed) return duplicateWecomResponse({ payload, route, token, aesKey, store, context });
  const message = buildCentralMessage(payload);
  try {
    const result = await orchestrate(
      store,
      context,
      message,
      () => fallbackHandler(store, context, message, payload),
      { env }
    );
    const entryCase = attachEntryProtocolBusinessCase(store, {
      source: 'wecom', platform: 'wechat_work', groupId: payload.chatId,
      senderId: payload.senderId, messageType: payload.messageType, text: message,
      attachments: attachmentProtocolForWecomPayload(payload),
      idempotencyKey: payload.messageId ? `wecom:${payload.messageId}` : undefined,
      receivedAt: new Date().toISOString()
    }, context, result?.task);
    if (entryCase.businessCase) {
      result.businessCase = entryCase.businessCase;
      result.entryProtocol = entryCase.protocol;
      result.taskLink = { ...(result.taskLink || {}), businessCaseId: entryCase.businessCase.id };
    }
    await replayGuard.complete(claim);
    return buildWecomSuccessResponse({ payload, route, result, token, aesKey, store, context });
  } catch (error) {
    await markReplayUnknown(replayGuard, claim);
    throw error;
  }
}

function buildWecomSuccessResponse({ payload, route, result, token, aesKey, store, context, duplicate = false }) {
  const branding = tenantBrandingFor(store, context.organizationId);
  const markdown = formatWecomMarkdownReply(result, branding);
  const replyXml = buildMarkdownReplyXml(markdown);
  const encryptedReply = encryptWecomPayload(replyXml, aesKey, payload.corpId);
  return {
    ok: true, duplicate, payload: redactWecomPayload(payload), route, result, markdown,
    responseBody: buildEncryptedXmlResponse({
      encrypted: encryptedReply,
      token,
      timestamp: String(Math.floor(Date.now() / 1000)),
      nonce: crypto.randomBytes(8).toString('hex')
    })
  };
}

function duplicateWecomResponse(input) {
  return buildWecomSuccessResponse({
    ...input,
    duplicate: true,
    result: { ok: true, response: '该消息已接收，无需重复处理。', task: null }
  });
}

export function parseWecomMessage(xml, receiveId = '') {
  const fields = parseXml(xml);
  const messageType = String(fields.MsgType || '').trim() || normalizeAttachmentType(fields);
  const chatType = String(fields.ChatType || fields.ChatInfoType || '').trim();
  if (chatType && !INTERNAL_GROUP_CHAT_TYPES.has(chatType)) throw codedError('WECOM_EXTERNAL_GROUP_UNSUPPORTED');
  return {
    corpId: String(fields.ToUserName || fields.CorpId || receiveId || '').trim(),
    chatId: String(fields.ChatId || fields.ChatID || fields.GroupId || '').trim(),
    senderId: String(fields.FromUserName || fields.UserId || '').trim(),
    messageId: String(fields.MsgId || '').trim(),
    messageType,
    chatType,
    content: decodeText(String(fields.Content || '').trim()),
    mediaId: String(fields.MediaId || '').trim(),
    fileName: String(fields.FileName || '').trim(),
    picUrl: String(fields.PicUrl || '').trim(),
    aesKey: String(fields.AesKey || '').trim()
  };
}

export function resolveWecomRoute(store, payload, env = process.env) {
  const corpTenantMap = parseJsonEnv(env, CORP_TENANT_MAP_ENV);
  const tenantId = String(corpTenantMap[payload.corpId] || '').trim();
  if (!tenantId) throw codedError('WECOM_TENANT_NOT_FOUND');
  const organization = (store.organizations || []).find((item) => {
    return item.id === tenantId && item.status !== 'disabled' && !item.deletedAt;
  });
  if (!organization) throw codedError('WECOM_TENANT_NOT_FOUND');
  const groupCompanyMap = parseJsonEnv(env, GROUP_COMPANY_MAP_ENV);
  const groupRoute = normalizeGroupRoute(groupCompanyMap[payload.chatId]);
  if (!groupRoute) throw codedError('WECOM_GROUP_NOT_BOUND');
  if (groupRoute.tenantId && groupRoute.tenantId !== tenantId) throw codedError('WECOM_GROUP_TENANT_MISMATCH');
  const enterprise = (store.enterprises || []).find((item) => {
    return item.id === groupRoute.enterpriseId
      && item.organizationId === tenantId
      && item.status !== 'disabled'
      && !item.deletedAt;
  });
  if (!enterprise) throw codedError('WECOM_COMPANY_NOT_FOUND');
  const session = findWecomSession(store, {
    tenantId,
    enterpriseId: enterprise.id,
    sessionId: groupRoute.sessionId,
    customerUserId: groupRoute.customerUserId
  });
  if (!session) throw codedError('WECOM_SESSION_NOT_FOUND');
  const actor = (store.users || []).find((item) => {
    return item.id === (groupRoute.customerUserId || session.customerUserId)
      && item.organizationId === tenantId
      && item.status !== 'disabled';
  });
  if (!actor) throw codedError('WECOM_ACTOR_NOT_FOUND');
  return {
    tenantId,
    organizationId: tenantId,
    enterpriseId: enterprise.id,
    sessionId: session.id,
    actorUserId: actor.id,
    groupId: payload.chatId
  };
}

export function buildWecomAccessContext(store, route, payload) {
  const actor = (store.users || []).find((item) => item.id === route.actorUserId);
  const context = buildTrustedAccessContext(store, actor, route.sessionId);
  if (!context || context.organizationId !== route.organizationId) throw codedError('WECOM_CONTEXT_DENIED');
  if (!canAccessEnterprise(store, context, route.enterpriseId)) throw codedError('WECOM_COMPANY_ACCESS_DENIED');
  return {
    ...context,
    enterpriseId: route.enterpriseId,
    requestId: payload.messageId ? `wecom-${payload.messageId}` : `wecom-${crypto.randomUUID()}`,
    source: 'wecom_callback',
    entryGateway: {
      platform: 'wechat_work',
      groupId: route.groupId,
      senderId: payload.senderId,
      messageType: payload.messageType
    }
  };
}

export function buildCentralMessage(payload) {
  if (payload.messageType === 'text') return payload.content;
  const labels = {
    image: '图片',
    file: '文件'
  };
  const label = labels[payload.messageType] || '附件';
  const name = payload.fileName ? `：${payload.fileName}` : '';
  return `收到企业微信群${label}${name}，请登记资料并等待后续下载处理。`;
}

function attachmentProtocolForWecomPayload(payload) {
  if (payload.messageType === 'text') return [];
  return [{
    id: payload.mediaId || payload.messageId || '',
    name: payload.fileName || payload.picUrl || '',
    mimeType: payload.messageType
  }];
}

export function formatWecomMarkdownReply(result, branding = {}) {
  const taskId = result?.task?.id || result?.taskLink?.taskId || '';
  const botName = String(branding.botName || '帐灵财税助手').trim();
  const lines = [
    `**${botName}**`,
    result?.response || `${botName}已收到，正在处理。`,
    taskId ? `\n> 任务编号：${taskId}` : ''
  ].filter(Boolean);
  return lines.join('\n').slice(0, 1800);
}

export function encryptWecomPayload(message, aesKey, receiveId = '') {
  const random = crypto.randomBytes(16);
  const messageBuffer = Buffer.from(String(message || ''), 'utf8');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(messageBuffer.length, 0);
  const plain = Buffer.concat([random, length, messageBuffer, Buffer.from(String(receiveId || ''), 'utf8')]);
  const cipher = crypto.createCipheriv('aes-256-cbc', aesKey, aesKey.subarray(0, 16));
  cipher.setAutoPadding(true);
  return Buffer.concat([cipher.update(plain), cipher.final()]).toString('base64');
}

export function decryptWecomPayload(encrypted, aesKey) {
  const decipher = crypto.createDecipheriv('aes-256-cbc', aesKey, aesKey.subarray(0, 16));
  decipher.setAutoPadding(true);
  let plain;
  try {
    plain = Buffer.concat([
      decipher.update(Buffer.from(String(encrypted || ''), 'base64')),
      decipher.final()
    ]);
  } catch {
    throw codedError('WECOM_DECRYPT_FAILED');
  }
  if (plain.length < 20) throw codedError('WECOM_DECRYPT_FAILED');
  const messageLength = plain.readUInt32BE(16);
  const messageStart = 20;
  const messageEnd = messageStart + messageLength;
  if (messageEnd > plain.length) throw codedError('WECOM_DECRYPT_FAILED');
  return {
    message: plain.subarray(messageStart, messageEnd).toString('utf8'),
    receiveId: plain.subarray(messageEnd).toString('utf8')
  };
}

export function createWecomSignature({ token, timestamp, nonce, encrypted }) {
  return crypto
    .createHash('sha1')
    .update([token, timestamp, nonce, encrypted].map(String).sort().join(''))
    .digest('hex');
}

export function encodingAesKeyToBuffer(value) {
  const key = String(value || '').trim();
  if (!/^[A-Za-z0-9+/]{43}$/.test(key)) throw codedError('WECOM_AES_KEY_INVALID');
  return Buffer.from(`${key}=`, 'base64');
}

function verifySignature({ token, timestamp, nonce, encrypted, msgSignature }) {
  if (!msgSignature || !timestamp || !nonce) throw codedError('WECOM_SIGNATURE_REQUIRED');
  const expected = createWecomSignature({ token, timestamp, nonce, encrypted });
  if (!timingSafeEqualHex(expected, msgSignature)) throw codedError('WECOM_SIGNATURE_INVALID');
}

function readRequiredEnv(env, key) {
  const value = String(env[key] || '').trim();
  if (!value) throw codedError(`WECOM_${key.replace(/^WECOM_/, '')}_MISSING`);
  return value;
}

function readEncodingAesKey(env) {
  return encodingAesKeyToBuffer(readRequiredEnv(env, CALLBACK_AES_KEY_ENV));
}

function parseJsonEnv(env, key) {
  const value = String(env[key] || '').trim();
  if (!value) throw codedError(`WECOM_${key.replace(/^WECOM_/, '')}_MISSING`);
  try {
    const parsed = JSON.parse(value);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid map');
    return parsed;
  } catch {
    throw codedError(`WECOM_${key.replace(/^WECOM_/, '')}_INVALID`);
  }
}

function normalizeGroupRoute(value) {
  if (!value) return null;
  if (typeof value === 'string') return { enterpriseId: value };
  if (typeof value === 'object') {
    return {
      tenantId: String(value.tenantId || value.organizationId || '').trim(),
      enterpriseId: String(value.enterpriseId || value.clientCompanyId || '').trim(),
      sessionId: String(value.sessionId || '').trim(),
      customerUserId: String(value.customerUserId || value.actorUserId || '').trim()
    };
  }
  return null;
}

function findWecomSession(store, { tenantId, enterpriseId, sessionId, customerUserId }) {
  return (store.sessions || []).find((item) => {
    if (sessionId && item.id !== sessionId) return false;
    if (item.organizationId !== tenantId || item.enterpriseId !== enterpriseId) return false;
    if (customerUserId && item.customerUserId !== customerUserId) return false;
    return true;
  });
}

function parseXml(xml) {
  const text = String(xml || '').trim().replace(/^<xml>\s*/i, '').replace(/\s*<\/xml>$/i, '');
  const fields = {};
  for (const match of text.matchAll(/<([A-Za-z0-9_]+)>\s*(?:<!\[CDATA\[([\s\S]*?)\]\]>|([\s\S]*?))\s*<\/\1>/g)) {
    fields[match[1]] = unescapeXml(match[2] ?? match[3] ?? '');
  }
  return fields;
}

function buildEncryptedXmlResponse({ encrypted, token, timestamp, nonce }) {
  const signature = createWecomSignature({ token, timestamp, nonce, encrypted });
  return [
    '<xml>',
    `<Encrypt><![CDATA[${encrypted}]]></Encrypt>`,
    `<MsgSignature><![CDATA[${signature}]]></MsgSignature>`,
    `<TimeStamp>${timestamp}</TimeStamp>`,
    `<Nonce><![CDATA[${nonce}]]></Nonce>`,
    '</xml>'
  ].join('');
}

function buildMarkdownReplyXml(markdown) {
  return [
    '<xml>',
    '<MsgType><![CDATA[markdown]]></MsgType>',
    '<Markdown>',
    `<Content><![CDATA[${escapeCdata(markdown)}]]></Content>`,
    '</Markdown>',
    '</xml>'
  ].join('');
}

function queryValue(query, key) {
  return typeof query?.get === 'function' ? String(query.get(key) || '') : String(query?.[key] || '');
}

function normalizeAttachmentType(fields) {
  if (fields.PicUrl) return 'image';
  if (fields.MediaId || fields.FileName) return 'file';
  return 'text';
}

function decodeText(value) {
  return value.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

function unescapeXml(value) {
  return String(value)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function escapeCdata(value) {
  return String(value || '').replaceAll(']]>', ']]]]><![CDATA[>');
}

function timingSafeEqualHex(left, right) {
  const a = Buffer.from(String(left || '').toLowerCase(), 'hex');
  const b = Buffer.from(String(right || '').toLowerCase(), 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function claimReplay(replayGuard, input) {
  if (!replayGuard?.claim || !replayGuard?.complete || !replayGuard?.markUnknown) {
    throw codedError('IM_REPLAY_GUARD_REQUIRED');
  }
  return replayGuard.claim(input);
}

async function markReplayUnknown(replayGuard, claim) {
  try { await replayGuard.markUnknown(claim, 'business_outcome_uncertain'); } catch { /* fail closed on the existing claim */ }
}

function redactWecomPayload(payload) {
  return {
    corpId: payload.corpId,
    chatId: payload.chatId,
    senderId: payload.senderId,
    messageId: payload.messageId,
    messageType: payload.messageType
  };
}

function codedError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}
