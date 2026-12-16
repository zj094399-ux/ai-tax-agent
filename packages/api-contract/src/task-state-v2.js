export const TASK_STATE_SCHEMA_VERSION = '2026-07-20.task-state.v2';

export const TASK_LIFECYCLE_TYPES = Object.freeze([
  'customer_relationship',
  'periodic_service',
  'exception'
]);

export const TASK_MAIN_STATUSES = Object.freeze([
  'created',
  'assigned',
  'processing',
  'reviewing',
  'completed',
  'archived',
  'paused',
  'terminated'
]);

export const TASK_WAITING_REASONS = Object.freeze([
  'waiting_customer_material',
  'waiting_customer_confirm',
  'waiting_authorization',
  'waiting_external_result',
  'waiting_receipt',
  'waiting_review',
  'waiting_manual_operation'
]);

export const TASK_REVIEW_STATUSES = Object.freeze([
  'not_started',
  'pending',
  'approved',
  'returned',
  'rejected'
]);

export const TASK_AUTHORIZATION_STATUSES = Object.freeze([
  'not_required',
  'pending',
  'approved',
  'rejected',
  'expired',
  'revoked'
]);

export const TASK_EXCEPTION_STATUSES = Object.freeze([
  'none',
  'warning',
  'blocked',
  'failed'
]);

export const TASK_EXECUTION_MODES = Object.freeze([
  'ai_preparation',
  'human_operation',
  'manual_external',
  'provider_sandbox',
  'provider_production',
  'manual_intervention'
]);

export const TASK_STATE_EVENT_TYPES = Object.freeze([
  'created',
  'assigned',
  'updated',
  'reviewed',
  'authorized',
  'reopened',
  'reassigned',
  'retried',
  'withdrawn',
  'corrected',
  'escalated',
  'review_returned',
  'manual_intervention'
]);

export const TASK_BUSINESS_STAGES = Object.freeze({
  customer_relationship: Object.freeze([
    'opportunity',
    'contracted',
    'acceptance_assessment',
    'customer_profile',
    'material_handover',
    'in_service',
    'renewal_or_pause',
    'service_terminated',
    'handover_archived'
  ]),
  periodic_service: Object.freeze([
    'period_plan',
    'material_collection',
    'material_verification',
    'accounting_processing',
    'independent_review',
    'formal_posting',
    'filing_preparation',
    'authorization',
    'external_result',
    'receipt_upload',
    'receipt_review',
    'customer_notification',
    'archived'
  ]),
  exception: Object.freeze([
    'detected',
    'assigned',
    'evidence_collection',
    'waiting_intervention',
    'handling',
    'rechecking',
    'closed',
    'reopened'
  ])
});

const MAIN_TRANSITIONS = Object.freeze({
  created: Object.freeze(['assigned', 'paused', 'terminated']),
  assigned: Object.freeze(['processing', 'paused', 'terminated']),
  processing: Object.freeze(['reviewing', 'completed', 'paused', 'terminated']),
  reviewing: Object.freeze(['processing', 'completed', 'paused', 'terminated']),
  paused: Object.freeze(['processing', 'terminated']),
  completed: Object.freeze(['archived', 'processing']),
  archived: Object.freeze(['processing']),
  terminated: Object.freeze([])
});

const SAME_STATE_EVENTS = new Set([
  'updated',
  'reassigned',
  'retried',
  'withdrawn',
  'corrected',
  'escalated',
  'review_returned',
  'authorized',
  'reviewed',
  'manual_intervention'
]);

const REOPEN_REQUIRED_FROM = new Set(['completed', 'archived']);
const RESPONSIBILITY_FIELDS = Object.freeze([
  ['owner', 'TASK_STATE_HUMAN_OWNER_REQUIRED'],
  ['review.reviewedBy', 'TASK_STATE_HUMAN_REVIEWER_REQUIRED'],
  ['authorization.authorizedBy', 'TASK_STATE_HUMAN_AUTHORIZER_REQUIRED'],
  ['execution.executedBy', 'TASK_STATE_HUMAN_EXECUTOR_REQUIRED'],
  ['execution.receiptReviewedBy', 'TASK_STATE_HUMAN_RECEIPT_REVIEWER_REQUIRED']
]);

