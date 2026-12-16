import test from 'node:test';
import assert from 'node:assert/strict';
import {
  activateTenantCreditBilling,
  ensureCurrentCreditPeriod,
  getTenantCreditSummary,
  listTenantCreditLedger
} from './billing/credits.js';
import { registerEntryBusinessCase } from './entry-gateway/index.js';
import {
  orchestrateTaxAIMessage,
  prepareTaxAIMessageRoot
} from './ai/tax-ai-orchestrator.js';
import { createInitialStore, handleChatMessage, publicStoreForUser } from './logic.js';
import { buildTrustedAccessContext } from './security/access-context.js';

const PLATFORM = Object.freeze({
  organizationId: 'tenant_demo',
  actorUserId: 'user_platform_admin',
  roles: ['system_admin']
});

test('enterprise root task consumes one organization credit and exact replay never charges again', () => {
  const { store, customer, orgAdmin } = activeStore({ cycleCredits: 1000 });
  const input = {
    source: 'enterprise_portal',
    platform: 'enterprise_portal',
    businessType: 'invoice',
    text: '为本月虚构服务申请开票任务',
    idempotencyKey: 't81:entry:invoice:one',
    receivedAt: '2026-08-03T00:00:00.000Z'
  };

  const processingAt = '2026-08-03T00:00:30.000Z';
  const first = registerEntryBusinessCase(store, input, customer, { processingAt });
  const replay = registerEntryBusinessCase(store, input, customer, { processingAt });

  assert.equal(replay.task.id, first.task.id);
  assert.equal(store.taxTasks.filter((item) => item.id === first.task.id).length, 1);
  assert.equal(store.tenantCreditReservations.length, 1);
  assert.equal(store.tenantCreditReservations[0].rootTaskId, first.task.id);
  assert.equal(store.tenantCreditReservations[0].status, 'consumed');
  const summary = getTenantCreditSummary(store, orgAdmin, { now: '2026-08-03T00:01:00.000Z' });
  assert.equal(summary.availableCredits, 999);
  assert.equal(summary.consumedCredits, 1);
  assert.equal(listTenantCreditLedger(store, orgAdmin).filter((item) => item.action === 'consumed').length, 1);
});

test('entry billing uses trusted processing time while preserving the external received time as evidence', () => {
  const { store, customer, orgAdmin } = activeStore({ cycleCredits: 1000 });
  const receivedAt = '2026-06-30T23:59:59.000Z';
  const processingAt = '2026-08-03T05:00:00.000Z';
  const input = {
    source: 'enterprise_portal',
    platform: 'enterprise_portal',
    businessType: 'invoice',
    text: '启用后才处理的虚构历史消息',
    idempotencyKey: 't81:entry:trusted-processing-time',
    receivedAt
  };

  const first = registerEntryBusinessCase(store, input, customer, { processingAt });
  const replay = registerEntryBusinessCase(store, input, customer, {
    processingAt: '2026-08-04T05:00:00.000Z'
  });
  const reservation = store.tenantCreditReservations.find((item) => (
    item.rootTaskId === first.task.id
  ));

  assert.equal(replay.task.id, first.task.id);
  assert.equal(first.task.createdAt, receivedAt);
  assert.equal(first.task.payload.entryProtocol.receivedAt, receivedAt);
  assert.equal(reservation.taskCreatedAt, processingAt);
  assert.equal(reservation.createdAt, processingAt);
  assert.equal(reservation.status, 'consumed');
  assert.equal(store.tenantCreditReservations.length, 1);
  assert.equal(
    listTenantCreditLedger(store, orgAdmin).filter((item) => (
      item.rootTaskId === first.task.id && item.action === 'consumed'
    )).length,
    1
  );
  assert.equal(getTenantCreditSummary(store, orgAdmin, { now: processingAt }).availableCredits, 999);
});

