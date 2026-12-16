import crypto from 'node:crypto';

export const DEFAULT_CYCLE_CREDITS = 1000;
export const ALLOWED_TOP_UP_CREDITS = Object.freeze([100, 500, 1000]);
export const ROOT_CREDIT_STATUSES = Object.freeze([
  'reserved',
  'consumed',
  'released_safe',
  'unknown',
  'reversed'
]);

const LAUNCH_CAPACITY_LIMITS = Object.freeze({
  customer_account: 100,
  finance_user: 5
});

export function getTenantPlanCapacityLimit(store, { organizationId, resource } = {}) {
  const binding = (store?.tenantPlanBindings || []).find((item) => (
    item.organizationId === organizationId && item.status === 'active'
  ));
  const plan = binding
    ? (store?.platformPlans || []).find((item) => item.id === binding.planId && item.status === 'active')
    : null;
  const value = resource === 'customer_account' ? plan?.enterpriseLimit : plan?.staffLimit;
  return positiveCapacity(value);
}

export function effectiveTenantCapacityLimit({
  resource,
  planLimit,
  enforceLaunchLimit = false
} = {}) {
  const launchLimit = LAUNCH_CAPACITY_LIMITS[resource];
  if (!launchLimit) return null;
  const normalizedPlanLimit = positiveCapacity(planLimit);
  if (!enforceLaunchLimit) return normalizedPlanLimit;
  return normalizedPlanLimit === null ? launchLimit : Math.min(launchLimit, normalizedPlanLimit);
}

export function assertT81PlanTaskEntitlement(store, context, input = {}) {
  const organizationId = String(input.organizationId || context?.organizationId || '').trim();
  const binding = (store?.tenantPlanBindings || []).find((item) => (
    item.organizationId === organizationId
  ));
  if (!binding) return { applied: false, plan: null };
  if (binding.status !== 'active') throw codedError('T81_BILLING_DISABLED');
  const plan = (store?.platformPlans || []).find((item) => (
    item.id === binding.planId && item.status === 'active'
  ));
  if (!plan) throw codedError('T81_PLAN_NOT_FOUND');
  const agentId = requiredText(input.agentId, 'T81_PLAN_AGENT_REQUIRED');
  const workflowId = requiredText(input.workflowId, 'T81_PLAN_WORKFLOW_REQUIRED');
  const knowledgeCollectionId = requiredText(
    input.knowledgeCollectionId || 'platform-common-knowledge-v1',
    'T81_PLAN_KNOWLEDGE_REQUIRED'
  );
  if (!(plan.enabledAgentIds || []).includes(agentId)) {
    throw codedError('T81_PLAN_AGENT_NOT_INCLUDED');
  }
  if (!(plan.workflowIds || []).includes(workflowId)) {
    throw codedError('T81_PLAN_WORKFLOW_NOT_INCLUDED');
  }
  if (!(plan.knowledgeCollectionIds || []).includes(knowledgeCollectionId)) {
    throw codedError('T81_PLAN_KNOWLEDGE_NOT_INCLUDED');
  }
  return { applied: true, plan: structuredClone(plan) };
}

const ACTIVE_RESERVATION_STATUSES = new Set(['reserved', 'unknown']);
const USER_LIMIT_STATUSES = new Set(['reserved', 'unknown', 'consumed']);
const ORGANIZATION_ADMIN_ROLES = new Set(['organization_admin', 'organization_owner']);
const INTERNAL_STAFF_ROLES = new Set([
  'client_service',
  'finance_operator',
  'accounting_operator',
  'invoice_operator',
  'reviewer'
]);
const ENTERPRISE_ROLES = new Set(['enterprise_user', 'enterprise_admin', 'customer']);

export function computeRollingBillingPeriod({ anchorAt, at = new Date(), timeZone = 'Asia/Shanghai' } = {}) {
  const anchor = validDate(anchorAt, 'T81_BILLING_ANCHOR_INVALID');
  const current = validDate(at, 'T81_BILLING_TIME_INVALID');
  assertTimeZone(timeZone);
  const anchorParts = zonedParts(anchor, timeZone);
  const anchorDay = anchorParts.day;
  let index = Math.max(0,
    ((zonedParts(current, timeZone).year - anchorParts.year) * 12)
      + zonedParts(current, timeZone).month
      - anchorParts.month
  );
  let startsAt = anchoredMonthInstant(anchorParts, anchorDay, index, timeZone);
  while (index > 0 && current.getTime() < startsAt.getTime()) {
    index -= 1;
    startsAt = anchoredMonthInstant(anchorParts, anchorDay, index, timeZone);
  }
  let endsAt = anchoredMonthInstant(anchorParts, anchorDay, index + 1, timeZone);
  while (current.getTime() >= endsAt.getTime()) {
    index += 1;
    startsAt = endsAt;
    endsAt = anchoredMonthInstant(anchorParts, anchorDay, index + 1, timeZone);
  }
  return {
    index,
    anchorDay,
    startsAt: startsAt.toISOString(),
    endsAt: endsAt.toISOString()
  };
}

export function activateTenantCreditBilling(store, context, input = {}) {
  assertPlatformActor(context);
  initializeCreditCollections(store);
  const organizationId = requiredText(input.organizationId, 'T81_ORGANIZATION_REQUIRED');
  assertOrganization(store, organizationId);
  const planId = requiredText(input.planId, 'T81_PLAN_REQUIRED');
  const plan = (store.platformPlans || []).find((item) => item.id === planId && item.status === 'active');
  if (!plan) throw codedError('T81_PLAN_NOT_FOUND');
  if (
    !Array.isArray(plan.enabledAgentIds) || plan.enabledAgentIds.length === 0
    || !Array.isArray(plan.workflowIds) || plan.workflowIds.length === 0
    || !Array.isArray(plan.knowledgeCollectionIds) || plan.knowledgeCollectionIds.length === 0
  ) {
    throw codedError('T81_PLAN_ENTITLEMENTS_INCOMPLETE');
  }
  const billingEffectiveAt = validDate(
    input.billingEffectiveAt || input.now || new Date(),
    'T81_BILLING_EFFECTIVE_AT_INVALID'
  ).toISOString();
  const timeZone = String(input.timeZone || 'Asia/Shanghai');
  assertTimeZone(timeZone);
  const timestamp = instant(input.now);
  let binding = store.tenantPlanBindings.find((item) => item.organizationId === organizationId);
  if (!binding) {
    binding = {
      id: stableId('tenant_plan', organizationId),
      organizationId,
      createdAt: timestamp
    };
    store.tenantPlanBindings.push(binding);
  }
  Object.assign(binding, {
    planId,
    status: 'active',
    billingStatus: 'active',
    billingEffectiveAt,
    billingAnchorAt: billingEffectiveAt,
    billingTimeZone: timeZone,
    updatedAt: timestamp,
    updatedBy: context.actorUserId
  });
  appendAudit(store, context, 't81.billing.activated', 'tenant_plan_binding', binding.id, {
    organizationId,
    planId,
    billingEffectiveAt,
    timeZone
  }, timestamp);
  return { ok: true, binding: structuredClone(binding) };
}

export function disableTenantCreditBilling(store, context, input = {}) {
  assertPlatformActor(context);
  initializeCreditCollections(store);
  const organizationId = requiredText(input.organizationId, 'T81_ORGANIZATION_REQUIRED');
  const reason = requiredText(input.reason, 'T81_BILLING_DISABLE_REASON_REQUIRED');
  assertOrganization(store, organizationId);
  const binding = billingBinding(store, organizationId);
  if (!binding) throw codedError('T81_BILLING_BINDING_NOT_FOUND');
  if (binding.billingStatus === 'disabled') {
    if (String(binding.disableReason || '') !== reason) {
      throw codedError('T81_BILLING_DISABLE_CONFLICT');
    }
    return { ok: true, binding: structuredClone(binding), replayed: true };
  }
  const timestamp = instant(input.now);
  Object.assign(binding, {
    billingStatus: 'disabled',
    disableReason: reason,
    disabledAt: timestamp,
    disabledBy: context.actorUserId,
    updatedAt: timestamp,
    updatedBy: context.actorUserId
  });
  appendAudit(store, context, 't81.billing.disabled', 'tenant_plan_binding', binding.id, {
    organizationId,
    reason
  }, timestamp);
  return { ok: true, binding: structuredClone(binding), replayed: false };
}

