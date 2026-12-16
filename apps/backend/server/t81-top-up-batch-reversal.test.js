import test from 'node:test';
import assert from 'node:assert/strict';
import {
  activateTenantCreditBilling,
  ensureCurrentCreditPeriod,
  getTenantCreditSummary,
  reserveRootTaskCredit,
  reverseTopUpCreditBatch,
  topUpTenantCredits,
  transitionRootTaskCredit,
  validateCreditStoreInvariants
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

test('an unused top-up is fully reversed without deleting its batch or grant ledger', () => {
  const store = activeCreditStore();
  const granted = topUp(store, {
    idempotencyKey: 'topup:unused',
    reason: 'temporary launch buffer'
  });
  const originalGrant = structuredClone(store.tenantCreditLedger.find((item) => (
    item.action === 'top_up_granted' && item.batchId === granted.batch.id
  )));

  const result = reverseTopUpCreditBatch(store, PLATFORM, {
    organizationId: 'org_a',
    batchId: granted.batch.id,
    reason: 'launch buffer cancelled',
    now: '2026-08-03T01:00:00.000Z'
  });

  const batch = store.tenantCreditBatches.find((item) => item.id === granted.batch.id);
  assert.equal(result.replayed, false);
  assert.equal(result.reversedCredits, 100);
  assert.equal(result.blockedReservedCredits, 0);
  assert.equal(result.reversalMode, 'full');
  assert.deepEqual({
    source: batch.source,
    grantedCredits: batch.grantedCredits,
    remainingCredits: batch.remainingCredits
  }, { source: 'top_up', grantedCredits: 100, remainingCredits: 0 });
  assert.deepEqual(
    store.tenantCreditLedger.find((item) => item.id === originalGrant.id),
    originalGrant
  );
  assert.equal(store.tenantCreditBatches.filter((item) => item.id === batch.id).length, 1);
  assert.deepEqual({
    action: result.reversal.action,
    batchId: result.reversal.batchId,
    resourceType: result.reversal.resourceType,
    resourceId: result.reversal.resourceId,
    credits: result.reversal.credits,
    reason: result.reversal.reason
  }, {
    action: 'reversed',
    batchId: batch.id,
    resourceType: 'credit_batch',
    resourceId: batch.id,
    credits: 100,
    reason: 'launch buffer cancelled'
  });
  const audit = store.auditLogs.find((item) => (
    item.action === 't81.credits.top_up_reversed' && item.resourceId === batch.id
  ));
  assert.deepEqual(audit.details, {
    organizationId: 'org_a',
    batchId: batch.id,
    grantedCredits: 100,
    consumedCredits: 0,
    reservedCredits: 0,
    reversedCredits: 100,
    reversalMode: 'full',
    reason: 'launch buffer cancelled'
  });
  assert.equal(validateCreditStoreInvariants(store).totals.reversedBatchCredits, 100);
});

test('a partially consumed top-up reverses only its unused balance and remains auditable', () => {
  const store = activeCreditStore();
  expireCycleBatch(store);
  const granted = topUp(store, {
    idempotencyKey: 'topup:partial',
    reason: 'temporary migration buffer'
  });
  for (let index = 1; index <= 3; index += 1) {
    const rootTaskId = `partial_task_${index}`;
    reserveRootTaskCredit(store, STAFF, {
      rootTaskId,
      enterpriseId: 'enterprise_a',
      idempotencyKey: `root:${rootTaskId}`,
      now: '2026-08-03T00:10:00.000Z'
    });
    store.taxTasks.push({
      id: rootTaskId,
      organizationId: 'org_a',
      enterpriseId: 'enterprise_a'
    });
    transitionRootTaskCredit(store, STAFF, {
      rootTaskId,
      toStatus: 'consumed',
      linkedTaskId: rootTaskId,
      now: '2026-08-03T00:11:00.000Z'
    });
  }

  const result = reverseTopUpCreditBatch(store, PLATFORM, {
    organizationId: 'org_a',
    batchId: granted.batch.id,
    reason: 'unused migration buffer reclaimed',
    now: '2026-08-03T01:00:00.000Z'
  });

  const batch = store.tenantCreditBatches.find((item) => item.id === granted.batch.id);
  assert.equal(result.reversalMode, 'available_only');
  assert.equal(result.reversedCredits, 97);
  assert.equal(batch.remainingCredits, 0);
  assert.equal(result.reversal.credits, 97);
  assert.equal(
    store.tenantCreditLedger.filter((item) => (
      item.action === 'consumed' && item.batchId === null
    )).length,
    3
  );
  const invariants = validateCreditStoreInvariants(store);
  assert.deepEqual({
    consumedCredits: invariants.totals.consumedCredits,
    reversedBatchCredits: invariants.totals.reversedBatchCredits
  }, { consumedCredits: 3, reversedBatchCredits: 97 });
});

test('a reversal preserves active reservations, never creates negative availability, and closes the batch to new work', () => {
  const store = activeCreditStore();
  expireCycleBatch(store);
  const granted = topUp(store, {
    idempotencyKey: 'topup:reserved',
    reason: 'temporary support buffer'
  });
  reserveRootTaskCredit(store, STAFF, {
    rootTaskId: 'reserved_before_reversal',
    enterpriseId: 'enterprise_a',
    idempotencyKey: 'root:reserved_before_reversal',
    now: '2026-08-03T00:10:00.000Z'
  });

  const result = reverseTopUpCreditBatch(store, PLATFORM, {
    organizationId: 'org_a',
    batchId: granted.batch.id,
    reason: 'support buffer cancelled while task is pending',
    now: '2026-08-03T01:00:00.000Z'
  });
  const batch = store.tenantCreditBatches.find((item) => item.id === granted.batch.id);

  assert.equal(result.reversedCredits, 99);
  assert.equal(result.blockedReservedCredits, 1);
  assert.equal(result.reversalMode, 'available_only');
  assert.deepEqual({
    remainingCredits: batch.remainingCredits,
    reservedCredits: batch.reservedCredits
  }, { remainingCredits: 1, reservedCredits: 1 });
  assert.equal(getTenantCreditSummary(store, ORG_ADMIN, {
    now: '2026-08-03T01:01:00.000Z'
  }).availableCredits, 0);

  transitionRootTaskCredit(store, STAFF, {
    rootTaskId: 'reserved_before_reversal',
    toStatus: 'released_safe',
    reason: 'task failed safely after batch reversal',
    now: '2026-08-03T01:02:00.000Z'
  });
  assert.deepEqual({
    remainingCredits: batch.remainingCredits,
    reservedCredits: batch.reservedCredits
  }, { remainingCredits: 1, reservedCredits: 0 });
  assert.equal(getTenantCreditSummary(store, ORG_ADMIN, {
    now: '2026-08-03T01:03:00.000Z'
  }).availableCredits, 0);
  assert.throws(() => reserveRootTaskCredit(store, STAFF, {
    rootTaskId: 'new_task_after_batch_reversal',
    enterpriseId: 'enterprise_a',
    idempotencyKey: 'root:new_task_after_batch_reversal',
    now: '2026-08-03T01:04:00.000Z'
  }), { code: 'T81_CREDITS_INSUFFICIENT' });
  validateCreditStoreInvariants(store);
});

test('a reversed top-up remains permanently closed after reserved release and a 5000-row ledger reload window', () => {
  const store = activeCreditStore();
  expireCycleBatch(store);
  const granted = topUp(store, {
    idempotencyKey: 'topup:reload-window',
    reason: 'temporary reload buffer'
  });
  reserveRootTaskCredit(store, STAFF, {
    rootTaskId: 'reserved_before_reload_window',
    enterpriseId: 'enterprise_a',
    idempotencyKey: 'root:reserved_before_reload_window',
    taskCreatedAt: '2026-08-03T00:10:00.000Z',
    now: '2026-08-03T00:10:00.000Z'
  });
  reverseTopUpCreditBatch(store, PLATFORM, {
    organizationId: 'org_a',
    batchId: granted.batch.id,
    reason: 'reload buffer cancelled',
    now: '2026-08-03T01:00:00.000Z'
  });
  transitionRootTaskCredit(store, STAFF, {
    rootTaskId: 'reserved_before_reload_window',
    toStatus: 'released_safe',
    reason: 'safe failure after reversal',
    now: '2026-08-03T01:01:00.000Z'
  });

  const batch = store.tenantCreditBatches.find((item) => item.id === granted.batch.id);
  assert.equal(batch.status, 'reversed');
  assert.equal(batch.reversedCredits, 99);
  assert.equal(batch.reversalReason, 'reload buffer cancelled');

  store.tenantCreditLedger = Array.from({ length: 5000 }, (_, index) => ({
    id: `newer_ledger_${index}`,
    organizationId: 'org_a',
    enterpriseId: null,
    periodId: null,
    batchId: null,
    reservationId: null,
    rootTaskId: null,
    action: 'cycle_granted',
    credits: 1,
    actorUserId: 'system',
    resourceType: 'scale_boundary',
    resourceId: `newer_${index}`,
    reason: '',
    createdAt: `2026-08-04T${String(Math.floor(index / 3600)).padStart(2, '0')}:${String(Math.floor(index / 60) % 60).padStart(2, '0')}:${String(index % 60).padStart(2, '0')}.000Z`
  }));

  assert.equal(getTenantCreditSummary(store, ORG_ADMIN, {
    now: '2026-08-05T00:00:00.000Z'
  }).availableCredits, 0);
  assert.throws(() => reserveRootTaskCredit(store, STAFF, {
    rootTaskId: 'must_not_revive_after_reload',
    enterpriseId: 'enterprise_a',
    idempotencyKey: 'root:must_not_revive_after_reload',
    now: '2026-08-05T00:00:00.000Z'
  }), { code: 'T81_CREDITS_INSUFFICIENT' });
});

test('a fully reserved top-up fails closed without creating a zero-credit reversal', () => {
  const store = activeCreditStore();
  expireCycleBatch(store);
  const granted = topUp(store, {
    idempotencyKey: 'topup:fully-reserved',
    reason: 'large pending batch'
  });
  for (let index = 1; index <= 100; index += 1) {
    reserveRootTaskCredit(store, STAFF, {
      rootTaskId: `fully_reserved_${index}`,
      enterpriseId: 'enterprise_a',
      idempotencyKey: `root:fully_reserved_${index}`,
      now: '2026-08-03T00:10:00.000Z'
    });
  }
  const before = snapshotCredits(store);

  assert.throws(() => reverseTopUpCreditBatch(store, PLATFORM, {
    organizationId: 'org_a',
    batchId: granted.batch.id,
    reason: 'cannot revoke allocated credits',
    now: '2026-08-03T01:00:00.000Z'
  }), { code: 'T81_TOP_UP_REVERSAL_NO_AVAILABLE_CREDITS' });
  assert.deepEqual(snapshotCredits(store), before);
  validateCreditStoreInvariants(store);
});

test('top-up batch reversal is tenant scoped, idempotent for the same reason, and conflicts on a changed reason', () => {
  const store = activeCreditStore();
  const granted = topUp(store, {
    idempotencyKey: 'topup:replay',
    reason: 'temporary sales buffer'
  });
  const beforeCrossTenant = snapshotCredits(store);

  assert.throws(() => reverseTopUpCreditBatch(store, PLATFORM, {
    organizationId: 'org_b',
    batchId: granted.batch.id,
    reason: 'cross-tenant attempt',
    now: '2026-08-03T01:00:00.000Z'
  }), { code: 'T81_TOP_UP_REVERSAL_BATCH_NOT_FOUND' });
  assert.deepEqual(snapshotCredits(store), beforeCrossTenant);

  const first = reverseTopUpCreditBatch(store, PLATFORM, {
    organizationId: 'org_a',
    batchId: granted.batch.id,
    reason: 'approved sales buffer reversal',
    now: '2026-08-03T01:01:00.000Z'
  });
  const afterFirst = snapshotCredits(store);
  const replay = reverseTopUpCreditBatch(store, PLATFORM, {
    organizationId: 'org_a',
    batchId: granted.batch.id,
    reason: 'approved sales buffer reversal',
    now: '2026-08-03T01:02:00.000Z'
  });
  assert.equal(first.replayed, false);
  assert.equal(replay.replayed, true);
  assert.equal(replay.reversal.id, first.reversal.id);
  assert.deepEqual(snapshotCredits(store), afterFirst);

  assert.throws(() => reverseTopUpCreditBatch(store, PLATFORM, {
    organizationId: 'org_a',
    batchId: granted.batch.id,
    reason: 'changed reversal reason',
    now: '2026-08-03T01:03:00.000Z'
  }), { code: 'T81_TOP_UP_REVERSAL_CONFLICT' });
  assert.deepEqual(snapshotCredits(store), afterFirst);
});

test('cycle grants cannot be targeted by the top-up reversal command', () => {
  const store = activeCreditStore();
  const cycleBatch = store.tenantCreditBatches.find((item) => item.source === 'cycle');
  const before = snapshotCredits(store);

  assert.throws(() => reverseTopUpCreditBatch(store, PLATFORM, {
    organizationId: 'org_a',
    batchId: cycleBatch.id,
    reason: 'invalid target',
    now: '2026-08-03T01:00:00.000Z'
  }), { code: 'T81_TOP_UP_REVERSAL_BATCH_NOT_FOUND' });
  assert.deepEqual(snapshotCredits(store), before);
});

function activeCreditStore() {
  const store = {
    organizations: [
      { id: 'org_a', status: 'active' },
      { id: 'org_b', status: 'active' }
    ],
    enterprises: [
      { id: 'enterprise_a', organizationId: 'org_a', status: 'active' }
    ],
    users: [
      { id: 'admin_a', organizationId: 'org_a', status: 'active' },
      { id: 'staff_a', organizationId: 'org_a', status: 'active' }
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
  activateTenantCreditBilling(store, PLATFORM, {
    organizationId: 'org_a',
    planId: 'plan_default',
    billingEffectiveAt: '2026-08-02T00:00:00.000Z',
    now: '2026-08-02T00:00:00.000Z'
  });
  ensureCurrentCreditPeriod(store, ORG_ADMIN, { now: '2026-08-03T00:00:00.000Z' });
  return store;
}

function topUp(store, overrides = {}) {
  return topUpTenantCredits(store, PLATFORM, {
    organizationId: 'org_a',
    credits: 100,
    idempotencyKey: overrides.idempotencyKey,
    reason: overrides.reason,
    expiresAt: '2026-08-20T00:00:00.000Z',
    now: '2026-08-03T00:00:00.000Z'
  });
}

function expireCycleBatch(store) {
  const cycleBatch = store.tenantCreditBatches.find((item) => item.source === 'cycle');
  cycleBatch.expiresAt = '2026-08-03T00:00:00.000Z';
}

function snapshotCredits(store) {
  return structuredClone({
    batches: store.tenantCreditBatches,
    reservations: store.tenantCreditReservations,
    ledger: store.tenantCreditLedger,
    auditLogs: store.auditLogs
  });
}
