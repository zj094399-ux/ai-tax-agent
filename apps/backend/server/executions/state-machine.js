import crypto from 'node:crypto';
import { appendAuthorizationAudit, canAccessEnterprise } from '../security/access-context.js';

export const EXECUTION_STATES = Object.freeze([
  'created',
  'pending_customer_confirmation',
  'submitted',
  'pending_review',
  'queued',
  'approved',
  'calling',
  'succeeded',
  'failed',
  'timed_out',
  'interrupted',
  'cancelled',
  'unknown',
  'manual_reconciliation_required'
]);

export const EXECUTION_TRANSITIONS = Object.freeze({
  created: Object.freeze(['pending_customer_confirmation', 'submitted', 'queued', 'approved', 'cancelled']),
  pending_customer_confirmation: Object.freeze(['submitted', 'cancelled']),
  submitted: Object.freeze(['pending_review', 'cancelled']),
  pending_review: Object.freeze(['approved', 'cancelled']),
  queued: Object.freeze(['approved', 'cancelled']),
  approved: Object.freeze(['calling', 'cancelled']),
  calling: Object.freeze(['succeeded', 'failed', 'timed_out', 'interrupted', 'unknown']),
  timed_out: Object.freeze(['unknown']),
  interrupted: Object.freeze(['unknown']),
  unknown: Object.freeze(['manual_reconciliation_required']),
  manual_reconciliation_required: Object.freeze(['succeeded', 'failed']),
  failed: Object.freeze([]),
  succeeded: Object.freeze([]),
  cancelled: Object.freeze([])
});

const now = () => new Date().toISOString();

export function createExecutionAttempt(store, context, input) {
  ensureCollections(store);
  if (!canAccessEnterprise(store, context, input.enterpriseId)) throw codedError('EXECUTION_NOT_FOUND');
  const duplicate = store.businessExecutionAttempts.find((item) => {
    return item.organizationId === context.organizationId
      && item.enterpriseId === input.enterpriseId
      && item.idempotencyKey === input.idempotencyKey;
  });
  if (duplicate) throw codedError('EXECUTION_IDEMPOTENCY_CONFLICT');
  const attempt = {
    id: `business_attempt_${crypto.randomUUID()}`,
    organizationId: context.organizationId,
    enterpriseId: input.enterpriseId,
    approvalId: input.approvalId || null,
    businessType: input.businessType,
    businessId: input.businessId,
    attemptNumber: Number(input.attemptNumber || 1),
    environment: 'sandbox',
    mode: input.mode || 'local_mock',
    provider: input.provider || 'pending',
    providerRequestId: '',
    operation: input.operation,
    status: 'created',
    startedAt: now(),
    finishedAt: null,
    inputSummary: input.inputSummary || {},
    outputSummary: null,
    errorCode: null,
    errorMessage: '',
    externalApiCalled: false,
    executorVersion: 'p3-provider-framework-v1',
    idempotencyKey: input.idempotencyKey,
    actorUserId: context.actorUserId,
    version: 1,
    reconciliationRequired: false
  };
  store.businessExecutionAttempts.push(attempt);
  appendExecutionEvent(store, context, attempt, null, 'created', 'execution created');
  return attempt;
}

export function transitionExecution(store, context, attempt, toState, details = {}) {
  ensureCollections(store);
  if (!attempt || attempt.organizationId !== context.organizationId
    || !canAccessEnterprise(store, context, attempt.enterpriseId)) {
    throw codedError('EXECUTION_NOT_FOUND');
  }
  if (attempt.externalApiCalled && toState === 'cancelled') {
    throw codedError('EXECUTION_CANCEL_AFTER_CALL_FORBIDDEN');
  }
  if (!EXECUTION_STATES.includes(toState)
    || !EXECUTION_TRANSITIONS[attempt.status]?.includes(toState)) {
    throw codedError('ILLEGAL_EXECUTION_TRANSITION');
  }
  const fromState = attempt.status;
  attempt.status = toState;
  attempt.version += 1;
  attempt.finishedAt = ['succeeded', 'failed', 'cancelled'].includes(toState) ? now() : null;
  attempt.reconciliationRequired = [
    'timed_out',
    'interrupted',
    'unknown',
    'manual_reconciliation_required'
  ].includes(toState);
  Object.assign(attempt, {
    provider: details.provider ?? attempt.provider,
    providerRequestId: details.providerRequestId ?? attempt.providerRequestId,
    mode: details.mode ?? attempt.mode,
    outputSummary: details.outputSummary ?? attempt.outputSummary,
    errorCode: details.errorCode ?? attempt.errorCode,
    errorMessage: details.errorMessage ?? attempt.errorMessage,
    externalApiCalled: details.externalApiCalled ?? attempt.externalApiCalled
  });
  appendExecutionEvent(store, context, attempt, fromState, toState, details.reason || '');
  return attempt;
}