export function ensureCurrentCreditPeriod(store, context, input = {}) {
  initializeCreditCollections(store);
  const organizationId = scopedOrganizationId(context, input.organizationId);
  assertOrganization(store, organizationId);
  const binding = activeBillingBinding(store, organizationId);
  const at = validDate(input.now || new Date(), 'T81_BILLING_TIME_INVALID');
  if (at.getTime() < Date.parse(binding.billingEffectiveAt)) return null;
  const plan = activePlan(store, binding.planId);
  const periodValue = computeRollingBillingPeriod({
    anchorAt: binding.billingAnchorAt || binding.billingEffectiveAt,
    at,
    timeZone: binding.billingTimeZone || 'Asia/Shanghai'
  });
  let period = store.tenantCreditPeriods.find((item) => {
    return item.organizationId === organizationId
      && item.planId === plan.id
      && item.startsAt === periodValue.startsAt;
  });
  const timestamp = at.toISOString();
  if (!period) {
    period = {
      id: stableId('credit_period', organizationId, plan.id, periodValue.startsAt),
      organizationId,
      planId: plan.id,
      periodIndex: periodValue.index,
      anchorDay: periodValue.anchorDay,
      startsAt: periodValue.startsAt,
      endsAt: periodValue.endsAt,
      status: 'active',
      createdAt: timestamp,
      updatedAt: timestamp
    };
    store.tenantCreditPeriods.push(period);
  }
  let batch = store.tenantCreditBatches.find((item) => {
    return item.organizationId === organizationId
      && item.periodId === period.id
      && item.source === 'cycle';
  });
  if (!batch) {
    const credits = positiveInteger(plan.cycleCredits ?? DEFAULT_CYCLE_CREDITS, 'T81_PLAN_CYCLE_CREDITS_INVALID');
    batch = {
      id: stableId('credit_batch', organizationId, period.id, 'cycle'),
      organizationId,
      periodId: period.id,
      source: 'cycle',
      idempotencyKey: `cycle:${organizationId}:${period.startsAt}`,
      grantedCredits: credits,
      remainingCredits: credits,
      reservedCredits: 0,
      status: 'active',
      reversedCredits: 0,
      reversalReservedCredits: 0,
      reversalReason: '',
      reversedAt: null,
      reversedBy: null,
      effectiveAt: period.startsAt,
      expiresAt: plan.cycleRollover ? null : period.endsAt,
      reason: 'periodic_plan_grant',
      createdBy: 'system',
      createdAt: timestamp,
      updatedAt: timestamp
    };
    store.tenantCreditBatches.push(batch);
    appendLedger(store, {
      organizationId,
      periodId: period.id,
      batchId: batch.id,
      action: 'cycle_granted',
      credits,
      actorUserId: 'system',
      resourceType: 'credit_batch',
      resourceId: batch.id,
      reason: batch.reason,
      createdAt: timestamp
    });
  }
  return structuredClone(period);
}

export function topUpTenantCredits(store, context, input = {}) {
  assertPlatformActor(context);
  initializeCreditCollections(store);
  const organizationId = requiredText(input.organizationId, 'T81_ORGANIZATION_REQUIRED');
  assertOrganization(store, organizationId);
  const credits = positiveInteger(input.credits, 'T81_TOP_UP_AMOUNT_INVALID');
  if (!ALLOWED_TOP_UP_CREDITS.includes(credits)) throw codedError('T81_TOP_UP_AMOUNT_INVALID');
  const reason = requiredText(input.reason, 'T81_TOP_UP_REASON_REQUIRED');
  const idempotencyKey = requiredText(input.idempotencyKey, 'T81_IDEMPOTENCY_KEY_REQUIRED');
  const requestedExpiresAt = input.expiresAt === undefined || input.expiresAt === null || input.expiresAt === ''
    ? null
    : validDate(input.expiresAt, 'T81_TOP_UP_EXPIRY_INVALID').toISOString();
  const requestFingerprint = stableId(
    'top_up_request',
    organizationId,
    credits,
    reason,
    requestedExpiresAt || 'default_30_days'
  );
  const existing = store.tenantCreditBatches.find((item) => {
    return item.organizationId === organizationId
      && item.source === 'top_up'
      && item.idempotencyKey === idempotencyKey;
  });
  if (existing) {
    const expiryConflicts = requestedExpiresAt
      ? existing.expiresAt !== requestedExpiresAt
      : existing.requestedExpiresAt !== undefined && existing.requestedExpiresAt !== null;
    if (
      existing.grantedCredits !== credits
      || existing.reason !== reason
      || expiryConflicts
      || (existing.requestFingerprint && existing.requestFingerprint !== requestFingerprint)
    ) {
      throw codedError('T81_IDEMPOTENCY_KEY_REUSE_CONFLICT');
    }
    return { ok: true, batch: structuredClone(existing), replayed: true };
  }
  const timestamp = instant(input.now);
  const expiresAt = validDate(
    requestedExpiresAt || new Date(Date.parse(timestamp) + (30 * 24 * 60 * 60 * 1000)),
    'T81_TOP_UP_EXPIRY_INVALID'
  ).toISOString();
  if (Date.parse(expiresAt) <= Date.parse(timestamp)) throw codedError('T81_TOP_UP_EXPIRY_INVALID');
  const period = ensureCurrentCreditPeriod(store, {
    ...context,
    organizationId
  }, { organizationId, now: timestamp });
  const batch = {
    id: stableId('credit_batch', organizationId, 'top_up', idempotencyKey),
    organizationId,
    periodId: period?.id || null,
    source: 'top_up',
    idempotencyKey,
    requestFingerprint,
    requestedExpiresAt,
    grantedCredits: credits,
    remainingCredits: credits,
    reservedCredits: 0,
    status: 'active',
    reversedCredits: 0,
    reversalReservedCredits: 0,
    reversalReason: '',
    reversedAt: null,
    reversedBy: null,
    effectiveAt: timestamp,
    expiresAt,
    reason,
    createdBy: context.actorUserId,
    createdAt: timestamp,
    updatedAt: timestamp
  };
  store.tenantCreditBatches.push(batch);
  appendLedger(store, {
    organizationId,
    periodId: batch.periodId,
    batchId: batch.id,
    action: 'top_up_granted',
    credits,
    actorUserId: context.actorUserId,
    resourceType: 'credit_batch',
    resourceId: batch.id,
    reason,
    createdAt: timestamp
  });
  appendAudit(store, context, 't81.credits.top_up', 'credit_batch', batch.id, {
    organizationId,
    credits,
    reason,
    expiresAt
  }, timestamp);
  return { ok: true, batch: structuredClone(batch), replayed: false };
}

