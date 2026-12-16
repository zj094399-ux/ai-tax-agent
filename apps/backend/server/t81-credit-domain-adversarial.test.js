import test from 'node:test';
import assert from 'node:assert/strict';
import {
  activateTenantCreditBilling,
  disableTenantCreditBilling,
  ensureCurrentCreditPeriod,
  getTenantCreditSummary,
  getUserCreditUsage,
  listProviderCosts,
  listTenantUserCreditUsage,
  listTenantCreditLedger,
  recordProviderCost,
  reserveRootTaskCredit,
  reverseConsumedRootTaskCredit,
  setTenantUserCreditLimit,
  topUpTenantCredits,
  toEnterpriseBillingError,
  toEnterpriseTaskBillingView,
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
  roles: ['finance_operator']
});
const PEER_STAFF = Object.freeze({
  organizationId: 'org_a',
  actorUserId: 'staff_peer',
  roles: ['finance_operator']
});
const CUSTOMER = Object.freeze({
  organizationId: 'org_a',
  actorUserId: 'customer_a',
  roles: ['enterprise_user'],
  allowedEnterpriseIds: ['enterprise_a']
});

test('top-up idempotency binds amount, reason and requested expiry; invalid numeric amounts fail closed', () => {
  const store = activeCreditStore();
  const input = {
    organizationId: 'org_a',
    credits: 100,
    reason: 'approved capacity buffer',
    idempotencyKey: 'topup:expiry-bound',
    expiresAt: '2026-08-20T00:00:00.000Z',
    now: '2026-08-03T00:00:00.000Z'
  };
  const first = topUpTenantCredits(store, PLATFORM, input);
  const replay = topUpTenantCredits(store, PLATFORM, {
    ...input,
    now: '2026-08-03T00:01:00.000Z'
  });
  assert.equal(replay.replayed, true);
  assert.equal(replay.batch.id, first.batch.id);
  assert.throws(
    () => topUpTenantCredits(store, PLATFORM, {
      ...input,
      expiresAt: '2026-08-21T00:00:00.000Z'
    }),
    { code: 'T81_IDEMPOTENCY_KEY_REUSE_CONFLICT' }
  );
  for (const credits of [0, -100, 100.5, Number.NaN, '100.5']) {
    assert.throws(
      () => topUpTenantCredits(store, PLATFORM, {
        organizationId: 'org_a',
        credits,
        reason: 'invalid amount',
        idempotencyKey: `invalid:${String(credits)}`
      }),
      { code: 'T81_TOP_UP_AMOUNT_INVALID' }
    );
  }
  assert.throws(
    () => setTenantUserCreditLimit(store, ORG_ADMIN, { userId: 'staff_a', limit: -1 }),
    { code: 'T81_USER_LIMIT_INVALID' }
  );
  assert.throws(
    () => setTenantUserCreditLimit(store, ORG_ADMIN, { userId: 'staff_a', limit: 1.5 }),
    { code: 'T81_USER_LIMIT_INVALID' }
  );
  assert.equal(setTenantUserCreditLimit(store, ORG_ADMIN, { userId: 'staff_a', limit: 0 }).userLimit.limit, 0);

  const noSideEffectStore = creditStore();
  activateTenantCreditBilling(noSideEffectStore, PLATFORM, {
    organizationId: 'org_a',
    planId: 'plan_default',
    billingEffectiveAt: '2026-08-01T00:00:00.000Z',
    now: '2026-08-01T00:00:00.000Z'
  });
  assert.throws(
    () => topUpTenantCredits(noSideEffectStore, PLATFORM, {
      organizationId: 'org_a',
      credits: 100,
      reason: 'expired request',
      idempotencyKey: 'topup:expired-no-side-effect',
      expiresAt: '2026-08-03T00:00:00.000Z',
      now: '2026-08-03T00:00:00.000Z'
    }),
    { code: 'T81_TOP_UP_EXPIRY_INVALID' }
  );
  assert.deepEqual({
    periods: noSideEffectStore.tenantCreditPeriods.length,
    batches: noSideEffectStore.tenantCreditBatches.length,
    ledger: noSideEffectStore.tenantCreditLedger.length
  }, { periods: 0, batches: 0, ledger: 0 });
});

