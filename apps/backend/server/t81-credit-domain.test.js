import test from 'node:test';
import assert from 'node:assert/strict';
import {
  activateTenantCreditBilling,
  computeRollingBillingPeriod,
  ensureCurrentCreditPeriod,
  getTenantCreditSummary,
  listTenantCreditLedger,
  recordProviderCost,
  reserveRootTaskCredit,
  reverseConsumedRootTaskCredit,
  setTenantUserCreditLimit,
  topUpTenantCredits,
  transitionRootTaskCredit
} from './billing/credits.js';

const PLATFORM = Object.freeze({
  organizationId: 'platform',
  actorUserId: 'platform_admin',
  roles: ['system_admin']
});
const ORG_ADMIN = Object.freeze({
  organizationId: 'org_a',
  actorUserId: 'admin_a',
  roles: ['organization_admin']
});
const STAFF = Object.freeze({
  organizationId: 'org_a',
  actorUserId: 'staff_a',
  roles: ['accounting_operator']
});

test('rolling billing periods preserve 29/30/31 anchors, local time and leap years', () => {
  assert.deepEqual(
    computeRollingBillingPeriod({
      anchorAt: '2027-01-31T02:15:00.000Z',
      at: '2027-02-28T03:00:00.000Z',
      timeZone: 'Asia/Shanghai'
    }),
    {
      index: 1,
      anchorDay: 31,
      startsAt: '2027-02-28T02:15:00.000Z',
      endsAt: '2027-03-31T02:15:00.000Z'
    }
  );
  assert.deepEqual(
    computeRollingBillingPeriod({
      anchorAt: '2028-01-31T02:15:00.000Z',
      at: '2028-02-29T02:15:00.000Z',
      timeZone: 'Asia/Shanghai'
    }),
    {
      index: 1,
      anchorDay: 31,
      startsAt: '2028-02-29T02:15:00.000Z',
      endsAt: '2028-03-31T02:15:00.000Z'
    }
  );
  for (const day of [29, 30, 31]) {
    const anchor = `2027-01-${day}T15:45:00.000Z`;
    const period = computeRollingBillingPeriod({
      anchorAt: anchor,
      at: '2027-03-15T00:00:00.000Z',
      timeZone: 'Asia/Shanghai'
    });
    assert.equal(period.anchorDay, day);
    assert.match(period.startsAt, /^2027-02-2[89]T15:45:00\.000Z$/);
    assert.equal(period.endsAt, `2027-03-${day}T15:45:00.000Z`);
  }
});

test('activation grants exactly one default 1000-credit batch per rolling period', () => {
  const store = creditStore();
  activateTenantCreditBilling(store, PLATFORM, {
    organizationId: 'org_a',
    planId: 'plan_default',
    billingEffectiveAt: '2026-08-02T02:00:00.000Z',
    timeZone: 'Asia/Shanghai',
    now: '2026-08-02T02:00:00.000Z'
  });
  ensureCurrentCreditPeriod(store, ORG_ADMIN, { now: '2026-08-10T00:00:00.000Z' });
  ensureCurrentCreditPeriod(store, ORG_ADMIN, { now: '2026-08-10T00:00:00.000Z' });

  assert.equal(store.tenantCreditPeriods.length, 1);
  assert.equal(store.tenantCreditBatches.length, 1);
  assert.equal(store.tenantCreditBatches[0].grantedCredits, 1000);
  assert.equal(getTenantCreditSummary(store, ORG_ADMIN, { now: '2026-08-10T00:00:00.000Z' }).availableCredits, 1000);
  assert.equal(listTenantCreditLedger(store, ORG_ADMIN).filter((item) => item.action === 'cycle_granted').length, 1);
});