test('insufficient credits fail closed before a second root task or business case is created', () => {
  const { store, customer } = activeStore({ cycleCredits: 1 });
  registerEntryBusinessCase(store, {
    source: 'enterprise_portal',
    platform: 'enterprise_portal',
    businessType: 'bookkeeping',
    text: '创建第一个虚构做账任务',
    idempotencyKey: 't81:entry:first',
    receivedAt: '2026-08-03T00:00:00.000Z'
  }, customer);
  const before = {
    tasks: store.taxTasks.length,
    cases: store.businessCases.length,
    executions: store.t80WorkflowExecutions.length
  };

  assert.throws(() => registerEntryBusinessCase(store, {
    source: 'enterprise_portal',
    platform: 'enterprise_portal',
    businessType: 'risk',
    text: '创建第二个虚构风险任务',
    idempotencyKey: 't81:entry:second',
    receivedAt: '2026-08-03T00:01:00.000Z'
  }, customer), { code: 'T81_CREDITS_INSUFFICIENT' });
  assert.deepEqual({
    tasks: store.taxTasks.length,
    cases: store.businessCases.length,
    executions: store.t80WorkflowExecutions.length
  }, before);
  assert.equal(store.tenantCreditReservations.length, 1);
});

test('package agent, workflow and knowledge entitlements fail closed before credit or task writes', () => {
  const scenarios = [
    ['enabledAgentIds', [], 'T81_PLAN_AGENT_NOT_INCLUDED'],
    ['workflowIds', [], 'T81_PLAN_WORKFLOW_NOT_INCLUDED'],
    ['knowledgeCollectionIds', [], 'T81_PLAN_KNOWLEDGE_NOT_INCLUDED']
  ];
  for (const [field, value, code] of scenarios) {
    const { store, customer } = activeStore({ cycleCredits: 1000 });
    store.platformPlans[0][field] = value;
    const before = {
      tasks: store.taxTasks.length,
      reservations: store.tenantCreditReservations.length,
      ledger: store.tenantCreditLedger.length,
      batches: structuredClone(store.tenantCreditBatches)
    };
    assert.throws(() => registerEntryBusinessCase(store, {
      source: 'enterprise_portal',
      platform: 'enterprise_portal',
      businessType: 'invoice',
      text: '未授权套餐不得创建的虚构开票任务',
      idempotencyKey: `t81:entry:entitlement:${field}`,
      receivedAt: '2026-08-03T00:00:00.000Z'
    }, customer), { code });
    assert.deepEqual({
      tasks: store.taxTasks.length,
      reservations: store.tenantCreditReservations.length,
      ledger: store.tenantCreditLedger.length,
      batches: store.tenantCreditBatches
    }, before);
  }
});

test('billing disable blocks only new roots while existing replay and customer projection stay available', () => {
  const { store, customer, customerUser } = activeStore({ cycleCredits: 1000 });
  const existingInput = {
    source: 'enterprise_portal',
    platform: 'enterprise_portal',
    businessType: 'tax_filing',
    text: '创建停用前的虚构申报任务',
    idempotencyKey: 't81:entry:before-disable',
    receivedAt: '2026-08-03T00:00:00.000Z'
  };
  const existing = registerEntryBusinessCase(store, existingInput, customer);
  store.tenantPlanBindings.find((item) => item.organizationId === customer.organizationId).billingStatus = 'disabled';

  assert.equal(registerEntryBusinessCase(store, existingInput, customer).task.id, existing.task.id);
  assert.throws(() => registerEntryBusinessCase(store, {
    source: 'enterprise_portal',
    platform: 'enterprise_portal',
    businessType: 'invoice',
    text: '停用后不应创建的新任务',
    idempotencyKey: 't81:entry:after-disable',
    receivedAt: '2026-08-03T00:02:00.000Z'
  }, customer), { code: 'T81_BILLING_DISABLED' });

  const customerStore = publicStoreForUser(store, customerUser.id);
  const serialized = JSON.stringify(customerStore);
  assert.equal(serialized.includes('tenantCredit'), false);
  assert.equal(serialized.includes('availableCredits'), false);
  assert.equal(serialized.includes('consumedCredits'), false);
  assert.equal(customerStore.businessCases.some((item) => item.id === existing.businessCase.id), true);
});