test('root-task idempotency rejects a different actor and tenant or enterprise tampering', () => {
  const store = activeCreditStore();
  reserveRootTaskCredit(store, STAFF, {
    rootTaskId: 'root_bound',
    enterpriseId: 'enterprise_a',
    idempotencyKey: 'root:bound',
    now: '2026-08-03T00:00:00.000Z'
  });
  assert.throws(
    () => reserveRootTaskCredit(store, PEER_STAFF, {
      rootTaskId: 'root_bound',
      enterpriseId: 'enterprise_a',
      idempotencyKey: 'root:bound',
      now: '2026-08-03T00:00:01.000Z'
    }),
    { code: 'T81_ROOT_TASK_IDEMPOTENCY_CONFLICT' }
  );
  assert.throws(
    () => reserveRootTaskCredit(store, STAFF, {
      organizationId: 'org_b',
      rootTaskId: 'root_tampered_org',
      enterpriseId: 'enterprise_b',
      idempotencyKey: 'root:tampered-org'
    }),
    { code: 'T81_CROSS_TENANT_FORBIDDEN' }
  );
  assert.throws(
    () => reserveRootTaskCredit(store, STAFF, {
      rootTaskId: 'root_tampered_enterprise',
      enterpriseId: 'enterprise_b',
      idempotencyKey: 'root:tampered-enterprise'
    }),
    { code: 'T81_ENTERPRISE_NOT_FOUND' }
  );
  assert.equal(store.tenantCreditReservations.length, 1);
});

test('reserved consumption rejects a linked task different from the reserved root', () => {
  const rootTaskId = 'root_reserved_link_mismatch';
  const store = reservedCreditStore(rootTaskId);
  addTaxTask(store, {
    id: rootTaskId,
    organizationId: 'org_a',
    enterpriseId: 'enterprise_a'
  });
  addTaxTask(store, {
    id: 'different_reserved_task_same_scope',
    organizationId: 'org_a',
    enterpriseId: 'enterprise_a'
  });

  assert.throws(
    () => transitionRootTaskCredit(store, STAFF, {
      rootTaskId,
      toStatus: 'consumed',
      linkedTaskId: 'different_reserved_task_same_scope'
    }),
    { code: 'T81_LINKED_TASK_INVALID' }
  );
  assert.equal(findReservation(store, rootTaskId).status, 'reserved');
});

test('reserved consumption rejects a missing root task', () => {
  const rootTaskId = 'root_reserved_task_missing';
  const store = reservedCreditStore(rootTaskId);

  assert.throws(
    () => transitionRootTaskCredit(store, STAFF, {
      rootTaskId,
      toStatus: 'consumed',
      linkedTaskId: rootTaskId
    }),
    { code: 'T81_LINKED_TASK_INVALID' }
  );
  assert.equal(findReservation(store, rootTaskId).status, 'reserved');
});

test('reserved consumption rejects a root task from another enterprise', () => {
  const rootTaskId = 'root_reserved_enterprise_mismatch';
  const store = reservedCreditStore(rootTaskId);
  store.enterprises.push({
    id: 'enterprise_peer_a',
    organizationId: 'org_a',
    status: 'active'
  });
  addTaxTask(store, {
    id: rootTaskId,
    organizationId: 'org_a',
    enterpriseId: 'enterprise_peer_a'
  });

  assert.throws(
    () => transitionRootTaskCredit(store, STAFF, {
      rootTaskId,
      toStatus: 'consumed',
      linkedTaskId: rootTaskId
    }),
    { code: 'T81_LINKED_TASK_INVALID' }
  );
  assert.equal(findReservation(store, rootTaskId).status, 'reserved');
});

test('expired batches are excluded at the exact expiry boundary', () => {
  const store = activeCreditStore();
  for (const batch of store.tenantCreditBatches) batch.expiresAt = '2026-08-03T01:00:00.000Z';
  assert.throws(
    () => reserveRootTaskCredit(store, STAFF, {
      rootTaskId: 'root_after_expiry',
      enterpriseId: 'enterprise_a',
      idempotencyKey: 'root:after-expiry',
      now: '2026-08-03T01:00:00.000Z'
    }),
    { code: 'T81_CREDITS_INSUFFICIENT' }
  );
  assert.equal(store.tenantCreditReservations.length, 0);
});