export function createTaskStateV2(input = {}) {
  const lifecycleType = enumValue(
    input.lifecycleType,
    TASK_LIFECYCLE_TYPES,
    'TASK_STATE_LIFECYCLE'
  );
  const state = {
    schemaVersion: TASK_STATE_SCHEMA_VERSION,
    lifecycleType,
    businessStage: enumValue(
      input.businessStage,
      TASK_BUSINESS_STAGES[lifecycleType],
      'TASK_STATE_BUSINESS_STAGE'
    ),
    mainStatus: enumValue(input.mainStatus || 'created', TASK_MAIN_STATUSES, 'TASK_STATE_MAIN_STATUS'),
    waitingReason: optionalEnum(input.waitingReason, TASK_WAITING_REASONS, 'TASK_STATE_WAITING_REASON'),
    reviewStatus: enumValue(
      input.reviewStatus || 'not_started',
      TASK_REVIEW_STATUSES,
      'TASK_STATE_REVIEW_STATUS'
    ),
    authorizationStatus: enumValue(
      input.authorizationStatus || 'not_required',
      TASK_AUTHORIZATION_STATUSES,
      'TASK_STATE_AUTHORIZATION_STATUS'
    ),
    exceptionStatus: enumValue(
      input.exceptionStatus || 'none',
      TASK_EXCEPTION_STATUSES,
      'TASK_STATE_EXCEPTION_STATUS'
    ),
    executionMode: enumValue(
      input.executionMode || 'ai_preparation',
      TASK_EXECUTION_MODES,
      'TASK_STATE_EXECUTION_MODE'
    ),
    owner: normalizeParty(input.owner, 'TASK_STATE_HUMAN_OWNER_REQUIRED'),
    review: normalizeReview(input.review),
    authorization: normalizeAuthorization(input.authorization),
    execution: normalizeExecution(input.execution),
    evidence: normalizeEvidence(input.evidence || []),
    isFormalResult: input.isFormalResult === true,
    legacy: normalizeLegacy(input.legacy),
    version: positiveInteger(input.version || 1, 'TASK_STATE_VERSION')
  };
  assertValidTaskState(state, { referenceTime: input.referenceTime });
  return deepFreeze(state);
}

export function validateTaskStateV2(state, options = {}) {
  try {
    assertValidTaskState(state, options);
    return { ok: true, errors: [] };
  } catch (error) {
    return { ok: false, errors: [error.code || error.message] };
  }
}

export function transitionTaskStateV2(current, input = {}) {
  assertValidTaskState(current, {
    referenceTime: input.referenceTime,
    allowExpiredAuthorization: true
  });
  const eventType = enumValue(input.eventType, TASK_STATE_EVENT_TYPES, 'TASK_STATE_EVENT_TYPE');
  const actor = normalizeEventActor(input.actor);
  const patch = input.patch && typeof input.patch === 'object' ? input.patch : {};
  const nextMainStatus = patch.mainStatus || current.mainStatus;
  assertMainTransition(current.mainStatus, nextMainStatus, eventType);
  if (current.exceptionStatus === 'blocked') {
    const progresses = nextMainStatus !== current.mainStatus
      || (patch.businessStage && patch.businessStage !== current.businessStage);
    if (progresses && (eventType !== 'manual_intervention' || actor.actorType !== 'human')) {
      throw codedError('TASK_STATE_BLOCKED_MANUAL_INTERVENTION_REQUIRED');
    }
  }
  if (patch.owner && patch.owner.userId !== current.owner?.userId && !['assigned', 'reassigned'].includes(eventType)) {
    throw codedError('TASK_STATE_REASSIGN_EVENT_REQUIRED');
  }

  const next = createTaskStateV2({
    ...current,
    ...patch,
    owner: patch.owner === undefined ? current.owner : patch.owner,
    review: patch.review === undefined ? current.review : patch.review,
    authorization: patch.authorization === undefined ? current.authorization : patch.authorization,
    execution: patch.execution === undefined ? current.execution : patch.execution,
    evidence: patch.evidence === undefined ? current.evidence : patch.evidence,
    legacy: patch.legacy === undefined ? current.legacy : patch.legacy,
    version: Number(current.version) + 1,
    referenceTime: input.referenceTime
  });
  assertStageTransition(current, next, eventType);

  const event = deepFreeze({
    eventId: cleanText(input.eventId || randomId('task_state_event'), 180),
    schemaVersion: TASK_STATE_SCHEMA_VERSION,
    eventType,
    actor,
    reason: requiredText(input.reason || defaultEventReason(eventType), 'TASK_STATE_EVENT_REASON', 500),
    requestId: cleanText(input.requestId || '', 180),
    evidenceRefs: normalizeEvidence(input.evidenceRefs || []),
    before: snapshot(current),
    after: snapshot(next),
    createdAt: validTimestamp(input.now || new Date().toISOString(), 'TASK_STATE_EVENT_TIME')
  });
  return deepFreeze({ state: next, event });
}