test('a non-active plan binding fails closed even when its billing flag is still active', () => {
  const { store, customer } = activeStore({ cycleCredits: 1000 });
  store.tenantPlanBindings[0].status = 'paused';
  const before = {
    tasks: store.taxTasks.length,
    reservations: store.tenantCreditReservations.length,
    ledger: store.tenantCreditLedger.length
  };
  assert.throws(() => registerEntryBusinessCase(store, {
    source: 'enterprise_portal',
    platform: 'enterprise_portal',
    businessType: 'invoice',
    text: '暂停套餐不得创建虚构开票任务',
    idempotencyKey: 't81:entry:paused-binding',
    receivedAt: '2026-08-03T00:00:00.000Z'
  }, customer), { code: 'T81_BILLING_DISABLED' });
  assert.deepEqual({
    tasks: store.taxTasks.length,
    reservations: store.tenantCreditReservations.length,
    ledger: store.tenantCreditLedger.length
  }, before);
});

test('Tax AI formal root task uses the same one-credit reservation boundary', async () => {
  const { store, customer, orgAdmin } = activeStore({ cycleCredits: 1000 });
  store.enterprises[0].onboardingStatus = 'CONFIRMED';
  store.sessions[0].workflowState = 'CONFIRMED';
  const message = '请创建一个虚构银行流水做账任务';
  const run = () => orchestrateTaxAIMessage(
    store,
    customer,
    message,
    () => handleChatMessage(store, {
      actorId: customer.actorUserId,
      sessionId: customer.sessionId,
      message
    }),
    { env: {} }
  );

  const first = await run();
  const replay = await run();

  assert.equal(replay.task.id, first.task.id);
  const reservation = store.tenantCreditReservations.find((item) => item.rootTaskId === first.task.id);
  assert.equal(reservation.status, 'consumed');
  assert.equal(
    listTenantCreditLedger(store, orgAdmin).filter((item) => (
      item.rootTaskId === first.task.id && item.action === 'consumed'
    )).length,
    1
  );
});

test('Tax AI removes a staged root task and safely releases credit when consumption fails', async () => {
  const { store, customer } = activeStore({ cycleCredits: 1000 });
  store.enterprises[0].onboardingStatus = 'CONFIRMED';
  store.sessions[0].workflowState = 'CONFIRMED';
  const message = '创建一个虚构银行流水做账任务';
  const preparation = prepareTaxAIMessageRoot(store, customer, message);
  const preparedRoot = preparation.preparedRoot;
  const reservation = store.tenantCreditReservations.find((item) => (
    item.id === preparedRoot.credit.reservation.id
  ));
  const batch = store.tenantCreditBatches.find((item) => (
    item.id === reservation.allocations[0].batchId
  ));
  batch.remainingCredits = 0;

  await assert.rejects(() => orchestrateTaxAIMessage(
    store,
    customer,
    message,
    () => {
      throw new Error('consumption failure must not reach fallback');
    },
    { preparedRoot, env: {} }
  ), { code: 'T81_CREDIT_BALANCE_INVARIANT' });

  assert.equal(store.taxTasks.some((item) => item.id === preparedRoot.rootTaskId), false);
  assert.equal(store.taxTaskEvents.some((item) => item.taxTaskId === preparedRoot.rootTaskId), false);
  assert.equal(reservation.status, 'released_safe');
  assert.equal(batch.reservedCredits, 0);
});

