import crypto from 'node:crypto';

const MINUTE = 60 * 1000;

export function buildLoginAttemptKeys({ remoteAddress, username, secret }) {
  if (!secret) throw codedError('LOGIN_RATE_LIMIT_SECRET_REQUIRED');
  const ip = String(remoteAddress || 'local').trim().toLowerCase();
  const account = String(username || '').trim().toLowerCase() || '<empty>';
  return [
    attempt('pair', `${ip}:${account}`, 5, 10 * MINUTE, 10 * MINUTE, true, secret),
    attempt('account', account, 10, 15 * MINUTE, 15 * MINUTE, true, secret),
    attempt('ip', ip, 30, 10 * MINUTE, 10 * MINUTE, false, secret)
  ];
}

function attempt(scope, value, maxFailures, windowMs, lockMs, clearOnSuccess, secret) {
  return {
    scope,
    keyHash: crypto.createHmac('sha256', secret).update(`${scope}:${value}`).digest('hex'),
    maxFailures,
    windowMs,
    lockMs,
    clearOnSuccess
  };
}

function codedError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}