export function recoverInterruptedExecutions(store, context = null) {
  ensureCollections(store);
  const recovered = [];
  for (const attempt of store.businessExecutionAttempts) {
    if (attempt.status !== 'calling') continue;
    const recoveryContext = context || {
      organizationId: attempt.organizationId,
      actorUserId: attempt.actorUserId,
      roles: ['system_recovery'],
      allowedEnterpriseIds: [attempt.enterpriseId],
      requestId: 'startup-recovery'
    };
    transitionExecution(store, recoveryContext, attempt, 'interrupted', {
      externalApiCalled: attempt.externalApiCalled,
      errorCode: 'PROCESS_RESTART_INTERRUPTED',
      reason: 'process restart recovery'
    });
    transitionExecution(store, recoveryContext, attempt, 'unknown', {
      externalApiCalled: attempt.externalApiCalled,
      errorCode: 'RECONCILIATION_REQUIRED',
      reason: 'manual reconciliation required'
    });
    recovered.push(attempt.id);
  }
  return recovered;
}

export function cancelPendingExecution(store, context, attemptId) {
  const attempt = (store.businessExecutionAttempts || []).find((item) => item.id === attemptId);
  return transitionExecution(store, context, attempt, 'cancelled', {
    reason: 'manual cancellation before external call'
  });
}

export function requireManualReconciliation(store, context, attemptId, reason = '') {
  const attempt = (store.businessExecutionAttempts || []).find((item) => item.id === attemptId);
  return transitionExecution(store, context, attempt, 'manual_reconciliation_required', {
    reason: reason || 'manual reconciliation opened'
  });
}

export function reconcileExecution(store, context, attemptId, outcome, details = {}) {
  ensureCollections(store);
  const attempt = store.businessExecutionAttempts.find((item) => item.id === attemptId);
  if (!attempt || attempt.organizationId !== context.organizationId
    || !canAccessEnterprise(store, context, attempt.enterpriseId)) {
    throw codedError('EXECUTION_NOT_FOUND');
  }
  if (!['succeeded', 'failed'].includes(outcome)) throw codedError('RECONCILIATION_OUTCOME_INVALID');
  if (attempt.status !== 'manual_reconciliation_required') {
    throw codedError('RECONCILIATION_STATE_INVALID');
  }
  const record = {
    id: `reconciliation_${crypto.randomUUID()}`,
    executionAttemptId: attempt.id,
    organizationId: attempt.organizationId,
    enterpriseId: attempt.enterpriseId,
    outcome,
    providerEvidenceReference: String(details.providerEvidenceReference || '').slice(0, 160),
    comment: String(details.comment || '').slice(0, 300),
    actorUserId: context.actorUserId,
    createdAt: now()
  };
  store.reconciliationRecords.unshift(record);
  transitionExecution(store, context, attempt, outcome, {
    reason: `manual reconciliation: ${record.comment}`,
    outputSummary: { reconciliationRecordId: record.id, outcome }
  });
  attempt.reconciliationRequired = false;
  return { attempt, record };
}

function appendExecutionEvent(store, context, attempt, fromState, toState, reason) {
  const event = {
    id: `execution_event_${crypto.randomUUID()}`,
    executionAttemptId: attempt.id,
    organizationId: attempt.organizationId,
    enterpriseId: attempt.enterpriseId,
    fromState,
    toState,
    actorUserId: context.actorUserId,
    externalApiCalled: attempt.externalApiCalled,
    details: { reason: String(reason || '').slice(0, 300) },
    createdAt: now()
  };
  store.executionAttemptEvents.unshift(event);
  appendAuthorizationAudit(store, {
    context,
    enterpriseId: attempt.enterpriseId,
    action: `execution:${toState}`,
    resourceType: 'business_execution_attempt',
    resourceId: attempt.id,
    result: ['failed', 'timed_out', 'interrupted', 'unknown'].includes(toState) ? 'failed' : 'success',
    details: {
      fromState,
      toState,
      externalApiCalled: attempt.externalApiCalled,
      provider: attempt.provider
    }
  });
}

function ensureCollections(store) {
  store.businessExecutionAttempts = Array.isArray(store.businessExecutionAttempts)
    ? store.businessExecutionAttempts
    : [];
  store.executionAttemptEvents = Array.isArray(store.executionAttemptEvents)
    ? store.executionAttemptEvents
    : [];
  store.reconciliationRecords = Array.isArray(store.reconciliationRecords)
    ? store.reconciliationRecords
    : [];
}

function codedError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}