test('Tax AI task creation enforces the same package entitlement boundary before writes', async () => {
  const { store, customer } = activeStore({ cycleCredits: 1000 });
  store.enterprises[0].onboardingStatus = 'CONFIRMED';
  store.sessions[0].workflowState = 'CONFIRMED';
  store.platformPlans[0].workflowIds = store.platformPlans[0].workflowIds
    .filter((workflowId) => workflowId !== 'bookkeeping_review_posting');
  const before = {
    tasks: store.taxTasks.length,
    reservations: store.tenantCreditReservations.length,
    ledger: store.tenantCreditLedger.length,
    batches: structuredClone(store.tenantCreditBatches)
  };

  await assert.rejects(() => orchestrateTaxAIMessage(
    store,
    customer,
    '创建一个虚构银行流水做账任务',
    () => {
      throw new Error('entitlement denial must not reach fallback');
    },
    { env: {} }
  ), { code: 'T81_PLAN_WORKFLOW_NOT_INCLUDED' });
  assert.deepEqual({
    tasks: store.taxTasks.length,
    reservations: store.tenantCreditReservations.length,
    ledger: store.tenantCreditLedger.length,
    batches: store.tenantCreditBatches
  }, before);
});

test('Tax AI reserves a root credit before any DeepSeek call and skips the provider when exhausted', async () => {
  const { store, customer } = activeStore({ cycleCredits: 1 });
  registerEntryBusinessCase(store, {
    source: 'enterprise_portal',
    platform: 'enterprise_portal',
    businessType: 'invoice',
    text: '先消耗唯一积分的虚构开票任务',
    idempotencyKey: 't81:entry:consume-only-credit',
    receivedAt: '2026-08-03T00:00:00.000Z'
  }, customer);
  store.enterprises[0].onboardingStatus = 'CONFIRMED';
  store.sessions[0].workflowState = 'CONFIRMED';
  let providerCalls = 0;

  await assert.rejects(() => orchestrateTaxAIMessage(
    store,
    customer,
    '创建另一个虚构做账任务',
    () => {
      throw new Error('exhausted credits must not reach fallback');
    },
    {
      env: {
        MODEL_PROVIDER: 'deepseek',
        MODEL_GATEWAY_ENABLED: 'true',
        DEEPSEEK_API_KEY: 'test-only-key',
        DEEPSEEK_MODEL: 'deepseek-v4-flash'
      },
      fetchImpl: async () => {
        providerCalls += 1;
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            id: 'deepseek-exhausted-should-not-call',
            choices: [{ message: { content: '{"intent":"bookkeeping","entities":{}}' } }],
            usage: { prompt_tokens: 2, completion_tokens: 2, total_tokens: 4 }
          })
        };
      }
    }
  ), { code: 'T81_CREDITS_INSUFFICIENT' });
  assert.equal(providerCalls, 0);
});

test('an out-of-package DeepSeek reclassification falls back to the authorized legacy intent and remains cost-audited', async () => {
  const { store, customer } = activeStore({ cycleCredits: 1000 });
  store.enterprises[0].onboardingStatus = 'CONFIRMED';
  store.sessions[0].workflowState = 'CONFIRMED';
  store.platformPlans[0].enabledAgentIds = ['invoice-agent'];
  store.platformPlans[0].workflowIds = ['invoice_application_review'];

  const result = await orchestrateTaxAIMessage(
    store,
    customer,
    '创建一个虚构开票任务',
    () => {
      throw new Error('authorized invoice intent must not reach fallback');
    },
    {
      env: {
        MODEL_PROVIDER: 'deepseek',
        MODEL_GATEWAY_ENABLED: 'true',
        DEEPSEEK_API_KEY: 'test-only-key',
        DEEPSEEK_MODEL: 'deepseek-v4-flash'
      },
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          id: 'deepseek-out-of-package-classification',
          choices: [{ message: { content: '{"intent":"bookkeeping","entities":{}}' } }],
          usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 }
        })
      })
    }
  );

  assert.equal(result.intent, 'invoice');
  assert.equal(result.task.configurationSnapshot.workflowId, 'invoice_application_review');
  assert.equal(result.task.payload.fallbackReason, 'T81_PLAN_CLASSIFICATION_NOT_INCLUDED');
  assert.equal(store.tenantCreditReservations[0].status, 'consumed');
  assert.equal(store.externalProviderCostRecords.length, 1);
  assert.equal(store.externalProviderCostRecords[0].taskId, result.task.id);
});

