import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { withLoginCaptcha } from '../tests/helpers/login-captcha.js';

const passwords = {
  customer: 'CustomerP1ApiTest!',
  service: 'ServiceP1ApiTest!',
  admin: 'AdminP1ApiTest!'
};

test('P1 HTTP invoice workflow is scoped, reviewed concurrently, and simulated end to end', async () => {
  const fixture = await startServer('p1-http-workflow');
  try {
    const customer = await login(fixture.baseUrl, 'customer');
    const service = await login(fixture.baseUrl, 'service');
    const admin = await login(fixture.baseUrl, 'admin');
    const initialBootstrap = await api(fixture.baseUrl, '/api/bootstrap', {
      token: customer.token,
      method: 'GET'
    });
    const customerConversationId = initialBootstrap.body.sessions[0].id;

    const draft = await api(fixture.baseUrl, '/api/invoice-workflow/drafts', {
      token: customer.token,
      headers: { 'user-agent': 'P1-Customer-Test/1.0', 'x-request-id': 'request-draft-001' },
      body: {
        actorId: 'user_admin',
        organizationId: 'forged-organization',
        roles: ['system_admin'],
        enterpriseId: 'enterprise_demo',
        sessionId: customerConversationId,
        idempotencyKey: 'p1-http-invoice-001',
        title: '虚构购买方企业',
        taxId: '91330000FICTION001',
        buyerName: '虚构购买方企业',
        buyerTaxId: '91330000FICTION001',
        sellerName: '虚构销售方企业',
        sellerTaxId: '91330000FICTION002',
        email: 'fictional@example.invalid',
        items: [{
          itemName: '虚构技术服务',
          quantityMilli: 1000,
          unitPriceCents: 10000,
          amountCents: 10000,
          taxRateBasisPoints: 600
        }]
      }
    });
    assert.equal(draft.response.status, 200);
    assert.equal(draft.body.invoice.organizationId, 'tenant_demo');
    assert.equal(draft.body.invoice.createdBy, 'user_customer_yunfan');
    assert.equal(draft.body.invoice.totalTaxCents, 600);

    const confirmation = await api(fixture.baseUrl, '/api/invoice-workflow/request-confirmation', {
      token: customer.token,
      body: { invoiceId: draft.body.invoice.id, version: draft.body.invoice.version }
    });
    assert.equal(confirmation.body.invoice.status, 'awaiting_customer_confirmation');

    const submitted = await api(fixture.baseUrl, '/api/invoice-workflow/submit', {
      token: customer.token,
      body: {
        invoiceId: draft.body.invoice.id,
        version: confirmation.body.invoice.version,
        reviewedBy: 'user_customer_yunfan'
      }
    });
    assert.equal(submitted.body.invoice.status, 'submitted');
    assert.equal(submitted.body.approval.currentState, 'pending_review');
    assert.equal(submitted.body.approval.submittedBy, 'user_customer_yunfan');

    const supplemented = await api(fixture.baseUrl, '/api/invoice-workflow/supplement', {
      token: service.token,
      body: {
        invoiceId: draft.body.invoice.id,
        version: submitted.body.invoice.version,
        sellerName: '虚构销售方企业'
      }
    });
    assert.equal(supplemented.body.invoice.status, 'under_review');

    const reviewBody = {
      invoiceId: draft.body.invoice.id,
      version: supplemented.body.invoice.version,
      approvalVersion: submitted.body.approval.version,
      decision: 'approve'
    };
    const concurrentReviews = await Promise.all([
      api(fixture.baseUrl, '/api/invoice-workflow/review', {
        token: service.token,
        body: reviewBody
      }),
      api(fixture.baseUrl, '/api/invoice-workflow/review', {
        token: admin.token,
        body: reviewBody
      })
    ]);
    assert.deepEqual(
      concurrentReviews.map((result) => result.response.status).sort(),
      [200, 409]
    );

    const executed = await api(fixture.baseUrl, '/api/invoice-workflow/execute-simulation', {
      token: service.token,
      headers: { 'user-agent': 'P1-Executor-Test/1.0', 'x-request-id': 'request-execute-001' },
      body: {
        invoiceId: draft.body.invoice.id,
        executionIdempotencyKey: 'p1-http-execution-001'
      }
    });
    assert.equal(executed.response.status, 200);
    assert.equal(executed.body.invoice.status, 'completed');
    assert.equal(executed.body.attempt.externalApiCalled, false);
    assert.equal(executed.body.attempt.outputSummary.legalEffect, false);

    const bootstrap = await api(fixture.baseUrl, '/api/bootstrap', {
      token: customer.token,
      method: 'GET'
    });
    const customerInvoice = bootstrap.body.invoices.find((item) => item.id === draft.body.invoice.id);
    assert.equal(customerInvoice.status, 'completed');
    assert.match(customerInvoice.resultSummary, /未生成正式发票/);

    const audit = await api(fixture.baseUrl, '/api/audit-logs/list', {
      token: admin.token,
      body: { action: 'invoice:execution_succeeded', pageSize: 100 }
    });
    assert.equal(audit.response.status, 200);
    assert.equal(audit.body.items.length, 1);
    assert.match(audit.body.items[0].detail, /externalApiCalled/);
    assert.equal(audit.body.items[0].userAgent, 'P1-Executor-Test/1.0');
    assert.ok(audit.body.items[0].ipAddress);
  } finally {
    await fixture.stop();
  }
});