test('privileged mutations and unknown manual resolutions enforce roles and reasons', () => {
  const store = activeCreditStore();
  assert.throws(
    () => topUpTenantCredits(store, ORG_ADMIN, {
      organizationId: 'org_a', credits: 100, reason: 'forbidden', idempotencyKey: 'forbidden'
    }),
    { code: 'T81_PLATFORM_ADMIN_REQUIRED' }
  );
  assert.throws(
    () => setTenantUserCreditLimit(store, STAFF, { userId: 'staff_a', limit: 2 }),
    { code: 'T81_ORGANIZATION_ADMIN_REQUIRED' }
  );

  reserveRootTaskCredit(store, STAFF, {
    rootTaskId: 'root_unknown_consume', enterpriseId: 'enterprise_a', idempotencyKey: 'unknown:consume'
  });
  transitionRootTaskCredit(store, STAFF, {
    rootTaskId: 'root_unknown_consume', toStatus: 'unknown', reason: 'provider timeout'
  });
  addTaxTask(store, {
    id: 'root_unknown_consume',
    organizationId: 'org_a',
    enterpriseId: 'enterprise_a'
  });
  assert.throws(
    () => transitionRootTaskCredit(store, STAFF, {
      rootTaskId: 'root_unknown_consume',
      toStatus: 'consumed',
      linkedTaskId: 'root_unknown_consume',
      manualResolution: true,
      reason: 'staff cannot decide'
    }),
    { code: 'T81_UNKNOWN_MANUAL_REVIEW_REQUIRED' }
  );
  assert.throws(
    () => transitionRootTaskCredit(store, ORG_ADMIN, {
      rootTaskId: 'root_unknown_consume',
      toStatus: 'consumed',
      linkedTaskId: 'root_unknown_consume',
      manualResolution: true
    }),
    { code: 'T81_UNKNOWN_RESOLUTION_REASON_REQUIRED' }
  );
  transitionRootTaskCredit(store, ORG_ADMIN, {
    rootTaskId: 'root_unknown_consume',
    toStatus: 'consumed',
    linkedTaskId: 'root_unknown_consume',
    manualResolution: true,
    reason: '人工核对任务已创建'
  });

  reserveRootTaskCredit(store, STAFF, {
    rootTaskId: 'root_unknown_release', enterpriseId: 'enterprise_a', idempotencyKey: 'unknown:release'
  });
  transitionRootTaskCredit(store, STAFF, {
    rootTaskId: 'root_unknown_release', toStatus: 'unknown', reason: 'provider timeout'
  });
  transitionRootTaskCredit(store, ORG_ADMIN, {
    rootTaskId: 'root_unknown_release',
    toStatus: 'released_safe',
    manualResolution: true,
    reason: '人工核对未创建任务'
  });
  assert.deepEqual(
    store.tenantCreditReservations.map((item) => item.status).sort(),
    ['consumed', 'released_safe']
  );
  assert.equal(listTenantCreditLedger(store, ORG_ADMIN).filter((item) => item.action === 'unknown').length, 2);
  assert.equal(listTenantCreditLedger(store, ORG_ADMIN).filter((item) => item.action === 'consumed').length, 1);

  assert.throws(
    () => reverseConsumedRootTaskCredit(store, ORG_ADMIN, {
      organizationId: 'org_a', rootTaskId: 'root_unknown_consume', reason: 'forbidden reversal'
    }),
    { code: 'T81_PLATFORM_ADMIN_REQUIRED' }
  );
});

test('unknown manual consumption rejects a linked task different from the reserved root', () => {
  const rootTaskId = 'root_unknown_link_mismatch';
  const store = unknownCreditStore(rootTaskId);
  addTaxTask(store, {
    id: rootTaskId,
    organizationId: 'org_a',
    enterpriseId: 'enterprise_a'
  });
  addTaxTask(store, {
    id: 'different_task_same_scope',
    organizationId: 'org_a',
    enterpriseId: 'enterprise_a'
  });

  assert.throws(
    () => resolveUnknownAsConsumed(store, rootTaskId, 'different_task_same_scope'),
    { code: 'T81_UNKNOWN_LINKED_TASK_INVALID' }
  );
  assert.equal(findReservation(store, rootTaskId).status, 'unknown');
});

