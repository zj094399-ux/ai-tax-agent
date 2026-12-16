import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { withLoginCaptcha } from '../tests/helpers/login-captcha.js';
import {
  activateTenantCreditBilling,
  ensureCurrentCreditPeriod,
  reserveRootTaskCredit,
  transitionRootTaskCredit
} from './billing/credits.js';
import { openFoundationDatabase } from './db/connection.js';
import { createInitialStore } from './logic.js';
import { upsertPlan } from './platform/admin.js';
import { StructuredStoreRepository } from './repositories/structured-store-repository.js';
import { hashPassword } from './security/credentials.js';

const passwords = {
  admin: 'T81AdminApiTest!',
  platform: 'T81PlatformApiTest!',
  customer: 'T81CustomerApiTest!'
};

test('platform plan contract persists the frozen T81 cycle and capacity fields', () => {
  const store = createInitialStore();
  const context = {
    actorUserId: 'platform_admin',
    organizationId: 'tenant_demo',
    roles: ['system_admin']
  };
  const result = upsertPlan(store, context, {
    id: 'plan_t81_default',
    name: '默认套餐',
    cycleCredits: 1000,
    cycleRollover: false,
    staffLimit: 5,
    enterpriseLimit: 100,
    status: 'active'
  });
  assert.equal(result.plan.cycleCredits, 1000);
  assert.equal(result.plan.cycleRollover, false);
  assert.equal(result.plan.staffLimit, 5);
  assert.equal(result.plan.enterpriseLimit, 100);
  assert.equal(result.plan.enabledAgentIds.length, 8);
  assert.equal(result.plan.workflowIds.length, 8);
  assert.deepEqual(result.plan.knowledgeCollectionIds, ['platform-common-knowledge-v1']);
  assert.equal(store.platformPlans[0].cycleCredits, 1000);
});

test('active T81 plans reject unknown or empty workflow and knowledge entitlements', () => {
  const context = {
    actorUserId: 'platform_admin',
    organizationId: 'tenant_demo',
    roles: ['system_admin']
  };
  assert.throws(() => upsertPlan(createInitialStore(), context, {
    name: '未知流程套餐',
    workflowIds: ['workflow_not_registered'],
    knowledgeCollectionIds: ['platform-common-knowledge-v1'],
    status: 'active'
  }), { code: 'T81_PLAN_WORKFLOW_ENTITLEMENTS_INVALID' });
  assert.throws(() => upsertPlan(createInitialStore(), context, {
    name: '空知识套餐',
    workflowIds: ['invoice_application_review'],
    knowledgeCollectionIds: [],
    status: 'active'
  }), { code: 'T81_PLAN_KNOWLEDGE_ENTITLEMENTS_INVALID' });
  assert.throws(() => upsertPlan(createInitialStore(), context, {
    name: '空 Agent 权益套餐',
    enabledAgentIds: [],
    workflowIds: ['invoice_application_review'],
    knowledgeCollectionIds: ['platform-common-knowledge-v1'],
    status: 'active'
  }), { code: 'T81_PLAN_AGENT_ENTITLEMENTS_INVALID' });
});