export function reverseTopUpCreditBatch(store, context, input = {}) {
  assertPlatformActor(context);
  initializeCreditCollections(store);
  const organizationId = requiredText(input.organizationId, 'T81_ORGANIZATION_REQUIRED');
  const batchId = requiredText(input.batchId, 'T81_TOP_UP_BATCH_REQUIRED');
  const reason = requiredText(input.reason, 'T81_TOP_UP_REVERSAL_REASON_REQUIRED');
  assertOrganization(store, organizationId);
  const batch = store.tenantCreditBatches.find((item) => (
    item.id === batchId
    && item.organizationId === organizationId
    && item.source === 'top_up'
  ));
  if (!batch) throw codedError('T81_TOP_UP_REVERSAL_BATCH_NOT_FOUND');

  const existing = findTopUpBatchReversal(store, organizationId, batchId);
  const permanentlyReversed = batch.status === 'reversed';
  if (existing || permanentlyReversed) {
    const persistedReason = permanentlyReversed ? String(batch.reversalReason || '') : existing.reason;
    if (persistedReason !== reason) throw codedError('T81_TOP_UP_REVERSAL_CONFLICT');
    const reversal = existing || durableTopUpBatchReversal(batch);
    const audit = store.auditLogs.find((item) => (
      item.action === 't81.credits.top_up_reversed'
      && item.organizationId === organizationId
      && item.resourceType === 'credit_batch'
      && item.resourceId === batchId
    ));
    return {
      ok: true,
      batch: structuredClone(batch),
      reversal: structuredClone(reversal),
      reversedCredits: Number(batch.reversedCredits ?? reversal.credits),
      blockedReservedCredits: Number(
        batch.reversalReservedCredits ?? audit?.details?.reservedCredits ?? batch.reservedCredits ?? 0
      ),
      reversalMode: audit?.details?.reversalMode
        || (Number(batch.reversedCredits ?? reversal.credits) === Number(batch.grantedCredits)
          && Number(batch.reversalReservedCredits || 0) === 0 ? 'full' : 'available_only'),
      replayed: true
    };
  }

  const grantedCredits = Number(batch.grantedCredits);
  const remainingCredits = Number(batch.remainingCredits);
  const reservedCredits = Number(batch.reservedCredits || 0);
  const reversedCredits = remainingCredits - reservedCredits;
  if (
    !Number.isInteger(grantedCredits)
    || grantedCredits <= 0
    || !Number.isInteger(remainingCredits)
    || remainingCredits < 0
    || remainingCredits > grantedCredits
    || !Number.isInteger(reservedCredits)
    || reservedCredits < 0
    || reservedCredits > remainingCredits
  ) {
    throw codedError('T81_CREDIT_BALANCE_INVARIANT');
  }
  if (reversedCredits <= 0) throw codedError('T81_TOP_UP_REVERSAL_NO_AVAILABLE_CREDITS');

  const timestamp = instant(input.now);
  const consumedCredits = grantedCredits - remainingCredits;
  const reversalMode = consumedCredits === 0 && reservedCredits === 0
    ? 'full'
    : 'available_only';
  batch.remainingCredits = reservedCredits;
  batch.status = 'reversed';
  batch.reversedCredits = reversedCredits;
  batch.reversalReservedCredits = reservedCredits;
  batch.reversalReason = reason;
  batch.reversedAt = timestamp;
  batch.reversedBy = context.actorUserId;
  batch.updatedAt = timestamp;
  const reversal = appendLedger(store, {
    organizationId,
    periodId: batch.periodId,
    batchId: batch.id,
    action: 'reversed',
    credits: reversedCredits,
    actorUserId: context.actorUserId,
    resourceType: 'credit_batch',
    resourceId: batch.id,
    reason,
    createdAt: timestamp
  });
  appendAudit(store, context, 't81.credits.top_up_reversed', 'credit_batch', batch.id, {
    organizationId,
    batchId: batch.id,
    grantedCredits,
    consumedCredits,
    reservedCredits,
    reversedCredits,
    reversalMode,
    reason
  }, timestamp);
  return {
    ok: true,
    batch: structuredClone(batch),
    reversal: structuredClone(reversal),
    reversedCredits,
    blockedReservedCredits: reservedCredits,
    reversalMode,
    replayed: false
  };
}

export function setTenantUserCreditLimit(store, context, input = {}) {
  initializeCreditCollections(store);
  assertOrganizationAdmin(context);
  const organizationId = scopedOrganizationId(context, input.organizationId);
  const userId = requiredText(input.userId, 'T81_USER_REQUIRED');
  const user = (store.users || []).find((item) => item.id === userId && item.organizationId === organizationId);
  if (!user) throw codedError('T81_USER_NOT_FOUND');
  if (!isCreditLimitEligibleUser(user)) {
    throw codedError('T81_USER_LIMIT_TARGET_FORBIDDEN');
  }
  const limit = nonNegativeInteger(input.limit, 'T81_USER_LIMIT_INVALID');
  const timestamp = instant(input.now);
  let record = store.tenantCreditUserLimits.find((item) => {
    return item.organizationId === organizationId && item.userId === userId;
  });
  if (!record) {
    record = {
      id: stableId('credit_user_limit', organizationId, userId),
      organizationId,
      userId,
      createdAt: timestamp
    };
    store.tenantCreditUserLimits.push(record);
  }
  Object.assign(record, {
    limit,
    status: user.status === 'disabled' ? 'released' : 'active',
    releasedAt: user.status === 'disabled' ? timestamp : null,
    updatedAt: timestamp,
    updatedBy: context.actorUserId
  });
  appendAudit(store, context, 't81.user_limit.updated', 'credit_user_limit', record.id, {
    organizationId,
    userId,
    limit,
    status: record.status
  }, timestamp);
  return { ok: true, userLimit: structuredClone(record) };
}

export function reserveRootTaskCredit(store, context, input = {}) {
  initializeCreditCollections(store);
  const organizationId = scopedOrganizationId(context, input.organizationId);
  const rootTaskId = requiredText(input.rootTaskId, 'T81_ROOT_TASK_REQUIRED');
  const enterpriseId = requiredText(input.enterpriseId, 'T81_ENTERPRISE_REQUIRED');
  assertEnterprise(store, organizationId, enterpriseId);
  assertEnterpriseAccess(context, enterpriseId);
  const idempotencyKey = requiredText(input.idempotencyKey, 'T81_IDEMPOTENCY_KEY_REQUIRED');
  const taskCreatedAt = validDate(input.taskCreatedAt || input.now || new Date(), 'T81_TASK_TIME_INVALID').toISOString();
  assertActiveActor(store, context, organizationId);
  const binding = billingBinding(store, organizationId);
  const existing = store.tenantCreditReservations.find((item) => {
    return item.organizationId === organizationId && item.rootTaskId === rootTaskId;
  });
  if (existing) {
    const explicitTaskTimeConflicts = input.taskCreatedAt
      && existing.taskCreatedAt
      && existing.taskCreatedAt !== taskCreatedAt;
    if (
      existing.idempotencyKey !== idempotencyKey
      || existing.enterpriseId !== enterpriseId
      || existing.actorUserId !== context.actorUserId
      || explicitTaskTimeConflicts
    ) {
      throw codedError('T81_ROOT_TASK_IDEMPOTENCY_CONFLICT');
    }
    if (existing.status === 'released_safe') {
      if (binding?.billingStatus !== 'active') throw codedError('T81_BILLING_DISABLED');
      activePlan(store, binding.planId);
      const timestamp = monotonicInstant(input.now, existing.updatedAt);
      const period = ensureCurrentCreditPeriod(store, context, { organizationId, now: timestamp });
      assertUserCreditLimit(store, organizationId, context.actorUserId, period?.id);
      const batch = eligibleBatches(store, organizationId, timestamp)
        .find((item) => availableInBatch(item) >= 1);
      if (!batch) throw codedError('T81_CREDITS_INSUFFICIENT');
      batch.reservedCredits = Number(batch.reservedCredits || 0) + 1;
      batch.updatedAt = timestamp;
      Object.assign(existing, {
        periodId: period?.id || null,
        status: 'reserved',
        allocations: [{ batchId: batch.id, credits: 1 }],
        linkedTaskId: null,
        reason: 'safe_retry_reserved',
        attemptCount: Number(existing.attemptCount || 1) + 1,
        updatedAt: timestamp
      });
      appendLedger(store, {
        organizationId,
        enterpriseId,
        periodId: period?.id || null,
        batchId: batch.id,
        reservationId: existing.id,
        rootTaskId,
        action: 'reserved',
        credits: 1,
        actorUserId: context.actorUserId,
        resourceType: 'root_task',
        resourceId: rootTaskId,
        reason: 'safe_retry_reserved',
        attemptCount: existing.attemptCount,
        createdAt: timestamp
      });
      appendAudit(store, context, 't81.credits.retry_reserved', 'root_task', rootTaskId, {
        organizationId,
        enterpriseId,
        reservationId: existing.id,
        attemptCount: existing.attemptCount
      }, timestamp);
      return {
        ok: true,
        billingApplied: true,
        reservation: structuredClone(existing),
        replayed: false,
        retried: true
      };
    }
    return { ok: true, billingApplied: true, reservation: structuredClone(existing), replayed: true };
  }
  if (!binding?.billingEffectiveAt || Date.parse(taskCreatedAt) < Date.parse(binding.billingEffectiveAt)) {
    return { ok: true, billingApplied: false, reservation: null };
  }
  if (binding.billingStatus !== 'active') throw codedError('T81_BILLING_DISABLED');
  activePlan(store, binding.planId);
  const timestamp = instant(input.now || taskCreatedAt);
  const period = ensureCurrentCreditPeriod(store, context, { organizationId, now: timestamp });
  assertUserCreditLimit(store, organizationId, context.actorUserId, period?.id);
  const batches = eligibleBatches(store, organizationId, timestamp);
  const batch = batches.find((item) => availableInBatch(item) >= 1);
  if (!batch) throw codedError('T81_CREDITS_INSUFFICIENT');
  batch.reservedCredits = Number(batch.reservedCredits || 0) + 1;
  batch.updatedAt = timestamp;
  const reservation = {
    id: stableId('credit_reservation', organizationId, rootTaskId),
    organizationId,
    enterpriseId,
    periodId: period?.id || null,
    rootTaskId,
    linkedTaskId: null,
    actorUserId: context.actorUserId,
    idempotencyKey,
    taskCreatedAt,
    credits: 1,
    status: 'reserved',
    attemptCount: 1,
    allocations: [{ batchId: batch.id, credits: 1 }],
    createdAt: timestamp,
    updatedAt: timestamp
  };
  store.tenantCreditReservations.push(reservation);
  appendLedger(store, {
    organizationId,
    enterpriseId,
    periodId: period?.id || null,
    batchId: batch.id,
    reservationId: reservation.id,
    rootTaskId,
    action: 'reserved',
    credits: 1,
    actorUserId: context.actorUserId,
    resourceType: 'root_task',
    resourceId: rootTaskId,
    reason: 'root_task_creation',
    createdAt: timestamp
  });
  appendAudit(store, context, 't81.credits.reserved', 'root_task', rootTaskId, {
    organizationId,
    enterpriseId,
    reservationId: reservation.id,
    credits: 1
  }, timestamp);
  return { ok: true, billingApplied: true, reservation: structuredClone(reservation), replayed: false };
}