export function projectLegacyTaskState(task = {}, options = {}) {
  const status = String(task.status || 'created').trim().toLowerCase();
  const type = String(task.type || '').trim().toLowerCase();
  const mainStatus = legacyMainStatus(status);
  const highRisk = ['invoice', 'tax', 'tax_filing', 'bookkeeping', 'invoice_verification'].includes(type);
  const businessStage = legacyBusinessStage(status, type);
  const exceptionStatus = ['failed', 'unknown', 'manual_reconciliation_required'].includes(status)
    ? 'failed'
    : status === 'blocked'
      ? 'blocked'
      : 'none';
  const waitingReason = legacyWaitingReason(status);
  const executionMode = legacyExecutionMode(status);
  return createTaskStateV2({
    lifecycleType: options.lifecycleType || 'periodic_service',
    businessStage,
    mainStatus,
    waitingReason,
    reviewStatus: 'not_started',
    authorizationStatus: highRisk ? 'pending' : 'not_required',
    exceptionStatus,
    executionMode,
    owner: null,
    evidence: [],
    isFormalResult: false,
    legacy: {
      sourceFamily: cleanText(options.sourceFamily || 'unknown', 100),
      sourceStatus: cleanText(status, 100),
      verificationRequired: true,
      projectionReason: 'legacy_status_does_not_prove_review_authorization_or_formal_result'
    }
  });
}

