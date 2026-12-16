import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { withLoginCaptcha } from '../tests/helpers/login-captcha.js';

const credentials = {
  customer: 'CustomerAuthSecurity2026',
  platform: 'PlatformAuthSecurity2026'
};

test('temporary-password session can work immediately, MFA stays unavailable, and password change rotates the token', async () => {
  const fixture = await createFixture();
  try {
    const platform = await login(fixture.baseUrl, 'auth_platform', credentials.platform);
    assert.equal(platform.mustChangePassword, false);

    const allowed = await api(fixture.baseUrl, '/api/platform/plans/list', {
      token: platform.token,
      body: {}
    });
    assert.equal(allowed.response.status, 200);

    const weakPassword = await api(fixture.baseUrl, '/api/auth/change-password', {
      token: platform.token,
      body: {
        newPassword: 'Admin123',
        confirmPassword: 'Admin123'
      }
    });
    assert.equal(weakPassword.response.status, 200);
    assert.equal(weakPassword.body.ok, false);
    assert.equal(weakPassword.body.error, '管理员密码至少需要 10 位');

    const changed = await api(fixture.baseUrl, '/api/auth/change-password', {
      token: platform.token,
      body: {
        newPassword: 'PlatformChanged2026',
        confirmPassword: 'PlatformChanged2026'
      }
    });
    assert.equal(changed.response.status, 200);
    assert.equal(changed.body.user.mustChangePassword, false);
    assert.match(changed.body.user.token, /^[a-f0-9]{48}$/);
    assert.notEqual(changed.body.user.token, platform.token);

    const revoked = await api(fixture.baseUrl, '/api/platform/plans/list', {
      token: platform.token,
      body: {}
    });
    assert.equal(revoked.response.status, 401);

    const allowedAfterChange = await api(fixture.baseUrl, '/api/platform/plans/list', {
      token: changed.body.user.token,
      body: {}
    });
    assert.equal(allowedAfterChange.response.status, 200);

    const setup = await api(fixture.baseUrl, '/api/auth/mfa/setup', {
      token: changed.body.user.token,
      body: {}
    });
    assert.equal(setup.response.status, 200);
    assert.deepEqual(setup.body, { ok: false, error: 'MFA_NOT_AVAILABLE' });

    const nextLogin = await login(fixture.baseUrl, 'auth_platform', 'PlatformChanged2026');
    assert.equal(nextLogin.mfaRequired, undefined);
    assert.equal(nextLogin.mfaEnrollmentRequired, false);
    assert.match(nextLogin.token, /^[a-f0-9]{48}$/);
    const allowedAfterLogin = await api(fixture.baseUrl, '/api/platform/plans/list', {
      token: nextLogin.token,
      body: {}
    });
    assert.equal(allowedAfterLogin.response.status, 200);
  } finally {
    await fixture.stop();
    await fixture.cleanup();
  }
});

test('organization administrator can use the console without platform MFA enrollment', async () => {
  const fixture = await createFixture();
  try {
    const organizationAdmin = await login(fixture.baseUrl, 'admin', 'AdminAuthSecurity2026');
    assert.equal(organizationAdmin.mfaRequired, undefined);
    assert.equal(organizationAdmin.mfaEnrollmentRequired, false);
    assert.match(organizationAdmin.token, /^[a-f0-9]{48}$/);

    const bootstrap = await api(fixture.baseUrl, '/api/bootstrap', {
      token: organizationAdmin.token,
      method: 'GET'
    });
    assert.equal(bootstrap.response.status, 200);
  } finally {
    await fixture.stop();
    await fixture.cleanup();
  }
});

