export const RESULT_LAYER_SCHEMA_VERSION = '2026-07-20.result-layer.v1';

export const RESULT_LAYER_TYPES = Object.freeze({
  CUSTOMER_ORIGINAL: 'customer_original',
  SYSTEM_RECOGNITION: 'system_recognition',
  AI_SUGGESTION: 'ai_suggestion',
  AI_DRAFT: 'ai_draft',
  SOURCE_BASIS: 'source_basis',
  MISSING_INFORMATION: 'missing_information',
  RISK_INFORMATION: 'risk_information',
  PENDING_HUMAN_CONFIRMATION: 'pending_human_confirmation',
  HUMAN_REVIEW_RESULT: 'human_review_result',
  AUTHORIZED_INSTRUCTION: 'authorized_instruction',
  FINAL_RESULT: 'final_result'
});

export const RESULT_SOURCE_TYPES = Object.freeze({
  CUSTOMER_PROVIDED: 'customer_provided',
  SYSTEM_RECOGNIZED: 'system_recognized',
  RULE_DERIVED: 'rule_derived',
  AI_GENERATED: 'ai_generated',
  HUMAN_REVIEWED: 'human_reviewed',
  ACCOUNTING_SERVICE: 'accounting_service',
  SANDBOX_VALIDATION: 'sandbox_validation',
  MANUAL_RECEIPT: 'manual_receipt',
  PRODUCTION_PROVIDER_RECEIPT: 'production_provider_receipt'
});

export const RESULT_EXECUTION_MODES = Object.freeze({
  NONE: 'none',
  SANDBOX_VALIDATION: 'sandbox_validation',
  MANUAL_PROCESSING: 'manual_processing',
  ACCOUNTING_SERVICE: 'accounting_service',
  PRODUCTION_PROVIDER: 'production_provider'
});

const AI_LAYER_TYPES = new Set([
  RESULT_LAYER_TYPES.AI_SUGGESTION,
  RESULT_LAYER_TYPES.AI_DRAFT,
  RESULT_LAYER_TYPES.MISSING_INFORMATION,
  RESULT_LAYER_TYPES.RISK_INFORMATION,
  RESULT_LAYER_TYPES.PENDING_HUMAN_CONFIRMATION
]);
const SOURCE_LAYER_TYPES = new Set([
  RESULT_LAYER_TYPES.CUSTOMER_ORIGINAL,
  RESULT_LAYER_TYPES.SYSTEM_RECOGNITION,
  RESULT_LAYER_TYPES.SOURCE_BASIS
]);
const SOURCE_INPUT_TYPES = new Set([
  RESULT_SOURCE_TYPES.CUSTOMER_PROVIDED,
  RESULT_SOURCE_TYPES.SYSTEM_RECOGNIZED,
  RESULT_SOURCE_TYPES.RULE_DERIVED
]);

export function buildSourceResultLayer(input = {}) {
  const trace = normalizeTrace(input);
  const evidenceRefs = normalizeEvidenceRefs(input.evidenceRefs || []);
  if (!evidenceRefs.length) throw codedError('RESULT_EVIDENCE_REQUIRED');
  const layerType = enumValue(
    input.layerType || RESULT_LAYER_TYPES.SOURCE_BASIS,
    Object.values(RESULT_LAYER_TYPES),
    'RESULT_LAYER_TYPE'
  );
  const sourceType = enumValue(
    input.sourceType,
    Object.values(RESULT_SOURCE_TYPES),
    'RESULT_SOURCE_TYPE'
  );
  if (!SOURCE_LAYER_TYPES.has(layerType) || !SOURCE_INPUT_TYPES.has(sourceType)) {
    throw codedError('SOURCE_RESULT_LAYER_INVALID');
  }
  return Object.freeze({
    schemaVersion: RESULT_LAYER_SCHEMA_VERSION,
    layerType,
    sourceType,
    executionMode: RESULT_EXECUTION_MODES.NONE,
    displayStatus: {
      [RESULT_LAYER_TYPES.CUSTOMER_ORIGINAL]: 'customer_original',
      [RESULT_LAYER_TYPES.SYSTEM_RECOGNITION]: 'system_recognized',
      [RESULT_LAYER_TYPES.SOURCE_BASIS]: 'source_available'
    }[layerType],
    isFormalResult: false,
    legalEffect: false,
    requiresHumanConfirmation: false,
    provenance: Object.freeze({ ...trace, evidenceRefs }),
    humanReview: null,
    execution: null,
    safeFailure: null
  });
}

