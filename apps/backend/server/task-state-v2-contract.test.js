import test from 'node:test';
import assert from 'node:assert/strict';
import {
  TASK_STATE_SCHEMA_VERSION,
  createTaskStateV2,
  projectLegacyTaskState,
  transitionTaskStateV2,
  validateTaskStateV2
} from '../../../packages/api-contract/src/task-state-v2.js';

const human = Object.freeze({
  actorType: 'human',
  userId: 'operator_a',
  role: 'accounting_operator'
});

const owner = Object.freeze({
  actorType: 'human',
  userId: 'operator_a',
  role: 'accounting_operator',
  organizationId: 'org_a'
});

function createdState(overrides = {}) {
  return createTaskStateV2({
    lifecycleType: 'periodic_service',
    businessStage: 'period_plan',
    owner: null,
    ...overrides
  });
}

test('task state V2 separates every business dimension and keeps human accountability', () => {
  const state = createdState();

  assert.equal(state.schemaVersion, TASK_STATE_SCHEMA_VERSION);
  assert.equal(state.lifecycleType, 'periodic_service');
  assert.equal(state.businessStage, 'period_plan');
  assert.equal(state.mainStatus, 'created');
  assert.equal(state.waitingReason, null);
  assert.equal(state.reviewStatus, 'not_started');
  assert.equal(state.authorizationStatus, 'not_required');
  assert.equal(state.exceptionStatus, 'none');
  assert.equal(state.executionMode, 'ai_preparation');
  assert.equal(state.owner, null);
  assert.deepEqual(state.evidence, []);
  assert.equal(state.isFormalResult, false);
});

test('AI cannot be assigned as owner, reviewer, authorizer, executor or receipt reviewer', () => {
  const ai = { actorType: 'ai', userId: 'bookkeeping-agent', role: 'agent' };

  assert.throws(() => createdState({ owner: ai }), /TASK_STATE_HUMAN_OWNER_REQUIRED/);
  assert.throws(() => createdState({
    reviewStatus: 'approved',
    review: { reviewedBy: ai, submittedBy: human },
    evidence: [{ resourceType: 'review_record', resourceId: 'review_a', version: 1 }]
  }), /TASK_STATE_HUMAN_REVIEWER_REQUIRED/);
  assert.throws(() => createdState({
    authorizationStatus: 'approved',
    authorization: { authorizedBy: ai, validUntil: '2026-08-01T00:00:00.000Z' },
    evidence: [{ resourceType: 'authorization_record', resourceId: 'auth_a', version: 1 }]
  }), /TASK_STATE_HUMAN_AUTHORIZER_REQUIRED/);
  assert.throws(() => createdState({
    execution: { executedBy: ai }
  }), /TASK_STATE_HUMAN_EXECUTOR_REQUIRED/);
  assert.throws(() => createdState({
    execution: { receiptReviewedBy: ai }
  }), /TASK_STATE_HUMAN_RECEIPT_REVIEWER_REQUIRED/);
});

test('main state cannot jump from created directly to processing', () => {
  assert.throws(() => transitionTaskStateV2(createdState(), {
    eventType: 'updated',
    actor: human,
    patch: { mainStatus: 'processing', owner }
  }), /TASK_STATE_ILLEGAL_TRANSITION/);
});

test('periodic service cannot enter accounting processing without verified materials', () => {
  const assigned = transitionTaskStateV2(createdState(), {
    eventType: 'assigned',
    actor: human,
    patch: { mainStatus: 'assigned', owner }
  }).state;

  assert.throws(() => transitionTaskStateV2(assigned, {
    eventType: 'updated',
    actor: human,
    patch: {
      mainStatus: 'processing',
      businessStage: 'accounting_processing'
    }
  }), /TASK_STATE_MATERIAL_VERIFICATION_REQUIRED/);
});

test('single-person agency can record confirmation by the submitting operator', () => {
  const state = createTaskStateV2({
    lifecycleType: 'periodic_service',
    businessStage: 'independent_review',
    mainStatus: 'reviewing',
    owner,
    reviewStatus: 'approved',
    review: {
      submittedBy: human,
      reviewedBy: human
    },
    evidence: [{ resourceType: 'review_record', resourceId: 'review_a', version: 1 }]
  });
  assert.equal(state.reviewStatus, 'approved');
  assert.equal(state.review.reviewedBy.userId, human.userId);
});

test('blocked work cannot progress automatically and requires a human intervention event', () => {
  const blocked = createdState({
    mainStatus: 'paused',
    owner,
    waitingReason: 'waiting_manual_operation',
    exceptionStatus: 'blocked',
    executionMode: 'manual_intervention'
  });

  assert.throws(() => transitionTaskStateV2(blocked, {
    eventType: 'retried',
    actor: { actorType: 'system', userId: 'queue', role: 'system' },
    patch: {
      mainStatus: 'processing',
      exceptionStatus: 'none',
      waitingReason: null
    }
  }), /TASK_STATE_BLOCKED_MANUAL_INTERVENTION_REQUIRED/);
});