test('server restart never restores a configured initial password over a user password', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'auth-restart-security-'));
  let fixture = await startServer(directory);
  try {
    const customer = await login(fixture.baseUrl, 'customer', credentials.customer);
    const changed = await api(fixture.baseUrl, '/api/auth/change-password', {
      token: customer.token,
      body: {
        newPassword: 'QuarterlySafe2026',
        confirmPassword: 'QuarterlySafe2026'
      }
    });
    assert.equal(changed.response.status, 200);

    await fixture.stop();
    fixture = await startServer(directory);

    const configuredPassword = await api(fixture.baseUrl, '/api/auth/login', {
      body: await withLoginCaptcha(fixture.baseUrl, {
        username: 'customer',
        password: credentials.customer
      })
    });
    assert.equal(configuredPassword.response.status, 401);

    const changedPassword = await login(fixture.baseUrl, 'customer', 'QuarterlySafe2026');
    assert.equal(changedPassword.mustChangePassword, false);
  } finally {
    await fixture.stop();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('login rate limit survives process restart through shared storage', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'auth-rate-limit-security-'));
  let fixture = await startServer(directory);
  try {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const denied = await api(fixture.baseUrl, '/api/auth/login', {
        body: await withLoginCaptcha(fixture.baseUrl, {
          username: 'customer',
          password: 'WrongPassword2026'
        })
      });
      assert.equal(denied.response.status, 401);
    }

    await fixture.stop();
    fixture = await startServer(directory);

    const locked = await api(fixture.baseUrl, '/api/auth/login', {
      body: await withLoginCaptcha(fixture.baseUrl, {
        username: 'customer',
        password: credentials.customer
      })
    });
    assert.equal(locked.response.status, 429);
    assert.equal(locked.body.error, 'LOGIN_RATE_LIMITED');
  } finally {
    await fixture.stop();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('Cookie-authenticated mutations enforce trusted Origin while Bearer requests remain compatible', async () => {
  const fixture = await createFixture();
  try {
    const loginResponse = await fetch(`${fixture.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(await withLoginCaptcha(fixture.baseUrl, {
        username: 'customer',
        password: credentials.customer
      }))
    });
    assert.equal(loginResponse.status, 200);
    const loginBody = await loginResponse.json();
    const cookie = loginResponse.headers.get('set-cookie')?.split(';')[0];
    assert.match(cookie || '', /^zhangling_session=/);

    const denied = await fetch(`${fixture.baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { cookie, origin: 'https://evil.example', 'content-type': 'application/json' },
      body: '{}'
    });
    assert.equal(denied.status, 403);
    assert.equal((await denied.json()).error, 'CSRF_ORIGIN_DENIED');

    const missing = await fetch(`${fixture.baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: '{}'
    });
    assert.equal(missing.status, 403);
    assert.equal((await missing.json()).error, 'CSRF_ORIGIN_REQUIRED');

    const allowed = await fetch(`${fixture.baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { cookie, origin: fixture.baseUrl, 'content-type': 'application/json' },
      body: '{}'
    });
    assert.equal(allowed.status, 200);

    const bearerUser = await login(fixture.baseUrl, 'customer', credentials.customer);
    const bearer = await api(fixture.baseUrl, '/api/auth/logout', {
      token: bearerUser.token,
      body: {}
    });
    assert.equal(bearer.response.status, 200);
    assert.equal(loginBody.ok, true);
  } finally {
    await fixture.stop();
    await fixture.cleanup();
  }
});

async function createFixture() {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'auth-security-'));
  const fixture = await startServer(directory);
  return {
    ...fixture,
    cleanup: () => fs.rm(directory, { recursive: true, force: true })
  };
}

async function startServer(directory) {
  const port = await reserveFreePort();
  const child = spawn(process.execPath, ['server/index.js'], {
    cwd: path.resolve('.'),
    env: {
      ...process.env,
      PORT: String(port),
      SQLITE_DATABASE_PATH: path.join(directory, 'auth-security.sqlite'),
      CUSTOMER_INITIAL_PASSWORD: credentials.customer,
      SERVICE_INITIAL_PASSWORD: 'ServiceAuthSecurity2026',
      ADMIN_INITIAL_PASSWORD: 'AdminAuthSecurity2026',
      PLATFORM_ADMIN_USERNAME: 'auth_platform',
      PLATFORM_ADMIN_INITIAL_PASSWORD: credentials.platform,
      RESET_INITIAL_PASSWORDS_ON_STARTUP: 'true',
      TOKEN_SECRET: 'auth-security-test-token-secret-2026',
      ENCRYPTION_KEY: 'auth-security-test-encryption-key-2026',
      MFA_ENFORCEMENT_REQUIRED: 'true',
      API_EXECUTION_ENABLED: 'false',
      PROVIDER_EXECUTION_ENV: 'sandbox',
      MODEL_PROVIDER: 'disabled',
      MODEL_GATEWAY_ENABLED: 'false',
      LOG_LEVEL: 'warn',
      TRUSTED_WEB_ORIGINS: `http://127.0.0.1:${port}`
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  await waitForServer(port, child);
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    async stop() {
      if (child.exitCode !== null) return;
      child.kill('SIGTERM');
      await new Promise((resolve) => child.once('exit', resolve));
    }
  };
}

async function login(baseUrl, username, password) {
  const result = await api(baseUrl, '/api/auth/login', {
    body: await withLoginCaptcha(baseUrl, { username, password })
  });
  assert.equal(result.response.status, 200);
  assert.equal(result.body.ok, true);
  return result.body.user;
}

async function api(baseUrl, requestPath, { token, body, method = 'POST' } = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${baseUrl}${requestPath}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return { response, body: await response.json() };
}

async function waitForServer(port, child) {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    if (child.exitCode !== null) throw new Error(`server exited with code ${child.exitCode}`);
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health/live`);
      if (response.ok) return;
    } catch {
      // The isolated server is still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('server did not start');
}

async function reserveFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => resolve(address.port));
    });
  });
}

function currentTotp(secret, timestamp = Date.now()) {
  const key = decodeBase32(secret);
  const counter = Math.floor(timestamp / 30_000);
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64BE(BigInt(counter));
  const digest = crypto.createHmac('sha1', key).update(buffer).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const value = (digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000;
  return String(value).padStart(6, '0');
}

function decodeBase32(value) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const character of value) {
    bits += alphabet.indexOf(character).toString(2).padStart(5, '0');
  }
  const bytes = [];
  for (let index = 0; index + 8 <= bits.length; index += 8) {
    bytes.push(Number.parseInt(bits.slice(index, index + 8), 2));
  }
  return Buffer.from(bytes);
}