test('formal plan tiers bind an existing organization and activate the fixed cycle quota', async () => {
  const fixture = await startServer();
  try {
    const platform = await login(fixture.baseUrl, 'platform', passwords.platform);
    const tenant = await api(fixture.baseUrl, '/api/platform/tenants/upsert', {
      token: platform.token,
      body: {
        organizationId: 'org_formal_plan',
        name: '正式套餐机构',
        adminUsername: 'formal_plan_admin',
        adminName: '正式套餐管理员'
      }
    });
    assert.equal(tenant.response.status, 200);

    const plan = await api(fixture.baseUrl, '/api/platform/plans/upsert', {
      token: platform.token,
      body: {
        id: 'plan_formal_pro',
        organizationId: 'org_formal_plan',
        name: 'Pro',
        cycleCredits: 5000,
        cycleRollover: false,
        staffLimit: 5,
        enterpriseLimit: 100,
        status: 'active'
      }
    });
    assert.equal(plan.response.status, 200);
    assert.equal(plan.body.plan.name, 'Pro');
    assert.equal(plan.body.plan.target, '正式套餐机构');
    assert.equal(plan.body.plan.cycleCredits, 5000);
    assert.equal(plan.body.binding.organizationId, 'org_formal_plan');
    assert.equal(plan.body.binding.planId, 'plan_formal_pro');
    assert.equal(plan.body.binding.billingStatus, 'active');

    const summary = await api(fixture.baseUrl, '/api/platform/credits/summary', {
      token: platform.token,
      body: { organizationId: 'org_formal_plan' }
    });
    assert.equal(summary.response.status, 200);
    assert.equal(summary.body.planName, 'Pro');
    assert.equal(summary.body.cycleCredits, 5000);
    assert.equal(summary.body.availableCredits, 5000);

    const invalidTier = await api(fixture.baseUrl, '/api/platform/plans/upsert', {
      token: platform.token,
      body: {
        organizationId: 'org_formal_plan',
        name: 'Enterprise',
        cycleCredits: 5000,
        status: 'active'
      }
    });
    assert.equal(invalidTier.response.status, 400);
    assert.equal(invalidTier.body.error, 'T81_PLAN_TIER_INVALID');

    const mismatchedCredits = await api(fixture.baseUrl, '/api/platform/plans/upsert', {
      token: platform.token,
      body: {
        organizationId: 'org_formal_plan',
        name: 'Pro Max',
        cycleCredits: 5000,
        status: 'active'
      }
    });
    assert.equal(mismatchedCredits.response.status, 400);
    assert.equal(mismatchedCredits.body.error, 'T81_PLAN_TIER_CREDITS_INVALID');

    const missingOrganization = await api(fixture.baseUrl, '/api/platform/plans/upsert', {
      token: platform.token,
      body: {
        organizationId: 'org_not_created',
        name: 'Plus',
        cycleCredits: 1000,
        status: 'active'
      }
    });
    assert.equal(missingOrganization.response.status, 404);
    assert.equal(missingOrganization.body.error, 'PLATFORM_TENANT_NOT_FOUND');
  } finally {
    await fixture.stop();
  }
});

