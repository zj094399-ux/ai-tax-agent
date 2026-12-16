import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { withLoginCaptcha } from '../tests/helpers/login-captcha.js';

const password = 'ExternalGovernanceApiTest!';

test('external-governance HTTP routes enforce platform access and never accept secrets', async () => {
  const fixture = await startServer();
  try {
    const admin = await login(fixture.baseUrl, 'admin', password);
    const denied = await api(fixture.baseUrl, '/api/platform/external-governance/list', {
      token: admin.token,
      body: {}
    });
    assert.equal(denied.response.status, 403);
    assert.equal(denied.body.error, 'PLATFORM_PERMISSION_DENIED');

    const initialPlatform = await login(fixture.baseUrl, 'platform', password);
    const changed = await api(fixture.baseUrl, '/api/auth/change-password', {
      token: initialPlatform.token,
      body: {
        newPassword: 'ExternalGovernanceChanged2026!',
        confirmPassword: 'ExternalGovernanceChanged2026!'
      }
    });
    assert.equal(changed.response.status, 200);
    const platformToken = changed.body.user.token;

    const listed = await api(fixture.baseUrl, '/api/platform/external-governance/list', {
      token: platformToken,
      body: {}
    });
    assert.equal(listed.response.status, 200);
    assert.equal(listed.body.safety.credentialsStored, false);
    assert.equal(listed.body.safety.externalCallsExecuted, false);
    assert.equal(listed.body.safety.accountingFactsAccessible, false);

    const secretRejected = await api(fixture.baseUrl, '/api/platform/external-governance/admissions/save-draft', {
      token: platformToken,
      body: { supplierId: 'supplier_candidate_ocr', capabilityId: 'ocr', apiToken: 'must-not-persist' }
    });
    assert.equal(secretRejected.response.status, 400);
    assert.equal(secretRejected.body.error, 'EXTERNAL_SECRET_FIELD_FORBIDDEN');
    assert.doesNotMatch(JSON.stringify(secretRejected.body), /must-not-persist/);
  } finally {
    await fixture.stop();
  }
});

async function login(baseUrl, username, loginPassword) {
  const payload = await withLoginCaptcha(baseUrl, { username, password: loginPassword });
  const result = await api(baseUrl, '/api/auth/login', { body: payload });
  assert.equal(result.response.status, 200);
  return result.body.user;
}

async function api(baseUrl, requestPath, { token, body } = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${baseUrl}${requestPath}`, {
    method: 'POST',
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return { response, body: await response.json() };
}

async function startServer() {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'external-governance-api-'));
  const port = await reserveFreePort();
  const child = spawn(process.execPath, ['server/index.js'], {
    cwd: path.resolve('.'),
    env: {
      ...process.env,
      PORT: String(port),
      SQLITE_DATABASE_PATH: path.join(tempDir, 'external-governance.sqlite'),
      ADMIN_INITIAL_PASSWORD: password,
      PLATFORM_ADMIN_USERNAME: 'platform',
      PLATFORM_ADMIN_INITIAL_PASSWORD: password,
      TOKEN_SECRET: 'external-governance-api-test-secret-not-for-production',
      API_EXECUTION_ENABLED: 'false',
      PROVIDER_EXECUTION_ENV: 'sandbox',
      MODEL_PROVIDER: 'disabled',
      MODEL_GATEWAY_ENABLED: 'false',
      LOG_LEVEL: 'error'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  await waitForServer(port, child);
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    async stop() {
      child.kill('SIGTERM');
      await new Promise((resolve) => child.once('exit', resolve));
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  };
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
