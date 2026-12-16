import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { withLoginCaptcha } from '../tests/helpers/login-captcha.js';

const passwords = {
  customer: 'CustomerP3ApiTest!',
  service: 'ServiceP3ApiTest!',
  admin: 'AdminP3ApiTest!',
  platform: 'PlatformP3ApiTest!'
};

test('P3 HTTP exposes safe health, provider controls, alerts and metrics', async () => {
  const fixture = await startServer();
  try {
    const live = await api(fixture.baseUrl, '/health/live', { method: 'GET' });
    assert.deepEqual(live.body, { ok: true, status: 'live' });
    const ready = await api(fixture.baseUrl, '/health/ready', { method: 'GET' });
    assert.equal(ready.response.status, 200);
    assert.equal(ready.body.checks.postgres_storage, 'available');
    assert.equal(ready.body.checks.configuration, 'available');
    assert.equal(ready.body.checks.model, 'disabled');
    assert.equal(ready.body.summary.disabled > 0, true);
    assert.equal('score' in ready.body.summary, false);
    assert.equal(JSON.stringify(ready.body).includes('TOKEN_SECRET'), false);

    const health = await api(fixture.baseUrl, '/api/health', { method: 'GET' });
    assert.equal(health.response.status, 200);
    assert.equal(health.body.readiness.disabled > 0, true);
    assert.equal('score' in health.body.readiness, false);

    const customer = await login(fixture.baseUrl, 'customer');
    const admin = await login(fixture.baseUrl, 'admin');
    const platform = await login(fixture.baseUrl, 'platform');

    const detailedReadiness = await api(fixture.baseUrl, '/api/readiness', {
      token: admin.token,
      method: 'GET'
    });
    assert.equal(detailedReadiness.response.status, 200);
    assert.equal(
      detailedReadiness.body.checks.find((item) => item.id === 'model')?.state,
      'disabled'
    );
    assert.equal('score' in detailedReadiness.body.summary, false);

    const denied = await api(fixture.baseUrl, '/api/integrations/sandbox/settings', {
      token: customer.token,
      body: { providers: localProviders() }
    });
    assert.equal(denied.response.status, 403);

    const saved = await api(fixture.baseUrl, '/api/integrations/sandbox/settings', {
      token: admin.token,
      body: { providers: localProviders() }
    });
    assert.equal(saved.response.status, 200);
    assert.equal(saved.body.providers.invoice.mode, 'local_mock');
    assert.equal(saved.body.providers.invoice.credentialRef, '');

    const productionAttempt = await api(fixture.baseUrl, '/api/integrations/sandbox/settings', {
      token: admin.token,
      body: {
        providers: {
          ...localProviders(),
          invoice: { mode: 'production', enabled: true }
        }
      }
    });
    assert.equal(productionAttempt.response.status, 400);
    assert.equal(productionAttempt.body.error, 'PRODUCTION_MODE_FORBIDDEN');

    const status = await api(fixture.baseUrl, '/api/integrations/sandbox/status', {
      token: admin.token,
      body: {}
    });
    assert.equal(status.body.integrations.length, 6);
    assert.equal(status.body.integrations.every((item) => item.environment === 'sandbox'), true);

    const evaluated = await api(fixture.baseUrl, '/api/alerts/evaluate', {
      token: admin.token,
      body: {}
    });
    assert.deepEqual(evaluated.body.alerts, []);
    const alerts = await api(fixture.baseUrl, '/api/alerts/list', {
      token: admin.token,
      body: {}
    });
    assert.deepEqual(alerts.body.alerts, []);
    assert.equal(Array.isArray(alerts.body.assignees), true);

    const platformAlerts = await api(fixture.baseUrl, '/api/alerts/list', {
      token: platform.token,
      body: {}
    });
    assert.equal(platformAlerts.response.status, 200);
    assert.equal(Array.isArray(platformAlerts.body.alerts), true);
    assert.equal(platformAlerts.body.assignees.some((item) => item.id === platform.id), true);

    const customerAlerts = await api(fixture.baseUrl, '/api/alerts/list', {
      token: customer.token,
      body: {}
    });
    assert.equal(customerAlerts.response.status, 403);

    const metrics = await api(fixture.baseUrl, '/api/metrics', {
      token: admin.token,
      method: 'GET'
    });
    assert.equal(metrics.response.status, 200);
    assert.ok(metrics.body.metrics.requestTotal >= 1);
    assert.equal(typeof metrics.body.metrics.databaseErrorTotal, 'number');

    const efficiency = await api(fixture.baseUrl, '/api/efficiency/metrics', {
      token: admin.token,
      method: 'GET'
    });
    assert.equal(efficiency.response.status, 200);
    assert.equal(efficiency.body.ok, true);
    assert.equal(efficiency.body.metrics.tenantId, admin.organizationId);
    assert.equal(typeof efficiency.body.metrics.netEfficiencyCents, 'number');

    const customerMetrics = await api(fixture.baseUrl, '/api/metrics', {
      token: customer.token,
      method: 'GET'
    });
    assert.equal(customerMetrics.response.status, 403);
  } finally {
    await fixture.stop();
  }
});

async function login(baseUrl, username) {
  const result = await api(baseUrl, '/api/auth/login', {
    body: await withLoginCaptcha(baseUrl, { username, password: passwords[username] })
  });
  assert.equal(result.response.status, 200);
  return result.body.user;
}

async function api(baseUrl, requestPath, {
  token,
  body,
  method = 'POST'
} = {}) {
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

async function startServer() {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'p3-api-'));
  const port = 5500 + Math.floor(Math.random() * 300);
  const child = spawn(process.execPath, ['server/index.js'], {
    cwd: path.resolve('.'),
    env: {
      ...process.env,
      PORT: String(port),
      SQLITE_DATABASE_PATH: path.join(tempDir, 'p3.sqlite'),
      CUSTOMER_INITIAL_PASSWORD: passwords.customer,
      SERVICE_INITIAL_PASSWORD: passwords.service,
      ADMIN_INITIAL_PASSWORD: passwords.admin,
      PLATFORM_ADMIN_USERNAME: 'platform',
      PLATFORM_ADMIN_INITIAL_PASSWORD: passwords.platform,
      TOKEN_SECRET: 'p3-api-test-secret-not-for-production',
      API_EXECUTION_ENABLED: 'false',
      PROVIDER_EXECUTION_ENV: 'sandbox',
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
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  };
}

async function waitForServer(port, child) {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (child.exitCode !== null) throw new Error(`server exited with code ${child.exitCode}`);
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health/live`);
      if (response.ok) return;
    } catch {
      // Wait for isolated server startup.
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('server did not start in time');
}

function localProviders() {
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
    credentialRef: ''
  }]));
}
