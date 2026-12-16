import test from 'node:test';
import assert from 'node:assert/strict';
import {
  RESULT_EXECUTION_MODES,
  RESULT_LAYER_TYPES,
  RESULT_SOURCE_TYPES,
  buildAIResultLayer,
  buildAuthorizedInstructionLayer,
  buildExecutionResultLayer,
  buildSourceResultLayer
} from '../../../packages/api-contract/src/result-layering.js';

const trace = Object.freeze({
  capabilityId: 'bookkeeping_preparation',
  tenantId: 'tenant_a',
  enterpriseId: 'enterprise_a',
  taskId: 'task_a',
  version: 2
});

test('high-risk AI output without evidence safely becomes pending human confirmation', () => {
  const layer = buildAIResultLayer({
    ...trace,
    layerType: RESULT_LAYER_TYPES.AI_DRAFT,
    riskLevel: 'L2',
    evidenceRefs: []
  });

  assert.equal(layer.layerType, RESULT_LAYER_TYPES.PENDING_HUMAN_CONFIRMATION);
  assert.equal(layer.isFormalResult, false);
  assert.equal(layer.requiresHumanConfirmation, true);
  assert.equal(layer.safeFailure.code, 'EVIDENCE_REQUIRED');
});

test('AI output with evidence stays a non-formal draft with complete provenance', () => {
  const layer = buildAIResultLayer({
    ...trace,
    layerType: RESULT_LAYER_TYPES.AI_DRAFT,
    riskLevel: 'L2',
    evidenceRefs: [{ resourceType: 'accounting_document', resourceId: 'document_a', version: 1 }]
  });

  assert.equal(layer.layerType, RESULT_LAYER_TYPES.AI_DRAFT);
  assert.equal(layer.sourceType, RESULT_SOURCE_TYPES.AI_GENERATED);
  assert.equal(layer.executionMode, RESULT_EXECUTION_MODES.NONE);
  assert.equal(layer.isFormalResult, false);
  assert.equal(layer.provenance.taskId, 'task_a');
  assert.equal(layer.provenance.evidenceRefs[0].resourceId, 'document_a');
});

test('customer original source is separately traceable from AI output', () => {
  const layer = buildSourceResultLayer({
    ...trace,
    layerType: RESULT_LAYER_TYPES.CUSTOMER_ORIGINAL,
    sourceType: RESULT_SOURCE_TYPES.CUSTOMER_PROVIDED,
    evidenceRefs: [{ resourceType: 'customer_message', resourceId: 'message_a', version: 1 }]
  });

  assert.equal(layer.layerType, RESULT_LAYER_TYPES.CUSTOMER_ORIGINAL);
  assert.equal(layer.sourceType, RESULT_SOURCE_TYPES.CUSTOMER_PROVIDED);
  assert.equal(layer.isFormalResult, false);
  assert.equal(layer.requiresHumanConfirmation, false);
});

test('knowledge conflict safely blocks a deterministic AI conclusion', () => {
  const layer = buildAIResultLayer({
    ...trace,
    layerType: RESULT_LAYER_TYPES.AI_SUGGESTION,
    riskLevel: 'L2',
    evidenceRefs: [{ resourceType: 'knowledge_version', resourceId: 'knowledge_a', version: 3 }],
    knowledgeConflict: true
  });

  assert.equal(layer.layerType, RESULT_LAYER_TYPES.PENDING_HUMAN_CONFIRMATION);
  assert.equal(layer.safeFailure.code, 'KNOWLEDGE_CONFLICT');
});

test('sandbox success is validation only and never a formal result', () => {
  const layer = buildExecutionResultLayer({
    ...trace,
    executionMode: RESULT_EXECUTION_MODES.SANDBOX_VALIDATION,
    evidenceRefs: [{ resourceType: 'execution_attempt', resourceId: 'attempt_a', version: 1 }],
    completedBy: 'user_operator',
    completedAt: '2026-07-20T00:00:00.000Z'
  });

  assert.equal(layer.layerType, RESULT_LAYER_TYPES.SYSTEM_RECOGNITION);
  assert.equal(layer.sourceType, RESULT_SOURCE_TYPES.SANDBOX_VALIDATION);
  assert.equal(layer.isFormalResult, false);
  assert.equal(layer.legalEffect, false);
  assert.equal(layer.displayStatus, 'sandbox_validated');
});

test('Accounting Service output is formal only with evidence and human executor', () => {
  const layer = buildExecutionResultLayer({
    ...trace,
    executionMode: RESULT_EXECUTION_MODES.ACCOUNTING_SERVICE,
    evidenceRefs: [
      { resourceType: 'voucher_entry', resourceId: 'voucher_entry_a', version: 1 },
      { resourceType: 'execution_record', resourceId: 'execution_a', version: 1 }
    ],
    completedBy: 'user_accountant',
    completedAt: '2026-07-20T00:00:00.000Z'
  });

  assert.equal(layer.layerType, RESULT_LAYER_TYPES.FINAL_RESULT);
  assert.equal(layer.sourceType, RESULT_SOURCE_TYPES.ACCOUNTING_SERVICE);
  assert.equal(layer.isFormalResult, true);
  assert.equal(layer.legalEffect, true);
});

