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
  customer: 'CustomerP6ApiTest!',
  service: 'ServiceP6ApiTest!',
  admin: 'AdminP6ApiTest!'
};

test('P6 HTTP exposes customer results and operator review updates their timeline', async () => {
  const fixture = await startServer();
  try {
    const customer = await login(fixture.baseUrl, 'customer');
    const service = await login(fixture.baseUrl, 'service');
    const admin = await login(fixture.baseUrl, 'admin');
    const initial = await api(fixture.baseUrl, '/api/bootstrap', {
      token: customer.token,
      method: 'GET'
    });
    const sessionId = initial.body.sessions[0].id;

    await sendMessage(fixture.baseUrl, customer.token, sessionId, '杭州云帆科技有限公司');
    await sendMessage(
      fixture.baseUrl,
      customer.token,
      sessionId,
      '小规模，主要业务是服务，目前已有代账公司'
    );
    const customerGenerated = await api(fixture.baseUrl, '/api/bootstrap', {
      token: customer.token,
      method: 'GET'
    });
    assert.equal(customerGenerated.body.businessObjects.length, 3);
    assert.equal(customerGenerated.body.businessObjectEvents.length, 3);
    assert.equal(customerGenerated.body.taxTasks.length, 0);
    const generated = await api(fixture.baseUrl, '/api/bootstrap', {
      token: service.token,
      method: 'GET'
    });
    assert.equal(generated.body.taxTasks.length, 3);
    assert.equal(generated.body.taxTasks.every((task) => task.t80Execution), true);

    const deniedTransition = await api(fixture.baseUrl, '/api/onboarding/tasks/transition', {
      token: customer.token,
      body: {
        taskId: generated.body.taxTasks[0].id,
        action: 'authorize'
      }
    });
    assert.equal(deniedTransition.response.status, 403);

    for (const task of generated.body.taxTasks) {
      const ownerRole = {
        invoice_application_review: 'invoice_operator',
        filing_authorization_receipt: 'accounting_operator',
        exception_resolution_recheck: 'client_service'
      }[task.t80Execution.workflowId];
      assert.ok(ownerRole, task.t80Execution.workflowId);
      let taskVersion = task.version;
      const transition = async (token, action, actorRole) => {
        const result = await api(
          fixture.baseUrl,
          '/api/t80/workflow-executions/transition',
          {
            token,
            body: {
              taskId: task.id,
              expectedVersion: taskVersion,
              action,
              actorRole,
              reason: `${action} P6 HTTP T80 review`
            }
          }
        );
        assert.equal(result.response.status, 200, JSON.stringify(result.body));
        taskVersion = result.body.task.version;
        assert.equal(result.body.businessObject.sourceTaskId, task.id);
        return result.body;
      };

      await transition(service.token, 'assign', ownerRole);
      await transition(service.token, 'start', ownerRole);
      const submitted = await transition(service.token, 'submit_review', ownerRole);
      assert.equal(submitted.businessObject.status, 'reviewing');
      const reviewed = await transition(admin.token, 'approve_review', 'reviewer');
      assert.equal(reviewed.execution.state.reviewStatus, 'approved');
    }

    assert.deepEqual(
      confirmOnboardingFixture(
        fixture.databasePath,
        customer.enterpriseId,
        sessionId
      ),
      { enterpriseChanges: 1, sessionChanges: 1 }
    );

    const routed = await sendMessage(fixture.baseUrl, customer.token, sessionId, '帮我开票');
    assert.equal(routed.body.businessObject.type, 'invoice');
    assert.equal(routed.body.businessObject.status, 'generated');
    assert.equal(Boolean(routed.body.taskId), true);
    assert.equal(routed.body.businessCase.sourceTaskId, routed.body.taskId);

    const resultCenter = await fetch(`${fixture.baseUrl}/enterprise/results`);
    assert.equal(resultCenter.status, 404);

    const finalBootstrap = await api(fixture.baseUrl, '/api/bootstrap', {
      token: customer.token,
      method: 'GET'
    });
    assert.equal(finalBootstrap.body.businessObjects.length, 4);
    const onboardingObjectIds = new Set(finalBootstrap.body.businessObjects
      .filter((item) => generated.body.taxTasks.some((task) => task.id === item.sourceTaskId))
      .map((item) => item.id));
    assert.equal(onboardingObjectIds.size, 3);
    assert.equal([...onboardingObjectIds].every((businessObjectId) => {
      return finalBootstrap.body.businessObjectEvents.some((event) => {
        return event.businessObjectId === businessObjectId
          && event.toStatus === 'reviewing';
      });
    }), true);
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
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'p6-api-'));
  const databasePath = path.join(tempDir, 'p6.sqlite');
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
      TOKEN_SECRET: 'p6-api-test-secret-not-for-production',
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
  for (let attempt = 0; attempt < 80; attempt += 1) {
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
