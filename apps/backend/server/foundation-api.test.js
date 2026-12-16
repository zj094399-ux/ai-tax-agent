import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { withLoginCaptcha } from '../tests/helpers/login-captcha.js';

const passwords = {
  customer: 'CustomerFoundationTest!',
  service: 'ServiceFoundationTest!',
  admin: 'AdminFoundationTest!'
};

test('http API derives tenant identity from the token and enforces approval workflow', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'zhangling-foundation-api-'));
  const port = 4600 + Math.floor(Math.random() * 200);
  const child = spawn(process.execPath, ['server/index.js'], {
    cwd: path.resolve('.'),
    env: {
      ...process.env,
      PORT: String(port),
      SQLITE_DATABASE_PATH: path.join(tempDir, 'foundation.sqlite'),
      CUSTOMER_INITIAL_PASSWORD: passwords.customer,
      SERVICE_INITIAL_PASSWORD: passwords.service,
      ADMIN_INITIAL_PASSWORD: passwords.admin,
      TOKEN_SECRET: 'foundation-api-test-secret-not-for-production',
      LEGACY_JSON_IMPORT_ENABLED: 'false',
      API_EXECUTION_ENABLED: 'false'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  try {
    await waitForServer(port, child);
    const baseUrl = `http://127.0.0.1:${port}`;

    assert.equal((await fetch(`${baseUrl}/api/bootstrap`)).status, 401);
    assert.equal((await fetch(`${baseUrl}/api/readiness`)).status, 401);

    const customer = await login(baseUrl, 'customer');
    const customerStore = await api(baseUrl, '/api/bootstrap', {
      token: customer.token,
      method: 'GET'
    });
    assert.equal(customerStore.response.status, 200);
    assert.deepEqual(customerStore.body.users.map((user) => user.id), ['user_customer_yunfan']);
    assert.deepEqual(customerStore.body.enterprises.map((item) => item.id), ['enterprise_demo']);
    assert.equal(customerStore.body.auditLogs.length, 0);

    const forgedScope = await api(baseUrl, '/api/approvals/drafts', {
      token: customer.token,
      body: {
        actorId: 'user_admin',
        organizationId: 'forged-organization',
        enterpriseId: 'forged-enterprise',
        roles: ['system_admin'],
        businessType: 'invoice_issue',
        businessId: 'fictional-forged-invoice',
        idempotencyKey: 'foundation-forged-scope'
      }
    });
    assert.equal(forgedScope.response.status, 404);
    assert.equal(forgedScope.body.error, 'RESOURCE_NOT_FOUND');

    const draftResult = await api(baseUrl, '/api/approvals/drafts', {
      token: customer.token,
      body: {
        actorId: 'user_admin',
        organizationId: 'forged-organization',
        enterpriseId: 'enterprise_demo',
        roles: ['system_admin'],
        businessType: 'invoice_issue',
        businessId: 'fictional-invoice-api-001',
        idempotencyKey: 'foundation-api-approval-001'
      }
    });
    assert.equal(draftResult.response.status, 200);
    assert.equal(draftResult.body.approval.submittedBy, 'user_customer_yunfan');
    assert.equal(draftResult.body.approval.organizationId, 'tenant_demo');
    assert.equal(draftResult.body.approval.currentState, 'draft');

    const approvalId = draftResult.body.approval.id;
    const submitted = await api(baseUrl, '/api/approvals/submit', {
      token: customer.token,
      body: { approvalId, version: draftResult.body.approval.version }
    });
    assert.equal(submitted.body.approval.currentState, 'pending_review');

    const forgedReview = await api(baseUrl, '/api/approvals/review', {
      token: customer.token,
      body: {
        approvalId,
        version: submitted.body.approval.version,
        decision: 'approve',
        role: 'admin',
        roles: ['reviewer']
      }
    });
    assert.equal(forgedReview.response.status, 403);
    assert.equal(forgedReview.body.error, 'PERMISSION_DENIED');

    const service = await login(baseUrl, 'service');
    const reviewed = await api(baseUrl, '/api/approvals/review', {
      token: service.token,
      body: {
        approvalId,
        version: submitted.body.approval.version,
        decision: 'approve',
        actorId: 'user_customer_yunfan'
      }
    });
    assert.equal(reviewed.body.approval.currentState, 'approved');
    assert.equal(reviewed.body.approval.reviewedBy, 'user_service');

    const executed = await api(baseUrl, '/api/approvals/execute-simulation', {
      token: service.token,
      body: { approvalId }
    });
    assert.equal(executed.body.approval.currentState, 'succeeded');
    assert.equal(executed.body.approval.executionResult.externalApiCalled, false);

    const admin = await login(baseUrl, 'admin');
    assert.equal((await fetch(`${baseUrl}/api/readiness`, {
      headers: { authorization: `Bearer ${admin.token}` }
    })).status, 200);

    const logout = await api(baseUrl, '/api/auth/logout', {
      token: customer.token,
      body: { actorId: 'user_admin' }
    });
    assert.equal(logout.body.ok, true);
    assert.equal((await fetch(`${baseUrl}/api/bootstrap`, {
      headers: { authorization: `Bearer ${customer.token}` }
    })).status, 401);
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => child.once('exit', resolve));
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

async function login(baseUrl, username) {
  const result = await api(baseUrl, '/api/auth/login', {
    body: await withLoginCaptcha(baseUrl, { username, password: passwords[username] })
  });
  assert.equal(result.response.status, 200);
  assert.equal(result.body.ok, true);
  return result.body.user;
}

async function api(baseUrl, requestPath, { token, method = 'POST', body } = {}) {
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
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (child.exitCode !== null) {
      throw new Error(`server exited before startup with code ${child.exitCode}`);
    }
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (response.ok) return;
    } catch {
      // Retry while the isolated local process starts.
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('server did not start in time');
}