test('Accounting Service cannot claim a formal result without both write and execution evidence', () => {
  assert.throws(() => buildExecutionResultLayer({
    ...trace,
    executionMode: RESULT_EXECUTION_MODES.ACCOUNTING_SERVICE,
    evidenceRefs: [{ resourceType: 'voucher_entry', resourceId: 'voucher_entry_a', version: 1 }],
    completedBy: 'user_accountant',
    completedAt: '2026-07-20T00:00:00.000Z'
  }), /RESULT_ACCOUNTING_EVIDENCE_REQUIRED/);
});

test('approved command is an authorized instruction but not yet a formal result', () => {
  const layer = buildAuthorizedInstructionLayer({
    ...trace,
    executionMode: RESULT_EXECUTION_MODES.ACCOUNTING_SERVICE,
    evidenceRefs: [
      { resourceType: 'business_command', resourceId: 'command_a', version: 2 },
      { resourceType: 'approval_request', resourceId: 'approval_a', version: 2 }
    ],
    authorizedBy: 'user_reviewer',
    authorizedAt: '2026-07-20T00:00:00.000Z',
    authorizationReason: '独立审批通过'
  });

  assert.equal(layer.layerType, RESULT_LAYER_TYPES.AUTHORIZED_INSTRUCTION);
  assert.equal(layer.isFormalResult, false);
  assert.equal(layer.legalEffect, false);
  assert.equal(layer.humanReview.reviewerId, 'user_reviewer');
});

test('manual receipt becomes formal only after independent review', () => {
  const pending = buildExecutionResultLayer({
    ...trace,
    executionMode: RESULT_EXECUTION_MODES.MANUAL_PROCESSING,
    evidenceRefs: [{ resourceType: 'execution_evidence', resourceId: 'evidence_a', version: 1 }],
    completedBy: 'user_operator',
    completedAt: '2026-07-20T00:00:00.000Z',
    reviewStatus: 'uploaded'
  });
  assert.equal(pending.layerType, RESULT_LAYER_TYPES.PENDING_HUMAN_CONFIRMATION);
  assert.equal(pending.isFormalResult, false);

  const approved = buildExecutionResultLayer({
    ...trace,
    executionMode: RESULT_EXECUTION_MODES.MANUAL_PROCESSING,
    evidenceRefs: [{ resourceType: 'execution_evidence', resourceId: 'evidence_a', version: 2 }],
    completedBy: 'user_operator',
    completedAt: '2026-07-20T00:00:00.000Z',
    reviewStatus: 'approved',
    reviewedBy: 'user_reviewer',
    reviewedAt: '2026-07-20T00:10:00.000Z'
  });
  assert.equal(approved.layerType, RESULT_LAYER_TYPES.FINAL_RESULT);
  assert.equal(approved.sourceType, RESULT_SOURCE_TYPES.MANUAL_RECEIPT);
  assert.equal(approved.isFormalResult, true);
  assert.equal(approved.humanReview.reviewerId, 'user_reviewer');
});

test('manual receipt can be confirmed by its executor in a single-person agency', () => {
  const approved = buildExecutionResultLayer({
    ...trace,
    executionMode: RESULT_EXECUTION_MODES.MANUAL_PROCESSING,
    evidenceRefs: [{ resourceType: 'execution_evidence', resourceId: 'evidence_a', version: 2 }],
    completedBy: 'user_operator',
    completedAt: '2026-07-20T00:00:00.000Z',
    reviewStatus: 'approved',
    reviewedBy: 'user_operator',
    reviewedAt: '2026-07-20T00:10:00.000Z'
  });
  assert.equal(approved.isFormalResult, true);
  assert.equal(approved.humanReview.reviewerId, 'user_operator');
});

test('production provider result without receipt evidence is rejected', () => {
  assert.throws(() => buildExecutionResultLayer({
    ...trace,
    executionMode: RESULT_EXECUTION_MODES.PRODUCTION_PROVIDER,
    evidenceRefs: [],
    completedBy: 'user_operator',
    completedAt: '2026-07-20T00:00:00.000Z',
    reviewStatus: 'approved',
    reviewedBy: 'user_reviewer',
    reviewedAt: '2026-07-20T00:10:00.000Z'
  }), /RESULT_EVIDENCE_REQUIRED/);
});

test('production provider result rejects generic execution evidence as a formal receipt', () => {
  assert.throws(() => buildExecutionResultLayer({
    ...trace,
    executionMode: RESULT_EXECUTION_MODES.PRODUCTION_PROVIDER,
    evidenceRefs: [{ resourceType: 'execution_attempt', resourceId: 'attempt_a', version: 1 }],
    completedBy: 'user_operator',
    completedAt: '2026-07-20T00:00:00.000Z',
    reviewStatus: 'approved',
    reviewedBy: 'user_reviewer',
    reviewedAt: '2026-07-20T00:10:00.000Z'
  }), /RESULT_PRODUCTION_RECEIPT_REQUIRED/);
});