function assertValidTaskState(state, { referenceTime, allowExpiredAuthorization = false } = {}) {
  if (!state || state.schemaVersion !== TASK_STATE_SCHEMA_VERSION) {
    throw codedError('TASK_STATE_SCHEMA_VERSION_INVALID');
  }
  enumValue(state.lifecycleType, TASK_LIFECYCLE_TYPES, 'TASK_STATE_LIFECYCLE');
  enumValue(state.businessStage, TASK_BUSINESS_STAGES[state.lifecycleType] || [], 'TASK_STATE_BUSINESS_STAGE');
  enumValue(state.mainStatus, TASK_MAIN_STATUSES, 'TASK_STATE_MAIN_STATUS');
  optionalEnum(state.waitingReason, TASK_WAITING_REASONS, 'TASK_STATE_WAITING_REASON');
  enumValue(state.reviewStatus, TASK_REVIEW_STATUSES, 'TASK_STATE_REVIEW_STATUS');
  enumValue(state.authorizationStatus, TASK_AUTHORIZATION_STATUSES, 'TASK_STATE_AUTHORIZATION_STATUS');
  enumValue(state.exceptionStatus, TASK_EXCEPTION_STATUSES, 'TASK_STATE_EXCEPTION_STATUS');
  enumValue(state.executionMode, TASK_EXECUTION_MODES, 'TASK_STATE_EXECUTION_MODE');
  positiveInteger(state.version, 'TASK_STATE_VERSION');
  for (const [path, errorCode] of RESPONSIBILITY_FIELDS) {
    const party = valueAtPath(state, path);
    if (party && party.actorType !== 'human') throw codedError(errorCode);
  }
  if (state.mainStatus !== 'created' && !state.owner && !state.legacy?.verificationRequired) {
    throw codedError('TASK_STATE_OWNER_REQUIRED');
  }
  if (state.reviewStatus === 'approved') {
    if (!state.review?.reviewedBy) throw codedError('TASK_STATE_REVIEWER_REQUIRED');
    if (!hasEvidence(state, 'review_record')) throw codedError('TASK_STATE_REVIEW_EVIDENCE_REQUIRED');
  }
  if (state.authorizationStatus === 'approved') {
    if (!state.authorization?.authorizedBy) throw codedError('TASK_STATE_AUTHORIZER_REQUIRED');
    if (!hasEvidence(state, 'authorization_record')) throw codedError('TASK_STATE_AUTHORIZATION_EVIDENCE_REQUIRED');
    const validUntil = Date.parse(state.authorization.validUntil || '');
    const at = Date.parse(referenceTime || new Date().toISOString());
    if (!Number.isFinite(validUntil) || (!allowExpiredAuthorization && validUntil <= at)) {
      throw codedError('TASK_STATE_AUTHORIZATION_EXPIRED');
    }
  }
  if (state.executionMode === 'provider_production') {
    if (state.authorizationStatus !== 'approved') {
      throw codedError('TASK_STATE_PRODUCTION_AUTHORIZATION_REQUIRED');
    }
    if (state.execution?.providerValidated !== true) {
      throw codedError('TASK_STATE_PRODUCTION_PROVIDER_VALIDATION_REQUIRED');
    }
  }
  if (state.executionMode === 'provider_sandbox' && state.isFormalResult) {
    throw codedError('TASK_STATE_SANDBOX_FORMAL_RESULT_FORBIDDEN');
  }
  if (state.businessStage === 'formal_posting') {
    if (!state.execution?.accountingServiceWriteId || !hasEvidence(state, 'accounting_service_write')) {
      throw codedError('TASK_STATE_ACCOUNTING_SERVICE_RESULT_REQUIRED');
    }
  }
  if (state.mainStatus === 'completed'
    && !state.legacy?.verificationRequired
    && ['manual_external', 'provider_production'].includes(state.executionMode)) {
    if (!hasAnyEvidence(state, ['execution_receipt', 'manual_receipt', 'production_provider_receipt'])) {
      throw codedError('TASK_STATE_COMPLETION_RECEIPT_REQUIRED');
    }
    if (state.reviewStatus !== 'approved') throw codedError('TASK_STATE_COMPLETION_REVIEW_REQUIRED');
    if (!state.execution?.receiptReviewedBy) throw codedError('TASK_STATE_RECEIPT_REVIEWER_REQUIRED');
  }
}

function assertMainTransition(from, to, eventType) {
  if (from === to) {
    if (!SAME_STATE_EVENTS.has(eventType)) throw codedError('TASK_STATE_EVENT_TRANSITION_MISMATCH');
    return;
  }
  if (!MAIN_TRANSITIONS[from]?.includes(to)) throw codedError('TASK_STATE_ILLEGAL_TRANSITION');
  if (REOPEN_REQUIRED_FROM.has(from) && to === 'processing' && eventType !== 'reopened') {
    throw codedError('TASK_STATE_REOPEN_EVENT_REQUIRED');
  }
}

function assertStageTransition(current, next, eventType) {
  if (current.lifecycleType !== next.lifecycleType) throw codedError('TASK_STATE_LIFECYCLE_CHANGE_FORBIDDEN');
  const stages = TASK_BUSINESS_STAGES[current.lifecycleType];
  const currentIndex = stages.indexOf(current.businessStage);
  const nextIndex = stages.indexOf(next.businessStage);
  if (nextIndex < currentIndex
    && !['reopened', 'retried', 'review_returned', 'corrected'].includes(eventType)) {
    throw codedError('TASK_STATE_STAGE_REGRESSION_EVENT_REQUIRED');
  }
  if (next.lifecycleType === 'periodic_service'
    && nextIndex >= stages.indexOf('accounting_processing')
    && !hasEvidence(next, 'material_verification')) {
    throw codedError('TASK_STATE_MATERIAL_VERIFICATION_REQUIRED');
  }
}