export function buildAIResultLayer(input = {}) {
  const trace = normalizeTrace(input);
  const evidenceRefs = normalizeEvidenceRefs(input.evidenceRefs || []);
  const requestedLayer = enumValue(
    input.layerType || RESULT_LAYER_TYPES.AI_SUGGESTION,
    Object.values(RESULT_LAYER_TYPES),
    'RESULT_LAYER_TYPE'
  );
  if (!AI_LAYER_TYPES.has(requestedLayer)) {
    throw codedError('AI_RESULT_LAYER_INVALID');
  }
  const riskLevel = enumValue(input.riskLevel || 'L1', ['L1', 'L2', 'L3'], 'RESULT_RISK_LEVEL');
  const safeFailure = aiSafeFailure(input, evidenceRefs, riskLevel);
  return Object.freeze({
    schemaVersion: RESULT_LAYER_SCHEMA_VERSION,
    layerType: safeFailure ? RESULT_LAYER_TYPES.PENDING_HUMAN_CONFIRMATION : requestedLayer,
    sourceType: RESULT_SOURCE_TYPES.AI_GENERATED,
    executionMode: RESULT_EXECUTION_MODES.NONE,
    displayStatus: safeFailure ? 'pending_human_confirmation' : 'ai_output_pending_review',
    isFormalResult: false,
    legalEffect: false,
    requiresHumanConfirmation: true,
    provenance: Object.freeze({ ...trace, evidenceRefs }),
    humanReview: null,
    execution: null,
    safeFailure
  });
}

export function buildExecutionResultLayer(input = {}) {
  const trace = normalizeTrace(input);
  const evidenceRefs = normalizeEvidenceRefs(input.evidenceRefs || []);
  const executionMode = enumValue(
    input.executionMode,
    Object.values(RESULT_EXECUTION_MODES).filter((mode) => mode !== RESULT_EXECUTION_MODES.NONE),
    'RESULT_EXECUTION_MODE'
  );
  if (!evidenceRefs.length) throw codedError('RESULT_EVIDENCE_REQUIRED');
  const completedBy = requiredText(input.completedBy, 'RESULT_COMPLETED_BY', 120);
  const completedAt = requiredText(input.completedAt, 'RESULT_COMPLETED_AT', 80);

  if (executionMode === RESULT_EXECUTION_MODES.SANDBOX_VALIDATION) {
    requireEvidenceTypes(evidenceRefs, ['execution_attempt'], 'RESULT_SANDBOX_EVIDENCE_REQUIRED');
    return executionLayer({
      trace,
      evidenceRefs,
      executionMode,
      layerType: RESULT_LAYER_TYPES.SYSTEM_RECOGNITION,
      sourceType: RESULT_SOURCE_TYPES.SANDBOX_VALIDATION,
      displayStatus: 'sandbox_validated',
      isFormalResult: false,
      legalEffect: false,
      requiresHumanConfirmation: true,
      completedBy,
      completedAt,
      input
    });
  }

  if (executionMode === RESULT_EXECUTION_MODES.ACCOUNTING_SERVICE) {
    requireEvidenceTypes(
      evidenceRefs,
      ['voucher_entry', 'execution_record'],
      'RESULT_ACCOUNTING_EVIDENCE_REQUIRED'
    );
    return executionLayer({
      trace,
      evidenceRefs,
      executionMode,
      layerType: RESULT_LAYER_TYPES.FINAL_RESULT,
      sourceType: RESULT_SOURCE_TYPES.ACCOUNTING_SERVICE,
      displayStatus: 'formally_completed',
      isFormalResult: true,
      legalEffect: true,
      requiresHumanConfirmation: false,
      completedBy,
      completedAt,
      input
    });
  }
  if (executionMode === RESULT_EXECUTION_MODES.MANUAL_PROCESSING) {
    requireAnyEvidenceType(
      evidenceRefs,
      ['execution_evidence', 'manual_receipt'],
      'RESULT_MANUAL_RECEIPT_REQUIRED'
    );
  } else {
    requireAnyEvidenceType(
      evidenceRefs,
      ['production_provider_receipt', 'provider_receipt', 'vendor_callback'],
      'RESULT_PRODUCTION_RECEIPT_REQUIRED'
    );
  }

  const reviewStatus = enumValue(
    input.reviewStatus || 'uploaded',
    ['uploaded', 'reviewing', 'approved', 'rejected'],
    'RESULT_REVIEW_STATUS'
  );
  const approved = reviewStatus === 'approved';
  const reviewedBy = cleanText(input.reviewedBy, 120);
  const reviewedAt = cleanText(input.reviewedAt, 80);
  if (approved && (!reviewedBy || !reviewedAt)) throw codedError('RESULT_REVIEW_EVIDENCE_REQUIRED');
  return executionLayer({
    trace,
    evidenceRefs,
    executionMode,
    layerType: approved ? RESULT_LAYER_TYPES.FINAL_RESULT : RESULT_LAYER_TYPES.PENDING_HUMAN_CONFIRMATION,
    sourceType: executionMode === RESULT_EXECUTION_MODES.MANUAL_PROCESSING
      ? RESULT_SOURCE_TYPES.MANUAL_RECEIPT
      : RESULT_SOURCE_TYPES.PRODUCTION_PROVIDER_RECEIPT,
    displayStatus: approved ? 'formally_completed' : reviewStatus === 'rejected' ? 'review_rejected' : 'pending_receipt_review',
    isFormalResult: approved,
    legalEffect: approved && input.legalEffect !== false,
    requiresHumanConfirmation: !approved,
    completedBy,
    completedAt,
    input: { ...input, reviewStatus, reviewedBy, reviewedAt }
  });
}