test('credit HTTP API enforces platform and tenant roles, fixed top-ups and trusted tenant scope', async () => {
  const fixture = await startServer();
  try {
    const ordinaryAdmin = await login(fixture.baseUrl, 'admin', passwords.admin);
    const deniedPlatform = await api(fixture.baseUrl, '/api/platform/credits/top-up', {
      token: ordinaryAdmin.token,
      body: {
        organizationId: 'org_t81_http',
        credits: 100,
        reason: 'unauthorized',
        idempotencyKey: 'denied:topup'
      }
    });
    assert.equal(deniedPlatform.response.status, 403);
    assert.equal(deniedPlatform.body.error, 'PLATFORM_PERMISSION_DENIED');

    const platform = await login(fixture.baseUrl, 'platform', passwords.platform);
    const plan = await api(fixture.baseUrl, '/api/platform/plans/upsert', {
      token: platform.token,
      body: {
        id: 'plan_t81_http',
        name: 'T81 默认套餐',
        cycleCredits: 1000,
        cycleRollover: false,
        staffLimit: 5,
        enterpriseLimit: 100,
        status: 'active'
      }
    });
    assert.equal(plan.response.status, 200);
    assert.equal(plan.body.plan.cycleCredits, 1000);

    const tenant = await api(fixture.baseUrl, '/api/platform/tenants/upsert', {
      token: platform.token,
      body: {
        organizationId: 'org_t81_http',
        name: '虚构 T81 验收机构',
        planId: 'plan_t81_http',
        adminUsername: 't81_org_admin',
        adminName: '虚构机构管理员'
      }
    });
    assert.equal(tenant.response.status, 200);
    const activatedAt = new Date(Date.now() - 1000).toISOString();
    const activated = await api(fixture.baseUrl, '/api/platform/credits/activate', {
      token: platform.token,
      body: {
        organizationId: 'org_t81_http',
        planId: 'plan_t81_http',
        billingEffectiveAt: activatedAt,
        timeZone: 'Asia/Shanghai'
      }
    });
    assert.equal(activated.response.status, 200);
    assert.equal(activated.body.binding.billingStatus, 'active');

    const initialSummary = await api(fixture.baseUrl, '/api/platform/credits/summary', {
      token: platform.token,
      body: { organizationId: 'org_t81_http' }
    });
    assert.equal(initialSummary.response.status, 200);
    assert.equal(initialSummary.body.availableCredits, 1000);

    const invalidTopUp = await api(fixture.baseUrl, '/api/platform/credits/top-up', {
      token: platform.token,
      body: {
        organizationId: 'org_t81_http',
        credits: 123,
        reason: 'invalid amount',
        idempotencyKey: 'topup:invalid'
      }
    });
    assert.equal(invalidTopUp.response.status, 400);
    assert.equal(invalidTopUp.body.error, 'T81_TOP_UP_AMOUNT_INVALID');

    const topUp = await api(fixture.baseUrl, '/api/platform/credits/top-up', {
      token: platform.token,
      body: {
        organizationId: 'org_t81_http',
        credits: 100,
        reason: '内部仿真补充',
        idempotencyKey: 'topup:t81:http'
      }
    });
    assert.equal(topUp.response.status, 200);
    assert.equal(topUp.body.batch.grantedCredits, 100);

    const orgAdmin = await login(fixture.baseUrl, 't81_org_admin', tenant.body.tempPassword);
    const orgSummary = await api(fixture.baseUrl, '/api/org/credits/summary', {
      token: orgAdmin.token,
      body: { organizationId: 'tenant_demo' }
    });
    assert.equal(orgSummary.response.status, 200);
    assert.equal(orgSummary.body.organizationId, 'org_t81_http');
    assert.equal(orgSummary.body.availableCredits, 1100);
    assert.equal('providerCostMicros' in orgSummary.body, false);

    const forbiddenOrgCosts = await api(fixture.baseUrl, '/api/org/provider-costs/list', {
      token: orgAdmin.token,
      body: {}
    });
    assert.equal(forbiddenOrgCosts.response.status, 404);

    const limit = await api(fixture.baseUrl, '/api/org/credits/user-limit', {
      token: orgAdmin.token,
      body: { userId: orgAdmin.id, limit: 2 }
    });
    assert.equal(limit.response.status, 200);
    assert.equal(limit.body.userLimit.limit, 2);

    const mine = await api(fixture.baseUrl, '/api/workbench/credits/me', {
      token: orgAdmin.token,
      body: {}
    });
    assert.equal(mine.response.status, 200);
    assert.equal(mine.body.organizationId, 'org_t81_http');
    assert.equal(mine.body.limit, 2);
    assert.equal(mine.body.used, 0);
    assert.equal(mine.body.remaining, 2);

    const ledger = await api(fixture.baseUrl, '/api/org/credits/ledger', {
      token: orgAdmin.token,
      body: { organizationId: 'tenant_demo' }
    });
    assert.equal(ledger.response.status, 200);
    assert.equal(ledger.body.organizationId, 'org_t81_http');
    assert.equal(ledger.body.items.some((item) => item.action === 'top_up_granted'), true);

    const reversedTopUp = await api(fixture.baseUrl, '/api/platform/credits/top-up/reverse', {
      token: platform.token,
      body: {
        organizationId: 'org_t81_http',
        batchId: topUp.body.batch.id,
        reason: '内部仿真撤销未使用补充'
      }
    });
    assert.equal(reversedTopUp.response.status, 200);
    assert.equal(reversedTopUp.body.reversedCredits, 100);
    assert.equal(reversedTopUp.body.reversalMode, 'full');
    const reversedTopUpReplay = await api(fixture.baseUrl, '/api/platform/credits/top-up/reverse', {
      token: platform.token,
      body: {
        organizationId: 'org_t81_http',
        batchId: topUp.body.batch.id,
        reason: '内部仿真撤销未使用补充'
      }
    });
    assert.equal(reversedTopUpReplay.response.status, 200);
    assert.equal(reversedTopUpReplay.body.replayed, true);

    const disabled = await api(fixture.baseUrl, '/api/platform/credits/disable', {
      token: platform.token,
      body: { organizationId: 'org_t81_http', reason: '灰度仿真结束' }
    });
    assert.equal(disabled.response.status, 200);
    assert.equal(disabled.body.binding.billingStatus, 'disabled');

    const customer = await login(fixture.baseUrl, 'customer', passwords.customer);
    const hidden = await api(fixture.baseUrl, '/api/workbench/credits/me', {
      token: customer.token,
      body: { organizationId: 'org_t81_http' }
    });
    assert.equal(hidden.response.status, 403);
    assert.equal(hidden.body.error, 'T81_ENTERPRISE_CREDIT_DETAILS_FORBIDDEN');
    assert.equal(JSON.stringify(hidden.body).includes('availableCredits'), false);
  } finally {
    await fixture.stop();
  }
});