test('unknown manual consumption rejects a missing root task', () => {
  const rootTaskId = 'root_unknown_task_missing';
  const store = unknownCreditStore(rootTaskId);

  assert.throws(
    () => resolveUnknownAsConsumed(store, rootTaskId, rootTaskId),
    { code: 'T81_UNKNOWN_LINKED_TASK_INVALID' }
  );
  assert.equal(findReservation(store, rootTaskId).status, 'unknown');
});

test('unknown manual consumption rejects a root task from another enterprise', () => {
  const rootTaskId = 'root_unknown_enterprise_mismatch';
  const store = unknownCreditStore(rootTaskId);
  store.enterprises.push({
    id: 'enterprise_peer_a',
    organizationId: 'org_a',
    status: 'active'
  });
  addTaxTask(store, {
    id: rootTaskId,
    organizationId: 'org_a',
    enterpriseId: 'enterprise_peer_a'
  });

  assert.throws(
    () => resolveUnknownAsConsumed(store, rootTaskId, rootTaskId),
    { code: 'T81_UNKNOWN_LINKED_TASK_INVALID' }
  );
  assert.equal(findReservation(store, rootTaskId).status, 'unknown');
});

test('unknown manual consumption accepts the existing root task in the reservation scope', () => {
  const rootTaskId = 'root_unknown_valid_task';
  const store = unknownCreditStore(rootTaskId);
  addTaxTask(store, {
    id: rootTaskId,
    organizationId: 'org_a',
    enterpriseId: 'enterprise_a'
  });

  const result = resolveUnknownAsConsumed(store, rootTaskId, rootTaskId);

  assert.equal(result.reservation.status, 'consumed');
  assert.equal(result.reservation.linkedTaskId, rootTaskId);
  assert.equal(findReservation(store, rootTaskId).status, 'consumed');
  assert.equal(
    store.tenantCreditLedger.filter((item) => (
      item.rootTaskId === rootTaskId && item.action === 'consumed'
    )).length,
    1
  );
});

test('disabled personnel lose new-task and active-limit access while immutable usage history remains', () => {
  const store = activeCreditStore();
  setTenantUserCreditLimit(store, ORG_ADMIN, { userId: 'staff_a', limit: 2, now: '2026-08-03T00:00:00.000Z' });
  reserveRootTaskCredit(store, STAFF, {
    rootTaskId: 'root_before_disable', enterpriseId: 'enterprise_a', idempotencyKey: 'root:before-disable'
  });
  addTaxTask(store, {
    id: 'root_before_disable', organizationId: 'org_a', enterpriseId: 'enterprise_a'
  });
  transitionRootTaskCredit(store, STAFF, {
    rootTaskId: 'root_before_disable', toStatus: 'consumed', linkedTaskId: 'root_before_disable'
  });
  const historyIds = store.tenantCreditLedger.map((item) => item.id);
  store.users.find((item) => item.id === 'staff_a').status = 'disabled';
  const released = getUserCreditUsage(store, ORG_ADMIN, { userId: 'staff_a' });
  assert.equal(released.status, 'released');
  assert.equal(released.used, 1);
  assert.equal(released.remaining, 0);
  assert.equal(
    listTenantUserCreditUsage(store, ORG_ADMIN)
      .find((item) => item.userId === 'staff_a')?.status,
    'released'
  );
  assert.throws(
    () => reserveRootTaskCredit(store, STAFF, {
      rootTaskId: 'root_after_disable', enterpriseId: 'enterprise_a', idempotencyKey: 'root:after-disable'
    }),
    { code: 'T81_USER_DISABLED' }
  );
  assert.equal(store.tenantCreditReservations.find((item) => item.rootTaskId === 'root_before_disable').status, 'consumed');
  assert.deepEqual(store.tenantCreditLedger.slice(0, historyIds.length).map((item) => item.id), historyIds);
  assert.equal(getUserCreditUsage(store, ORG_ADMIN, { userId: 'staff_a' }).status, 'released');
});