export function buildHumanReviewResultLayer(input = {}) {
  const trace = normalizeTrace(input);
  const evidenceRefs = normalizeEvidenceRefs(input.evidenceRefs || []);
  if (!evidenceRefs.length) throw codedError('RESULT_EVIDENCE_REQUIRED');
  const reviewerId = requiredText(input.reviewerId, 'RESULT_REVIEWER_ID', 120);
  const reviewedAt = requiredText(input.reviewedAt, 'RESULT_REVIEWED_AT', 80);
  const decision = enumValue(
    input.decision,
    ['approved', 'rejected', 'manual_handoff'],
    'RESULT_REVIEW_DECISION'
  );
  return Object.freeze({
    schemaVersion: RESULT_LAYER_SCHEMA_VERSION,
    layerType: RESULT_LAYER_TYPES.HUMAN_REVIEW_RESULT,
    sourceType: RESULT_SOURCE_TYPES.HUMAN_REVIEWED,
    executionMode: RESULT_EXECUTION_MODES.NONE,
    displayStatus: decision,
    isFormalResult: false,
    legalEffect: false,
    requiresHumanConfirmation: false,
    provenance: Object.freeze({ ...trace, evidenceRefs }),
    humanReview: Object.freeze({
      status: decision,
      reviewerId,
      reviewedAt,
      comment: cleanText(input.comment || '', 500),
      modificationReason: cleanText(input.modificationReason || '', 500),
      changedFields: Object.freeze(normalizeChangedFields(input.changedFields || []))
    }),
    execution: null,
    safeFailure: null
  });
}

export function buildAuthorizedInstructionLayer(input = {}) {
  const trace = normalizeTrace(input);
  const evidenceRefs = normalizeEvidenceRefs(input.evidenceRefs || []);
  if (!evidenceRefs.length) throw codedError('RESULT_EVIDENCE_REQUIRED');
  return Object.freeze({
    schemaVersion: RESULT_LAYER_SCHEMA_VERSION,
    layerType: RESULT_LAYER_TYPES.AUTHORIZED_INSTRUCTION,
    sourceType: RESULT_SOURCE_TYPES.HUMAN_REVIEWED,
    executionMode: enumValue(
      input.executionMode,
      [
        RESULT_EXECUTION_MODES.MANUAL_PROCESSING,
        RESULT_EXECUTION_MODES.ACCOUNTING_SERVICE,
        RESULT_EXECUTION_MODES.PRODUCTION_PROVIDER
      ],
      'RESULT_EXECUTION_MODE'
    ),
    displayStatus: 'authorized_for_controlled_execution',
    isFormalResult: false,
    legalEffect: false,
    requiresHumanConfirmation: false,
    provenance: Object.freeze({ ...trace, evidenceRefs }),
    humanReview: Object.freeze({
      status: 'approved',
      reviewerId: requiredText(input.authorizedBy, 'RESULT_AUTHORIZED_BY', 120),
      reviewedAt: requiredText(input.authorizedAt, 'RESULT_AUTHORIZED_AT', 80),
      comment: cleanText(input.authorizationReason || '', 500),
      modificationReason: '',
      changedFields: Object.freeze([])
    }),
    execution: null,
    safeFailure: null
  });
}

