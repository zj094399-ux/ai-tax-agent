import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validateCookieMutationOrigin,
  isCookieAuthenticatedMutation
} from './security/csrf-origin.js';

function request({
  method = 'POST',
  origin = '',
  authorization = '',
  cookie = 'zhangling_session=session-token',
  host = 'app.tax.example'
} = {}) {
  return {
    method,
    url: '/api/accounting/vouchers/create',
    headers: { origin, authorization, cookie, host }
  };
}

test('only unsafe Cookie-authenticated requests require an Origin check', () => {
  assert.equal(isCookieAuthenticatedMutation(request()), true);
  assert.equal(isCookieAuthenticatedMutation(request({ method: 'GET' })), false);
  assert.equal(isCookieAuthenticatedMutation(request({ authorization: 'Bearer api-token' })), false);
  assert.equal(isCookieAuthenticatedMutation(request({ cookie: '' })), false);
  assert.equal(isCookieAuthenticatedMutation({
    ...request(),
    url: '/api/auth/login'
  }), false);
});

test('production Cookie mutations require an explicitly trusted HTTPS Origin', () => {
  const env = {
    NODE_ENV: 'production',
    TRUSTED_WEB_ORIGINS: 'https://app.tax.example,https://www.tax.example'
  };
  assert.deepEqual(
    validateCookieMutationOrigin(request({ origin: 'https://app.tax.example' }), env),
    { ok: true }
  );
  assert.deepEqual(
    validateCookieMutationOrigin(request({ origin: 'https://evil.example' }), env),
    { ok: false, error: 'CSRF_ORIGIN_DENIED' }
  );
  assert.deepEqual(
    validateCookieMutationOrigin(request({ origin: '' }), env),
    { ok: false, error: 'CSRF_ORIGIN_REQUIRED' }
  );
  assert.deepEqual(
    validateCookieMutationOrigin(request({ origin: 'http://app.tax.example' }), env),
    { ok: false, error: 'CSRF_ORIGIN_DENIED' }
  );
});

test('local development permits same-host loopback origins only', () => {
  const local = request({ origin: 'http://127.0.0.1:5174', host: '127.0.0.1:3001' });
  assert.deepEqual(validateCookieMutationOrigin(local, { NODE_ENV: 'development' }), { ok: true });
  assert.deepEqual(
    validateCookieMutationOrigin(request({ origin: 'https://evil.example', host: '127.0.0.1:3001' }), {
      NODE_ENV: 'development'
    }),
    { ok: false, error: 'CSRF_ORIGIN_DENIED' }
  );
  assert.deepEqual(
    validateCookieMutationOrigin(request({
      origin: 'http://127.0.0.1:5174',
      host: 'app.tax.example'
    }), { NODE_ENV: 'development' }),
    { ok: false, error: 'CSRF_ORIGIN_DENIED' }
  );
});
