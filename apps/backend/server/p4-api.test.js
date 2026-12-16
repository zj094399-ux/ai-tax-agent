import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { withLoginCaptcha } from '../tests/helpers/login-captcha.js';

const password = 'P4AdminApiTest!';

test('P4 HTTP keeps vendor gate closed and exposes reconciliation and callback errors safely', async () => {
  const fixture = await startServer();
  try {
    const health = await api(fixture.baseUrl, '/health', { method: 'GET' });
    assert.equal(health.response.status, 200);
    assert.deepEqual(health.body, {
      status: 'ok',
      service: 'zhangling-ai'
    });

    const loginResult = await api(fixture.baseUrl, '/api/auth/login', {
      body: await withLoginCaptcha(fixture.baseUrl, { username: 'admin', password })
    });
    const token = loginResult.body.user.token;
    const localProviders = providers();
    const saved = await api(fixture.baseUrl, '/api/integrations/sandbox/settings', {
      token,
      body: { providers: localProviders }
    });
    assert.equal(saved.response.status, 200);
    assert.equal(saved.body.providers.invoice.killSwitchActive, true);

    const broadScope = structuredClone(localProviders);
    broadScope.vat.mode = 'vendor_sandbox';
    broadScope.vat.enabled = true;
    const deniedScope = await api(fixture.baseUrl, '/api/integrations/sandbox/settings', {
      token,
      body: { providers: broadScope }
    });
    assert.equal(deniedScope.response.status, 400);
    assert.equal(deniedScope.body.error, 'P4_SINGLE_PROVIDER_SCOPE_REQUIRED');

    const missingManual = await api(fixture.baseUrl, '/api/executions/manual-reconciliation', {
      token,
      body: { executionAttemptId: 'missing', reason: 'fictional' }
    });
    assert.equal(missingManual.response.status, 404);
    const missingReconcile = await api(fixture.baseUrl, '/api/executions/reconcile', {
      token,
      body: { executionAttemptId: 'missing', outcome: 'failed' }
    });
    assert.equal(missingReconcile.response.status, 404);

    const callback = await api(fixture.baseUrl, '/api/vendor-callbacks/invoice', {
      headers: {
        'x-organization-id': 'organization_demo',
        'content-type': 'application/json'
      },
      rawBody: '{}'
    });
    assert.equal(callback.response.status, 400);
    assert.equal(callback.body.error, 'CALLBACK_SIGNATURE_REQUIRED');

    const metrics = await api(fixture.baseUrl, '/api/metrics', {
      token,
      method: 'GET'
    });
    assert.equal(typeof metrics.body.metrics.callbackReplayTotal, 'number');
    assert.equal(typeof metrics.body.metrics.manualReconciliationWaiting, 'number');
  } finally {
    await fixture.stop();
  }
});

function providers() {
  return Object.fromEntries([
    'invoice',
    'vat',
    'corporate_income_tax',
    'personal_income_tax',
    'social_security',
    'housing_fund'
  ].map((domain) => [domain, {
    mode: 'local_mock',
    enabled: false,
    approvedHostnames: [],
    credentialRef: '',
    admissionApproved: false,
    sandboxNoLegalEffectConfirmed: false,
    killSwitchActive: true,
    credentialExpiresAt: ''
  }]));
}

async function api(baseUrl, requestPath, {
  token,
  body,
  rawBody,
  headers = {},
  method = 'POST'
} = {}) {
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${baseUrl}${requestPath}`, {
    method,
    headers,
    body: rawBody ?? (body === undefined ? undefined : JSON.stringify(body))
  });
  return { response, body: await response.json() };
}

async function startServer() {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'p4-api-'));
  const port = 5800 + Math.floor(Math.random() * 200);
  const child = spawn(process.execPath, ['server/index.js'], {
    cwd: path.resolve('.'),
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      SQLITE_DATABASE_PATH: path.join(directory, 'p4.sqlite'),
      CUSTOMER_INITIAL_PASSWORD: 'P4CustomerApiTest!',
      SERVICE_INITIAL_PASSWORD: 'P4ServiceApiTest!',
      ADMIN_INITIAL_PASSWORD: password,
      TOKEN_SECRET: 'p4-api-test-token-secret',
      PROVIDER_EXECUTION_ENV: 'sandbox',
      API_EXECUTION_ENABLED: 'false',
      LOG_LEVEL: 'info'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  await waitForServer(port, child);
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    async stop() {
      child.kill('SIGTERM');
      await new Promise((resolve) => child.once('exit', resolve));
      await fs.rm(directory, { recursive: true, force: true });
    }
  };
}

async function waitForServer(port, child) {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (child.exitCode !== null) throw new Error(`server exited with code ${child.exitCode}`);
    try {
      if ((await fetch(`http://127.0.0.1:${port}/health/live`)).ok) return;
    } catch {
      // Wait for isolated server startup.
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('server did not start in time');
}