function executionLayer(input) {
  return Object.freeze({
    schemaVersion: RESULT_LAYER_SCHEMA_VERSION,
    layerType: input.layerType,
    sourceType: input.sourceType,
    executionMode: input.executionMode,
    displayStatus: input.displayStatus,
    isFormalResult: input.isFormalResult,
    legalEffect: input.legalEffect,
    requiresHumanConfirmation: input.requiresHumanConfirmation,
    provenance: Object.freeze({ ...input.trace, evidenceRefs: input.evidenceRefs }),
    humanReview: input.input.reviewStatus ? Object.freeze({
      status: input.input.reviewStatus,
      reviewerId: input.input.reviewedBy || '',
      reviewedAt: input.input.reviewedAt || '',
      comment: cleanText(input.input.reviewComment || '', 500)
    }) : null,
    execution: Object.freeze({
      completedBy: input.completedBy,
      completedAt: input.completedAt
    }),
    safeFailure: null
  });
}

function aiSafeFailure(input, evidenceRefs, riskLevel) {
  if (input.knowledgeConflict === true) {
    return Object.freeze({ code: 'KNOWLEDGE_CONFLICT', handoffRequired: true });
  }
  if (Array.isArray(input.missingInformation) && input.missingInformation.length) {
    return Object.freeze({ code: 'MISSING_INFORMATION', handoffRequired: true });
  }
  if (riskLevel !== 'L1' && !evidenceRefs.length) {
    return Object.freeze({ code: 'EVIDENCE_REQUIRED', handoffRequired: true });
  }
  return null;
}

function normalizeTrace(input) {
  const version = Number(input.version);
  if (!Number.isInteger(version) || version < 1) throw codedError('RESULT_VERSION_INVALID');
  return {
    capabilityId: requiredText(input.capabilityId, 'RESULT_CAPABILITY_ID', 100),
    tenantId: requiredText(input.tenantId || input.organizationId, 'RESULT_TENANT_ID', 100),
    enterpriseId: requiredText(input.enterpriseId, 'RESULT_ENTERPRISE_ID', 100),
    taskId: requiredText(input.taskId, 'RESULT_TASK_ID', 160),
    version
  };
}

function normalizeEvidenceRefs(value) {
  if (!Array.isArray(value)) throw codedError('RESULT_EVIDENCE_INVALID');
  return Object.freeze(value.slice(0, 80).map((ref) => Object.freeze({
    resourceType: requiredText(ref?.resourceType, 'RESULT_EVIDENCE_RESOURCE_TYPE', 100),
    resourceId: requiredText(ref?.resourceId, 'RESULT_EVIDENCE_RESOURCE_ID', 160),
    version: normalizeEvidenceVersion(ref?.version)
  })));
}

function normalizeEvidenceVersion(value) {
  if (value === undefined || value === null || value === '') return 1;
  const version = Number(value);
  if (!Number.isInteger(version) || version < 1) throw codedError('RESULT_EVIDENCE_VERSION_INVALID');
  return version;
}

function requireEvidenceTypes(evidenceRefs, requiredTypes, errorCode) {
  const actual = new Set(evidenceRefs.map((ref) => ref.resourceType));
  if (requiredTypes.some((type) => !actual.has(type))) throw codedError(errorCode);
}

function requireAnyEvidenceType(evidenceRefs, allowedTypes, errorCode) {
  if (!evidenceRefs.some((ref) => allowedTypes.includes(ref.resourceType))) {
    throw codedError(errorCode);
  }
}

function normalizeChangedFields(value) {
  if (!Array.isArray(value)) throw codedError('RESULT_CHANGED_FIELDS_INVALID');
  return value.slice(0, 80).map((field) => requiredText(field, 'RESULT_CHANGED_FIELD', 160));
}

function enumValue(value, allowed, field) {
  const text = requiredText(value, field, 120);
  if (!allowed.includes(text)) throw codedError(`${field}_INVALID`);
  return text;
}

function cleanText(value, maxLength) {
  const text = String(value || '').trim();
  if (text.length > maxLength) throw codedError('RESULT_FIELD_TOO_LONG');
  return text;
}

function requiredText(value, field, maxLength) {
  const text = cleanText(value, maxLength);
  if (!text) throw codedError(`${field}_REQUIRED`);
  return text;
}

function codedError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}