test('enterprise HTTP task failure hides organization credits and plan state', async () => {
  const fixture = await startServer((store) => {
    const timestamp = new Date().toISOString();
    store.users.find((item) => item.id === 'user_customer_yunfan').passwordHash = hashPassword(passwords.customer);
    store.enterprises[0].onboardingStatus = 'CONFIRMED';
    store.sessions[0].workflowState = 'CONFIRMED';
    store.platformPlans.push({
      id: 'plan_t81_customer_http',
      name: '企业端脱敏测试套餐',
      status: 'active',
      cycleCredits: 1,
      cycleRollover: false,
      staffLimit: 5,
      enterpriseLimit: 100,
      enabledAgentIds: ['customer-agent', 'invoice-agent', 'bookkeeping-agent'],
      workflowIds: [
        'invoice_application_review',
        'bookkeeping_review_posting'
      ],
      knowledgeCollectionIds: ['platform-common-knowledge-v1'],
      createdAt: timestamp,
      updatedAt: timestamp
    });
    activateTenantCreditBilling(store, {
      actorUserId: 'user_platform_admin',
      organizationId: 'tenant_demo',
      roles: ['system_admin']
    }, {
      organizationId: 'tenant_demo',
      planId: 'plan_t81_customer_http',
      billingEffectiveAt: new Date(Date.now() - 1000).toISOString(),
      now: timestamp
    });
    ensureCurrentCreditPeriod(store, {
      actorUserId: 'user_platform_admin',
      organizationId: 'tenant_demo',
      roles: ['system_admin']
    }, { organizationId: 'tenant_demo', now: timestamp });
  });
  try {
    const customer = await login(fixture.baseUrl, 'customer', passwords.customer);
    const bootstrap = await api(fixture.baseUrl, '/api/bootstrap', {
      token: customer.token,
      method: 'GET'
    });
    const sessionId = bootstrap.body.sessions[0].id;
    const accepted = await api(fixture.baseUrl, '/task/generate', {
      token: customer.token,
      body: { sessionId, message: '创建第一个虚构开票任务' }
    });
    assert.equal(accepted.response.status, 200);
    assert.equal(Boolean(accepted.body.taskId), true, JSON.stringify(accepted.body));

    const unavailable = await api(fixture.baseUrl, '/task/generate', {
      token: customer.token,
      body: { sessionId, message: '创建第二个虚构做账任务' }
    });
    assert.equal(unavailable.response.status, 409);
    assert.equal(unavailable.body.error, 'TASK_TEMPORARILY_UNAVAILABLE');
    assert.equal(unavailable.body.message, '当前服务暂不可用，请联系服务机构');
    const serialized = JSON.stringify(unavailable.body);
    for (const forbidden of ['credit', '积分', '额度', '套餐', '余额', '扣分']) {
      assert.equal(serialized.toLowerCase().includes(forbidden), false, forbidden);
    }
  } finally {
    await fixture.stop();
  }
});

