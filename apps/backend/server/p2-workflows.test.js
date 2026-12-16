import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInitialStore } from './logic.js';
import { buildTrustedAccessContext } from './security/access-context.js';
import {
  createDeclarationDraft,
  executeDeclarationSandbox,
  reviewDeclaration,
  submitDeclaration
} from './declarations/workflow.js';
import { executeCalculation } from './calculations/workflow.js';
import { deleteMemory, listMemory, updateMemory } from './memory/workflow.js';
import {
  createInvoiceWorkflowDraft,
  executeInvoiceSandbox,
  requestCustomerConfirmation,
  reviewInvoice,
  submitConfirmedInvoice,
  supplementInvoice
} from './invoices/workflow.js';
import { createStoreStorage } from './storage.js';

test('missing vendor configuration safely falls back to local mock without an external call', async () => {
  const fixture = createFixture();
  const approved = approveDeclaration(fixture, 'vat', 'disabled-sandbox-declaration');
  await withSandboxEnv({}, async () => {
    const result = await executeDeclarationSandbox(fixture.store, fixture.serviceContext, {
      declarationId: approved.declaration.id,
      executionIdempotencyKey: 'disabled-sandbox-execution'
    });
    assert.equal(result.ok, true);
    assert.equal(result.attempt.externalApiCalled, false);
    assert.equal(result.attempt.mode, 'local_mock');
    assert.equal(result.declaration.status, 'completed');
    assert.equal(result.resultLayer.displayStatus, 'sandbox_validated');
    assert.equal(result.resultLayer.isFormalResult, false);
  });
});

test('approved declaration calls a local sandbox and records externalApiCalled true', async () => {
  const fixture = createFixture();
  const approved = approveDeclaration(fixture, 'social_security', 'local-sandbox-declaration');
  const sandbox = await startSandbox();
  try {
    await withSandboxEnv({
      P2_SANDBOX_API_ENABLED: 'true',
      SOCIAL_SECURITY_SANDBOX_API_URL: `${sandbox.baseUrl}/sandbox/social-security`,
      P2_SANDBOX_PROVIDER: 'fictional-local-sandbox'
    }, async () => {
      const result = await executeDeclarationSandbox(fixture.store, fixture.serviceContext, {
        declarationId: approved.declaration.id,
        executionIdempotencyKey: 'local-sandbox-execution'
      });
      assert.equal(result.ok, true);
      assert.equal(result.attempt.externalApiCalled, true);
      assert.equal(result.attempt.provider, 'fictional-local-sandbox');
      assert.equal(result.declaration.status, 'completed');
      assert.equal(result.declaration.resultSummary.legalEffect, false);
      assert.equal(result.resultLayer.sourceType, 'sandbox_validation');
      assert.equal(result.resultLayer.legalEffect, false);
      assert.equal(sandbox.requests.length, 1);
      assert.equal(sandbox.requests[0].environment, 'sandbox');
    });
  } finally {
    await sandbox.stop();
  }
});

test('declaration self-review, forged scope and duplicate execution are rejected', async () => {
  const fixture = createFixture();
  const submitted = submitDeclarationFixture(fixture, 'corporate_income_tax', 'security-declaration');
  assert.throws(() => reviewDeclaration(fixture.store, fixture.customerContext, {
    declarationId: submitted.declaration.id,
    approvalVersion: submitted.approval.version,
    decision: 'approve'
  }), /PERMISSION_DENIED|SELF_REVIEW_FORBIDDEN/);
  assert.throws(() => createDeclarationDraft(fixture.store, fixture.customerContext, {
    enterpriseId: 'enterprise_other',
    declarationType: 'vat',
    period: '2026-06',
    idempotencyKey: 'forged-declaration'
  }), /DECLARATION_NOT_FOUND/);
});

