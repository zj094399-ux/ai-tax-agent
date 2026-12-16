import crypto from 'node:crypto';
import { attachEntryProtocolBusinessCase } from '../entry-gateway/index.js';
import { tenantBrandingFor } from '../platform/admin.js';
import { buildTrustedAccessContext, canAccessEnterprise } from '../security/access-context.js';

const VERIFICATION_TOKEN_ENV = 'FEISHU_VERIFICATION_TOKEN';
const ENCRYPT_KEY_ENV = 'FEISHU_ENCRYPT_KEY';
const APP_TENANT_MAP_ENV = 'FEISHU_APP_TENANT_MAP';
const CHANNEL_ENTERPRISE_MAP_ENV = 'FEISHU_CHANNEL_ENTERPRISE_MAP';

export async function processFeishuCallback({
  store,
  rawBody,
  env = process.env,
  orchestrate,
  fallbackHandler,
  replayGuard
}) {
  const body = parseCallbackBody(rawBody, env);
  verifyFeishuToken(body, env);
  if (body.challenge) {
    return {
      ok: true,
      challenge: body.challenge,
      responseBody: { challenge: body.challenge }
    };
  }
  const payload = parseFeishuEvent(body);
  const route = resolveFeishuRoute(store, payload, env);
  const context = buildFeishuAccessContext(store, route, payload);
  const claim = await claimReplay(replayGuard, {
    organizationId: context.organizationId,
    platform: 'feishu',
    eventId: payload.eventId || payload.messageId,
    nonce: payload.nonce || payload.eventId || payload.messageId,
    timestamp: payload.createTime,
    payloadHash: crypto.createHash('sha256').update(String(rawBody || '')).digest('hex')
  });
  if (!claim.claimed) {
    return {
      ok: true, duplicate: true, payload: redactFeishuPayload(payload), route, result: null,
      responseBody: { StatusCode: 0, StatusMessage: 'success', message: '该消息已接收，无需重复处理。' }
    };
  }
  const message = buildCentralMessage(payload);
  try {
    const result = await orchestrate(
      store, context, message,
      () => fallbackHandler(store, context, message, payload),
      { env }
    );
    const entryCase = attachEntryProtocolBusinessCase(store, {
    source: 'feishu',
    platform: 'feishu',
    groupId: payload.chatId,
    senderId: payload.senderId,
    messageType: payload.messageType,
    text: message,
    attachments: attachmentProtocolForFeishuPayload(payload),
    idempotencyKey: payload.messageId ? `feishu:${payload.messageId}` : undefined,
    receivedAt: new Date().toISOString()
    }, context, result?.task);
    if (entryCase.businessCase) {
      result.businessCase = entryCase.businessCase;
      result.entryProtocol = entryCase.protocol;
      result.taskLink = { ...(result.taskLink || {}), businessCaseId: entryCase.businessCase.id };
    }
    await replayGuard.complete(claim);
    return {
      ok: true, duplicate: false, payload: redactFeishuPayload(payload), route, result,
      responseBody: {
        StatusCode: 0, StatusMessage: 'success',
        message: formatReply(result, tenantBrandingFor(store, context.organizationId))
      }
    };
  } catch (error) {
    await markReplayUnknown(replayGuard, claim);
    throw error;
  }
}

export function resolveFeishuRoute(store, payload, env = process.env) {
  const envTenantMap = parseOptionalJsonEnv(env, APP_TENANT_MAP_ENV);
  const envChannelMap = parseOptionalJsonEnv(env, CHANNEL_ENTERPRISE_MAP_ENV);
  const tenantId = String(envTenantMap[payload.appId] || '').trim();
  const envRoute = normalizeChannelRoute(envChannelMap[payload.chatId]);
  const mapped = tenantId && envRoute ? {
    platform: 'feishu',
    externalTenantId: payload.appId,
    channelId: payload.chatId,
    organizationId: tenantId,
    enterpriseId: envRoute.enterpriseId,
    sessionId: envRoute.sessionId,
    customerUserId: envRoute.customerUserId
  } : findEntryMapping(store, 'feishu', payload.appId, payload.chatId);
  if (!mapped) throw codedError('FEISHU_ROUTE_NOT_FOUND');
  if (tenantId && mapped.organizationId !== tenantId) throw codedError('FEISHU_ROUTE_TENANT_MISMATCH');
  return validateRoute(store, mapped, 'FEISHU');
}

