import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { withLoginCaptcha } from '../tests/helpers/login-captcha.js';

const passwords = {
  customer: 'CustomerP2ApiTest!',
  service: 'ServiceP2ApiTest!',
  admin: 'AdminP2ApiTest!'
};

test('P2 HTTP completes an approved sandbox declaration and records external call metadata', async () => {
  const sandbox = await startSandbox();
  const fixture = await startServer('p2-http-sandbox', sandbox.baseUrl);
  try {
    const customer = await login(fixture.baseUrl, 'customer');
    const service = await login(fixture.baseUrl, 'service');
    const admin = await login(fixture.baseUrl, 'admin');

    const draft = await api(fixture.baseUrl, '/api/declarations/drafts', {
      token: customer.token,
      body: {
        organizationId: 'forged-organization',
        enterpriseId: 'enterprise_demo',
        roles: ['system_admin'],
        declarationType: 'vat',
        period: '2026-06',
        idempotencyKey: 'p2-http-vat-declaration',
        inputSummary: { salesAmountCents: 8000000, taxpayerType: 'small_scale' }
      }
    });
    assert.equal(draft.response.status, 200);
    assert.equal(draft.body.declaration.organizationId, 'tenant_demo');
    assert.equal(draft.body.declaration.createdBy, 'user_customer_yunfan');

    const submitted = await api(fixture.baseUrl, '/api/declarations/submit', {
      token: customer.token,
      body: {
        declarationId: draft.body.declaration.id,
        version: draft.body.declaration.version
      }
    });
    assert.equal(submitted.body.declaration.status, 'pending_review');

    const customerReview = await api(fixture.baseUrl, '/api/declarations/review', {
      token: customer.token,
      body: {
        declarationId: draft.body.declaration.id,
        approvalVersion: submitted.body.approval.version,
        decision: 'approve',
        roles: ['reviewer']
      }
    });
    assert.equal(customerReview.response.status, 403);

    const reviewed = await api(fixture.baseUrl, '/api/declarations/review', {
      token: service.token,
      body: {
        declarationId: draft.body.declaration.id,
        approvalVersion: submitted.body.approval.version,
        decision: 'approve'
      }
    });
    assert.equal(reviewed.body.declaration.status, 'approved');

    const executed = await api(fixture.baseUrl, '/api/declarations/execute-sandbox', {
      token: service.token,
      headers: {
        'x-request-id': 'p2-sandbox-request-001',
        'user-agent': 'P2-Sandbox-Test/1.0'
      },
      body: {
        declarationId: draft.body.declaration.id,
        executionIdempotencyKey: 'p2-http-vat-execution'
      }
    });
    assert.equal(executed.response.status, 200);
    assert.equal(executed.body.ok, true);
    assert.equal(executed.body.attempt.externalApiCalled, true);
    assert.equal(executed.body.declaration.resultSummary.legalEffect, false);
    assert.equal(sandbox.requests.length, 1);

    const calculation = await api(fixture.baseUrl, '/api/calculations/execute', {
      token: customer.token,
      body: {
        enterpriseId: 'enterprise_demo',
        query: '杭州小规模纳税人月销售额80000元，增值税优惠怎么算'
      }
    });
    assert.equal(calculation.body.ok, true);
    assert.equal(calculation.body.attempt.externalApiCalled, false);

    const memory = await api(fixture.baseUrl, '/api/memory/update', {
      token: customer.token,
      body: {
        userId: 'user_customer_yunfan',
        key: 'city',
        value: '杭州'
      }
    });
    assert.equal(memory.body.memory.profile.city, '杭州');

    const integrationStatus = await api(fixture.baseUrl, '/api/integrations/sandbox/status', {
      token: admin.token,
      body: {}
    });
    assert.equal(integrationStatus.body.integrations.find((item) => item.domain === 'vat').ready, true);

    const audit = await api(fixture.baseUrl, '/api/audit-logs/list', {
      token: admin.token,
      body: { action: 'declaration:sandbox_execution_succeeded', pageSize: 100 }
    });
    assert.equal(audit.body.items.length, 1);
    assert.equal(audit.body.items[0].requestId, 'p2-sandbox-request-001');
    assert.equal(audit.body.items[0].userAgent, 'P2-Sandbox-Test/1.0');
    assert.match(audit.body.items[0].detail, /externalApiCalled/);
  } finally {
    await fixture.stop();
    await sandbox.stop();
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
  method = 'POST',
  headers: extraHeaders = {}
} = {}) {
  const headers = { ...extraHeaders };
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${baseUrl}${requestPath}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return { response, body: await response.json() };
}

async function startServer(prefix, sandboxBaseUrl) {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), `${prefix}-`));
  const port = 5200 + Math.floor(Math.random() * 300);
  const child = spawn(process.execPath, ['server/index.js'], {
    cwd: path.resolve('.'),
    env: {
      ...process.env,
      PORT: String(port),
      SQLITE_DATABASE_PATH: path.join(tempDir, 'p2.sqlite'),
      CUSTOMER_INITIAL_PASSWORD: passwords.customer,
      SERVICE_INITIAL_PASSWORD: passwords.service,
      ADMIN_INITIAL_PASSWORD: passwords.admin,
      TOKEN_SECRET: 'p2-api-test-secret-not-for-production',
      API_EXECUTION_ENABLED: 'false',
      P2_SANDBOX_API_ENABLED: 'true',
      P2_SANDBOX_PROVIDER: 'fictional-http-sandbox',
      VAT_SANDBOX_API_URL: `${sandboxBaseUrl}/sandbox/vat`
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

async function startSandbox() {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({
      headers: req.headers,
      body: JSON.parse(Buffer.concat(chunks).toString('utf8'))
    });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      success: true,
      status: 'accepted',
      sandboxReference: `p2-http-sandbox-${requests.length}`,
      message: '沙箱接收成功，不产生真实申报'
    }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  return {
    requests,
    baseUrl: `http://127.0.0.1:${address.port}`,
    stop: () => new Promise((resolve) => server.close(resolve))
  };
}

async function waitForServer(port, child) {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (child.exitCode !== null) throw new Error(`server exited with code ${child.exitCode}`);
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (response.ok) return;
    } catch {
      // Retry while the isolated server starts.
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('server did not start in time');
}