test('disable billing blocks only new roots and preserves replay plus lifecycle handling for existing roots', () => {
  const store = activeCreditStore();
  const first = reserveRootTaskCredit(store, STAFF, {
    rootTaskId: 'root_existing', enterpriseId: 'enterprise_a', idempotencyKey: 'root:existing'
  });
  const historyCount = store.tenantCreditLedger.length;
  assert.throws(
    () => disableTenantCreditBilling(store, ORG_ADMIN, {
      organizationId: 'org_a', reason: 'forbidden'
    }),
    { code: 'T81_PLATFORM_ADMIN_REQUIRED' }
  );
  const disabled = disableTenantCreditBilling(store, PLATFORM, {
    organizationId: 'org_a', reason: 'contract paused', now: '2026-08-03T01:00:00.000Z'
  });
  assert.equal(disabled.binding.billingStatus, 'disabled');
  assert.equal(disabled.binding.status, 'active');
  assert.equal(disableTenantCreditBilling(store, PLATFORM, {
    organizationId: 'org_a', reason: 'contract paused', now: '2026-08-03T01:01:00.000Z'
  }).replayed, true);
  assert.throws(
    () => reserveRootTaskCredit(store, STAFF, {
      rootTaskId: 'root_new', enterpriseId: 'enterprise_a', idempotencyKey: 'root:new'
    }),
    { code: 'T81_BILLING_DISABLED' }
  );
  const replay = reserveRootTaskCredit(store, STAFF, {
    rootTaskId: 'root_existing', enterpriseId: 'enterprise_a', idempotencyKey: 'root:existing'
  });
  assert.equal(replay.reservation.id, first.reservation.id);
  addTaxTask(store, {
    id: 'root_existing', organizationId: 'org_a', enterpriseId: 'enterprise_a'
  });
  transitionRootTaskCredit(store, STAFF, {
    rootTaskId: 'root_existing', toStatus: 'consumed', linkedTaskId: 'root_existing'
  });
  assert.equal(store.tenantCreditLedger.length, historyCount + 1);
  assert.equal(store.tenantCreditReservations.length, 1);
});

test('provider-cost listing is platform-only and omits internal fallback or actor fields', () => {
  const store = activeCreditStore();
  recordProviderCost(store, STAFF, {
    taskId: 'provider_task_a',
    enterpriseId: 'enterprise_a',
    provider: 'local-fixture-provider',
    capability: 'ocr',
    outcome: 'fallback',
    units: 2,
    costMicros: 500,
    fallbackResult: 'sensitive internal diagnostic'
  });
  recordProviderCost(store, STAFF_B, {
    taskId: 'provider_task_b',
    enterpriseId: 'enterprise_b',
    provider: 'local-fixture-provider',
    capability: 'search',
    outcome: 'success',
    units: 1,
    costMicros: 300
  });
  assert.throws(() => listProviderCosts(store, ORG_ADMIN), { code: 'T81_PROVIDER_COST_ACCESS_DENIED' });
  const platformView = listProviderCosts(store, PLATFORM, { organizationId: 'org_a' });
  assert.equal(platformView.length, 1);
  assert.equal(platformView[0].organizationId, 'org_a');
  assert.equal('fallbackResult' in platformView[0], false);
  assert.equal('createdBy' in platformView[0], false);
  assert.deepEqual(listProviderCosts(store, PLATFORM, { organizationId: 'org_b' }).map((item) => item.taskId), ['provider_task_b']);
  assert.equal(getTenantCreditSummary(store, PLATFORM, { organizationId: 'org_a' }).providerCostMicros, 500);
  assert.equal('providerCostMicros' in getTenantCreditSummary(store, ORG_ADMIN), false);
  assert.throws(() => listProviderCosts(store, STAFF), { code: 'T81_PROVIDER_COST_ACCESS_DENIED' });
  assert.throws(
    () => recordProviderCost(store, CUSTOMER, {
      taskId: 'provider_customer',
      enterpriseId: 'enterprise_a',
      provider: 'local-fixture-provider',
      capability: 'ocr',
      outcome: 'success',
      units: 1,
      costMicros: 1
    }),
    { code: 'T81_PROVIDER_COST_RECORD_FORBIDDEN' }
  );
});

