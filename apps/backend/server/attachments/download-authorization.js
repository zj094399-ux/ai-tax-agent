import crypto from 'node:crypto';

const DEFAULT_TTL_MS = 2 * 60 * 1000;
const MAX_TTL_MS = 5 * 60 * 1000;

export function createAttachmentDownloadAuthorizer({
  signingKey,
  now = () => Date.now(),
  ttlMs = DEFAULT_TTL_MS
} = {}) {
  const key = String(signingKey || '');
  if (Buffer.byteLength(key, 'utf8') < 32) throw codedError('ATTACHMENT_DOWNLOAD_SIGNING_KEY_INVALID');
  const duration = Number(ttlMs);
  if (!Number.isSafeInteger(duration) || duration < 10_000 || duration > MAX_TTL_MS) {
    throw codedError('ATTACHMENT_DOWNLOAD_TTL_INVALID');
  }

  return {
    issue(input = {}) {
      const binding = normalizeBinding(input);
      const expiresAtMs = now() + duration;
      const payload = Buffer.from(JSON.stringify({
        version: 1,
        ...binding,
        expiresAtMs
      })).toString('base64url');
      const signature = sign(payload, key);
      return {
        token: `${payload}.${signature}`,
        expiresAt: new Date(expiresAtMs).toISOString()
      };
    },

    verify(token, expected = {}) {
      const encoded = String(token || '');
      if (!encoded || encoded.length > 2048) {
        throw codedError('ATTACHMENT_DOWNLOAD_GRANT_INVALID');
      }
      const [payload, signature, extra] = encoded.split('.');
      if (!payload || !signature || extra || !safeEqual(signature, sign(payload, key))) {
        throw codedError('ATTACHMENT_DOWNLOAD_GRANT_INVALID');
      }
      let value;
      try {
        value = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
      } catch {
        throw codedError('ATTACHMENT_DOWNLOAD_GRANT_INVALID');
      }
      const binding = normalizeBinding(value);
      if (value.version !== 1 || !Number.isSafeInteger(value.expiresAtMs)) {
        throw codedError('ATTACHMENT_DOWNLOAD_GRANT_INVALID');
      }
      if (value.expiresAtMs <= now()) throw codedError('ATTACHMENT_DOWNLOAD_GRANT_EXPIRED');
      const expectedBinding = normalizeExpectedBinding(expected);
      if (binding.organizationId !== expectedBinding.organizationId
        || binding.actorUserId !== expectedBinding.actorUserId
        || binding.authSessionId !== expectedBinding.authSessionId) {
        throw codedError('ATTACHMENT_DOWNLOAD_GRANT_SCOPE_INVALID');
      }
      return { ...binding, expiresAt: new Date(value.expiresAtMs).toISOString() };
    }
  };
}

function normalizeBinding(input) {
  const attachmentId = boundedIdentifier(input.attachmentId, /^attachment_[A-Za-z0-9_-]{8,80}$/);
  const organizationId = boundedIdentifier(input.organizationId);
  const actorUserId = boundedIdentifier(input.actorUserId);
  const authSessionId = boundedIdentifier(input.authSessionId);
  if (!attachmentId || !organizationId || !actorUserId || !authSessionId) {
    throw codedError('ATTACHMENT_DOWNLOAD_GRANT_INPUT_INVALID');
  }
  return { attachmentId, organizationId, actorUserId, authSessionId };
}

function normalizeExpectedBinding(input) {
  const organizationId = boundedIdentifier(input.organizationId);
  const actorUserId = boundedIdentifier(input.actorUserId);
  const authSessionId = boundedIdentifier(input.authSessionId);
  if (!organizationId || !actorUserId || !authSessionId) {
    throw codedError('ATTACHMENT_DOWNLOAD_GRANT_INPUT_INVALID');
  }
  return { organizationId, actorUserId, authSessionId };
}

function boundedIdentifier(value, pattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,119}$/) {
  const normalized = String(value || '');
  return pattern.test(normalized) ? normalized : '';
}

function sign(payload, key) {
  return crypto.createHmac('sha256', key).update(payload).digest('base64url');
}

function safeEqual(left, right) {
  const actual = Buffer.from(String(left || ''));
  const expected = Buffer.from(String(right || ''));
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

function codedError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}