test('production provider execution requires verified provider and valid authorization', () => {
  assert.throws(() => createTaskStateV2({
    lifecycleType: 'periodic_service',
    businessStage: 'external_result',
    mainStatus: 'processing',
    owner,
    executionMode: 'provider_production',
    authorizationStatus: 'pending',
    execution: { providerValidated: false }
  }), /TASK_STATE_PRODUCTION_AUTHORIZATION_REQUIRED/);
});

test('approved authorization must still be valid at the transition reference time', () => {
  assert.throws(() => createTaskStateV2({
    lifecycleType: 'periodic_service',
    businessStage: 'authorization',
    mainStatus: 'processing',
    owner,
    authorizationStatus: 'approved',
    authorization: {
      authorizedBy: { ...owner, userId: 'authorizer_a', role: 'reviewer' },
      authorizedAt: '2026-07-01T00:00:00.000Z',
      validUntil: '2026-07-10T00:00:00.000Z',
      scope: ['filing_preparation']
    },
    evidence: [{ resourceType: 'authorization_record', resourceId: 'auth_a', version: 1 }],
    referenceTime: '2026-07-20T00:00:00.000Z'
  }), /TASK_STATE_AUTHORIZATION_EXPIRED/);
});

test('formal posting requires an Accounting Service write id and evidence', () => {
  assert.throws(() => createTaskStateV2({
    lifecycleType: 'periodic_service',
    businessStage: 'formal_posting',
    mainStatus: 'processing',
    owner,
    reviewStatus: 'approved',
    review: {
      submittedBy: owner,
      reviewedBy: { ...owner, userId: 'reviewer_a', role: 'reviewer' }
    },
    evidence: [
      { resourceType: 'material_verification', resourceId: 'material_a', version: 1 },
      { resourceType: 'review_record', resourceId: 'review_a', version: 1 }
    ]
  }), /TASK_STATE_ACCOUNTING_SERVICE_RESULT_REQUIRED/);

  const state = createTaskStateV2({
    lifecycleType: 'periodic_service',
    businessStage: 'formal_posting',
    mainStatus: 'processing',
    owner,
    reviewStatus: 'approved',
    review: {
      submittedBy: owner,
      reviewedBy: { ...owner, userId: 'reviewer_a', role: 'reviewer' }
    },
    execution: {
      accountingServiceWriteId: 'accounting_write_a'
    },
    evidence: [
      { resourceType: 'material_verification', resourceId: 'material_a', version: 1 },
      { resourceType: 'review_record', resourceId: 'review_a', version: 1 },
      { resourceType: 'accounting_service_write', resourceId: 'accounting_write_a', version: 1 }
    ]
  });

  assert.equal(state.execution.accountingServiceWriteId, 'accounting_write_a');
  assert.equal(state.isFormalResult, false);
});

test('receipt business cannot complete without receipt evidence and independent approval', () => {
  assert.throws(() => createTaskStateV2({
    lifecycleType: 'periodic_service',
    businessStage: 'receipt_review',
    mainStatus: 'completed',
    owner,
    executionMode: 'manual_external',
    reviewStatus: 'pending'
  }), /TASK_STATE_COMPLETION_RECEIPT_REQUIRED|TASK_STATE_COMPLETION_REVIEW_REQUIRED/);
});

test('sandbox validation can never be marked as a formal result', () => {
  assert.throws(() => createdState({
    executionMode: 'provider_sandbox',
    isFormalResult: true
  }), /TASK_STATE_SANDBOX_FORMAL_RESULT_FORBIDDEN/);
});

test('legacy completed status is projected conservatively without inferring review or authorization', () => {
  const state = projectLegacyTaskState({
    id: 'legacy_task',
    type: 'tax',
    status: 'completed_with_evidence',
    source: 'tax_ai_orchestrator'
  }, { sourceFamily: 'tax_tasks' });

  assert.equal(state.mainStatus, 'completed');
  assert.equal(state.reviewStatus, 'not_started');
  assert.equal(state.authorizationStatus, 'pending');
  assert.equal(state.isFormalResult, false);
  assert.equal(state.legacy.verificationRequired, true);
});

test('reopen appends an immutable event and preserves the completed snapshot', () => {
  const completed = createTaskStateV2({
    lifecycleType: 'exception',
    businessStage: 'closed',
    mainStatus: 'completed',
    owner,
    reviewStatus: 'approved',
    review: {
      submittedBy: owner,
      reviewedBy: { ...owner, userId: 'reviewer_a', role: 'reviewer' }
    },
    evidence: [{ resourceType: 'review_record', resourceId: 'review_a', version: 1 }]
  });

  const result = transitionTaskStateV2(completed, {
    eventType: 'reopened',
    actor: { ...human, userId: 'reviewer_a', role: 'reviewer' },
    reason: '发现新证据',
    requestId: 'request_a',
    patch: {
      mainStatus: 'processing',
      businessStage: 'reopened',
      reviewStatus: 'pending'
    }
  });

  assert.equal(result.state.mainStatus, 'processing');
  assert.equal(result.event.eventType, 'reopened');
  assert.equal(result.event.before.mainStatus, 'completed');
  assert.equal(result.event.after.mainStatus, 'processing');
  assert.equal(result.event.reason, '发现新证据');
  assert.equal(Object.isFrozen(result.event), true);
  assert.equal(validateTaskStateV2(result.state).ok, true);
});