function normalizeParty(value, errorCode) {
  if (value === null || value === undefined) return null;
  if (!value || typeof value !== 'object' || value.actorType !== 'human') {
    throw codedError(errorCode);
  }
  return {
    actorType: 'human',
    userId: requiredText(value.userId, 'TASK_STATE_PARTY_USER_ID', 120),
    role: requiredText(value.role, 'TASK_STATE_PARTY_ROLE', 120),
    organizationId: cleanText(value.organizationId || '', 120)
  };
}

function normalizeReview(value) {
  if (value === null || value === undefined) return null;
  return {
    submittedBy: normalizeParty(value.submittedBy, 'TASK_STATE_HUMAN_SUBMITTER_REQUIRED'),
    reviewedBy: normalizeParty(value.reviewedBy, 'TASK_STATE_HUMAN_REVIEWER_REQUIRED'),
    reviewedAt: optionalTimestamp(value.reviewedAt, 'TASK_STATE_REVIEW_TIME'),
    comment: cleanText(value.comment || '', 500)
  };
}

function normalizeAuthorization(value) {
  if (value === null || value === undefined) return null;
  return {
    authorizedBy: normalizeParty(value.authorizedBy, 'TASK_STATE_HUMAN_AUTHORIZER_REQUIRED'),
    authorizedAt: optionalTimestamp(value.authorizedAt, 'TASK_STATE_AUTHORIZATION_TIME'),
    validUntil: optionalTimestamp(value.validUntil, 'TASK_STATE_AUTHORIZATION_EXPIRY'),
    scope: Array.isArray(value.scope)
      ? value.scope.slice(0, 40).map((item) => requiredText(item, 'TASK_STATE_AUTHORIZATION_SCOPE', 120))
      : []
  };
}

function normalizeExecution(value) {
  if (value === null || value === undefined) return null;
  return {
    executedBy: normalizeParty(value.executedBy, 'TASK_STATE_HUMAN_EXECUTOR_REQUIRED'),
    receiptReviewedBy: normalizeParty(
      value.receiptReviewedBy,
      'TASK_STATE_HUMAN_RECEIPT_REVIEWER_REQUIRED'
    ),
    providerId: cleanText(value.providerId || '', 120),
    providerValidated: value.providerValidated === true,
    accountingServiceWriteId: cleanText(value.accountingServiceWriteId || '', 180)
  };
}

function normalizeEventActor(value) {
  if (!value || typeof value !== 'object') throw codedError('TASK_STATE_EVENT_ACTOR_REQUIRED');
  const actorType = enumValue(
    value.actorType,
    ['human', 'system'],
    'TASK_STATE_EVENT_ACTOR_TYPE'
  );
  return deepFreeze({
    actorType,
    userId: requiredText(value.userId, 'TASK_STATE_EVENT_ACTOR_ID', 120),
    role: requiredText(value.role, 'TASK_STATE_EVENT_ACTOR_ROLE', 120)
  });
}

function normalizeEvidence(value) {
  if (!Array.isArray(value)) throw codedError('TASK_STATE_EVIDENCE_INVALID');
  return value.slice(0, 100).map((ref) => ({
    resourceType: requiredText(ref?.resourceType, 'TASK_STATE_EVIDENCE_TYPE', 120),
    resourceId: requiredText(ref?.resourceId, 'TASK_STATE_EVIDENCE_ID', 180),
    version: positiveInteger(ref?.version || 1, 'TASK_STATE_EVIDENCE_VERSION')
  }));
}

function normalizeLegacy(value) {
  if (value === null || value === undefined) return null;
  return {
    sourceFamily: cleanText(value.sourceFamily || 'unknown', 100),
    sourceStatus: cleanText(value.sourceStatus || '', 100),
    verificationRequired: value.verificationRequired !== false,
    projectionReason: cleanText(value.projectionReason || '', 300)
  };
}

function legacyMainStatus(status) {
  if (['assigned'].includes(status)) return 'assigned';
  if (['reviewing', 'receipt_uploaded', 'receipt_reviewing'].includes(status)) return 'reviewing';
  if (['done', 'completed', 'completed_with_evidence', 'succeeded'].includes(status)) return 'completed';
  if (status === 'archived') return 'archived';
  if (['failed', 'blocked', 'unknown', 'manual_reconciliation_required'].includes(status)) return 'paused';
  if (['terminated', 'cancelled'].includes(status)) return 'terminated';
  if (['processing', 'draft', 'authorized', 'submitted', 'approved_pending_manual_execution', 'manual_executing', 'receipt_rejected'].includes(status)) {
    return 'processing';
  }
  return 'created';
}

