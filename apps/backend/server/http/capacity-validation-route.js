import crypto from 'node:crypto';

const startedValidationIds = new Set();
const maximumTrackedValidationIds = 2048;

export async function handleCapacityValidationRoute(request = {}, env = process.env, dependencies = {}) {
  if (!isAuthorizedSyntheticRequest({
    ...request,
    remoteAddress: dependencies.remoteAddress || request.remoteAddress
  }, env)) return null;
  const validationId = safeValidationId(request.body?.validationId);
  if (request.pathname === '/internal/capacity/status') {
    return { status: 200, body: { ok: true, started: Boolean(validationId && startedValidationIds.has(validationId)) } };
  }
  if (validationId) rememberStarted(validationId);
  const now = dependencies.now || Date.now;
  const startedAtMs = now();
  const heldMs = Math.min(5000, Math.max(1, Math.round(Number(request.body?.holdMs) || 1)));
  await (dependencies.wait || delay)(heldMs);
  return { status: 200, body: { ok: true, heldMs, startedAtMs, completedAtMs: now() } };
}

export function resolveCapacityValidationLane(request = {}, env = process.env) {
  if (request.pathname !== '/internal/capacity/hold' || !isAuthorizedSyntheticRequest(request, env)) return null;
  return request.lane === 'critical' ? 'critical' : 'standard';
}

function isAuthorizedSyntheticRequest(request, env) {
  if (env.CAPACITY_SYNTHETIC_VALIDATION !== 'true'
    || request.method !== 'POST'
    || !['/internal/capacity/hold', '/internal/capacity/status'].includes(request.pathname)) return false;
  if (!isIsolatedAddress(String(request.remoteAddress || ''))) return false;
  const expected = String(env.CAPACITY_SYNTHETIC_TOKEN || '');
  return expected.length >= 32 && tokensMatch(String(request.token || ''), expected);
}

function safeValidationId(value) {
  const normalized = String(value || '');
  return /^[a-z0-9_-]{1,100}$/i.test(normalized) ? normalized : '';
}

function rememberStarted(validationId) {
  startedValidationIds.add(validationId);
  while (startedValidationIds.size > maximumTrackedValidationIds) {
    startedValidationIds.delete(startedValidationIds.values().next().value);
  }
}

function tokensMatch(actual, expected) {
  const actualHash = crypto.createHash('sha256').update(actual).digest();
  const expectedHash = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(actualHash, expectedHash);
}

function isIsolatedAddress(value) {
  const address = value.replace(/^::ffff:/, '');
  if (['127.0.0.1', '::1'].includes(address)) return true;
  if (/^10\./.test(address) || /^192\.168\./.test(address)) return true;
  const match = address.match(/^172\.(\d+)\./);
  return Boolean(match && Number(match[1]) >= 16 && Number(match[1]) <= 31);
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
