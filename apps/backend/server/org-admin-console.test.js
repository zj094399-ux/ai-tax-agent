import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInitialStore } from './logic.js';
import { buildTrustedAccessContext } from './security/access-context.js';
import { updateFixedAgent } from './agents/fixed-agent-registry.js';
import { bindPlanToTenant, upsertPlan } from './platform/admin.js';
import { withLoginCaptcha } from '../tests/helpers/login-captcha.js';

const passwords = {
  admin: 'OrgAdminConsoleTest!',
  service: 'OrgServiceConsoleTest!'
};
const backendDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('机构客户批量导入按可信 organizationId 预检、确认并原子落库', async () => {
  const fixture = await startServer();
  try {
    const admin = await login(fixture.baseUrl, 'admin', passwords.admin);
    const service = await login(fixture.baseUrl, 'service', passwords.service);
    const rows = [{
      company: '批量导入验收企业',
      contactName: '验收联系人',
      username: 'customer_import_acceptance'
    }];

    const denied = await api(fixture.baseUrl, '/api/org/imports/preflight', {
      token: service.token,
      body: {
        organizationId: 'forged_org',
        importType: 'customers',
        responsibleUserId: service.id,
        rows
      }
    });
    assert.equal(denied.response.status, 403);
    assert.equal(denied.body.error, 'PERMISSION_DENIED');

    const preflight = await api(fixture.baseUrl, '/api/org/imports/preflight', {
      token: admin.token,
      body: {
        organizationId: 'forged_org',
        importType: 'customers',
        responsibleUserId: service.id,
        rows
      }
    });
    assert.equal(preflight.response.status, 200);
    assert.equal(preflight.body.ok, true);
    assert.equal(preflight.body.preview[0].company, rows[0].company);

    const created = await api(fixture.baseUrl, '/api/org/imports/commit', {
      token: admin.token,
      body: {
        organizationId: 'forged_org',
        importType: 'customers',
        responsibleUserId: service.id,
        rows,
        fileName: '../../客户基础信息.csv',
        confirmationText: '确认导入',
        idempotencyKey: 'org-import-acceptance-001',
        preflightHash: preflight.body.preflightHash
      }
    });
    assert.equal(created.response.status, 200);
    assert.equal(created.body.job.organizationId, 'tenant_demo');
    assert.equal(created.body.job.status, 'completed');
    assert.equal(created.body.job.importType, 'customers');
    assert.equal(created.body.job.source, '客户基础信息.csv');
    assert.equal(created.body.accounts.length, 1);

    const listed = await api(fixture.baseUrl, '/api/org/imports/list', {
      token: admin.token,
      body: { organizationId: 'forged_org' }
    });
    assert.equal(listed.response.status, 200);
    assert.equal(listed.body.jobs.length, 1);
    assert.equal(listed.body.jobs[0].organizationId, 'tenant_demo');
  } finally {
    await fixture.stop();
  }
});

test('机构管理员 bootstrap 不暴露平台超级管理员账号', async () => {
  const fixture = await startServer();
  try {
    const admin = await login(fixture.baseUrl, 'admin', passwords.admin);
    const bootstrap = await api(fixture.baseUrl, '/api/bootstrap', {
      token: admin.token,
      method: 'GET'
    });
    assert.equal(bootstrap.response.status, 200);
    assert.equal(
      bootstrap.body.users.some((user) => user.roles?.includes('system_admin')),
      false
    );
  } finally {
    await fixture.stop();
  }
});

test('机构智能体启用受平台套餐允许范围约束', () => {
  const store = createInitialStore();
  const platformActor = store.users.find((user) => user.id === 'user_admin');
  platformActor.roles = ['system_admin'];
  const platformContext = buildTrustedAccessContext(store, platformActor);
  upsertPlan(store, platformContext, {
    id: 'plan_org_limited',
    name: '机构基础版',
    enabledAgentIds: ['customer-agent', 'invoice-agent'],
    monthlyPriceCents: 99000
  });
  bindPlanToTenant(store, platformContext, {
    organizationId: 'tenant_demo',
    planId: 'plan_org_limited'
  });

  const adminActor = store.users.find((user) => user.id === 'user_admin');
  adminActor.roles = ['organization_admin'];
  const adminContext = buildTrustedAccessContext(store, adminActor);
  const allowed = updateFixedAgent(store, adminContext, {
    agentId: 'invoice-agent',
    enabled: true,
    permission: 'manual_review'
  });
  assert.equal(allowed.agent.enabled, true);
  assert.throws(() => updateFixedAgent(store, adminContext, {
    agentId: 'risk-agent',
    enabled: true,
    permission: 'manual_review'
  }), /AGENT_PLAN_NOT_ALLOWED/);
});