test('enterprise HTTP task failure also hides disabled or missing plan internals', async () => {
  const fixture = await startServer((store) => {
    const timestamp = new Date().toISOString();
    store.users.find((item) => item.id === 'user_customer_yunfan').passwordHash = hashPassword(passwords.customer);
    store.enterprises[0].onboardingStatus = 'CONFIRMED';
    store.sessions[0].workflowState = 'CONFIRMED';
    const plan = {
      id: 'plan_t81_customer_disabled',
      name: '企业端不可见套餐',
      status: 'active',
      cycleCredits: 1000,
      cycleRollover: false,
      staffLimit: 5,
      enterpriseLimit: 100,
      enabledAgentIds: ['customer-agent', 'invoice-agent', 'bookkeeping-agent'],
      workflowIds: ['invoice_application_review', 'bookkeeping_review_posting'],
      knowledgeCollectionIds: ['platform-common-knowledge-v1'],
      createdAt: timestamp,
      updatedAt: timestamp
    };
    store.platformPlans.push(plan);
    const context = {
      actorUserId: 'user_platform_admin',
      organizationId: 'tenant_demo',
      roles: ['system_admin']
    };
    activateTenantCreditBilling(store, context, {
      organizationId: 'tenant_demo',
      planId: plan.id,
      billingEffectiveAt: new Date(Date.now() - 1000).toISOString(),
      now: timestamp
    });
    ensureCurrentCreditPeriod(store, context, { organizationId: 'tenant_demo', now: timestamp });
    plan.status = 'disabled';
  });
  try {
    const customer = await login(fixture.baseUrl, 'customer', passwords.customer);
    const bootstrap = await api(fixture.baseUrl, '/api/bootstrap', {
      token: customer.token,
      method: 'GET'
    });
    const sessionId = bootstrap.body.sessions[0].id;
    const taskUnavailable = await api(fixture.baseUrl, '/task/generate', {
      token: customer.token,
      body: {
        sessionId,
        message: '创建一个虚构开票任务'
      }
    });
    const attachmentUnavailable = await api(fixture.baseUrl, '/api/chat/attachments', {
      token: customer.token,
      body: {
        sessionId,
        name: 'disabled-plan-fixture.png',
        mimeType: 'image/png',
        contentBase64: Buffer.concat([
          Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
          Buffer.from('t81-disabled-plan-fixture')
        ]).toString('base64')
      }
    });
    const agentUnavailable = await api(fixture.baseUrl, '/agent/run', {
      token: customer.token,
      body: {
        sessionId,
        message: '创建另一个虚构开票任务'
      }
    });

    for (const unavailable of [
      taskUnavailable,
      attachmentUnavailable,
      agentUnavailable
    ]) {
      assert.equal(unavailable.response.status, 409, JSON.stringify(unavailable.body));
      assert.deepEqual(unavailable.body, {
        error: 'TASK_TEMPORARILY_UNAVAILABLE',
        message: '当前服务暂不可用，请联系服务机构'
      });
      assert.doesNotMatch(
        JSON.stringify(unavailable.body),
        /T81|credit|unknown|积分|额度|套餐|余额|扣分/i
      );
    }
  } finally {
    await fixture.stop();
  }
});

