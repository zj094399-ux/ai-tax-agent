import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import net from 'node:net';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { withLoginCaptcha } from '../../tests/helpers/login-captcha.js';
import { confirmOnboardingFixture } from '../../tests/helpers/confirmed-onboarding-fixture.js';

const passwords = {
  customer: 'CustomerE2EContractTest!',
  service: 'ServiceE2EContractTest!',
  admin: 'AdminE2EContractTest!'
};

test('e2e contract: client request closes through AI task, review, receipt, customer confirmation and audit', async () => {
  const fixture = await startServer();
  try {
    const customer = await login(fixture.baseUrl, 'customer');
    const service = await login(fixture.baseUrl, 'service');
    const admin = await login(fixture.baseUrl, 'admin');

    const initial = await bootstrap(fixture.baseUrl, customer.token);
    const sessionId = initial.sessions[0].id;
    await chat(fixture.baseUrl, customer.token, sessionId, '杭州云帆科技有限公司');
    await chat(fixture.baseUrl, customer.token, sessionId, '小规模，主要业务是服务，目前已有代账公司');
    assert.deepEqual(
      confirmOnboardingFixture(fixture.databasePath, customer.enterpriseId, sessionId),
      { enterpriseChanges: 1, sessionChanges: 1 }
    );

    const agent = await request(fixture.baseUrl, '/agent/run', {
      token: customer.token,
      body: { sessionId, message: '我要开票，金额1280元' }
    });
    assert.equal(agent.body.ok, true);
    const serviceStore = await bootstrap(fixture.baseUrl, service.token);
    const agentTask = serviceStore.taxTasks.find((task) => task.id === agent.body.taskId);
    assert.equal(agentTask.type, 'invoice');
    assert.equal(agentTask.status, 'created');
    assert.equal(agentTask.organizationId, customer.organizationId);
    assert.equal(agentTask.enterpriseId, customer.enterpriseId);
    assert.equal(agent.body.businessCase.status, 'created');

    const blockedStart = await requestRaw(fixture.baseUrl, '/api/manual-executions/start', {
      token: service.token,
      body: {
        taskId: agent.body.taskId,
        version: agentTask.version,
        idempotencyKey: 'e2e-start-before-review'
      }
    });
    assert.equal(blockedStart.response.status, 409);
    assert.equal(blockedStart.body.error, 'T80_STANDARD_WORKFLOW_TRANSITION_REQUIRED');

    let taskVersion = agentTask.version;
    const transition = async (token, action, actorRole, extra = {}) => {
      const result = await request(
        fixture.baseUrl,
        '/api/t80/workflow-executions/transition',
        {
          token,
          body: {
            taskId: agent.body.taskId,
            expectedVersion: taskVersion,
            action,
            actorRole,
            reason: `${action} e2e contract`,
            ...extra
          }
        }
      );
      taskVersion = result.body.task.version;
      return result.body;
    };
    await transition(service.token, 'assign', 'invoice_operator');
    await transition(service.token, 'start', 'invoice_operator');
    await transition(service.token, 'submit_review', 'invoice_operator');
    await transition(admin.token, 'approve_review', 'reviewer');
    await transition(admin.token, 'authorize_external', 'reviewer', {
      authorizationId: 'authorization_e2e_invoice_001'
    });

    const attachment = await request(fixture.baseUrl, '/api/chat/attachments', {
      token: service.token,
      body: {
        purpose: 'execution_receipt',
        taskId: agent.body.taskId,
        idempotencyKey: 'e2e-t80-receipt-attachment',
        name: 'e2e-invoice-receipt.pdf',
        mimeType: 'application/pdf',
        contentBase64: Buffer.from('%PDF-1.4 fictional e2e receipt').toString('base64')
      }
    });
    assert.ok(attachment.body.attachment.id);

    const receipt = await request(fixture.baseUrl, '/api/manual-executions/receipt', {
      token: service.token,
      body: {
        taskId: agent.body.taskId,
        version: taskVersion,
        idempotencyKey: 'e2e-manual-receipt',
        externalSystem: '电子税务局',
        externalTaskId: 'e2e-external-invoice-001',
        businessResult: 'succeeded',
        legalEffect: true,
        receiptSummary: {
          invoice_number: 'INV-E2E-20260702-001',
          invoice_date: '2026-07-02',
          buyer_name: '虚构示例企业',
          amount_cents: 128000,
          tax_cents: 7245
        },
        receiptFileRefs: [attachment.body.attachment.id]
      }
    });
    assert.equal(receipt.body.status, 'processing');
    assert.equal(receipt.body.evidence.reviewStatus, 'uploaded');
    assert.equal(receipt.body.businessCase.status, 'receipt_reviewing');
    taskVersion = receipt.body.rawTask.version;

    const singlePersonReviewWithoutInspection = await requestRaw(fixture.baseUrl, '/api/manual-executions/review', {
      token: service.token,
      body: {
        taskId: agent.body.taskId,
        evidenceId: receipt.body.evidence.id,
        version: taskVersion,
        decision: 'approve',
        idempotencyKey: 'e2e-single-person-review-without-inspection'
      }
    });
    assert.equal(singlePersonReviewWithoutInspection.response.status, 409);
    assert.equal(
      singlePersonReviewWithoutInspection.body.error,
      'T80_RECEIPT_ATTACHMENT_INSPECTION_REQUIRED'
    );

    const reviewWithoutInspection = await requestRaw(
      fixture.baseUrl,
      '/api/manual-executions/review',
      {
        token: admin.token,
        body: {
          taskId: agent.body.taskId,
          evidenceId: receipt.body.evidence.id,
          version: taskVersion,
          decision: 'approve',
          idempotencyKey: 'e2e-admin-review-without-inspection'
        }
      }
    );
    assert.equal(reviewWithoutInspection.response.status, 409);
    assert.equal(
      reviewWithoutInspection.body.error,
      'T80_RECEIPT_ATTACHMENT_INSPECTION_REQUIRED'
    );

    const downloadAuthorization = await request(
      fixture.baseUrl,
      `/api/chat/attachments/${attachment.body.attachment.id}/download-authorization`,
      { token: service.token, body: {} }
    );
    const downloaded = await fetch(
      `${fixture.baseUrl}${downloadAuthorization.body.downloadUrl}`,
      {
        headers: {
          authorization: `Bearer ${service.token}`,
          'x-attachment-download-grant': downloadAuthorization.body.downloadGrant
        }
      }
    );
    assert.equal(downloaded.status, 200);
    assert.match(await downloaded.text(), /^%PDF-1\.4 fictional e2e receipt/);

    const reviewed = await request(fixture.baseUrl, '/api/manual-executions/review', {
      token: service.token,
      body: {
        taskId: agent.body.taskId,
        evidenceId: receipt.body.evidence.id,
        version: taskVersion,
        decision: 'approve',
        idempotencyKey: 'e2e-single-person-review'
      }
    });
    assert.equal(reviewed.body.status, 'completed');
    assert.equal(reviewed.body.evidence.reviewStatus, 'approved');
    assert.equal(reviewed.body.businessCase.status, 'customer_confirming');
    assert.equal(reviewed.body.businessCase.customerConfirmationStatus, 'pending');

    const customerStore = await bootstrap(fixture.baseUrl, customer.token);
    const businessObject = customerStore.businessObjects.find((item) => item.sourceTaskId === agent.body.taskId);
    const businessCase = customerStore.businessCases.find((item) => item.sourceTaskId === agent.body.taskId);
    assert.ok(businessObject);
    assert.ok(businessCase);
    assert.equal(businessObject.status, 'customer_confirming');
    assert.equal(businessCase.status, 'customer_confirming');
    assert.equal(customerStore.executionEvidenceRecords.some((item) => item.id === receipt.body.evidence.id), true);

    const confirmed = await request(
      fixture.baseUrl,
      `/api/business-cases/${businessObject.id}/customer-confirm`,
      { token: customer.token, body: { comment: '企业确认无误' } }
    );
    assert.equal(confirmed.body.status, 'customer_confirmed');
    assert.equal(confirmed.body.businessObject.payload.customerConfirmationStatus, 'confirmed');
    assert.equal(confirmed.body.businessCase.status, 'customer_confirmed');

    const auditActions = [
      'manual_execution:t80_receipt_recorded',
      'manual_execution:t80_receipt_approved',
      'attachment:content_downloaded',
      'business_case:customer_confirmed',
      'business_case_core:customer_confirmed'
    ];
    for (const action of auditActions) {
      const audit = await auditAction(fixture.baseUrl, admin.token, action);
      assert.equal(audit.organizationId, admin.organizationId);
      assert.equal(Boolean(audit.resourceId), true);
    }
  } finally {
    await fixture.stop();
  }
});