test('workbench usage is self-scoped and excludes the organization balance', () => {
  const store = activeCreditStore();
  setTenantUserCreditLimit(store, ORG_ADMIN, { userId: 'staff_a', limit: 3 });
  reserveRootTaskCredit(store, STAFF, {
    rootTaskId: 'root_usage', enterpriseId: 'enterprise_a', idempotencyKey: 'root:usage'
  });
  const own = getUserCreditUsage(store, STAFF);
  assert.deepEqual(own, {
    ok: true,
    organizationId: 'org_a',
    userId: 'staff_a',
    status: 'active',
    limit: 3,
    used: 1,
    remaining: 2
  });
  assert.equal('availableCredits' in own, false);
  assert.throws(
    () => getUserCreditUsage(store, STAFF, { userId: 'staff_peer' }),
    { code: 'T81_USER_USAGE_ACCESS_DENIED' }
  );
  assert.equal(getUserCreditUsage(store, ORG_ADMIN, { userId: 'staff_a' }).used, 1);
});

test('platform and organization administrators receive plan period fields plus scoped user-limit projections', () => {
  const store = activeCreditStore();
  setTenantUserCreditLimit(store, ORG_ADMIN, {
    userId: 'staff_a', limit: 3, now: '2026-08-03T00:00:00.000Z'
  });
  reserveRootTaskCredit(store, STAFF, {
    rootTaskId: 'root_admin_usage',
    enterpriseId: 'enterprise_a',
    idempotencyKey: 'root:admin-usage',
    now: '2026-08-03T00:01:00.000Z'
  });
  const summary = getTenantCreditSummary(store, ORG_ADMIN, { now: '2026-08-03T00:02:00.000Z' });
  assert.equal(summary.planId, 'plan_default');
  assert.equal(summary.planName, '默认套餐');
  assert.equal(summary.cycleCredits, 1000);
  assert.equal(summary.periodStartAt, '2026-08-01T00:00:00.000Z');
  assert.equal(summary.periodEndAt, '2026-09-01T00:00:00.000Z');

  const projections = listTenantUserCreditUsage(store, ORG_ADMIN, {
    now: '2026-08-03T00:02:00.000Z'
  });
  assert.deepEqual(projections.map((item) => item.userId), [
    'invoice_a', 'service_a', 'staff_a', 'staff_peer'
  ]);
  assert.deepEqual(projections.find((item) => item.userId === 'staff_a'), {
    userId: 'staff_a',
    name: '财务甲',
    status: 'active',
    limit: 3,
    used: 1,
    remaining: 2
  });
  assert.deepEqual(listTenantUserCreditUsage(store, PLATFORM, {
    organizationId: 'org_a', now: '2026-08-03T00:02:00.000Z'
  }).map((item) => item.userId), ['invoice_a', 'service_a', 'staff_a', 'staff_peer']);
  assert.throws(
    () => listTenantUserCreditUsage(store, STAFF),
    { code: 'T81_USER_LIMIT_LIST_ACCESS_DENIED' }
  );
  assert.throws(
    () => listTenantUserCreditUsage(store, CUSTOMER),
    { code: 'T81_USER_LIMIT_LIST_ACCESS_DENIED' }
  );
});

test('staff limits reject enterprise customers while all supported T80 staff roles can see their own usage', () => {
  const store = activeCreditStore();
  const before = structuredClone(store.tenantCreditUserLimits);
  assert.throws(
    () => setTenantUserCreditLimit(store, ORG_ADMIN, { userId: 'customer_a', limit: 2 }),
    { code: 'T81_USER_LIMIT_TARGET_FORBIDDEN' }
  );
  assert.deepEqual(store.tenantCreditUserLimits, before);
  for (const [userId, role] of [
    ['service_a', 'client_service'],
    ['invoice_a', 'invoice_operator']
  ]) {
    const context = { organizationId: 'org_a', actorUserId: userId, roles: [role] };
    const usage = getUserCreditUsage(store, context);
    assert.equal(usage.userId, userId);
    assert.equal(usage.status, 'not_configured');
  }
});