export function transitionRootTaskCredit(store, context, input = {}) {
  initializeCreditCollections(store);
  const organizationId = scopedOrganizationId(context, input.organizationId);
  const rootTaskId = requiredText(input.rootTaskId, 'T81_ROOT_TASK_REQUIRED');
  const reservation = store.tenantCreditReservations.find((item) => {
    return item.organizationId === organizationId && item.rootTaskId === rootTaskId;
  });
  if (!reservation) throw codedError('T81_CREDIT_RESERVATION_NOT_FOUND');
  const toStatus = String(input.toStatus || '');
  if (!['consumed', 'released_safe', 'unknown'].includes(toStatus)) {
    throw codedError('T81_CREDIT_TRANSITION_INVALID');
  }
  const replayed = reservation.status === toStatus;
  if (!replayed && reservation.status === 'unknown') {
    if (!input.manualResolution || !canResolveUnknown(context)) throw codedError('T81_UNKNOWN_MANUAL_REVIEW_REQUIRED');
    requiredText(input.reason, 'T81_UNKNOWN_RESOLUTION_REASON_REQUIRED');
  } else if (!replayed && reservation.status !== 'reserved') {
    throw codedError('T81_CREDIT_TRANSITION_INVALID');
  }
  const linkedTaskId = String(input.linkedTaskId || reservation.linkedTaskId || '').trim();
  if (toStatus === 'consumed' && !linkedTaskId) {
    throw codedError('T81_LINKED_TASK_REQUIRED');
  }
  if (toStatus === 'consumed') {
    const linkedRootTask = (store.taxTasks || []).find((item) => (
      item.id === reservation.rootTaskId
      && item.organizationId === organizationId
      && item.enterpriseId === reservation.enterpriseId
    ));
    if (linkedTaskId !== reservation.rootTaskId || !linkedRootTask) {
      throw codedError(
        reservation.status === 'unknown'
          ? 'T81_UNKNOWN_LINKED_TASK_INVALID'
          : 'T81_LINKED_TASK_INVALID'
      );
    }
  }
  if (replayed) {
    return { ok: true, reservation: structuredClone(reservation), replayed: true };
  }
  const timestamp = monotonicInstant(input.now, reservation.updatedAt);
  for (const allocation of reservation.allocations || []) {
    const batch = store.tenantCreditBatches.find((item) => item.id === allocation.batchId);
    if (!batch || batch.organizationId !== organizationId) throw codedError('T81_CREDIT_BATCH_NOT_FOUND');
    if (reservation.status === 'unknown' && toStatus === 'unknown') continue;
    if (toStatus === 'consumed') {
      const nextReserved = Number(batch.reservedCredits || 0) - allocation.credits;
      const nextRemaining = Number(batch.remainingCredits || 0) - allocation.credits;
      if (nextReserved < 0 || nextRemaining < 0 || nextReserved > nextRemaining) {
        throw codedError('T81_CREDIT_BALANCE_INVARIANT');
      }
      batch.reservedCredits = nextReserved;
      batch.remainingCredits = nextRemaining;
    } else if (toStatus === 'released_safe') {
      const nextReserved = Number(batch.reservedCredits || 0) - allocation.credits;
      if (nextReserved < 0 || nextReserved > Number(batch.remainingCredits || 0)) {
        throw codedError('T81_CREDIT_BALANCE_INVARIANT');
      }
      batch.reservedCredits = nextReserved;
    }
    batch.updatedAt = timestamp;
  }
  reservation.status = toStatus;
  reservation.linkedTaskId = linkedTaskId || null;
  reservation.reason = String(input.reason || '').trim();
  reservation.updatedAt = timestamp;
  appendLedger(store, {
    organizationId,
    enterpriseId: reservation.enterpriseId,
    periodId: reservation.periodId,
    reservationId: reservation.id,
    rootTaskId,
    action: toStatus,
    credits: reservation.credits,
    actorUserId: context.actorUserId,
    resourceType: 'root_task',
    resourceId: rootTaskId,
    reason: reservation.reason,
    createdAt: timestamp
  });
  appendAudit(store, context, `t81.credits.${toStatus}`, 'root_task', rootTaskId, {
    organizationId,
    reservationId: reservation.id,
    linkedTaskId: reservation.linkedTaskId,
    reason: reservation.reason
  }, timestamp);
  return { ok: true, reservation: structuredClone(reservation), replayed: false };
}