test('SQLite concurrent idempotent task requests serialize before provider work and retain complete cost facts', {
  timeout: 20_000
}, async () => {
  const provider = await startDeepSeekFixture({ delayMs: 200 });
  const fixture = await startServer((store) => {
    const timestamp = new Date().toISOString();
    store.users.find((item) => item.id === 'user_customer_yunfan').passwordHash = hashPassword(passwords.customer);
    store.enterprises[0].onboardingStatus = 'CONFIRMED';
    store.sessions[0].workflowState = 'CONFIRMED';
    store.platformPlans.push({
      id: 'plan_t81_sqlite_concurrency',
      name: 'SQLite 并发虚构套餐',
      status: 'active',
      cycleCredits: 1,
      cycleRollover: false,
      staffLimit: 5,
      enterpriseLimit: 100,
      enabledAgentIds: ['customer-agent', 'invoice-agent'],
      workflowIds: ['customer_acceptance_handover', 'invoice_application_review'],
      knowledgeCollectionIds: ['platform-common-knowledge-v1'],
      createdAt: timestamp,
      updatedAt: timestamp
    });
    const platformContext = {
      actorUserId: 'user_platform_admin',
      organizationId: 'tenant_demo',
      roles: ['system_admin']
    };
    activateTenantCreditBilling(store, platformContext, {
      organizationId: 'tenant_demo',
      planId: 'plan_t81_sqlite_concurrency',
      billingEffectiveAt: new Date(Date.now() - 1000).toISOString(),
      now: timestamp
    });
    ensureCurrentCreditPeriod(store, platformContext, {
      organizationId: 'tenant_demo',
      now: timestamp
    });
  }, {
    MODEL_PROVIDER: 'deepseek',
    MODEL_GATEWAY_ENABLED: 'true',
    DEEPSEEK_API_KEY: 't81-sqlite-concurrency-fixture-key',
    DEEPSEEK_BASE_URL: provider.baseUrl,
    DEEPSEEK_MODEL: 'deepseek-v4-flash',
    DEEPSEEK_V3_MODEL: 'deepseek-v4-flash',
    DEEPSEEK_R1_MODEL: 'deepseek-v4-flash',
    DEEPSEEK_INPUT_PRICE_PER_MILLION_CNY: '1',
    DEEPSEEK_OUTPUT_PRICE_PER_MILLION_CNY: '1'
  });
  try {
    const customer = await login(fixture.baseUrl, 'customer', passwords.customer);
    const bootstrap = await api(fixture.baseUrl, '/api/bootstrap', {
      token: customer.token,
      method: 'GET'
    });
    const sessionId = bootstrap.body.sessions[0].id;
    const requests = await Promise.all([
      api(fixture.baseUrl, '/task/generate', {
        token: customer.token,
        body: { sessionId, message: '并发创建同一个虚构开票任务' }
      }),
      api(fixture.baseUrl, '/task/generate', {
        token: customer.token,
        body: { sessionId, message: '并发创建同一个虚构开票任务' }
      })
    ]);

    const platform = await login(fixture.baseUrl, 'platform', passwords.platform);
    const summary = await api(fixture.baseUrl, '/api/platform/credits/summary', {
      token: platform.token,
      body: { organizationId: 'tenant_demo' }
    });
    const ledger = await api(fixture.baseUrl, '/api/platform/credits/ledger', {
      token: platform.token,
      body: { organizationId: 'tenant_demo' }
    });
    const costs = await api(fixture.baseUrl, '/api/platform/provider-costs/list', {
      token: platform.token,
      body: { organizationId: 'tenant_demo' }
    });
    const after = await api(fixture.baseUrl, '/api/bootstrap', {
      token: platform.token,
      method: 'GET'
    });
    const taskIds = requests.map((item) => item.body.taskId).filter(Boolean);
    const canonicalTaskId = taskIds[0];

    assert.deepEqual({
      statuses: requests.map((item) => item.response.status).sort(),
      providerCalls: provider.callCount,
      taskIds,
      persistedTasks: (after.body.taxTasks || []).filter((item) => item.id === canonicalTaskId).length,
      consumedLedger: ledger.body.items.filter((item) => (
        item.rootTaskId === canonicalTaskId && item.action === 'consumed'
      )).length,
      providerCosts: costs.body.items.filter((item) => item.taskId === canonicalTaskId).map((item) => ({
        provider: item.provider,
        outcome: item.outcome,
        units: item.units,
        costMicros: item.costMicros
      })),
      availableCredits: summary.body.availableCredits,
      reservedCredits: summary.body.reservedCredits
    }, {
      statuses: [200, 200],
      providerCalls: 1,
      taskIds: [canonicalTaskId, canonicalTaskId],
      persistedTasks: 1,
      consumedLedger: 1,
      providerCosts: [{
        provider: 'deepseek',
        outcome: 'succeeded',
        units: 15,
        costMicros: 15
      }],
      availableCredits: 0,
      reservedCredits: 0
    });
  } finally {
    await fixture.stop();
    await provider.stop();
  }
});