async function chat(baseUrl, token, sessionId, message) {
  const result = await request(baseUrl, '/api/chat/messages', {
    token,
    body: { sessionId, message }
  });
  return result.body;
}

async function bootstrap(baseUrl, token) {
  const result = await request(baseUrl, '/api/bootstrap', { token, method: 'GET' });
  return result.body;
}

async function auditAction(baseUrl, token, action) {
  const result = await request(baseUrl, '/api/audit-logs/list', {
    token,
    body: { action, page: 1, pageSize: 10 }
  });
  assert.equal(result.body.ok, true);
  assert.equal(result.body.items.length >= 1, true, `missing audit action: ${action}`);
  return result.body.items[0];
}

async function login(baseUrl, username) {
  const result = await request(baseUrl, '/api/auth/login', {
    body: await withLoginCaptcha(baseUrl, { username, password: passwords[username] })
  });
  assert.equal(result.response.status, 200);
  assert.equal(Boolean(result.body.user.token), true);
  return result.body.user;
}

async function request(baseUrl, requestPath, { token, body, method = 'POST' } = {}) {
  const result = await requestRaw(baseUrl, requestPath, { token, body, method });
  if (!result.response.ok) {
    throw new Error(`${requestPath}: ${result.response.status} ${JSON.stringify(result.body)}`);
  }
  return result;
}

async function requestRaw(baseUrl, requestPath, { token, body, method = 'POST' } = {}) {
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
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'e2e-contract-'));
  const databasePath = path.join(tempDir, 'e2e-contract.sqlite');
  const port = await reserveFreePort();
  const child = spawn(process.execPath, ['server/index.js'], {
    cwd: path.resolve('.'),
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      SQLITE_DATABASE_PATH: databasePath,
      UPLOAD_ROOT: path.join(tempDir, 'uploads'),
      CUSTOMER_INITIAL_PASSWORD: passwords.customer,
      SERVICE_INITIAL_PASSWORD: passwords.service,
      ADMIN_INITIAL_PASSWORD: passwords.admin,
      TOKEN_SECRET: 'e2e-contract-test-secret-not-for-production',
      LOCAL_ATTACHMENT_DOWNLOAD_SIGNING_KEY: 'e2e-contract-download-signing-key-1234567890',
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
      if ((await fetch(`http://127.0.0.1:${port}/health/live`)).ok) return;
    } catch {
      // Wait for isolated startup.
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