test('P1 HTTP rejects forged scope, stale writes, duplicate execution and customer review', async () => {
  const fixture = await startServer('p1-http-security');
  try {
    const customer = await login(fixture.baseUrl, 'customer');
    const service = await login(fixture.baseUrl, 'service');
    const forged = await api(fixture.baseUrl, '/api/invoice-workflow/drafts', {
      token: customer.token,
      body: {
        enterpriseId: 'enterprise-forged',
        idempotencyKey: 'p1-forged-enterprise'
      }
    });
    assert.equal(forged.response.status, 404);
    assert.equal(forged.body.error, 'INVOICE_NOT_FOUND');

    const draft = await createSubmittedInvoice(fixture.baseUrl, customer.token, 'p1-security-invoice');
    const customerReview = await api(fixture.baseUrl, '/api/invoice-workflow/review', {
      token: customer.token,
      body: {
        invoiceId: draft.invoice.id,
        version: draft.invoice.version,
        approvalVersion: draft.approval.version,
        decision: 'approve',
        roles: ['reviewer']
      }
    });
    assert.equal(customerReview.response.status, 403);
    assert.equal(customerReview.body.error, 'PERMISSION_DENIED');

    const supplemented = await api(fixture.baseUrl, '/api/invoice-workflow/supplement', {
      token: service.token,
      body: { invoiceId: draft.invoice.id, version: draft.invoice.version }
    });
    const stale = await api(fixture.baseUrl, '/api/invoice-workflow/supplement', {
      token: service.token,
      body: { invoiceId: draft.invoice.id, version: draft.invoice.version }
    });
    assert.equal(stale.response.status, 409);
    assert.equal(stale.body.error, 'INVOICE_SUPPLEMENT_NOT_ALLOWED');

    const reviewed = await api(fixture.baseUrl, '/api/invoice-workflow/review', {
      token: service.token,
      body: {
        invoiceId: draft.invoice.id,
        version: supplemented.body.invoice.version,
        approvalVersion: draft.approval.version,
        decision: 'approve'
      }
    });
    const first = await api(fixture.baseUrl, '/api/invoice-workflow/execute-simulation', {
      token: service.token,
      body: {
        invoiceId: reviewed.body.invoice.id,
        executionIdempotencyKey: 'p1-duplicate-execution'
      }
    });
    assert.equal(first.body.invoice.status, 'completed');
    const duplicate = await api(fixture.baseUrl, '/api/invoice-workflow/execute-simulation', {
      token: service.token,
      body: {
        invoiceId: reviewed.body.invoice.id,
        executionIdempotencyKey: 'p1-duplicate-execution'
      }
    });
    assert.equal(duplicate.response.status, 409);
    assert.equal(duplicate.body.error, 'INVOICE_NOT_APPROVED');
  } finally {
    await fixture.stop();
  }
});