test('enterprise roles cannot query balances or ledgers and safe projections never leak credit internals', () => {
  const store = activeCreditStore();
  for (const action of [
    () => getTenantCreditSummary(store, CUSTOMER),
    () => listTenantCreditLedger(store, CUSTOMER),
    () => getUserCreditUsage(store, CUSTOMER),
    () => listProviderCosts(store, CUSTOMER)
  ]) {
    assert.throws(action);
  }
  const taskView = toEnterpriseTaskBillingView({
    ok: true,
    billingApplied: true,
    availableCredits: 999,
    reservation: { status: 'reserved', credits: 1 }
  });
  assert.deepEqual(taskView, { ok: true, taskAccepted: true });
  const errorView = toEnterpriseBillingError(Object.assign(new Error('T81_CREDITS_INSUFFICIENT:999'), {
    code: 'T81_CREDITS_INSUFFICIENT',
    availableCredits: 999
  }));
  assert.deepEqual(errorView, {
    code: 'TASK_TEMPORARILY_UNAVAILABLE',
    message: '任务暂时无法处理，请联系服务人员。',
    retryable: false
  });
  assert.doesNotMatch(JSON.stringify({ taskView, errorView }), /credit|balance|reserved|999|T81/i);
});

test('synchronous competition with 16 contenders never overspends or duplicates ledger rows', async () => {
  const store = activeCreditStore({ cycleCredits: 5 });
  const outcomes = await Promise.allSettled(Array.from({ length: 16 }, (_, index) => Promise.resolve().then(() => {
    return reserveRootTaskCredit(store, STAFF, {
      rootTaskId: `root_compete_${index}`,
      enterpriseId: 'enterprise_a',
      idempotencyKey: `root:compete:${index}`,
      now: '2026-08-03T00:00:00.000Z'
    });
  })));
  assert.equal(outcomes.filter((item) => item.status === 'fulfilled').length, 5);
  assert.equal(outcomes.filter((item) => item.status === 'rejected').length, 11);
  assert.equal(store.tenantCreditReservations.length, 5);
  assert.equal(store.tenantCreditLedger.filter((item) => item.action === 'reserved').length, 5);
  assert.equal(new Set(store.tenantCreditLedger.map((item) => item.id)).size, store.tenantCreditLedger.length);
  assert.equal(store.tenantCreditBatches.every((item) => item.remainingCredits >= item.reservedCredits), true);

  const replayOutcomes = await Promise.all(Array.from({ length: 16 }, () => Promise.resolve().then(() => {
    return reserveRootTaskCredit(store, STAFF, {
      rootTaskId: 'root_compete_0',
      enterpriseId: 'enterprise_a',
      idempotencyKey: 'root:compete:0',
      now: '2026-08-03T00:01:00.000Z'
    });
  })));
  assert.equal(new Set(replayOutcomes.map((item) => item.reservation.id)).size, 1);
  assert.equal(store.tenantCreditReservations.length, 5);
  assert.equal(store.tenantCreditLedger.filter((item) => item.action === 'reserved').length, 5);
  assert.equal(validateCreditStoreInvariants(store).ok, true);
});

test('reversal replays safely and aggregate batch, reservation and ledger invariants remain balanced', () => {
  const store = activeCreditStore();
  reserveRootTaskCredit(store, STAFF, {
    rootTaskId: 'root_reverse_once', enterpriseId: 'enterprise_a', idempotencyKey: 'root:reverse-once'
  });
  addTaxTask(store, {
    id: 'root_reverse_once', organizationId: 'org_a', enterpriseId: 'enterprise_a'
  });
  transitionRootTaskCredit(store, STAFF, {
    rootTaskId: 'root_reverse_once', toStatus: 'consumed', linkedTaskId: 'root_reverse_once'
  });
  const first = reverseConsumedRootTaskCredit(store, PLATFORM, {
    organizationId: 'org_a', rootTaskId: 'root_reverse_once', reason: 'approved correction'
  });
  const replay = reverseConsumedRootTaskCredit(store, PLATFORM, {
    organizationId: 'org_a', rootTaskId: 'root_reverse_once', reason: 'approved correction'
  });
  assert.equal(replay.replayed, true);
  assert.equal(replay.batch.id, first.batch.id);
  assert.equal(store.tenantCreditLedger.filter((item) => item.action === 'reversed').length, 1);
  const result = validateCreditStoreInvariants(store);
  assert.equal(result.ok, true);
  assert.equal(result.totals.grantedCredits - result.totals.consumedCredits, result.totals.remainingCredits);

  const tampered = structuredClone(store);
  tampered.tenantCreditBatches[0].reservedCredits = tampered.tenantCreditBatches[0].remainingCredits + 1;
  assert.throws(() => validateCreditStoreInvariants(tampered), { code: 'T81_CREDIT_BALANCE_INVARIANT' });
});

