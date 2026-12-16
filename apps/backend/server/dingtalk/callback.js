import crypto from 'node:crypto';
import { attachEntryProtocolBusinessCase } from '../entry-gateway/index.js';
import { tenantBrandingFor } from '../platform/admin.js';
import { buildTrustedAccessContext, canAccessEnterprise } from '../security/access-context.js';

const CALLBACK_SECRET_ENV = 'DINGTALK_CALLBACK_SECRET';
const CORP_TENANT_MAP_ENV = 'DINGTALK_CORP_TENANT_MAP';
const CHANNEL_ENTERPRISE_MAP_ENV = 'DINGTALK_CHANNEL_ENTERPRISE_MAP';

export async function processDingtalkCallback({
  store,
  rawBody,
  headers = {},
  query,
  env = process.env,
  orchestrate,
  fallbackHandler,
  replayGuard
}) {
  const callbackTimestamp = verifyDingtalkSignature({ headers, query, env });
  const body = parseJson(rawBody, 'DINGTALK_INVALID_JSON');
  const payload = parseDingtalkEvent(body);
  const route = resolveDingtalkRoute(store, payload, env);
  const context = buildDingtalkAccessContext(store, route, payload);
  const claim = await claimReplay(replayGuard, {
    organizationId: context.organizationId,
    platform: 'dingtalk',
    eventId: payload.messageId,
    nonce: headerOrQuery(headers, query, 'nonce') || payload.messageId,
    timestamp: callbackTimestamp,
    payloadHash: crypto.createHash('sha256').update(String(rawBody || '')).digest('hex')
  });
  if (!claim.claimed) {
    return {
      ok: true, duplicate: true, payload: redactDingtalkPayload(payload), route, result: null,
      responseBody: { success: true, message: '该消息已接收，无需重复处理。' }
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
    source: 'dingtalk',
    platform: 'dingtalk',
    groupId: payload.conversationId,
    senderId: payload.senderId,
    messageType: payload.messageType,
    text: message,
    attachments: attachmentProtocolForDingtalkPayload(payload),
    idempotencyKey: payload.messageId ? `dingtalk:${payload.messageId}` : undefined,
    receivedAt: new Date().toISOString()
    }, context, result?.task);
    if (entryCase.businessCase) {
      result.businessCase = entryCase.businessCase;
      result.entryProtocol = entryCase.protocol;
      result.taskLink = { ...(result.taskLink || {}), businessCaseId: entryCase.businessCase.id };
    }
    await replayGuard.complete(claim);
    return {
      ok: true, duplicate: false, payload: redactDingtalkPayload(payload), route, result,
      responseBody: { success: true, message: formatReply(result, tenantBrandingFor(store, context.organizationId)) }
    };
  } catch (error) {
    await markReplayUnknown(replayGuard, claim);
    throw error;
  }
}

export function createDingtalkSignature(timestamp, secret) {
  return crypto
    .createHmac('sha256', String(secret || ''))
    .update(`${timestamp}\n${secret}`)
    .digest('base64');
}

export function resolveDingtalkRoute(store, payload, env = process.env) {
  const envTenantMap = parseOptionalJsonEnv(env, CORP_TENANT_MAP_ENV);
  const envChannelMap = parseOptionalJsonEnv(env, CHANNEL_ENTERPRISE_MAP_ENV);
  const tenantId = String(envTenantMap[payload.corpId] || '').trim();
  const envRoute = normalizeChannelRoute(envChannelMap[payload.conversationId]);
  const mapped = tenantId && envRoute ? {
    platform: 'dingtalk',
    externalTenantId: payload.corpId,
    channelId: payload.conversationId,
    organizationId: tenantId,
    enterpriseId: envRoute.enterpriseId,
    sessionId: envRoute.sessionId,
    customerUserId: envRoute.customerUserId
  } : findEntryMapping(store, 'dingtalk', payload.corpId, payload.conversationId);
  if (!mapped) throw codedError('DINGTALK_ROUTE_NOT_FOUND');
  if (tenantId && mapped.organizationId !== tenantId) throw codedError('DINGTALK_ROUTE_TENANT_MISMATCH');
  return validateRoute(store, mapped, 'DINGTALK');
}