test('activation rejects a legacy active plan whose task entitlements are incomplete', () => {
  const store = creditStore();
  store.platformPlans[0].enabledAgentIds = [];
  assert.throws(() => activateTenantCreditBilling(store, PLATFORM, {
    organizationId: 'org_a',
    planId: 'plan_default',
    billingEffectiveAt: '2026-08-02T02:00:00.000Z',
    now: '2026-08-02T02:00:00.000Z'
  }), { code: 'T81_PLAN_ENTITLEMENTS_INCOMPLETE' });
  assert.equal(store.tenantPlanBindings.length, 0);
  assert.equal(store.tenantCreditPeriods.length, 0);
});

test('root-task reservations are idempotent and lifecycle transitions never double charge', () => {
  const store = activeCreditStore();
  const first = reserveRootTaskCredit(store, STAFF, {
    rootTaskId: 'task_a',
    enterpriseId: 'enterprise_a',
    idempotencyKey: 'root:task_a',
    now: '2026-08-03T00:00:00.000Z'
  });
  const replay = reserveRootTaskCredit(store, STAFF, {
    rootTaskId: 'task_a',
    enterpriseId: 'enterprise_a',
    idempotencyKey: 'root:task_a',
    now: '2026-08-03T00:00:01.000Z'
  });
  assert.equal(first.reservation.id, replay.reservation.id);
  assert.equal(getTenantCreditSummary(store, ORG_ADMIN, { now: '2026-08-03T00:00:01.000Z' }).reservedCredits, 1);

  addRootTask(store, 'task_a');
  transitionRootTaskCredit(store, STAFF, {
    rootTaskId: 'task_a',
    toStatus: 'consumed',
    linkedTaskId: 'task_a',
    now: '2026-08-03T00:01:00.000Z'
  });
  transitionRootTaskCredit(store, STAFF, {
    rootTaskId: 'task_a',
    toStatus: 'consumed',
    linkedTaskId: 'task_a',
    now: '2026-08-03T00:02:00.000Z'
  });
  assert.equal(getTenantCreditSummary(store, ORG_ADMIN, { now: '2026-08-03T00:02:00.000Z' }).consumedCredits, 1);
  assert.equal(getTenantCreditSummary(store, ORG_ADMIN, { now: '2026-08-03T00:02:00.000Z' }).availableCredits, 999);
  assert.equal(listTenantCreditLedger(store, ORG_ADMIN).filter((item) => item.action === 'consumed').length, 1);
});

test('a safely released root can be re-reserved and consumed once by the same idempotent retry', () => {
  const store = activeCreditStore();
  reserveRootTaskCredit(store, STAFF, {
    rootTaskId: 'task_safe_retry',
    enterpriseId: 'enterprise_a',
    idempotencyKey: 'root:task_safe_retry',
    taskCreatedAt: '2026-08-03T00:00:00.000Z',
    now: '2026-08-03T00:00:00.000Z'
  });
  transitionRootTaskCredit(store, STAFF, {
    rootTaskId: 'task_safe_retry',
    toStatus: 'released_safe',
    reason: 'synthetic construction failure',
    now: '2026-08-03T00:01:00.000Z'
  });
  const retry = reserveRootTaskCredit(store, STAFF, {
    rootTaskId: 'task_safe_retry',
    enterpriseId: 'enterprise_a',
    idempotencyKey: 'root:task_safe_retry',
    taskCreatedAt: '2026-08-03T00:00:00.000Z',
    now: '2026-08-03T00:02:00.000Z'
  });
  assert.equal(retry.retried, true);
  assert.equal(retry.reservation.status, 'reserved');
  assert.equal(retry.reservation.taskCreatedAt, '2026-08-03T00:00:00.000Z');
  assert.equal(retry.reservation.updatedAt, '2026-08-03T00:02:00.000Z');
  assert.equal(retry.reservation.attemptCount, 2);
  const reservedEntries = listTenantCreditLedger(store, ORG_ADMIN)
    .filter((item) => item.rootTaskId === 'task_safe_retry' && item.action === 'reserved');
  assert.equal(reservedEntries.length, 2);
  assert.equal(new Set(reservedEntries.map((item) => item.id)).size, 2);
  assert.deepEqual(
    reservedEntries.map((item) => item.createdAt).sort(),
    ['2026-08-03T00:00:00.000Z', '2026-08-03T00:02:00.000Z']
  );
  addRootTask(store, 'task_safe_retry');
  transitionRootTaskCredit(store, STAFF, {
    rootTaskId: 'task_safe_retry',
    toStatus: 'consumed',
    linkedTaskId: 'task_safe_retry',
    now: '2026-08-03T00:03:00.000Z'
  });
  assert.equal(getTenantCreditSummary(store, ORG_ADMIN, { now: '2026-08-03T00:04:00.000Z' }).consumedCredits, 1);
  assert.equal(getTenantCreditSummary(store, ORG_ADMIN, { now: '2026-08-03T00:04:00.000Z' }).availableCredits, 999);
  assert.equal(listTenantCreditLedger(store, ORG_ADMIN).filter((item) => item.action === 'consumed').length, 1);
});