export function reverseConsumedRootTaskCredit(store, context, input = {}) {
  assertPlatformActor(context);
  initializeCreditCollections(store);
  const organizationId = requiredText(input.organizationId, 'T81_ORGANIZATION_REQUIRED');
  const rootTaskId = requiredText(input.rootTaskId, 'T81_ROOT_TASK_REQUIRED');
  const reason = requiredText(input.reason, 'T81_REVERSAL_REASON_REQUIRED');
  const reservation = store.tenantCreditReservations.find((item) => {
    return item.organizationId === organizationId && item.rootTaskId === rootTaskId;
  });
  if (reservation?.status === 'reversed') {
    if (reservation.reason !== reason) throw codedError('T81_CREDIT_REVERSAL_CONFLICT');
    const replayBatch = store.tenantCreditBatches.find((item) => {
      return item.organizationId === organizationId && item.idempotencyKey === `reversal:${reservation.id}`;
    });
    if (!replayBatch) throw codedError('T81_CREDIT_BALANCE_INVARIANT');
    return {
      ok: true,
      reservation: structuredClone(reservation),
      batch: structuredClone(replayBatch),
      replayed: true
    };
  }
  if (!reservation || reservation.status !== 'consumed') {
    throw codedError('T81_CREDIT_REVERSAL_NOT_CONSUMED');
  }
  const timestamp = instant(input.now);
  const idempotencyKey = `reversal:${reservation.id}`;
  let batch = store.tenantCreditBatches.find((item) => {
    return item.organizationId === organizationId && item.idempotencyKey === idempotencyKey;
  });
  if (!batch) {
    batch = {
      id: stableId('credit_batch', organizationId, idempotencyKey),
      organizationId,
      periodId: reservation.periodId,
      source: 'reversal',
      idempotencyKey,
      grantedCredits: reservation.credits,
      remainingCredits: reservation.credits,
      reservedCredits: 0,
      status: 'active',
      reversedCredits: 0,
      reversalReservedCredits: 0,
      reversalReason: '',
      reversedAt: null,
      reversedBy: null,
      effectiveAt: timestamp,
      expiresAt: new Date(Date.parse(timestamp) + (30 * 24 * 60 * 60 * 1000)).toISOString(),
      reason,
      createdBy: context.actorUserId,
      createdAt: timestamp,
      updatedAt: timestamp
    };
    store.tenantCreditBatches.push(batch);
  }
  reservation.status = 'reversed';
  reservation.reason = reason;
  reservation.reversedAt = timestamp;
  reservation.reversedBy = context.actorUserId;
  reservation.updatedAt = timestamp;
  appendLedger(store, {
    organizationId,
    enterpriseId: reservation.enterpriseId,
    periodId: reservation.periodId,
    batchId: batch.id,
    reservationId: reservation.id,
    rootTaskId,
    action: 'reversed',
    credits: reservation.credits,
    actorUserId: context.actorUserId,
    resourceType: 'root_task',
    resourceId: rootTaskId,
    reason,
    createdAt: timestamp
  });
  appendAudit(store, context, 't81.credits.reversed', 'root_task', rootTaskId, {
    organizationId,
    reservationId: reservation.id,
    credits: reservation.credits,
    reason
  }, timestamp);
  return {
    ok: true,
    reservation: structuredClone(reservation),
    batch: structuredClone(batch),
    replayed: false
  };
}

export function recordProviderCost(store, context, input = {}) {
  initializeCreditCollections(store);
  if (!canRecordProviderCost(context)) throw codedError('T81_PROVIDER_COST_RECORD_FORBIDDEN');
  const organizationId = scopedOrganizationId(context, input.organizationId);
  const enterpriseId = requiredText(input.enterpriseId, 'T81_ENTERPRISE_REQUIRED');
  assertEnterprise(store, organizationId, enterpriseId);
  const taskId = requiredText(input.taskId, 'T81_TASK_REQUIRED');
  const timestamp = instant(input.now);
  const record = {
    id: stableId('provider_cost', organizationId, taskId, input.provider, input.capability, timestamp),
    organizationId,
    enterpriseId,
    taskId,
    provider: requiredText(input.provider, 'T81_PROVIDER_REQUIRED'),
    capability: requiredText(input.capability, 'T81_CAPABILITY_REQUIRED'),
    outcome: requiredText(input.outcome, 'T81_PROVIDER_OUTCOME_REQUIRED'),
    units: nonNegativeInteger(input.units, 'T81_PROVIDER_UNITS_INVALID'),
    costMicros: nonNegativeInteger(input.costMicros, 'T81_PROVIDER_COST_INVALID'),
    fallbackResult: String(input.fallbackResult || '').trim(),
    createdAt: timestamp,
    createdBy: context.actorUserId
  };
  store.externalProviderCostRecords.push(record);
  appendAudit(store, context, 't81.provider_cost.recorded', 'provider_cost', record.id, {
    organizationId,
    enterpriseId,
    taskId,
    provider: record.provider,
    capability: record.capability,
    outcome: record.outcome,
    units: record.units,
    costMicros: record.costMicros
  }, timestamp);
  return { ok: true, cost: structuredClone(record) };
}

// Runtime metering is a trusted server-side write, not a user-facing billing
// mutation. The initiating actor can legitimately be an enterprise customer,
// while the provider adapter and task scope remain server controlled.
export function recordProviderInvocations(store, context, input = {}) {
  initializeCreditCollections(store);
  if (context?.providerRuntimeTrusted !== true) {
    throw codedError('T81_PROVIDER_RUNTIME_CONTEXT_REQUIRED');
  }
  const organizationId = scopedOrganizationId(context, input.organizationId);
  assertOrganization(store, organizationId);
  const enterpriseId = requiredText(
    input.enterpriseId || context.enterpriseId,
    'T81_ENTERPRISE_REQUIRED'
  );
  assertEnterprise(store, organizationId, enterpriseId);
  const taskId = requiredText(input.taskId, 'T81_TASK_REQUIRED');
  const task = (store.taxTasks || []).find((item) => (
    item.id === taskId
    && item.organizationId === organizationId
    && item.enterpriseId === enterpriseId
  ));
  if (!task) throw codedError('T81_PROVIDER_COST_TASK_NOT_FOUND');
  const invocations = Array.isArray(input.invocations) ? input.invocations : [];
  const records = [];
  let replayed = invocations.length > 0;

  for (let index = 0; index < invocations.length; index += 1) {
    const invocation = invocations[index] && typeof invocations[index] === 'object'
      ? invocations[index]
      : {};
    if (invocation.externalApiCalled === false) continue;
    const provider = requiredText(invocation.provider, 'T81_PROVIDER_REQUIRED');
    const capability = requiredText(invocation.capability, 'T81_CAPABILITY_REQUIRED');
    const outcome = requiredText(invocation.outcome, 'T81_PROVIDER_OUTCOME_REQUIRED');
    const timestamp = instant(invocation.occurredAt || invocation.createdAt);
    const invocationId = String(
      invocation.invocationId || invocation.providerRequestId || ''
    ).trim() || stableId(
      'provider_invocation',
      taskId,
      provider,
      capability,
      invocation.sequence ?? index,
      timestamp
    );
    const id = stableId(
      'provider_cost',
      organizationId,
      taskId,
      provider,
      capability,
      invocationId
    );
    const existing = store.externalProviderCostRecords.find((item) => item.id === id);
    if (existing) {
      records.push(structuredClone(existing));
      continue;
    }
    replayed = false;
    const record = {
      id,
      organizationId,
      enterpriseId,
      taskId,
      provider,
      capability,
      outcome,
      units: nonNegativeInteger(invocation.units, 'T81_PROVIDER_UNITS_INVALID'),
      costMicros: nonNegativeInteger(invocation.costMicros, 'T81_PROVIDER_COST_INVALID'),
      fallbackResult: safeProviderResultCode(
        invocation.fallbackResult || input.fallbackResult
      ),
      createdAt: timestamp,
      createdBy: requiredText(context.actorUserId, 'T81_USER_REQUIRED')
    };
    store.externalProviderCostRecords.push(record);
    appendAudit(store, context, 't81.provider_cost.recorded', 'provider_cost', record.id, {
      organizationId,
      enterpriseId,
      taskId,
      provider,
      capability,
      outcome,
      units: record.units,
      costMicros: record.costMicros
    }, timestamp);
    records.push(structuredClone(record));
  }
  return { ok: true, records, replayed };
}

export function listProviderCosts(store, context, input = {}) {
  initializeCreditCollections(store);
  if (!isPlatformActor(context)) throw codedError('T81_PROVIDER_COST_ACCESS_DENIED');
  const organizationId = scopedOrganizationId(context, input.organizationId);
  assertOrganization(store, organizationId);
  return store.externalProviderCostRecords
    .filter((item) => item.organizationId === organizationId)
    .sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)))
    .map((item) => ({
      id: item.id,
      organizationId: item.organizationId,
      enterpriseId: item.enterpriseId,
      taskId: item.taskId,
      provider: item.provider,
      capability: item.capability,
      outcome: item.outcome,
      units: item.units,
      costMicros: item.costMicros,
      createdAt: item.createdAt
    }));
}