test('calculation attempts record versioned success and rollback without partial output', () => {
  const fixture = createFixture();
  const success = executeCalculation(fixture.store, fixture.customerContext, {
    enterpriseId: 'enterprise_demo',
    query: '杭州小规模纳税人月销售额80000元，增值税优惠怎么算'
  });
  assert.equal(success.ok, true);
  assert.equal(success.attempt.status, 'succeeded');
  assert.match(success.attempt.ruleVersion, /^p2-/);
  assert.deepEqual(success.attempt.calculatorSet, ['vat']);
  assert.equal(success.attempt.externalApiCalled, false);

  const failed = executeCalculation(fixture.store, fixture.customerContext, {
    enterpriseId: 'enterprise_demo',
    query: '企业所得税计算',
    simulateFailure: true
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.attempt.status, 'rolled_back');
  assert.equal(failed.attempt.outputSummary, null);
});

test('memory updates and deletes append scoped events and reject another enterprise', () => {
  const fixture = createFixture();
  const updated = updateMemory(fixture.store, fixture.customerContext, {
    userId: fixture.customer.id,
    key: 'city',
    value: '杭州',
    sessionId: fixture.store.sessions[0].id
  });
  assert.equal(updated.memory.profile.city, '杭州');
  assert.equal(fixture.store.memoryEvents[0].action, 'created');
  assert.equal(listMemory(fixture.store, fixture.customerContext, {
    userId: fixture.customer.id
  }).memory.profile.city, '杭州');
  const deleted = deleteMemory(fixture.store, fixture.customerContext, {
    userId: fixture.customer.id,
    key: 'city'
  });
  assert.equal(deleted.deleted, true);
  assert.equal(fixture.store.memoryEvents[0].action, 'deleted');

  const other = addOtherEnterpriseUser(fixture);
  assert.throws(() => listMemory(fixture.store, fixture.customerContext, {
    userId: other.id
  }), /MEMORY_NOT_FOUND/);
});

test('organization memory governance is scoped, masked, versioned and requires explicit deletion confirmation', () => {
  const fixture = createFixture();
  const updated = updateMemory(fixture.store, fixture.adminContext, {
    userId: fixture.customer.id,
    key: 'industry',
    value: '联系人13800138000@example.com',
    version: 1
  });
  assert.equal(updated.memory.version, 2);

  const governed = listMemory(fixture.store, fixture.adminContext, {
    scope: 'organization',
    page: 1,
    pageSize: 20
  });
  assert.equal(governed.total >= 1, true);
  const customer = governed.items.find((item) => item.userId === fixture.customer.id);
  assert.match(customer.memory.profile.industry, /已脱敏邮箱/);
  assert.equal(customer.memory.profile.industry.includes('13800138000'), false);
  assert.equal(fixture.store.memoryEvents[0].afterValue, '[redacted]');
  const memoryAudit = fixture.store.auditLogs.find((item) => item.action === 'memory:created');
  assert.equal(Boolean(memoryAudit), true);
  assert.equal('afterValue' in (memoryAudit.details || {}), false);

  assert.throws(() => deleteMemory(fixture.store, fixture.adminContext, {
    userId: fixture.customer.id,
    key: 'industry',
    version: 2
  }), /MEMORY_DELETE_CONFIRMATION_REQUIRED/);
  assert.throws(() => updateMemory(fixture.store, fixture.adminContext, {
    userId: fixture.customer.id,
    key: 'city',
    value: '杭州',
    version: 1
  }), /MEMORY_VERSION_CONFLICT/);
  assert.equal(deleteMemory(fixture.store, fixture.adminContext, {
    userId: fixture.customer.id,
    key: 'industry',
    version: 2,
    confirmationText: '确认删除记忆'
  }).deleted, true);
});

test('approved invoice can execute only against sandbox and preserves no-legal-effect result', async () => {
  const fixture = createFixture();
  const invoice = approveInvoice(fixture);
  const sandbox = await startSandbox();
  try {
    await withSandboxEnv({
      P2_SANDBOX_API_ENABLED: 'true',
      INVOICE_SANDBOX_API_URL: `${sandbox.baseUrl}/sandbox/invoice`,
      P2_SANDBOX_PROVIDER: 'fictional-invoice-sandbox'
    }, async () => {
      const result = await executeInvoiceSandbox(fixture.store, fixture.serviceContext, {
        invoiceId: invoice.id,
        executionIdempotencyKey: 'invoice-sandbox-execution'
      });
      assert.equal(result.ok, true);
      assert.equal(result.attempt.externalApiCalled, true);
      assert.match(result.invoice.resultSummary, /未生成正式发票/);
      assert.equal(result.approval.currentState, 'succeeded');
      assert.equal(result.resultLayer.displayStatus, 'sandbox_validated');
      assert.equal(result.resultLayer.isFormalResult, false);
    });
  } finally {
    await sandbox.stop();
  }
});

test('P2 structured workflows persist and reload without aggregate fallback', async () => {
  const fixture = createFixture();
  approveDeclaration(fixture, 'housing_fund', 'persistence-declaration');
  updateMemory(fixture.store, fixture.customerContext, {
    userId: fixture.customer.id,
    key: 'industry',
    value: '虚构技术服务'
  });
  executeCalculation(fixture.store, fixture.customerContext, {
    enterpriseId: 'enterprise_demo',
    query: '合同金额12000元，服务期12个月，已服务3个月，剩余服务费多少'
  });
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'p2-storage-'));
  try {
    const storage = createStoreStorage({
      dataDir: tempDir,
      databaseFile: path.join(tempDir, 'p2.sqlite')
    });
    await storage.write(fixture.store);
    const loaded = await storage.read();
    assert.equal(loaded.declarations.length, 1);
    assert.equal(loaded.calculationAttempts.length, 1);
    assert.equal(loaded.memoryEvents.length, 1);
    assert.equal(loaded.userMemories[fixture.customer.id].profile.industry, '虚构技术服务');
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

function createFixture() {
  const store = createInitialStore();
  const customer = store.users.find((user) => user.role === 'customer');
  const service = store.users.find((user) => user.role === 'service');
  const admin = store.users.find((user) => user.role === 'admin');
  delete customer.permissions;
  delete service.permissions;
  delete admin.permissions;
  return {
    store,
    customer,
    service,
    admin,
    customerContext: buildTrustedAccessContext(store, customer),
    serviceContext: buildTrustedAccessContext(store, service),
    adminContext: buildTrustedAccessContext(store, admin)
  };
}

function submitDeclarationFixture(fixture, declarationType, idempotencyKey) {
  const created = createDeclarationDraft(fixture.store, fixture.customerContext, {
    enterpriseId: 'enterprise_demo',
    declarationType,
    period: '2026-06',
    idempotencyKey,
    inputSummary: { amountCents: 100000, employeeCount: 3 }
  });
  return submitDeclaration(fixture.store, fixture.customerContext, {
    declarationId: created.declaration.id,
    version: created.declaration.version
  });
}

function approveDeclaration(fixture, declarationType, idempotencyKey) {
  const submitted = submitDeclarationFixture(fixture, declarationType, idempotencyKey);
  return reviewDeclaration(fixture.store, fixture.serviceContext, {
    declarationId: submitted.declaration.id,
    approvalVersion: submitted.approval.version,
    decision: 'approve'
  });
}

function approveInvoice(fixture) {
  const draft = createInvoiceWorkflowDraft(fixture.store, fixture.customerContext, {
    enterpriseId: 'enterprise_demo',
    sessionId: fixture.store.sessions[0].id,
    idempotencyKey: 'p2-invoice-sandbox',
    title: '虚构购买方企业',
    taxId: '91330000FICTION301',
    buyerName: '虚构购买方企业',
    buyerTaxId: '91330000FICTION301',
    sellerName: '虚构销售方企业',
    sellerTaxId: '91330000FICTION302',
    email: 'p2@example.invalid',
    items: [{
      itemName: '虚构沙箱服务',
      quantityMilli: 1000,
      unitPriceCents: 10000,
      amountCents: 10000,
      taxRateBasisPoints: 600
    }]
  }).invoice;
  requestCustomerConfirmation(fixture.store, fixture.customerContext, {
    invoiceId: draft.id,
    version: draft.version
  });
  const submitted = submitConfirmedInvoice(fixture.store, fixture.customerContext, {
    invoiceId: draft.id,
    version: draft.version
  });
  supplementInvoice(fixture.store, fixture.serviceContext, {
    invoiceId: draft.id,
    version: submitted.invoice.version
  });
  reviewInvoice(fixture.store, fixture.serviceContext, {
    invoiceId: draft.id,
    version: submitted.invoice.version,
    approvalVersion: submitted.approval.version,
    decision: 'approve'
  });
  return draft;
}

function addOtherEnterpriseUser(fixture) {
  fixture.store.enterprises.push({
    id: 'enterprise_other',
    organizationId: 'tenant_demo',
    name: '虚构其他企业',
    taxpayerIdentifier: '91330000FICTION999',
    status: 'active',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  });
  const user = {
    ...fixture.customer,
    id: 'user_other_enterprise',
    username: 'other-enterprise',
    enterpriseId: 'enterprise_other'
  };
  fixture.store.users.push(user);
  fixture.store.userEnterpriseAccess.push({
    id: 'access_other_enterprise',
    organizationId: 'tenant_demo',
    userId: user.id,
    enterpriseId: 'enterprise_other',
    accessLevel: 'write',
    createdBy: fixture.admin.id,
    createdAt: new Date().toISOString()
  });
  return user;
}

async function startSandbox() {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      success: true,
      status: 'accepted',
      sandboxReference: `sandbox-${requests.length}`,
      message: '虚构沙箱已接收，不产生真实业务效果'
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

async function withSandboxEnv(values, task) {
  const keys = [
    'P2_SANDBOX_API_ENABLED',
    'P2_SANDBOX_PROVIDER',
    'P2_SANDBOX_API_KEY',
    'INVOICE_SANDBOX_API_URL',
    'VAT_SANDBOX_API_URL',
    'SOCIAL_SECURITY_SANDBOX_API_URL',
    'HOUSING_FUND_SANDBOX_API_URL',
    'CORPORATE_INCOME_TAX_SANDBOX_API_URL',
    'PERSONAL_INCOME_TAX_SANDBOX_API_URL'
  ];
  const before = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  keys.forEach((key) => delete process.env[key]);
  Object.assign(process.env, values);
  try {
    return await task();
  } finally {
    keys.forEach((key) => {
      if (before[key] === undefined) delete process.env[key];
      else process.env[key] = before[key];
    });
  }
}