test('stale caller timestamps cannot move a safe retry lifecycle backward or collapse its ledger', () => {
  const store = activeCreditStore();
  reserveRootTaskCredit(store, STAFF, {
    rootTaskId: 'task_stale_retry_clock',
    enterpriseId: 'enterprise_a',
    idempotencyKey: 'root:task_stale_retry_clock',
    taskCreatedAt: '2026-08-03T00:00:00.000Z',
    now: '2026-08-03T00:00:00.000Z'
  });
  transitionRootTaskCredit(store, STAFF, {
    rootTaskId: 'task_stale_retry_clock',
    toStatus: 'released_safe',
    reason: 'synthetic first attempt failure',
    now: '2026-08-03T00:02:00.000Z'
  });

  const retry = reserveRootTaskCredit(store, STAFF, {
    rootTaskId: 'task_stale_retry_clock',
    enterpriseId: 'enterprise_a',
    idempotencyKey: 'root:task_stale_retry_clock',
    taskCreatedAt: '2026-08-03T00:00:00.000Z',
    now: '2026-08-03T00:00:00.000Z'
  });
  assert.ok(Date.parse(retry.reservation.updatedAt) > Date.parse('2026-08-03T00:02:00.000Z'));

  addRootTask(store, 'task_stale_retry_clock');
  const consumed = transitionRootTaskCredit(store, STAFF, {
    rootTaskId: 'task_stale_retry_clock',
    toStatus: 'consumed',
    linkedTaskId: 'task_stale_retry_clock',
    now: '2026-08-03T00:00:00.000Z'
  });
  assert.ok(Date.parse(consumed.reservation.updatedAt) > Date.parse(retry.reservation.updatedAt));
  const entries = listTenantCreditLedger(store, ORG_ADMIN)
    .filter((item) => item.rootTaskId === 'task_stale_retry_clock');
  assert.deepEqual(entries.map((item) => item.action).sort(), [
    'consumed',
    'released_safe',
    'reserved',
    'reserved'
  ]);
  assert.equal(new Set(entries.map((item) => item.id)).size, entries.length);
});

test('reservation can release safely or freeze unknown, and only consumed credits can be reversed', () => {
  const store = activeCreditStore();
  for (const [rootTaskId, toStatus] of [
    ['task_release', 'released_safe'],
    ['task_unknown', 'unknown'],
    ['task_reverse', 'consumed']
  ]) {
    reserveRootTaskCredit(store, STAFF, {
      rootTaskId,
      enterpriseId: 'enterprise_a',
      idempotencyKey: `root:${rootTaskId}`,
      now: '2026-08-03T00:00:00.000Z'
    });
    if (toStatus === 'consumed') addRootTask(store, rootTaskId);
    transitionRootTaskCredit(store, STAFF, {
      rootTaskId,
      toStatus,
      linkedTaskId: toStatus === 'consumed' ? rootTaskId : null,
      reason: `${toStatus} test`,
      now: '2026-08-03T00:01:00.000Z'
    });
  }
  assert.equal(getTenantCreditSummary(store, ORG_ADMIN).unknownCredits, 1);
  assert.equal(getTenantCreditSummary(store, ORG_ADMIN).reservedCredits, 1);
  assert.throws(
    () => reverseConsumedRootTaskCredit(store, PLATFORM, {
      organizationId: 'org_a', rootTaskId: 'task_unknown', reason: 'invalid reverse'
    }),
    { code: 'T81_CREDIT_REVERSAL_NOT_CONSUMED' }
  );
  reverseConsumedRootTaskCredit(store, PLATFORM, {
    organizationId: 'org_a',
    rootTaskId: 'task_reverse',
    reason: 'approved correction',
    now: '2026-08-03T00:02:00.000Z'
  });
  assert.equal(getTenantCreditSummary(store, ORG_ADMIN).consumedCredits, 0);
  assert.equal(store.tenantCreditReservations.find((item) => item.rootTaskId === 'task_reverse').status, 'reversed');
});

