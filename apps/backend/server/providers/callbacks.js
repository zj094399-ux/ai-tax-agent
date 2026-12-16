import crypto from 'node:crypto';
import { resolveCredentialReference } from './credentials.js';
import { transitionExecution } from '../executions/state-machine.js';
import { appendAuthorizationAudit } from '../security/access-context.js';

const MAX_CALLBACK_BYTES = 64 * 1024;
const CALLBACK_WINDOW_MS = 5 * 60 * 1000;

export async function processInvoiceSandboxCallback(store, {
  rawBody,
  headers = {},
  organizationId,
  secretReference,
  secretResolver = resolveCredentialReference,
  nowMs = Date.now()
}) {
  ensureCollections(store);
  const bodyBuffer = Buffer.from(String(rawBody || ''), 'utf8');
  if (bodyBuffer.length > MAX_CALLBACK_BYTES) throw codedError('CALLBACK_BODY_TOO_LARGE');
  if (!String(headers['content-type'] || '').toLowerCase().startsWith('application/json')) {
    throw codedError('CALLBACK_CONTENT_TYPE_INVALID');
  }
  const timestamp = String(headers['x-callback-timestamp'] || '');
  const nonce = String(headers['x-callback-nonce'] || '');
  const signature = String(headers['x-callback-signature'] || '');
  if (!timestamp || !nonce || !signature) throw codedError('CALLBACK_SIGNATURE_REQUIRED');
  const timestampMs = Number(timestamp);
  if (!Number.isFinite(timestampMs) || Math.abs(nowMs - timestampMs) > CALLBACK_WINDOW_MS) {
    throw codedError('CALLBACK_TIMESTAMP_INVALID');
  }
  if (!/^[A-Za-z0-9_-]{12,120}$/.test(nonce)) throw codedError('CALLBACK_NONCE_INVALID');
  if (store.vendorCallbackNonces.some((item) => {
    return item.organizationId === organizationId && item.nonce === nonce;
  })) throw signaledError(store, 'CALLBACK_REPLAY_DETECTED', 'callbackReplays');
  const secret = await secretResolver(secretReference);
  if (!secret) throw codedError('CALLBACK_SECRET_UNAVAILABLE');
  const expected = crypto.createHmac('sha256', secret)
    .update(`${timestamp}.${nonce}.${bodyBuffer.toString('utf8')}`)
    .digest('hex');
  if (!safeEqual(signature, expected)) {
    throw signaledError(store, 'CALLBACK_SIGNATURE_INVALID', 'callbackSignatureFailures');
  }
  let payload;
  try {
    payload = JSON.parse(bodyBuffer.toString('utf8'));
  } catch {
    throw codedError('CALLBACK_JSON_INVALID');
  }
  const attempt = store.businessExecutionAttempts.find((item) => {
    return item.organizationId === organizationId
      && item.providerRequestId
      && item.providerRequestId === payload.providerRequestId;
  });
  if (!attempt) throw codedError('CALLBACK_BUSINESS_NOT_FOUND');
  if (payload.organizationId && payload.organizationId !== attempt.organizationId) {
    throw codedError('CALLBACK_SCOPE_MISMATCH');
  }
  if (store.vendorCallbacks.some((item) => {
    return item.organizationId === organizationId && item.providerEventId === payload.eventId;
  })) {
    return { ok: true, duplicate: true, callback: null, attempt };
  }
  store.vendorCallbackNonces.push({
    organizationId,
    nonce,
    expiresAt: new Date(nowMs + CALLBACK_WINDOW_MS).toISOString()
  });
  const context = {
    organizationId: attempt.organizationId,
    actorUserId: attempt.actorUserId,
    roles: ['vendor_callback'],
    allowedEnterpriseIds: [attempt.enterpriseId],
    requestId: `callback-${payload.eventId || nonce}`
  };
  const callback = {
    id: `vendor_callback_${crypto.randomUUID()}`,
    providerEventId: String(payload.eventId || nonce).slice(0, 160),
    executionAttemptId: attempt.id,
    organizationId: attempt.organizationId,
    enterpriseId: attempt.enterpriseId,
    providerRequestId: attempt.providerRequestId,
    status: 'accepted_pending_validation',
    resultSummary: {
      providerStatus: String(payload.status || 'unknown').slice(0, 80),
      sandbox: true,
      legalEffect: false
    },
    receivedAt: new Date(nowMs).toISOString()
  };
  store.vendorCallbacks.unshift(callback);
  if (attempt.status === 'calling') {
    transitionExecution(store, context, attempt, 'unknown', {
      externalApiCalled: true,
      errorCode: 'CALLBACK_REQUIRES_BUSINESS_VALIDATION',
      reason: 'signed callback accepted; manual validation required'
    });
  }
  appendAuthorizationAudit(store, {
    context,
    enterpriseId: attempt.enterpriseId,
    action: 'vendor_callback:accepted',
    resourceType: 'vendor_callback',
    resourceId: callback.id,
    details: {
      providerEventId: callback.providerEventId,
      executionAttemptId: attempt.id,
      status: callback.status
    }
  });
  return { ok: true, duplicate: false, callback, attempt };
}

function safeEqual(actual, expected) {
  if (!/^[a-f0-9]{64}$/i.test(actual)) return false;
  return crypto.timingSafeEqual(Buffer.from(actual, 'hex'), Buffer.from(expected, 'hex'));
}

function ensureCollections(store) {
  store.vendorCallbacks = Array.isArray(store.vendorCallbacks) ? store.vendorCallbacks : [];
  store.vendorCallbackNonces = Array.isArray(store.vendorCallbackNonces)
    ? store.vendorCallbackNonces.filter((item) => new Date(item.expiresAt).getTime() > Date.now())
    : [];
}

function codedError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

function signaledError(store, code, signal) {
  store.runtimeSignals = store.runtimeSignals || {};
  store.runtimeSignals[signal] = Number(store.runtimeSignals[signal] || 0) + 1;
  return codedError(code);
}