export function getTenantCreditSummary(store, context, input = {}) {
  initializeCreditCollections(store);
  if (!canViewOrganizationBilling(context)) throw codedError('T81_CREDIT_BALANCE_ACCESS_DENIED');
  const organizationId = scopedOrganizationId(context, input.organizationId);
  const timestamp = instant(input.now);
  const binding = billingBinding(store, organizationId);
  const plan = binding
    ? store.platformPlans.find((item) => item.id === binding.planId) || null
    : null;
  const period = currentCreditPeriod(store, organizationId, timestamp);
  const batches = eligibleBatches(store, organizationId, timestamp);
  const reservations = store.tenantCreditReservations.filter((item) => item.organizationId === organizationId);
  const availableCredits = batches.reduce((total, batch) => total + availableInBatch(batch), 0);
  const reservedCredits = reservations
    .filter((item) => ACTIVE_RESERVATION_STATUSES.has(item.status))
    .reduce((total, item) => total + Number(item.credits || 0), 0);
  const consumedCredits = reservations
    .filter((item) => item.status === 'consumed')
    .reduce((total, item) => total + Number(item.credits || 0), 0);
  const unknownCredits = reservations
    .filter((item) => item.status === 'unknown')
    .reduce((total, item) => total + Number(item.credits || 0), 0);
  const userLimit = store.tenantCreditUserLimits.find((item) => {
    return item.organizationId === organizationId && item.userId === context.actorUserId;
  });
  const summary = {
    ok: true,
    organizationId,
    billingStatus: binding?.billingStatus || 'disabled',
    billingEffectiveAt: binding?.billingEffectiveAt || null,
    planId: plan?.id || null,
    planName: plan?.name || '',
    cycleCredits: plan ? Number(plan.cycleCredits ?? DEFAULT_CYCLE_CREDITS) : null,
    periodStartAt: period?.startsAt || null,
    periodEndAt: period?.endsAt || null,
    availableCredits,
    reservedCredits,
    consumedCredits,
    unknownCredits,
    userLimit: userLimit?.limit ?? null
  };
  if (isPlatformActor(context)) {
    summary.providerCostMicros = Number.isSafeInteger(store.providerCostMicrosTotal)
      ? store.providerCostMicrosTotal
      : store.externalProviderCostRecords
        .filter((item) => item.organizationId === organizationId)
        .reduce((total, item) => total + Number(item.costMicros || 0), 0);
  }
  return summary;
}

export function listTenantCreditLedger(store, context, input = {}) {
  initializeCreditCollections(store);
  if (!canViewOrganizationBilling(context)) throw codedError('T81_CREDIT_LEDGER_ACCESS_DENIED');
  const organizationId = scopedOrganizationId(context, input.organizationId);
  return store.tenantCreditLedger
    .filter((item) => item.organizationId === organizationId)
    .sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)))
    .map((item) => structuredClone(item));
}

export function getUserCreditUsage(store, context, input = {}) {
  initializeCreditCollections(store);
  if (isEnterpriseActor(context)) throw codedError('T81_USER_USAGE_ACCESS_DENIED');
  const organizationId = scopedOrganizationId(context, input.organizationId);
  const requestedUserId = String(input.userId || '').trim();
  const userId = requestedUserId || requiredText(context.actorUserId, 'T81_USER_REQUIRED');
  const canTargetUser = isPlatformActor(context) || isOrganizationAdmin(context);
  if (userId !== context.actorUserId && !canTargetUser) throw codedError('T81_USER_USAGE_ACCESS_DENIED');
  if (!canTargetUser && !isInternalStaffActor(context)) throw codedError('T81_USER_USAGE_ACCESS_DENIED');
  const user = (store.users || []).find((item) => item.id === userId && item.organizationId === organizationId);
  if (!user) throw codedError('T81_USER_NOT_FOUND');
  const config = store.tenantCreditUserLimits.find((item) => {
    return item.organizationId === organizationId && item.userId === userId;
  });
  const timestamp = instant(input.now);
  const periodId = currentCreditPeriodId(store, organizationId, timestamp);
  const used = store.tenantCreditReservations
    .filter((item) => item.organizationId === organizationId)
    .filter((item) => item.actorUserId === userId)
    .filter((item) => item.periodId === periodId)
    .filter((item) => USER_LIMIT_STATUSES.has(item.status))
    .reduce((total, item) => total + Number(item.credits || 0), 0);
  const limit = config?.limit ?? null;
  const released = user.status === 'disabled' || config?.status === 'released';
  return {
    ok: true,
    organizationId,
    userId,
    status: released ? 'released' : (config?.status || 'not_configured'),
    limit,
    used,
    remaining: released ? 0 : (limit === null ? null : Math.max(0, limit - used))
  };
}

export function listTenantUserCreditUsage(store, context, input = {}) {
  initializeCreditCollections(store);
  if (!canViewOrganizationBilling(context)) throw codedError('T81_USER_LIMIT_LIST_ACCESS_DENIED');
  const organizationId = scopedOrganizationId(context, input.organizationId);
  assertOrganization(store, organizationId);
  const configuredUserIds = new Set(store.tenantCreditUserLimits
    .filter((item) => item.organizationId === organizationId)
    .map((item) => item.userId));
  return (store.users || [])
    .filter((user) => user.organizationId === organizationId)
    .filter((user) => isInternalStaffUser(user) || (
      configuredUserIds.has(user.id) && isCreditLimitEligibleUser(user)
    ))
    .map((user) => {
      const config = store.tenantCreditUserLimits.find((item) => (
        item.organizationId === organizationId && item.userId === user.id
      ));
      const usage = getUserCreditUsage(store, context, {
        organizationId,
        userId: user.id,
        now: input.now
      });
      return {
        userId: user.id,
        name: String(user.name || user.displayName || user.username || user.id),
        status: usage.status,
        limit: config?.limit ?? usage.limit,
        used: usage.used,
        remaining: usage.remaining
      };
    })
    .sort((left, right) => left.userId.localeCompare(right.userId));
}

export function toEnterpriseTaskBillingView(result = {}) {
  return {
    ok: result.ok !== false,
    taskAccepted: result.ok !== false
  };
}

export function toEnterpriseBillingError() {
  return {
    code: 'TASK_TEMPORARILY_UNAVAILABLE',
    message: '任务暂时无法处理，请联系服务人员。',
    retryable: false
  };
}