export function buildFeishuAccessContext(store, route, payload) {
  const actor = (store.users || []).find((item) => item.id === route.actorUserId);
  const context = buildTrustedAccessContext(store, actor, route.sessionId);
  if (!context || context.organizationId !== route.organizationId) throw codedError('FEISHU_CONTEXT_DENIED');
  if (!canAccessEnterprise(store, context, route.enterpriseId)) throw codedError('FEISHU_COMPANY_ACCESS_DENIED');
  return {
    ...context,
    enterpriseId: route.enterpriseId,
    requestId: payload.messageId ? `feishu-${payload.messageId}` : `feishu-${crypto.randomUUID()}`,
    source: 'feishu_callback',
    entryGateway: {
      platform: 'feishu',
      groupId: route.groupId,
      senderId: payload.senderId,
      messageType: payload.messageType
    }
  };
}

async function claimReplay(replayGuard, input) {
  if (!replayGuard?.claim || !replayGuard?.complete || !replayGuard?.markUnknown) throw codedError('IM_REPLAY_GUARD_REQUIRED');
  return replayGuard.claim(input);
}

async function markReplayUnknown(replayGuard, claim) {
  try { await replayGuard.markUnknown(claim, 'business_outcome_uncertain'); } catch { /* fail closed on the existing claim */ }
}

export function parseFeishuEvent(body) {
  const header = body.header || {};
  const event = body.event || {};
  const message = event.message || {};
  const sender = event.sender || {};
  const messageType = String(message.message_type || message.msg_type || '').trim() || inferMessageType(message);
  return {
    eventId: String(header.event_id || body.event_id || message.message_id || '').trim(),
    nonce: String(header.nonce || body.nonce || header.event_id || body.event_id || message.message_id || '').trim(),
    createTime: String(header.create_time || body.create_time || body.timestamp || '').trim(),
    appId: String(header.app_id || body.app_id || header.tenant_key || body.tenant_key || '').trim(),
    tenantKey: String(header.tenant_key || body.tenant_key || '').trim(),
    chatId: String(message.chat_id || event.chat_id || body.chat_id || '').trim(),
    senderId: String(
      sender.sender_id?.open_id
      || sender.sender_id?.union_id
      || sender.open_id
      || body.open_id
      || ''
    ).trim(),
    messageId: String(message.message_id || message.msg_id || body.message_id || '').trim(),
    messageType,
    content: extractFeishuText(message.content),
    fileKey: String(message.file_key || message.fileKey || '').trim(),
    fileName: String(message.file_name || message.fileName || '').trim()
  };
}

export function decryptFeishuPayload(encrypted, encryptKey) {
  const key = feishuAesKey(encryptKey);
  try {
    const decipher = crypto.createDecipheriv('aes-256-cbc', key, key.subarray(0, 16));
    decipher.setAutoPadding(true);
    return Buffer.concat([
      decipher.update(Buffer.from(String(encrypted || ''), 'base64')),
      decipher.final()
    ]).toString('utf8');
  } catch {
    throw codedError('FEISHU_DECRYPT_FAILED');
  }
}

export function encryptFeishuPayload(message, encryptKey) {
  const key = feishuAesKey(encryptKey);
  const cipher = crypto.createCipheriv('aes-256-cbc', key, key.subarray(0, 16));
  cipher.setAutoPadding(true);
  return Buffer.concat([
    cipher.update(Buffer.from(String(message || ''), 'utf8')),
    cipher.final()
  ]).toString('base64');
}

function parseCallbackBody(rawBody, env) {
  const body = parseJson(rawBody, 'FEISHU_INVALID_JSON');
  if (!body.encrypt) return body;
  const encryptKey = readRequiredEnv(env, ENCRYPT_KEY_ENV);
  return parseJson(decryptFeishuPayload(body.encrypt, encryptKey), 'FEISHU_DECRYPT_JSON_INVALID');
}

function verifyFeishuToken(body, env) {
  const expected = String(env[VERIFICATION_TOKEN_ENV] || '').trim();
  if (!expected) return;
  const actual = String(body.token || body.header?.token || '').trim();
  if (!actual || !timingSafeEqualText(actual, expected)) throw codedError('FEISHU_TOKEN_INVALID');
}

function buildCentralMessage(payload) {
  if (payload.messageType === 'text') return payload.content;
  const label = payload.messageType === 'image' ? '图片' : '附件';
  const name = payload.fileName ? `：${payload.fileName}` : '';
  return `收到飞书群${label}${name}，请登记资料并等待后续下载处理。`;
}