test('机构经营接口使用可信会话并持久化具体负责人和服务事实', async () => {
  const fixture = await startServer();
  try {
    const admin = await login(fixture.baseUrl, 'admin', passwords.admin);
    const service = await login(fixture.baseUrl, 'service', passwords.service);
    const denied = await api(fixture.baseUrl, '/api/org/operations/overview', {
      token: service.token,
      body: { organizationId: 'forged_org' }
    });
    assert.equal(denied.response.status, 403);
    assert.equal(denied.body.error, 'PERMISSION_DENIED');

    const initial = await api(fixture.baseUrl, '/api/org/operations/overview', {
      token: admin.token,
      body: { organizationId: 'forged_org' }
    });
    assert.equal(initial.response.status, 200);
    assert.equal(initial.body.organizationId, 'tenant_demo');
    const customer = initial.body.customers[0];
    assert.ok(customer.enterpriseId);

    const assigned = await api(fixture.baseUrl, '/api/org/customers/assignment/update', {
      token: admin.token,
      body: {
        organizationId: 'forged_org',
        enterpriseId: customer.enterpriseId,
        responsibleUserId: service.id,
        collaboratorUserIds: [],
        effectiveAt: '2026-07-11T08:00:00.000Z',
        reason: '由机构管理员分配服务负责人',
        version: customer.operationVersion
      }
    });
    assert.equal(assigned.response.status, 200);
    assert.equal(assigned.body.enterprise.responsibleUserId, service.id);
    assert.equal(assigned.body.assignmentEvent.actorUserId, admin.id);

    const profiled = await api(fixture.baseUrl, '/api/org/customers/service/update', {
      token: admin.token,
      body: {
        enterpriseId: customer.enterpriseId,
        version: assigned.body.enterprise.operationVersion,
        servicePeriod: { period: '2026-07', startAt: '2026-07-01', endAt: '2026-07-31' },
        dueAt: '2026-07-15T10:00:00.000Z',
        materialChecklist: [
          { code: 'bank_statement', label: '银行流水', status: 'received' },
          { code: 'expense_invoice', label: '费用发票', status: 'missing' }
        ]
      }
    });
    assert.equal(profiled.response.status, 200);
    assert.equal(profiled.body.enterprise.materialChecklist[1].status, 'missing');

    let lifecycleVersion = profiled.body.enterprise.operationVersion;
    for (const nextStage of ['accepted', 'profile_ready', 'handover_pending']) {
      const transition = await api(fixture.baseUrl, '/api/org/customers/lifecycle/transition', {
        token: admin.token,
        body: {
          enterpriseId: customer.enterpriseId,
          version: lifecycleVersion,
          nextStage,
          reason: `验收进入${nextStage}`,
          ...(nextStage === 'handover_pending' ? {
            handoverChecklist: [
              { code: 'contract', label: '服务合同', status: 'verified', required: true, evidenceRefs: ['contract_file'] },
              { code: 'tax_profile', label: '税务信息', status: 'verified', required: true, evidenceRefs: ['tax_file'] }
            ]
          } : {})
        }
      });
      assert.equal(transition.response.status, 200);
      lifecycleVersion = transition.body.enterprise.operationVersion;
    }
    const ready = await api(fixture.baseUrl, '/api/org/customers/lifecycle/transition', {
      token: admin.token,
      body: {
        enterpriseId: customer.enterpriseId,
        version: lifecycleVersion,
        nextStage: 'service_ready',
        reason: '合同、收费、税务、授权和责任人均已确认',
        contractConfirmed: true,
        feeConfirmed: true,
        taxProfileConfirmed: true,
        authorizationConfirmed: true,
        responsibleUserConfirmed: true
      }
    });
    assert.equal(ready.response.status, 200);
    assert.equal(ready.body.enterprise.customerLifecycle.stage, 'service_ready');

    const missingEvidence = await api(fixture.baseUrl, '/api/org/customers/exceptions/action', {
      token: service.token,
      body: {
        enterpriseId: customer.enterpriseId,
        version: ready.body.enterprise.operationVersion,
        action: 'create',
        sourceType: 'material',
        sourceId: 'expense_invoice',
        title: '缺少证据的异常',
        severity: 'medium',
        reason: '验证 HTTP 层返回可处理的业务错误'
      }
    });
    assert.equal(missingEvidence.response.status, 400);
    assert.equal(missingEvidence.body.error, 'SERVICE_EXCEPTION_EVIDENCE_REQUIRED');

    const exception = await api(fixture.baseUrl, '/api/org/customers/exceptions/action', {
      token: service.token,
      body: {
        enterpriseId: customer.enterpriseId,
        version: ready.body.enterprise.operationVersion,
        action: 'create',
        sourceType: 'material',
        sourceId: 'expense_invoice',
        title: '费用发票信息待核对',
        severity: 'medium',
        evidenceRefs: ['invoice_file'],
        reason: '票面信息与客户说明不一致'
      }
    });
    assert.equal(exception.response.status, 200);
    assert.equal(exception.body.exception.status, 'open');

    const refreshed = await api(fixture.baseUrl, '/api/org/operations/overview', {
      token: admin.token,
      body: {}
    });
    const updatedCustomer = refreshed.body.customers.find((item) => item.enterpriseId === customer.enterpriseId);
    assert.equal(updatedCustomer.responsibleUserName, service.name);
    assert.deepEqual(updatedCustomer.materialSummary, { total: 2, received: 1, missing: 1, rejected: 0 });
    assert.equal(updatedCustomer.customerLifecycle.stage, 'service_ready');
    assert.equal(updatedCustomer.serviceExceptions.length, 1);
  } finally {
    await fixture.stop();
  }
});

async function login(baseUrl, username, password) {
  const result = await api(baseUrl, '/api/auth/login', {
    body: await withLoginCaptcha(baseUrl, { username, password })
  });
  assert.equal(result.response.status, 200);
  assert.equal(result.body.ok, true);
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
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'org-admin-api-'));
  const port = 7100 + Math.floor(Math.random() * 200);
  const child = spawn(process.execPath, ['server/index.js'], {
    cwd: backendDir,
    env: {
      ...process.env,
      PORT: String(port),
      SQLITE_DATABASE_PATH: path.join(tempDir, 'org-admin.sqlite'),
      ADMIN_INITIAL_PASSWORD: passwords.admin,
      SERVICE_INITIAL_PASSWORD: passwords.service,
      TOKEN_SECRET: 'org-admin-console-test-secret-not-for-production',
      API_EXECUTION_ENABLED: 'false',
      PROVIDER_EXECUTION_ENV: 'sandbox',
      MODEL_PROVIDER: 'disabled',
      MODEL_GATEWAY_ENABLED: 'false',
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
  for (let attempt = 0; attempt < 120; attempt += 1) {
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