function legacyBusinessStage(status, type) {
  if (status === 'archived') return 'archived';
  if (['receipt_uploaded', 'receipt_reviewing', 'receipt_rejected', 'completed_with_evidence'].includes(status)) {
    return 'receipt_review';
  }
  if (['submitted'].includes(status)) return 'external_result';
  if (['authorized', 'approved_pending_manual_execution', 'manual_executing'].includes(status)) {
    return 'authorization';
  }
  if (['reviewing'].includes(status)) return 'independent_review';
  if (type === 'invoice') return 'material_verification';
  return 'period_plan';
}

function legacyWaitingReason(status) {
  if (status === 'approved_pending_manual_execution') return 'waiting_manual_operation';
  if (status === 'manual_executing') return 'waiting_receipt';
  if (['receipt_uploaded', 'receipt_reviewing'].includes(status)) return 'waiting_review';
  if (status === 'submitted') return 'waiting_external_result';
  if (status === 'authorized') return 'waiting_manual_operation';
  if (['blocked', 'failed', 'unknown', 'manual_reconciliation_required'].includes(status)) {
    return 'waiting_manual_operation';
  }
  return null;
}

function legacyExecutionMode(status) {
  if (['manual_executing', 'receipt_uploaded', 'receipt_reviewing', 'receipt_rejected', 'completed_with_evidence'].includes(status)) {
    return 'manual_external';
  }
  if (['blocked', 'failed', 'unknown', 'manual_reconciliation_required'].includes(status)) {
    return 'manual_intervention';
  }
  return 'ai_preparation';
}

function hasEvidence(state, resourceType) {
  return state.evidence.some((item) => item.resourceType === resourceType);
}

function hasAnyEvidence(state, resourceTypes) {
  return state.evidence.some((item) => resourceTypes.includes(item.resourceType));
}

function snapshot(state) {
  return deepFreeze({
    lifecycleType: state.lifecycleType,
    businessStage: state.businessStage,
    mainStatus: state.mainStatus,
    waitingReason: state.waitingReason,
    reviewStatus: state.reviewStatus,
    authorizationStatus: state.authorizationStatus,
    exceptionStatus: state.exceptionStatus,
    executionMode: state.executionMode,
    owner: state.owner,
    evidence: state.evidence,
    isFormalResult: state.isFormalResult,
    version: state.version
  });
}

function valueAtPath(value, path) {
  return path.split('.').reduce((current, key) => current?.[key], value);
}

function optionalEnum(value, allowed, field) {
  if (value === null || value === undefined || value === '') return null;
  return enumValue(value, allowed, field);
}

function enumValue(value, allowed, field) {
  const text = requiredText(value, field, 120);
  if (!allowed.includes(text)) throw codedError(`${field}_INVALID`);
  return text;
}

function optionalTimestamp(value, field) {
  if (value === null || value === undefined || value === '') return null;
  return validTimestamp(value, field);
}

function validTimestamp(value, field) {
  const text = requiredText(value, field, 80);
  if (!Number.isFinite(Date.parse(text))) throw codedError(`${field}_INVALID`);
  return text;
}

function positiveInteger(value, field) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1) throw codedError(`${field}_INVALID`);
  return number;
}

function cleanText(value, maxLength) {
  const text = String(value || '').trim();
  if (text.length > maxLength) throw codedError('TASK_STATE_FIELD_TOO_LONG');
  return text;
}

function requiredText(value, field, maxLength) {
  const text = cleanText(value, maxLength);
  if (!text) throw codedError(`${field}_REQUIRED`);
  return text;
}

function defaultEventReason(eventType) {
  return `task_state:${eventType}`;
}

function randomId(prefix) {
  const id = globalThis.crypto?.randomUUID?.()
    || `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
  return `${prefix}_${id}`;
}

function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const child of Object.values(value)) deepFreeze(child);
  return value;
}

function codedError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}