test('fixed top-ups consume earliest expiry first and reject arbitrary amounts', () => {
  const store = activeCreditStore();
  assert.throws(
    () => topUpTenantCredits(store, PLATFORM, {
      organizationId: 'org_a', credits: 123, reason: 'invalid'
    }),
    { code: 'T81_TOP_UP_AMOUNT_INVALID' }
  );
  topUpTenantCredits(store, PLATFORM, {
    organizationId: 'org_a',
    credits: 100,
    reason: 'approved short batch',
    idempotencyKey: 'topup:short',
    expiresAt: '2026-08-10T00:00:00.000Z',
    now: '2026-08-03T00:00:00.000Z'
  });
  topUpTenantCredits(store, PLATFORM, {
    organizationId: 'org_a',
    credits: 500,
    reason: 'approved long batch',
    idempotencyKey: 'topup:long',
    expiresAt: '2026-08-20T00:00:00.000Z',
    now: '2026-08-03T00:00:00.000Z'
  });
  const reserved = reserveRootTaskCredit(store, STAFF, {
    rootTaskId: 'task_fifo',
    enterpriseId: 'enterprise_a',
    idempotencyKey: 'root:task_fifo',
    now: '2026-08-03T01:00:00.000Z'
  }).reservation;
  const firstBatch = store.tenantCreditBatches.find((item) => item.id === reserved.allocations[0].batchId);
  assert.equal(firstBatch.source, 'top_up');
  assert.equal(firstBatch.idempotencyKey, 'topup:short');
});

test('staff limits and tenant boundaries are enforced without transferring credit ownership', () => {
  const store = activeCreditStore();
  setTenantUserCreditLimit(store, ORG_ADMIN, {
    userId: 'staff_a',
    limit: 1,
    now: '2026-08-03T00:00:00.000Z'
  });
  reserveRootTaskCredit(store, STAFF, {
    rootTaskId: 'task_limit_1',
    enterpriseId: 'enterprise_a',
    idempotencyKey: 'root:task_limit_1',
    now: '2026-08-03T00:01:00.000Z'
  });
  assert.throws(
    () => reserveRootTaskCredit(store, STAFF, {
      rootTaskId: 'task_limit_2',
      enterpriseId: 'enterprise_a',
      idempotencyKey: 'root:task_limit_2',
      now: '2026-08-03T00:02:00.000Z'
    }),
    { code: 'T81_USER_CREDIT_LIMIT_EXCEEDED' }
  );
  assert.throws(
    () => getTenantCreditSummary(store, {
      organizationId: 'org_b', actorUserId: 'admin_b', roles: ['organization_admin']
    }, { organizationId: 'org_a' }),
    { code: 'T81_CROSS_TENANT_FORBIDDEN' }
  );
  assert.equal(store.tenantCreditBatches.every((item) => item.organizationId === 'org_a'), true);
});