export function buildDingtalkAccessContext(store, route, payload) {
  const actor = (store.users || []).find((item) => item.id === route.actorUserId);
  const context = buildTrustedAccessContext(store, actor, route.sessionId);
  if (!context || context.organizationId !== route.organizationId) throw codedError('DINGTALK_CONTEXT_DENIED');
  if (!canAccessEnterprise(store, context, route.enterpriseId)) throw codedError('DINGTALK_COMPANY_ACCESS_DENIED');
  return {
    ...context,
    enterpriseId: route.enterpriseId,
    requestId: payload.messageId ? `dingtalk-${payload.messageId}` : `dingtalk-${crypto.randomUUID()}`,
    source: 'dingtalk_callback',
    entryGateway: {
      platform: 'dingtalk',
      groupId: route.groupId,
      senderId: payload.senderId,
      messageType: payload.messageType
    }
  };
}

export function parseDingtalkEvent(body) {
  const text = typeof body.text === 'object' ? body.text.content : body.text;
  return {
    corpId: String(body.corpId || body.corp_id || body.appKey || body.robotCode || '').trim(),
    conversationId: String(body.conversationId || body.conversation_id || body.chatId || '').trim(),
    senderId: String(body.senderStaffId || body.senderId || body.senderNick || '').trim(),
    messageId: String(body.msgId || body.messageId || '').trim(),
    messageType: String(body.msgtype || body.messageType || '').trim() || inferMessageType(body),
    content: String(text || body.content || '').trim(),
    fileId: String(body.file?.mediaId || body.fileId || body.mediaId || '').trim(),
    fileName: String(body.file?.fileName || body.fileName || '').trim()
  };
}

function verifyDingtalkSignature({ headers, query, env }) {
  const secret = readRequiredEnv(env, CALLBACK_SECRET_ENV);
  const timestamp = headerOrQuery(headers, query, 'timestamp');
  const actual = safeDecodeURIComponent(headerOrQuery(headers, query, 'sign'));
  if (!timestamp || !actual) throw codedError('DINGTALK_SIGNATURE_REQUIRED');
  const expected = createDingtalkSignature(timestamp, secret);
  if (!timingSafeEqualText(actual, expected)) throw codedError('DINGTALK_SIGNATURE_INVALID');
  return timestamp;
}

async function claimReplay(replayGuard, input) {
  if (!replayGuard?.claim || !replayGuard?.complete || !replayGuard?.markUnknown) throw codedError('IM_REPLAY_GUARD_REQUIRED');
  return replayGuard.claim(input);
}

async function markReplayUnknown(replayGuard, claim) {
  try { await replayGuard.markUnknown(claim, 'business_outcome_uncertain'); } catch { /* fail closed on the existing claim */ }
}

function buildCentralMessage(payload) {
  if (payload.messageType === 'text') return payload.content;
  const label = payload.messageType === 'image' ? '图片' : '附件';
  const name = payload.fileName ? `：${payload.fileName}` : '';
  return `收到钉钉群${label}${name}，请登记资料并等待后续下载处理。`;
}

function attachmentProtocolForDingtalkPayload(payload) {
  if (payload.messageType === 'text') return [];
  return [{
    id: payload.fileId || payload.messageId || '',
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
    throw codedError(`DINGTALK_${key.replace(/^DINGTALK_/, '')}_INVALID`);
  }
}

function readRequiredEnv(env, key) {
  const value = String(env[key] || '').trim();
  if (!value) throw codedError(`DINGTALK_${key.replace(/^DINGTALK_/, '')}_MISSING`);
  return value;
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

function headerOrQuery(headers, query, key) {
  const lowerKey = key.toLowerCase();
  const headerValue = headers?.[key] || headers?.[lowerKey] || headers?.[`x-dingtalk-${lowerKey}`];
  if (headerValue) return Array.isArray(headerValue) ? String(headerValue[0] || '') : String(headerValue || '');
  return typeof query?.get === 'function' ? String(query.get(key) || '') : String(query?.[key] || '');
}

function safeDecodeURIComponent(value) {
  try {
    return decodeURIComponent(String(value || ''));
  } catch {
    throw codedError('DINGTALK_SIGNATURE_INVALID');
  }
}

function inferMessageType(body) {
  if (body.file || body.fileId || body.mediaId) return 'file';
  if (body.picUrl || body.image) return 'image';
  return 'text';
}

function formatReply(result, branding = {}) {
  const botName = String(branding.botName || '帐灵财税助手').trim();
  const taskId = result?.task?.id || result?.taskLink?.taskId || '';
  return [result?.response || `${botName}已收到，正在处理。`, taskId ? `任务编号：${taskId}` : ''].filter(Boolean).join('\n');
}

function timingSafeEqualText(left, right) {
  const a = Buffer.from(String(left || ''), 'utf8');
  const b = Buffer.from(String(right || ''), 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function redactDingtalkPayload(payload) {
  return {
    corpId: payload.corpId,
    conversationId: payload.conversationId,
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