test('unknown consumption with an invalid linked root returns the stable 409 mapping', async () => {
  const fixture = await startServer((store) => {
    const timestamp = new Date().toISOString();
    store.platformPlans.push({
      id: 'plan_t81_unknown_http',
      name: 'Unknown 映射虚构套餐',
      status: 'active',
      cycleCredits: 1,
      cycleRollover: false,
      staffLimit: 5,
      enterpriseLimit: 100,
      enabledAgentIds: ['customer-agent'],
      workflowIds: ['customer_acceptance_handover'],
      knowledgeCollectionIds: ['platform-common-knowledge-v1'],
      createdAt: timestamp,
      updatedAt: timestamp
    });
    const platformContext = {
      actorUserId: 'user_platform_admin',
      organizationId: 'tenant_demo',
      roles: ['system_admin']
    };
    activateTenantCreditBilling(store, platformContext, {
      organizationId: 'tenant_demo',
      planId: 'plan_t81_unknown_http',
      billingEffectiveAt: new Date(Date.now() - 1000).toISOString(),
      now: timestamp
    });
    ensureCurrentCreditPeriod(store, platformContext, {
      organizationId: 'tenant_demo',
      now: timestamp
    });
    const staffContext = {
      actorUserId: 'user_service',
      organizationId: 'tenant_demo',
      roles: ['finance_operator'],
      allowedEnterpriseIds: ['enterprise_demo']
    };
    reserveRootTaskCredit(store, staffContext, {
      rootTaskId: 'root_t81_unknown_http',
      enterpriseId: 'enterprise_demo',
      idempotencyKey: 'root:t81:unknown:http',
      now: timestamp
    });
    transitionRootTaskCredit(store, staffContext, {
      rootTaskId: 'root_t81_unknown_http',
      toStatus: 'unknown',
      reason: 'synthetic provider ambiguity',
      now: new Date(Date.now() + 1).toISOString()
    });
  });
  try {
    const platform = await login(fixture.baseUrl, 'platform', passwords.platform);
    const response = await api(fixture.baseUrl, '/api/platform/credits/unknown/resolve', {
      token: platform.token,
      body: {
        organizationId: 'tenant_demo',
        rootTaskId: 'root_t81_unknown_http',
        linkedTaskId: 'root_t81_unknown_http',
        resolution: 'consumed',
        reason: '人工核对后尝试确认消费'
      }
    });

    assert.equal(response.response.status, 409);
    assert.deepEqual(response.body, {
      error: 'T81_UNKNOWN_LINKED_TASK_INVALID',
      message: '关联根任务不存在或范围不一致，不能确认本次任务消费'
    });
  } finally {
    await fixture.stop();
  }
});

test('direct web-search HTTP route requires a trusted scoped task before provider execution', async () => {
  const fixture = await startServer((store) => {
    store.users.find((item) => item.id === 'user_customer_yunfan').passwordHash = hashPassword(passwords.customer);
  });
  try {
    const customer = await login(fixture.baseUrl, 'customer', passwords.customer);
    const denied = await api(fixture.baseUrl, '/api/tools/web-search', {
      token: customer.token,
      body: { query: '不得直接外呼的虚构政策查询' }
    });
    assert.equal(denied.response.status, 400);
    assert.deepEqual(denied.body, {
      error: 'T81_PROVIDER_COST_TASK_REQUIRED',
      message: '联网检索必须关联当前任务'
    });
  } finally {
    await fixture.stop();
  }
});

test('OpenAPI requires a trusted task for direct web search and freezes platform unknown resolution', async () => {
  const contract = await fs.readFile(
    new URL('../../../packages/api-contract/openapi.yaml', import.meta.url),
    'utf8'
  );
  const webSearchRoute = contract.slice(
    contract.indexOf('  /api/tools/web-search:'),
    contract.indexOf('  /api/tools/compliance-check:')
  );
  assert.match(webSearchRoute, /requestBody:\n\s+required: true/);
  assert.match(webSearchRoute, /\$ref: '#\/components\/schemas\/T81ScopedWebSearchRequest'/);
  const webSearchSchema = contract.slice(
    contract.indexOf('    T81ScopedWebSearchRequest:'),
    contract.indexOf('    T81CreditActivationRequest:')
  );
  assert.match(webSearchSchema, /additionalProperties: false/);
  assert.match(webSearchSchema, /required: \[taskId, query\]/);
  assert.match(webSearchSchema, /taskId:\n\s+type: string/);
  assert.doesNotMatch(webSearchSchema, /\n\s+organizationId:/);
  assert.doesNotMatch(webSearchSchema, /\n\s+enterpriseId:/);

  const resolutionRoute = contract.slice(
    contract.indexOf('  /api/platform/credits/unknown/resolve:'),
    contract.indexOf('  /api/platform/credits/summary:')
  );
  assert.match(resolutionRoute, /Super-admin only/);
  assert.match(resolutionRoute, /\$ref: '#\/components\/schemas\/T81UnknownCreditResolutionRequest'/);
  const resolutionSchema = contract.slice(
    contract.indexOf('    T81UnknownCreditResolutionRequest:'),
    contract.indexOf('    T81CreditTopUpReverseRequest:')
  );
  assert.match(resolutionSchema, /required: \[organizationId, rootTaskId, resolution, reason\]/);
  assert.match(resolutionSchema, /enum: \[consumed, released_safe\]/);
  assert.match(resolutionSchema, /must equal rootTaskId and identify the existing task in the same organization and enterprise/);
  assert.match(resolutionRoute, /'409':\n\s+description: T81_UNKNOWN_LINKED_TASK_INVALID/);
});