const STAFF_B = Object.freeze({
  organizationId: 'org_b',
  actorUserId: 'staff_b',
  roles: ['finance_operator']
});

function creditStore({ cycleCredits = 1000 } = {}) {
  return {
    organizations: [
      { id: 'org_a', status: 'active' },
      { id: 'org_b', status: 'active' }
    ],
    enterprises: [
      { id: 'enterprise_a', organizationId: 'org_a', status: 'active' },
      { id: 'enterprise_b', organizationId: 'org_b', status: 'active' }
    ],
    users: [
      { id: 'admin_a', organizationId: 'org_a', status: 'active', roles: ['organization_admin'] },
      { id: 'staff_a', organizationId: 'org_a', status: 'active', name: '财务甲', roles: ['finance_operator'] },
      { id: 'staff_peer', organizationId: 'org_a', status: 'active', roles: ['finance_operator'] },
      { id: 'service_a', organizationId: 'org_a', status: 'active', roles: ['client_service'] },
      { id: 'invoice_a', organizationId: 'org_a', status: 'active', roles: ['invoice_operator'] },
      { id: 'customer_a', organizationId: 'org_a', status: 'active', roles: ['enterprise_user'] },
      { id: 'admin_b', organizationId: 'org_b', status: 'active', roles: ['organization_admin'] },
      { id: 'staff_b', organizationId: 'org_b', status: 'active', roles: ['finance_operator'] }
    ],
    platformPlans: [{
      id: 'plan_default',
      name: '默认套餐',
      status: 'active',
      enabledAgentIds: ['invoice-agent'],
      workflowIds: ['invoice_application_review'],
      knowledgeCollectionIds: ['platform-common-knowledge-v1'],
      cycleCredits,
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
    auditLogs: []
  };
}

function activeCreditStore(options = {}) {
  const store = creditStore(options);
  for (const organizationId of ['org_a', 'org_b']) {
    activateTenantCreditBilling(store, PLATFORM, {
      organizationId,
      planId: 'plan_default',
      billingEffectiveAt: '2026-08-01T00:00:00.000Z',
      now: '2026-08-01T00:00:00.000Z'
    });
  }
  ensureCurrentCreditPeriod(store, ORG_ADMIN, { now: '2026-08-03T00:00:00.000Z' });
  ensureCurrentCreditPeriod(store, { ...ORG_ADMIN, organizationId: 'org_b', actorUserId: 'admin_b' }, {
    now: '2026-08-03T00:00:00.000Z'
  });
  return store;
}

function unknownCreditStore(rootTaskId) {
  const store = activeCreditStore();
  reserveRootTaskCredit(store, STAFF, {
    rootTaskId,
    enterpriseId: 'enterprise_a',
    idempotencyKey: `unknown:${rootTaskId}`,
    now: '2026-08-03T00:00:00.000Z'
  });
  transitionRootTaskCredit(store, STAFF, {
    rootTaskId,
    toStatus: 'unknown',
    reason: 'provider result requires manual review',
    now: '2026-08-03T00:00:01.000Z'
  });
  return store;
}

function reservedCreditStore(rootTaskId) {
  const store = activeCreditStore();
  reserveRootTaskCredit(store, STAFF, {
    rootTaskId,
    enterpriseId: 'enterprise_a',
    idempotencyKey: `reserved:${rootTaskId}`
  });
  return store;
}

function addTaxTask(store, task) {
  store.taxTasks = Array.isArray(store.taxTasks) ? store.taxTasks : [];
  store.taxTasks.push({
    id: task.id,
    organizationId: task.organizationId,
    enterpriseId: task.enterpriseId
  });
}

function resolveUnknownAsConsumed(store, rootTaskId, linkedTaskId) {
  return transitionRootTaskCredit(store, PLATFORM, {
    organizationId: 'org_a',
    rootTaskId,
    toStatus: 'consumed',
    linkedTaskId,
    manualResolution: true,
    reason: '人工核对确认根任务已经创建',
    now: '2026-08-03T00:00:02.000Z'
  });
}

function findReservation(store, rootTaskId) {
  return store.tenantCreditReservations.find((item) => item.rootTaskId === rootTaskId);
}