test('P1 HTTP serializes simultaneous submissions and audits failed login metadata', async () => {
  const fixture = await startServer('p1-http-concurrency');
  try {
    const firstCustomer = await login(fixture.baseUrl, 'customer');
    const secondCustomer = await login(fixture.baseUrl, 'customer');
    const admin = await login(fixture.baseUrl, 'admin');
    const bootstrap = await api(fixture.baseUrl, '/api/bootstrap', {
      token: firstCustomer.token,
      method: 'GET'
    });
    const draft = await api(fixture.baseUrl, '/api/invoice-workflow/drafts', {
      token: firstCustomer.token,
      body: {
        enterpriseId: 'enterprise_demo',
        sessionId: bootstrap.body.sessions[0].id,
        idempotencyKey: 'p1-concurrent-submit',
        title: '虚构并发购买方',
        taxId: '91330000FICTION101',
        buyerName: '虚构并发购买方',
        buyerTaxId: '91330000FICTION101',
        sellerName: '虚构并发销售方',
        sellerTaxId: '91330000FICTION102',
        email: 'concurrent@example.invalid',
        items: [{
          itemName: '虚构并发服务',
          quantityMilli: 1000,
          unitPriceCents: 20000,
          amountCents: 20000,
          taxRateBasisPoints: 600
        }]
      }
    });
    const confirmation = await api(fixture.baseUrl, '/api/invoice-workflow/request-confirmation', {
      token: firstCustomer.token,
      body: { invoiceId: draft.body.invoice.id, version: draft.body.invoice.version }
    });
    const submissionBody = {
      invoiceId: draft.body.invoice.id,
      version: confirmation.body.invoice.version
    };
    const submissions = await Promise.all([
      api(fixture.baseUrl, '/api/invoice-workflow/submit', {
        token: firstCustomer.token,
        body: submissionBody
      }),
      api(fixture.baseUrl, '/api/invoice-workflow/submit', {
        token: secondCustomer.token,
        body: submissionBody
      })
    ]);
    assert.deepEqual(
      submissions.map((result) => result.response.status).sort(),
      [200, 409]
    );

    const failedLogin = await api(fixture.baseUrl, '/api/auth/login', {
      headers: {
        'user-agent': 'P1-Failed-Login-Test/1.0',
        'x-request-id': 'request-login-failure-001'
      },
      body: await withLoginCaptcha(fixture.baseUrl, { username: 'customer', password: 'incorrect-fictional-password' })
    });
    assert.equal(failedLogin.response.status, 401);

    const audit = await api(fixture.baseUrl, '/api/audit-logs/list', {
      token: admin.token,
      body: { action: 'auth:login_failed', pageSize: 100 }
    });
    const loginAudit = audit.body.items.find((item) => item.requestId === 'request-login-failure-001');
    assert.ok(loginAudit);
    assert.equal(loginAudit.userAgent, 'P1-Failed-Login-Test/1.0');
    assert.ok(loginAudit.ipAddress);
    assert.doesNotMatch(loginAudit.detail, /incorrect-fictional-password/);
  } finally {
    await fixture.stop();
  }
});

async function createSubmittedInvoice(baseUrl, token, idempotencyKey) {
  const draft = await api(baseUrl, '/api/invoice-workflow/drafts', {
    token,
    body: {
      enterpriseId: 'enterprise_demo',
      idempotencyKey,
      title: '虚构购买方企业',
      taxId: '91330000FICTION001',
      buyerName: '虚构购买方企业',
      buyerTaxId: '91330000FICTION001',
      sellerName: '虚构销售方企业',
      sellerTaxId: '91330000FICTION002',
      email: 'fictional@example.invalid',
      items: [{
        itemName: '虚构服务',
        quantityMilli: 1000,
        unitPriceCents: 10000,
        amountCents: 10000,
        taxRateBasisPoints: 600
      }]
    }
  });
  const confirmation = await api(baseUrl, '/api/invoice-workflow/request-confirmation', {
    token,
    body: { invoiceId: draft.body.invoice.id, version: draft.body.invoice.version }
  });
  const submitted = await api(baseUrl, '/api/invoice-workflow/submit', {
    token,
    body: { invoiceId: draft.body.invoice.id, version: confirmation.body.invoice.version }
  });
  return submitted.body;
}

async function login(baseUrl, username) {
  const result = await api(baseUrl, '/api/auth/login', {
    body: await withLoginCaptcha(baseUrl, { username, password: passwords[username] })
  });
  assert.equal(result.response.status, 200);
  assert.equal(result.body.ok, true);
  return {
    ...result.body.user,
    sessionId: result.body.user.id === 'user_customer_yunfan' ? undefined : undefined
  };
}

async function api(baseUrl, requestPath, {
  token,
  method = 'POST',
  body,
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

async function startServer(prefix) {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), `${prefix}-`));
  const port = await getAvailablePort();
  const stderr = [];
  const child = spawn(process.execPath, ['server/index.js'], {
    cwd: path.resolve('.'),
    env: {
      ...process.env,
      PORT: String(port),
      SQLITE_DATABASE_PATH: path.join(tempDir, 'p1.sqlite'),
      CUSTOMER_INITIAL_PASSWORD: passwords.customer,
      SERVICE_INITIAL_PASSWORD: passwords.service,
      ADMIN_INITIAL_PASSWORD: passwords.admin,
      TOKEN_SECRET: 'p1-api-test-secret-not-for-production',
      API_EXECUTION_ENABLED: 'false'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  child.stderr.on('data', (chunk) => {
    stderr.push(chunk.toString());
  });
  await waitForServer(port, child, stderr);
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    async stop() {
      child.kill('SIGTERM');
      await new Promise((resolve) => child.once('exit', resolve));
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  };
}

async function waitForServer(port, child, stderr) {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (child.exitCode !== null) {
      throw new Error(`server exited before startup with code ${child.exitCode}: ${stderr.join('').slice(-1000)}`);
    }
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (response.ok) return;
    } catch {
      // Retry while the isolated process starts.
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`server did not start in time: ${stderr.join('').slice(-1000)}`);
}

async function getAvailablePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => resolve(address.port));
    });
  });
}