function attachmentProtocolForFeishuPayload(payload) {
  if (payload.messageType === 'text') return [];
  return [{
    id: payload.fileKey || payload.messageId || '',
    name: payload.fileName || '',
    mimeType: payload.messageType
  }];
}

function findEntryMapping(store, platform, externalTenantId, channelId) {
  return (store.settings?.platformOps?.entryMappings || []).find((item) => {
    return item.platform === platform
      && item.externalTenantId === externalTenantId
      && item.channelId === channelId
      && item.status !== 'disabled';
  }) || null;
}

function validateRoute(store, mapping, prefix) {
  const organizationId = String(mapping.organizationId || mapping.tenantId || '').trim();
  const enterpriseId = String(mapping.enterpriseId || '').trim();
  const sessionId = String(mapping.sessionId || '').trim();
  const customerUserId = String(mapping.customerUserId || mapping.actorUserId || '').trim();
  const organization = (store.organizations || []).find((item) => {
    return item.id === organizationId && item.status !== 'disabled' && !item.deletedAt;
  });
  if (!organization) throw codedError(`${prefix}_TENANT_NOT_FOUND`);
  const enterprise = (store.enterprises || []).find((item) => {
    return item.id === enterpriseId
      && item.organizationId === organizationId
      && item.status !== 'disabled'
      && !item.deletedAt;
  });
  if (!enterprise) throw codedError(`${prefix}_COMPANY_NOT_FOUND`);
  const session = (store.sessions || []).find((item) => {
    return item.id === sessionId
      && item.organizationId === organizationId
      && item.enterpriseId === enterpriseId
      && (!customerUserId || item.customerUserId === customerUserId);
  });
  if (!session) throw codedError(`${prefix}_SESSION_NOT_FOUND`);
  const actor = (store.users || []).find((item) => {
    return item.id === (customerUserId || session.customerUserId)
      && item.organizationId === organizationId
      && item.status !== 'disabled';
  });
  if (!actor) throw codedError(`${prefix}_ACTOR_NOT_FOUND`);
  return {
    organizationId,
    tenantId: organizationId,
    enterpriseId,
    sessionId: session.id,
    actorUserId: actor.id,
    groupId: String(mapping.channelId || '').trim()
  };
}

function normalizeChannelRoute(value) {
  if (!value) return null;
  if (typeof value === 'string') return { enterpriseId: value };
  if (typeof value === 'object') {
    return {
      enterpriseId: String(value.enterpriseId || value.clientCompanyId || '').trim(),
      sessionId: String(value.sessionId || '').trim(),
      customerUserId: String(value.customerUserId || value.actorUserId || '').trim()
    };
  }
  return null;
}

function parseOptionalJsonEnv(env, key) {
  const value = String(env[key] || '').trim();
  if (!value) return {};
  try {
    const parsed = JSON.parse(value);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid map');
    return parsed;
  } catch {
    throw codedError(`FEISHU_${key.replace(/^FEISHU_/, '')}_INVALID`);
  }
}

function readRequiredEnv(env, key) {
  const value = String(env[key] || '').trim();
  if (!value) throw codedError(`FEISHU_${key.replace(/^FEISHU_/, '')}_MISSING`);
  return value;
}

function extractFeishuText(content) {
  if (!content) return '';
  if (typeof content === 'object') return String(content.text || '').trim();
  try {
    const parsed = JSON.parse(content);
    return String(parsed.text || parsed.content || '').trim();
  } catch {
    return String(content || '').trim();
  }
}

function inferMessageType(message) {
  if (message.file_key || message.fileKey) return 'file';
  if (message.image_key || message.imageKey) return 'image';
  return 'text';
}

function formatReply(result, branding = {}) {
  const botName = String(branding.botName || '帐灵财税助手').trim();
  const taskId = result?.task?.id || result?.taskLink?.taskId || '';
  return [result?.response || `${botName}已收到，正在处理。`, taskId ? `任务编号：${taskId}` : ''].filter(Boolean).join('\n');
}

function feishuAesKey(encryptKey) {
  return crypto.createHash('sha256').update(String(encryptKey || ''), 'utf8').digest();
}

function parseJson(value, code) {
  try {
    const parsed = JSON.parse(String(value || '{}'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid json');
    return parsed;
  } catch {
    throw codedError(code);
  }
}

function timingSafeEqualText(left, right) {
  const a = Buffer.from(String(left || ''), 'utf8');
  const b = Buffer.from(String(right || ''), 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function redactFeishuPayload(payload) {
  return {
    appId: payload.appId,
    tenantKey: payload.tenantKey,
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