export function validateCreditStoreInvariants(store) {
  initializeCreditCollections(store);
  const batchIds = new Set();
  const reservationKeys = new Set();
  const ledgerIds = new Set();
  const expectedReservedByBatch = new Map();
  let grantedCredits = 0;
  let remainingCredits = 0;
  let reservedCredits = 0;

  for (const batch of store.tenantCreditBatches) {
    if (batchIds.has(batch.id)) throw codedError('T81_CREDIT_BALANCE_INVARIANT');
    batchIds.add(batch.id);
    const granted = Number(batch.grantedCredits);
    const remaining = Number(batch.remainingCredits);
    const reserved = Number(batch.reservedCredits || 0);
    if (
      !Number.isInteger(granted)
      || granted <= 0
      || !Number.isInteger(remaining)
      || remaining < 0
      || remaining > granted
      || !Number.isInteger(reserved)
      || reserved < 0
      || reserved > remaining
    ) {
      throw codedError('T81_CREDIT_BALANCE_INVARIANT');
    }
    grantedCredits += granted;
    remainingCredits += remaining;
    reservedCredits += reserved;
    expectedReservedByBatch.set(batch.id, 0);
  }

  for (const reservation of store.tenantCreditReservations) {
    const key = `${reservation.organizationId}:${reservation.rootTaskId}`;
    if (reservationKeys.has(key)) throw codedError('T81_CREDIT_BALANCE_INVARIANT');
    reservationKeys.add(key);
    const credits = Number(reservation.credits);
    if (!Number.isInteger(credits) || credits <= 0 || !ROOT_CREDIT_STATUSES.includes(reservation.status)) {
      throw codedError('T81_CREDIT_BALANCE_INVARIANT');
    }
    let allocated = 0;
    for (const allocation of reservation.allocations || []) {
      const allocationCredits = Number(allocation.credits);
      const batch = store.tenantCreditBatches.find((item) => item.id === allocation.batchId);
      if (
        !batch
        || batch.organizationId !== reservation.organizationId
        || !Number.isInteger(allocationCredits)
        || allocationCredits <= 0
      ) {
        throw codedError('T81_CREDIT_BALANCE_INVARIANT');
      }
      allocated += allocationCredits;
      if (ACTIVE_RESERVATION_STATUSES.has(reservation.status)) {
        expectedReservedByBatch.set(
          batch.id,
          Number(expectedReservedByBatch.get(batch.id) || 0) + allocationCredits
        );
      }
    }
    if (allocated !== credits) throw codedError('T81_CREDIT_BALANCE_INVARIANT');
  }

  let consumedCredits = 0;
  let reversedBatchCredits = 0;
  for (const entry of store.tenantCreditLedger) {
    if (ledgerIds.has(entry.id)) throw codedError('T81_CREDIT_BALANCE_INVARIANT');
    ledgerIds.add(entry.id);
    const credits = Number(entry.credits);
    if (!Number.isInteger(credits) || credits <= 0) throw codedError('T81_CREDIT_BALANCE_INVARIANT');
    if (entry.action === 'consumed') consumedCredits += credits;
    if (entry.action === 'reversed' && entry.resourceType === 'credit_batch') {
      const batch = store.tenantCreditBatches.find((item) => item.id === entry.batchId);
      if (
        !batch
        || batch.id !== entry.resourceId
        || batch.organizationId !== entry.organizationId
        || batch.source !== 'top_up'
      ) {
        throw codedError('T81_CREDIT_BALANCE_INVARIANT');
      }
      reversedBatchCredits += credits;
    }
  }
  for (const batch of store.tenantCreditBatches) {
    if (Number(batch.reservedCredits || 0) !== Number(expectedReservedByBatch.get(batch.id) || 0)) {
      throw codedError('T81_CREDIT_BALANCE_INVARIANT');
    }
  }
  if (grantedCredits - consumedCredits - reversedBatchCredits !== remainingCredits) {
    throw codedError('T81_CREDIT_BALANCE_INVARIANT');
  }
  return {
    ok: true,
    totals: {
      grantedCredits,
      consumedCredits,
      reversedBatchCredits,
      remainingCredits,
      reservedCredits,
      reservationCount: store.tenantCreditReservations.length,
      ledgerCount: store.tenantCreditLedger.length
    }
  };
}

export function initializeCreditCollections(store) {
  for (const key of [
    'tenantCreditPeriods',
    'tenantCreditBatches',
    'tenantCreditUserLimits',
    'tenantCreditReservations',
    'tenantCreditLedger',
    'externalProviderCostRecords',
    'auditLogs'
  ]) {
    if (!Array.isArray(store[key])) store[key] = [];
  }
  if (!Array.isArray(store.tenantPlanBindings)) store.tenantPlanBindings = [];
  if (!Array.isArray(store.platformPlans)) store.platformPlans = [];
  return store;
}

function currentCreditPeriod(store, organizationId, at) {
  const binding = billingBinding(store, organizationId);
  if (!binding?.billingEffectiveAt || Date.parse(at) < Date.parse(binding.billingEffectiveAt)) return null;
  const periodValue = computeRollingBillingPeriod({
    anchorAt: binding.billingAnchorAt || binding.billingEffectiveAt,
    at,
    timeZone: binding.billingTimeZone || 'Asia/Shanghai'
  });
  return store.tenantCreditPeriods.find((item) => {
    return item.organizationId === organizationId && item.startsAt === periodValue.startsAt;
  }) || null;
}

function currentCreditPeriodId(store, organizationId, at) {
  return currentCreditPeriod(store, organizationId, at)?.id || null;
}

function activeBillingBinding(store, organizationId) {
  const binding = billingBinding(store, organizationId);
  if (!binding?.billingEffectiveAt || binding.billingStatus !== 'active') {
    throw codedError('T81_BILLING_DISABLED');
  }
  return binding;
}

function billingBinding(store, organizationId) {
  return store.tenantPlanBindings.find((item) => item.organizationId === organizationId) || null;
}

function activePlan(store, planId) {
  const plan = store.platformPlans.find((item) => item.id === planId && item.status === 'active');
  if (!plan) throw codedError('T81_PLAN_NOT_FOUND');
  return plan;
}

function positiveCapacity(value) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : null;
}

function assertUserCreditLimit(store, organizationId, userId, periodId) {
  const config = store.tenantCreditUserLimits.find((item) => {
    return item.organizationId === organizationId && item.userId === userId && item.status === 'active';
  });
  if (!config) return;
  const used = store.tenantCreditReservations.filter((item) => {
    return item.organizationId === organizationId
      && item.actorUserId === userId
      && item.periodId === periodId
      && USER_LIMIT_STATUSES.has(item.status);
  }).reduce((total, item) => total + Number(item.credits || 0), 0);
  if (used + 1 > config.limit) throw codedError('T81_USER_CREDIT_LIMIT_EXCEEDED');
}

function eligibleBatches(store, organizationId, at) {
  const timestamp = Date.parse(at);
  return store.tenantCreditBatches
    .filter((item) => item.organizationId === organizationId)
    .filter((item) => item.status !== 'reversed')
    .filter((item) => !findTopUpBatchReversal(store, organizationId, item.id))
    .filter((item) => Date.parse(item.effectiveAt || item.createdAt) <= timestamp)
    .filter((item) => !item.expiresAt || Date.parse(item.expiresAt) > timestamp)
    .filter((item) => availableInBatch(item) > 0)
    .sort((left, right) => {
      const leftExpiry = left.expiresAt ? Date.parse(left.expiresAt) : Number.MAX_SAFE_INTEGER;
      const rightExpiry = right.expiresAt ? Date.parse(right.expiresAt) : Number.MAX_SAFE_INTEGER;
      return leftExpiry - rightExpiry
        || String(left.createdAt).localeCompare(String(right.createdAt))
        || String(left.id).localeCompare(String(right.id));
    });
}

function findTopUpBatchReversal(store, organizationId, batchId) {
  return (store.tenantCreditLedger || []).find((item) => (
    item.organizationId === organizationId
    && item.batchId === batchId
    && item.action === 'reversed'
    && item.resourceType === 'credit_batch'
    && item.resourceId === batchId
  )) || null;
}

function durableTopUpBatchReversal(batch) {
  return {
    id: stableId('credit_ledger', batch.organizationId, 'reversed', batch.id, batch.reversedAt),
    organizationId: batch.organizationId,
    enterpriseId: null,
    periodId: batch.periodId || null,
    batchId: batch.id,
    reservationId: null,
    rootTaskId: null,
    action: 'reversed',
    credits: Number(batch.reversedCredits || 0),
    actorUserId: batch.reversedBy,
    resourceType: 'credit_batch',
    resourceId: batch.id,
    reason: batch.reversalReason || '',
    createdAt: batch.reversedAt
  };
}

function availableInBatch(batch) {
  return Math.max(0, Number(batch.remainingCredits || 0) - Number(batch.reservedCredits || 0));
}

