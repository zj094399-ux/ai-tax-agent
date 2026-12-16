import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import net from 'node:net';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { withLoginCaptcha } from '../tests/helpers/login-captcha.js';
import { confirmOnboardingFixture } from '../tests/helpers/confirmed-onboarding-fixture.js';

const passwords = {
  customer: 'CustomerP7ApiTest!',
  service: 'ServiceP7ApiTest!',
  admin: 'AdminP7ApiTest!'
};

test('P7 HTTP returns Insight and Alert and allows scoped operator handling', async () => {
  const fixture = await startServer();
  try {
    const customer = await login(fixture.baseUrl, 'customer');
    const service = await login(fixture.baseUrl, 'service');
    const initial = await api(fixture.baseUrl, '/api/bootstrap', {
      token: customer.token,
      method: 'GET'
    });
    const sessionId = initial.body.sessions[0].id;
    assert.deepEqual(
      confirmOnboardingFixture(
        fixture.databasePath,
        customer.enterpriseId,
        sessionId
      ),
      { enterpriseChanges: 1, sessionChanges: 1 }
    );

    const risk = await sendMessage(
      fixture.baseUrl,
      customer.token,
      sessionId,
      '检查高风险税务异常'
    );
    assert.equal(risk.response.status, 200, JSON.stringify(risk.body));
    assert.equal(risk.body.businessObject.type, 'risk');
    assert.equal(Boolean(risk.body.taskId), true);
    assert.equal(risk.body.businessInsight, undefined);
    assert.equal(risk.body.alert, undefined);

    const customerStore = await api(fixture.baseUrl, '/api/bootstrap', {
      token: customer.token,
      method: 'GET'
    });
    assert.equal(customerStore.body.businessInsights.length, 0);
    assert.equal(customerStore.body.businessAlerts.length, 0);
    const serviceStore = await api(fixture.baseUrl, '/api/bootstrap', {
      token: service.token,
      method: 'GET'
    });
    assert.equal(serviceStore.body.businessInsights.length >= 2, true);
    assert.equal(serviceStore.body.businessAlerts.length, 1);
    const riskAlert = serviceStore.body.businessAlerts[0];

    const handled = await api(fixture.baseUrl, '/api/business-alerts/transition', {
      token: service.token,
      body: { alertId: riskAlert.id, action: 'acknowledged' }
    });
    assert.equal(handled.response.status, 200);
    assert.equal(handled.body.alert.status, 'acknowledged');

    const insightsPage = await fetch(`${fixture.baseUrl}/enterprise/insights`);
    assert.equal(insightsPage.status, 404);
  } finally {
    await fixture.stop();
  }
});

async function sendMessage(baseUrl, token, sessionId, message) {
  return api(baseUrl, '/api/chat/messages', {
    token,
    body: { sessionId, message }
  });
}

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
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'p7-api-'));
  const databasePath = path.join(tempDir, 'p7.sqlite');
  const port = await reserveFreePort();
  const child = spawn(process.execPath, ['server/index.js'], {
    cwd: path.resolve('.'),
    env: {
      ...process.env,
      PORT: String(port),
      SQLITE_DATABASE_PATH: databasePath,
      CUSTOMER_INITIAL_PASSWORD: passwords.customer,
      SERVICE_INITIAL_PASSWORD: passwords.service,
      ADMIN_INITIAL_PASSWORD: passwords.admin,
      TOKEN_SECRET: 'p7-api-test-secret-not-for-production',
      API_EXECUTION_ENABLED: 'false',
      PROVIDER_EXECUTION_ENV: 'sandbox',
      MODEL_PROVIDER: 'disabled',
      MODEL_GATEWAY_ENABLED: 'false',
      DEEPSEEK_API_KEY: '',
      LOG_LEVEL: 'info'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  await waitForServer(port, child);
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    databasePath,
    async stop() {
      child.kill('SIGTERM');
      await new Promise((resolve) => child.once('exit', resolve));
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  };
}

async function waitForServer(port, child) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (child.exitCode !== null) throw new Error(`server exited with code ${child.exitCode}`);
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health/live`);
      if (response.ok) return;
    } catch {
      // Wait for the isolated server to finish starting.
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