test('Tax AI exact replay remains available after plan disable without provider calls or another charge', async () => {
  const { store, customer } = activeStore({ cycleCredits: 1000 });
  store.enterprises[0].onboardingStatus = 'CONFIRMED';
  store.sessions[0].workflowState = 'CONFIRMED';
  const message = '创建一个可重放的虚构做账任务';
  const first = await orchestrateTaxAIMessage(store, customer, message, () => {
    throw new Error('bookkeeping task must not reach fallback');
  }, { env: {} });
  store.platformPlans[0].status = 'disabled';
  let providerCalls = 0;
  const replay = await orchestrateTaxAIMessage(store, customer, message, () => {
    throw new Error('exact replay must not reach fallback');
  }, {
    env: {
      MODEL_PROVIDER: 'deepseek',
      MODEL_GATEWAY_ENABLED: 'true',
      DEEPSEEK_API_KEY: 'test-only-key',
      DEEPSEEK_MODEL: 'deepseek-v4-flash'
    },
    fetchImpl: async () => {
      providerCalls += 1;
      throw new Error('disabled-plan replay must not call provider');
    }
  });

  assert.equal(replay.task.id, first.task.id);
  assert.equal(providerCalls, 0);
  assert.equal(store.tenantCreditReservations.length, 1);
  assert.equal(store.tenantCreditLedger.filter((item) => item.action === 'consumed').length, 1);
  await assert.rejects(() => orchestrateTaxAIMessage(
    store,
    customer,
    '创建一个禁用后的新虚构做账任务',
    () => {
      throw new Error('new task must not reach fallback');
    },
    {
      env: {
        MODEL_PROVIDER: 'deepseek',
        MODEL_GATEWAY_ENABLED: 'true',
        DEEPSEEK_API_KEY: 'test-only-key',
        DEEPSEEK_MODEL: 'deepseek-v4-flash'
      },
      fetchImpl: async () => {
        providerCalls += 1;
        throw new Error('disabled plan must fail before provider');
      }
    }
  ), { code: 'T81_PLAN_NOT_FOUND' });
  assert.equal(providerCalls, 0);
});

function activeStore({ cycleCredits }) {
  const store = createInitialStore();
  const customerUser = store.users.find((item) => item.role === 'customer');
  const customerSession = store.sessions.find((item) => item.customerUserId === customerUser.id);
  const customer = {
    ...buildTrustedAccessContext(store, customerUser, customerSession.id),
    enterpriseId: customerUser.enterpriseId
      || customerSession.enterpriseId
  };
  const orgAdminUser = store.users.find((item) => (
    item.organizationId === customer.organizationId
    && (item.roles || []).includes('organization_admin')
  ));
  const orgAdmin = buildTrustedAccessContext(store, orgAdminUser);
  store.platformPlans.push({
    id: 'plan_t81_entry',
    name: 'T81 入口套餐',
    status: 'active',
    cycleCredits,
    cycleRollover: false,
    enabledAgentIds: [
      'invoice-agent',
      'tax-filing-agent',
      'bookkeeping-agent',
      'risk-agent',
      'customer-agent'
    ],
    workflowIds: [
      'customer_acceptance_handover',
      'monthly_service_materials',
      'invoice_application_review',
      'bookkeeping_review_posting',
      'filing_authorization_receipt',
      'exception_resolution_recheck',
      'employee_departure_transfer',
      'customer_pause_termination_archive'
    ],
    knowledgeCollectionIds: ['platform-common-knowledge-v1'],
    staffLimit: 5,
    enterpriseLimit: 100
  });
  activateTenantCreditBilling(store, PLATFORM, {
    organizationId: customer.organizationId,
    planId: 'plan_t81_entry',
    billingEffectiveAt: '2026-07-01T00:00:00.000Z',
    now: '2026-07-01T00:00:00.000Z'
  });
  ensureCurrentCreditPeriod(store, customer, { now: '2026-08-03T00:00:00.000Z' });
  return { store, customer, customerUser, orgAdmin };
}