test('billing activation is non-retroactive, disabling blocks only new roots, and provider costs stay separate', () => {
  const store = creditStore();
  activateTenantCreditBilling(store, PLATFORM, {
    organizationId: 'org_a',
    planId: 'plan_default',
    billingEffectiveAt: '2026-08-05T00:00:00.000Z',
    now: '2026-08-05T00:00:00.000Z'
  });
  const historical = reserveRootTaskCredit(store, STAFF, {
    rootTaskId: 'task_old',
    enterpriseId: 'enterprise_a',
    idempotencyKey: 'root:task_old',
    taskCreatedAt: '2026-08-04T23:59:59.000Z',
    now: '2026-08-05T00:00:00.000Z'
  });
  assert.equal(historical.billingApplied, false);

  recordProviderCost(store, STAFF, {
    taskId: 'task_old',
    enterpriseId: 'enterprise_a',
    provider: 'fictional-provider',
    capability: 'ocr',
    outcome: 'success',
    units: 3,
    costMicros: 1250,
    now: '2026-08-05T00:01:00.000Z'
  });
  assert.equal(store.externalProviderCostRecords.length, 1);
  assert.equal(listTenantCreditLedger(store, ORG_ADMIN).some((item) => item.resourceType === 'provider_cost'), false);

  store.tenantPlanBindings[0].billingStatus = 'disabled';
  assert.throws(
    () => reserveRootTaskCredit(store, STAFF, {
      rootTaskId: 'task_disabled',
      enterpriseId: 'enterprise_a',
      idempotencyKey: 'root:task_disabled',
      taskCreatedAt: '2026-08-06T00:00:00.000Z'
    }),
    { code: 'T81_BILLING_DISABLED' }
  );
});

function creditStore() {
  return {
    organizations: [
      { id: 'org_a', status: 'active' },
      { id: 'org_b', status: 'active' }
    ],
    enterprises: [
      { id: 'enterprise_a', organizationId: 'org_a', status: 'active' }
    ],
    users: [
      { id: 'admin_a', organizationId: 'org_a', status: 'active', roles: ['organization_admin'] },
      { id: 'staff_a', organizationId: 'org_a', status: 'active', roles: ['accounting_operator'] }
    ],
    platformPlans: [{
      id: 'plan_default',
      name: '默认套餐',
      status: 'active',
      enabledAgentIds: ['invoice-agent'],
      workflowIds: ['invoice_application_review'],
      knowledgeCollectionIds: ['platform-common-knowledge-v1'],
      cycleCredits: 1000,
      cycleRollover: false,
      staffLimit: 5,
      enterpriseLimit: 100
    }],
    tenantPlanBindings: [],
    tenantCreditPeriods: [],
    tenantCreditBatches: [],
    tenantCreditUserLimits: [],
    tenantCreditReservations: [],
    tenantCreditLedger: [],
    externalProviderCostRecords: [],
    taxTasks: [],
    auditLogs: []
  };
}

function activeCreditStore() {
  const store = creditStore();
  activateTenantCreditBilling(store, PLATFORM, {
    organizationId: 'org_a',
    planId: 'plan_default',
    billingEffectiveAt: '2026-08-02T00:00:00.000Z',
    now: '2026-08-02T00:00:00.000Z'
  });
  ensureCurrentCreditPeriod(store, ORG_ADMIN, { now: '2026-08-03T00:00:00.000Z' });
  return store;
}

function addRootTask(store, rootTaskId) {
  store.taxTasks.push({
    id: rootTaskId,
    organizationId: 'org_a',
    enterpriseId: 'enterprise_a'
  });
}

test('self-hosted organization without a plan reserves no credits', () => {
  const store = creditStore();
  store.tenantPlanBindings = [];
  const result = reserveRootTaskCredit(store, ORG_ADMIN, {
    rootTaskId: 'local-task', enterpriseId: 'enterprise_a', idempotencyKey: 'local-task-1'
  });
  assert.deepEqual(result, { ok: true, billingApplied: false, reservation: null });
  assert.equal(store.tenantCreditReservations.length, 0);
  assert.equal(store.tenantCreditLedger.length, 0);
});