test('reserved linked-task invariant has the same safe 409 projection as unknown resolution', async () => {
  const serverSource = await fs.readFile(new URL('./index.js', import.meta.url), 'utf8');
  const statusProjection = serverSource.slice(
    serverSource.indexOf('function t81CreditHttpStatus'),
    serverSource.indexOf('function t81CreditErrorMessage')
  );
  const messageProjection = serverSource.slice(
    serverSource.indexOf('function t81CreditErrorMessage'),
    serverSource.indexOf('function manualExecutionErrorMessage')
  );

  assert.match(statusProjection, /"T81_LINKED_TASK_INVALID"/);
  assert.match(
    messageProjection,
    /T81_LINKED_TASK_INVALID: "关联根任务不存在或范围不一致，不能完成本次任务消费"/
  );
});

async function login(baseUrl, username, password) {
  const result = await api(baseUrl, '/api/auth/login', {
    body: await withLoginCaptcha(baseUrl, { username, password })
  });
  assert.equal(result.response.status, 200);
  assert.equal(result.body.ok, true);
  return result.body.user;
}

async function api(baseUrl, requestPath, { token, body, method = 'POST' } = {}) {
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

async function startServer(prepareStore, envOverrides = {}) {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 't81-credit-api-'));
  const port = await reserveFreePort();
  const databasePath = path.join(tempDir, 't81.sqlite');
  if (prepareStore) {
    const database = openFoundationDatabase(databasePath);
    try {
      const repository = new StructuredStoreRepository(database);
      const store = createInitialStore();
      prepareStore(store);
      repository.saveStore(store, { expectedRevision: 0 });
    } finally {
      database.close();
    }
  }
  const child = spawn(process.execPath, [fileURLToPath(new URL('./index.js', import.meta.url))], {
    cwd: path.resolve('.'),
    env: {
      ...process.env,
      PORT: String(port),
      SQLITE_DATABASE_PATH: databasePath,
      UPLOAD_ROOT: path.join(tempDir, 'uploads'),
      ADMIN_INITIAL_PASSWORD: passwords.admin,
      CUSTOMER_INITIAL_PASSWORD: passwords.customer,
      PLATFORM_ADMIN_USERNAME: 'platform',
      PLATFORM_ADMIN_INITIAL_PASSWORD: passwords.platform,
      TOKEN_SECRET: 't81-api-test-secret-not-for-production',
      API_EXECUTION_ENABLED: 'false',
      PROVIDER_EXECUTION_ENV: 'sandbox',
      MODEL_PROVIDER: 'disabled',
      MODEL_GATEWAY_ENABLED: 'false',
      LOG_LEVEL: 'error',
      ...envOverrides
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

async function startDeepSeekFixture({ delayMs = 0 } = {}) {
  let callCount = 0;
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const payload = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    callCount += 1;
    const currentCall = callCount;
    if (delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
    const isProbe = (payload.messages || []).some((message) => (
      String(message.content || '').includes('Reply with exactly OK')
    ));
    const content = isProbe
      ? 'OK'
      : JSON.stringify({ intent: 'invoice', entities: {} });
    const body = JSON.stringify({
      id: `t81-sqlite-provider-${currentCall}`,
      choices: [{ message: { content } }],
      usage: {
        prompt_tokens: 10,
        completion_tokens: 5,
        total_tokens: 15
      }
    });
    res.writeHead(200, {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(body)
    });
    res.end(body);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    get callCount() {
      return callCount;
    },
    async stop() {
      await new Promise((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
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
      // Wait for startup.
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  child.kill('SIGTERM');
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