function appendLedger(store, input) {
  const identityParts = [
    input.organizationId,
    input.action,
    input.reservationId || input.batchId || input.resourceId,
    input.createdAt
  ];
  if (input.attemptCount) identityParts.push(input.attemptCount);
  const ledger = {
    id: stableId('credit_ledger', ...identityParts),
    organizationId: input.organizationId,
    enterpriseId: input.enterpriseId || null,
    periodId: input.periodId || null,
    batchId: input.batchId || null,
    reservationId: input.reservationId || null,
    rootTaskId: input.rootTaskId || null,
    action: input.action,
    credits: Number(input.credits || 0),
    actorUserId: input.actorUserId,
    resourceType: input.resourceType,
    resourceId: input.resourceId,
    reason: input.reason || '',
    createdAt: input.createdAt
  };
  if (!store.tenantCreditLedger.some((item) => item.id === ledger.id)) {
    store.tenantCreditLedger.push(ledger);
  }
  return ledger;
}

function appendAudit(store, context, action, resourceType, resourceId, details, createdAt) {
  const audit = {
    id: stableId('audit', action, resourceId, createdAt, context.actorUserId),
    organizationId: details.organizationId || context.organizationId || null,
    enterpriseId: details.enterpriseId || null,
    actorUserId: context.actorUserId,
    action,
    resourceType,
    resourceId,
    result: 'success',
    requestId: context.requestId || '',
    details,
    createdAt
  };
  if (!store.auditLogs.some((item) => item.id === audit.id)) store.auditLogs.push(audit);
  return audit;
}

function scopedOrganizationId(context = {}, requestedOrganizationId = '') {
  const requested = String(requestedOrganizationId || '').trim();
  if (isPlatformActor(context)) {
    return requested || requiredText(context.organizationId, 'T81_ORGANIZATION_REQUIRED');
  }
  const trusted = requiredText(context.organizationId, 'T81_ORGANIZATION_REQUIRED');
  if (requested && requested !== trusted) throw codedError('T81_CROSS_TENANT_FORBIDDEN');
  return trusted;
}

function assertOrganization(store, organizationId) {
  if (!(store.organizations || []).some((item) => item.id === organizationId && item.status !== 'disabled')) {
    throw codedError('T81_ORGANIZATION_NOT_FOUND');
  }
}

function assertEnterprise(store, organizationId, enterpriseId) {
  if (!(store.enterprises || []).some((item) => {
    return item.id === enterpriseId && item.organizationId === organizationId && item.status !== 'disabled';
  })) {
    throw codedError('T81_ENTERPRISE_NOT_FOUND');
  }
}

function assertEnterpriseAccess(context, enterpriseId) {
  if (!isEnterpriseActor(context)) return;
  const allowedEnterpriseIds = Array.isArray(context.allowedEnterpriseIds)
    ? context.allowedEnterpriseIds
    : [];
  if (!allowedEnterpriseIds.includes(enterpriseId)) throw codedError('T81_ENTERPRISE_ACCESS_FORBIDDEN');
}

function assertActiveActor(store, context, organizationId) {
  if (isPlatformActor(context)) return;
  const actorUserId = requiredText(context.actorUserId, 'T81_USER_REQUIRED');
  const actor = (store.users || []).find((item) => {
    return item.id === actorUserId && item.organizationId === organizationId;
  });
  if (!actor || actor.status === 'disabled') throw codedError('T81_USER_DISABLED');
}

function assertPlatformActor(context = {}) {
  if (!isPlatformActor(context)) throw codedError('T81_PLATFORM_ADMIN_REQUIRED');
}

function assertOrganizationAdmin(context = {}) {
  if (!isOrganizationAdmin(context)) {
    throw codedError('T81_ORGANIZATION_ADMIN_REQUIRED');
  }
}

function isOrganizationAdmin(context = {}) {
  return (context.roles || []).some((role) => ORGANIZATION_ADMIN_ROLES.has(role));
}

function isPlatformActor(context = {}) {
  return (context.roles || []).some((role) => ['system_admin', 'platform_admin'].includes(role));
}

function canResolveUnknown(context = {}) {
  return isPlatformActor(context)
    || isOrganizationAdmin(context);
}

function isEnterpriseActor(context = {}) {
  return (context.roles || []).some((role) => ENTERPRISE_ROLES.has(role));
}

function isInternalStaffActor(context = {}) {
  return (context.roles || []).some((role) => INTERNAL_STAFF_ROLES.has(role));
}

function userRoles(user = {}) {
  return new Set([
    ...(Array.isArray(user.roles) ? user.roles : []),
    user.role,
    user.legacyRole,
  ].map((role) => String(role || '').trim()).filter(Boolean));
}

function isInternalStaffUser(user = {}) {
  const roles = userRoles(user);
  return [...roles].some((role) => INTERNAL_STAFF_ROLES.has(role));
}

function isCreditLimitEligibleUser(user = {}) {
  const roles = userRoles(user);
  if ([...roles].some((role) => ENTERPRISE_ROLES.has(role))) return false;
  return [...roles].some((role) => (
    INTERNAL_STAFF_ROLES.has(role) || ORGANIZATION_ADMIN_ROLES.has(role)
  ));
}

function canViewOrganizationBilling(context = {}) {
  return isPlatformActor(context) || isOrganizationAdmin(context);
}

function canRecordProviderCost(context = {}) {
  return isPlatformActor(context) || isOrganizationAdmin(context) || isInternalStaffActor(context);
}

function safeProviderResultCode(value) {
  return String(value || '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_.:-]/g, '_')
    .slice(0, 120);
}

function stableId(prefix, ...values) {
  const digest = crypto.createHash('sha256').update(values.map((value) => String(value || '')).join('|')).digest('hex');
  return `${prefix}_${digest.slice(0, 24)}`;
}

function instant(value = new Date()) {
  return validDate(value, 'T81_TIME_INVALID').toISOString();
}

function monotonicInstant(value, previousValue) {
  const requested = validDate(value ?? new Date(), 'T81_TIME_INVALID');
  const previous = validDate(previousValue, 'T81_TIME_INVALID');
  if (requested.getTime() > previous.getTime()) return requested.toISOString();
  return new Date(previous.getTime() + 1).toISOString();
}

function validDate(value, code) {
  const date = value instanceof Date ? new Date(value.getTime()) : new Date(value);
  if (!Number.isFinite(date.getTime())) throw codedError(code);
  return date;
}

function requiredText(value, code) {
  const text = String(value || '').trim();
  if (!text) throw codedError(code);
  return text;
}

function positiveInteger(value, code) {
  const number = Number(value);
  if (!Number.isInteger(number) || number <= 0) throw codedError(code);
  return number;
}

function nonNegativeInteger(value, code) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 0) throw codedError(code);
  return number;
}

function codedError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

function assertTimeZone(timeZone) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone }).format(new Date(0));
  } catch {
    throw codedError('T81_BILLING_TIME_ZONE_INVALID');
  }
}

function zonedParts(date, timeZone) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return {
    year: Number(values.year),
    month: Number(values.month),
    day: Number(values.day),
    hour: Number(values.hour),
    minute: Number(values.minute),
    second: Number(values.second),
    millisecond: date.getUTCMilliseconds()
  };
}

function anchoredMonthInstant(anchorParts, anchorDay, offset, timeZone) {
  const monthIndex = (anchorParts.year * 12) + (anchorParts.month - 1) + offset;
  const year = Math.floor(monthIndex / 12);
  const month = (monthIndex % 12) + 1;
  const day = Math.min(anchorDay, daysInMonth(year, month));
  return zonedDateToUtc({
    year,
    month,
    day,
    hour: anchorParts.hour,
    minute: anchorParts.minute,
    second: anchorParts.second,
    millisecond: anchorParts.millisecond
  }, timeZone);
}

function zonedDateToUtc(parts, timeZone) {
  const target = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
    parts.millisecond
  );
  let candidate = target;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const actual = zonedParts(new Date(candidate), timeZone);
    const actualAsUtc = Date.UTC(
      actual.year,
      actual.month - 1,
      actual.day,
      actual.hour,
      actual.minute,
      actual.second,
      actual.millisecond
    );
    const difference = target - actualAsUtc;
    candidate += difference;
    if (difference === 0) break;
  }
  return new Date(candidate);
}

function daysInMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}
