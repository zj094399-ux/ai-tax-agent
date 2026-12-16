import crypto from 'node:crypto';
import {
  appendAuthorizationAudit,
  canAccessEnterprise
} from '../security/access-context.js';
import {
  RESULT_LAYER_TYPES,
  RESULT_SOURCE_TYPES,
  buildAIResultLayer,
  buildHumanReviewResultLayer,
  buildSourceResultLayer
} from '../../../../packages/api-contract/src/result-layering.js';

export const AI_ARTIFACT_VERSION = '2026-07-20.t50.ai-artifact.v2';

export const AI_ARTIFACT_STATUSES = Object.freeze({
  SUGGESTION: 'suggestion',
  DRAFT: 'draft',
  RISK_HINT: 'risk_hint',
  NEEDS_MATERIALS: 'needs_materials',
  PENDING_REVIEW: 'pending_review',
  APPROVED: 'approved',
  REJECTED: 'rejected',
  AUTHORIZED_INSTRUCTION: 'authorized_instruction',
  EXECUTION_SUCCEEDED: 'execution_succeeded',
  EXECUTION_FAILED: 'execution_failed',
  MANUAL_HANDOFF: 'manual_handoff'
});

export const AI_ARTIFACT_OUTPUT_TYPES = Object.freeze([
  'customer_answer',
  'material_checklist',
  'voucher_draft',
  'account_subject_suggestion',
  'report_explanation',
  'risk_hint',
  'filing_preparation_draft',
  'execution_suggestion',
  'workflow_summary',
  'handoff_note'
]);

export const AI_ARTIFACT_AGENT_TYPES = Object.freeze([
  'customer_service',
  'invoice',
  'bookkeeping',
  'tax_filing',
  'risk',
  'financial_management',
  'customer_success',
  'review_assistant'
]);

const REVIEWABLE_STATUSES = new Set([
  AI_ARTIFACT_STATUSES.DRAFT,
  AI_ARTIFACT_STATUSES.RISK_HINT,
  AI_ARTIFACT_STATUSES.PENDING_REVIEW,
  AI_ARTIFACT_STATUSES.AUTHORIZED_INSTRUCTION
]);

export function createAIArtifact(store, context, input = {}) {
  ensureCollections(store);
  assertEnterpriseAccess(store, context, input.enterpriseId);
  const outputType = enumText(input.outputType, AI_ARTIFACT_OUTPUT_TYPES, 'AI_ARTIFACT_OUTPUT_TYPE');
  const requestedStatus = normalizeArtifactStatus(input.status || defaultStatusForOutputType(outputType));
  const artifactId = newId('ai_artifact');
  const sourceRefs = normalizeRefs(input.sourceRefs || []);
  const targetRef = input.targetRef ? normalizeRef(input.targetRef, 'TARGET') : null;
  const riskLevel = normalizeRiskLevel(input.riskLevel || riskLevelForOutputType(outputType));
  const businessCapabilityId = cleanText(
    input.businessCapabilityId || businessCapabilityForAgentType(input.agentType),
    100
  );
  const taskId = requiredText(
    input.taskId || targetRef?.resourceId || sourceRefs[0]?.resourceId || artifactId,
    'AI_ARTIFACT_TASK_ID',
    160
  );
  const contentVersion = positiveInteger(input.contentVersion || 1, 'AI_ARTIFACT_CONTENT_VERSION');
  const resultLayer = buildAIResultLayer({
    capabilityId: businessCapabilityId,
    tenantId: context.organizationId,
    enterpriseId: input.enterpriseId,
    taskId,
    version: contentVersion,
    layerType: resultLayerTypeForOutput(outputType),
    riskLevel,
    evidenceRefs: sourceRefs,
    missingInformation: input.missingInformation || input.outputPayload?.missingInformation || [],
    knowledgeConflict: input.knowledgeConflict === true || input.outputPayload?.knowledgeConflict === true
  });
  const sourceLayer = sourceRefs.length ? buildSourceResultLayer({
    capabilityId: businessCapabilityId,
    tenantId: context.organizationId,
    enterpriseId: input.enterpriseId,
    taskId,
    version: contentVersion,
    layerType: RESULT_LAYER_TYPES.SOURCE_BASIS,
    sourceType: input.sourceType || RESULT_SOURCE_TYPES.CUSTOMER_PROVIDED,
    evidenceRefs: sourceRefs
  }) : null;
  const status = requestedStatus;
  const artifact = {
    artifactId,
    tenantId: context.organizationId,
    organizationId: context.organizationId,
    enterpriseId: requiredText(input.enterpriseId, 'ENTERPRISE_ID', 80),
    accountBookId: cleanText(input.accountBookId || '', 80),
    agentType: normalizeAgentType(input.agentType),
    businessCapabilityId,
    taskId,
    contentVersion,
    outputType,
    status,
    title: cleanText(input.title || defaultTitle(outputType), 160),
    summary: cleanText(input.summary || '', 500),
    sourceRefs,
    targetRef,
    outputPayload: sanitizePayload(input.outputPayload || {}),
    confidenceBasisPoints: basisPoints(input.confidenceBasisPoints ?? 0, 'AI_ARTIFACT_CONFIDENCE'),
    riskLevel,
    reviewStatus: reviewStatusFor(status),
    reviewerId: '',
    reviewedAt: null,
    reviewComment: '',
    linkedBusinessCommandId: cleanText(input.linkedBusinessCommandId || '', 120),
    linkedApprovalRequestId: cleanText(input.linkedApprovalRequestId || '', 120),
    linkedExecutionRecordId: cleanText(input.linkedExecutionRecordId || '', 120),
    modelProvider: cleanText(input.modelProvider || input.model?.provider || '', 80),
    modelVersion: cleanText(input.modelVersion || input.model?.version || '', 120),
    promptVersion: cleanText(input.promptVersion || '', 120),
    toolCallIds: normalizeIdList(input.toolCallIds || []),
    createdBy: context.actorUserId,
    createdAt: now(),
    updatedAt: now(),
    artifactVersion: AI_ARTIFACT_VERSION,
    resultLayer,
    resultLayers: sourceLayer ? [sourceLayer, resultLayer] : [resultLayer],
    humanReviewedPayload: null,
    humanRevision: null
  };
  store.aiArtifacts.unshift(artifact);
  appendArtifactEvent(store, context, artifact, 'ai_artifact:created', {
    outputType: artifact.outputType,
    status: artifact.status,
    riskLevel: artifact.riskLevel
  });
  return artifact;
}

export function reviewAIArtifact(store, context, input = {}) {
  ensureCollections(store);
  const artifact = findScopedArtifact(store, context, input.artifactId);
  if (!REVIEWABLE_STATUSES.has(artifact.status)) throw codedError('AI_ARTIFACT_REVIEW_NOT_ALLOWED');
  const decision = enumText(input.decision, ['approve', 'reject', 'handoff'], 'AI_ARTIFACT_REVIEW_DECISION');
  const nextStatus = {
    approve: AI_ARTIFACT_STATUSES.APPROVED,
    reject: AI_ARTIFACT_STATUSES.REJECTED,
    handoff: AI_ARTIFACT_STATUSES.MANUAL_HANDOFF
  }[decision];
  const nextReviewStatus = decision === 'approve'
    ? 'approved'
    : decision === 'reject' ? 'rejected' : 'manual_handoff';
  const reviewComment = cleanText(input.comment || '', 500);
  const reviewedAt = now();
  const nextContentVersion = positiveInteger(
    artifact.contentVersion || 1,
    'AI_ARTIFACT_CONTENT_VERSION'
  ) + 1;
  const humanReviewedPayload = input.modifiedOutputPayload
    ? sanitizePayload(input.modifiedOutputPayload)
    : null;
  const changedFields = humanReviewedPayload
    ? changedTopLevelFields(artifact.outputPayload, humanReviewedPayload)
    : [];
  const modificationReason = humanReviewedPayload
    ? requiredText(input.modificationReason || input.comment, 'AI_ARTIFACT_MODIFICATION_REASON', 500)
    : '';
  const humanReviewLayer = buildHumanReviewResultLayer({
    capabilityId: artifact.businessCapabilityId || businessCapabilityForAgentType(artifact.agentType),
    tenantId: artifact.organizationId,
    enterpriseId: artifact.enterpriseId,
    taskId: artifact.taskId || artifact.targetRef?.resourceId || artifact.artifactId,
    version: nextContentVersion,
    evidenceRefs: [{
      resourceType: 'ai_artifact',
      resourceId: artifact.artifactId,
      version: nextContentVersion - 1
    }],
    reviewerId: context.actorUserId,
    reviewedAt,
    decision: nextReviewStatus,
    comment: reviewComment,
    modificationReason,
    changedFields
  });
  const beforeStatus = artifact.status;
  artifact.status = nextStatus;
  artifact.reviewStatus = nextReviewStatus;
  artifact.reviewerId = context.actorUserId;
  artifact.reviewedAt = reviewedAt;
  artifact.reviewComment = reviewComment;
  artifact.humanReviewedPayload = humanReviewedPayload;
  artifact.humanRevision = humanReviewedPayload ? {
    before: artifact.outputPayload,
    after: humanReviewedPayload,
    changedFields,
    modifiedBy: context.actorUserId,
    modifiedAt: reviewedAt,
    reason: modificationReason
  } : null;
  artifact.contentVersion = nextContentVersion;
  const priorLayers = ensureArtifactResultLayers(artifact);
  priorLayers.push(humanReviewLayer);
  artifact.resultLayers = priorLayers;
  artifact.resultLayer = humanReviewLayer;
  artifact.updatedAt = artifact.reviewedAt;
  appendArtifactEvent(store, context, artifact, `ai_artifact:${artifact.reviewStatus}`, {
    beforeStatus,
    afterStatus: artifact.status,
    outputType: artifact.outputType,
    changedFields
  });
  return artifact;
}

export function linkAIArtifactToCommand(store, context, input = {}) {
  ensureCollections(store);
  const artifact = findScopedArtifact(store, context, input.artifactId);
  artifact.linkedBusinessCommandId = requiredText(input.businessCommandId, 'BUSINESS_COMMAND_ID', 120);
  artifact.linkedApprovalRequestId = cleanText(input.approvalRequestId || artifact.linkedApprovalRequestId, 120);
  artifact.linkedExecutionRecordId = cleanText(input.executionRecordId || artifact.linkedExecutionRecordId, 120);
  artifact.updatedAt = now();
  appendArtifactEvent(store, context, artifact, 'ai_artifact:linked_to_command', {
    businessCommandId: artifact.linkedBusinessCommandId,
    approvalRequestId: artifact.linkedApprovalRequestId,
    executionRecordId: artifact.linkedExecutionRecordId
  });
  return artifact;
}

export function listAIArtifactsForContext(store, context, filters = {}) {
  ensureCollections(store);
  const allowedEnterpriseIds = new Set(context.allowedEnterpriseIds || []);
  return store.aiArtifacts.filter((artifact) => {
    return artifact.organizationId === context.organizationId
      && allowedEnterpriseIds.has(artifact.enterpriseId)
      && (!filters.enterpriseId || artifact.enterpriseId === filters.enterpriseId)
      && (!filters.accountBookId || artifact.accountBookId === filters.accountBookId)
      && (!filters.agentType || artifact.agentType === filters.agentType)
      && (!filters.outputType || artifact.outputType === filters.outputType)
      && (!filters.status || artifact.status === filters.status)
      && (!filters.reviewStatus || artifact.reviewStatus === filters.reviewStatus);
  });
}

export function getAIArtifactForContext(store, context, artifactId) {
  ensureCollections(store);
  return findScopedArtifact(store, context, artifactId);
}

export function createAIArtifactFromAction(store, context, aiAction, overrides = {}) {
  return createAIArtifact(store, context, {
    enterpriseId: aiAction.enterpriseId,
    accountBookId: aiAction.accountBookId,
    taskId: overrides.taskId || aiAction.taskId || aiAction.aiActionId,
    businessCapabilityId: overrides.businessCapabilityId,
    agentType: agentTypeFromAction(aiAction.agentType),
    outputType: overrides.outputType || outputTypeFromAction(aiAction.outputType),
    status: overrides.status,
    title: overrides.title,
    summary: overrides.summary || `${aiAction.actionType} 已生成 AI 产物`,
    sourceRefs: overrides.sourceRefs || aiAction.sourceRefs || [],
    outputPayload: overrides.outputPayload || {
      aiActionId: aiAction.aiActionId,
      actionType: aiAction.actionType,
      proposedOperation: aiAction.proposedOperation
    },
    confidenceBasisPoints: overrides.confidenceBasisPoints ?? aiAction.confidenceBasisPoints,
    riskLevel: overrides.riskLevel || aiAction.riskLevel,
    linkedBusinessCommandId: overrides.linkedBusinessCommandId || '',
    modelProvider: overrides.modelProvider || '',
    modelVersion: overrides.modelVersion || '',
    promptVersion: overrides.promptVersion || ''
  });
}

function findScopedArtifact(store, context, artifactId) {
  const artifact = store.aiArtifacts.find((item) => item.artifactId === artifactId);
  if (!artifact || artifact.organizationId !== context.organizationId
    || !canAccessEnterprise(store, context, artifact.enterpriseId)) {
    throw codedError('AI_ARTIFACT_NOT_FOUND');
  }
  return artifact;
}

function appendArtifactEvent(store, context, artifact, action, details = {}) {
  const event = {
    eventId: newId('ai_artifact_event'),
    tenantId: context.organizationId,
    organizationId: context.organizationId,
    enterpriseId: artifact.enterpriseId,
    artifactId: artifact.artifactId,
    actorUserId: context.actorUserId,
    action,
    details: sanitizePayload(details),
    createdAt: now()
  };
  store.aiArtifactEvents.unshift(event);
  appendAuthorizationAudit(store, {
    context,
    enterpriseId: artifact.enterpriseId,
    action,
    resourceType: 'ai_artifact',
    resourceId: artifact.artifactId,
    result: ['ai_artifact:rejected'].includes(action) ? 'denied' : 'success',
    details: {
      agentType: artifact.agentType,
      outputType: artifact.outputType,
      status: artifact.status,
      riskLevel: artifact.riskLevel,
      ...details
    }
  });
}

function reviewStatusFor(status) {
  if ([AI_ARTIFACT_STATUSES.SUGGESTION, AI_ARTIFACT_STATUSES.NEEDS_MATERIALS].includes(status)) return 'not_required';
  if (status === AI_ARTIFACT_STATUSES.APPROVED) return 'approved';
  if (status === AI_ARTIFACT_STATUSES.REJECTED) return 'rejected';
  if (status === AI_ARTIFACT_STATUSES.MANUAL_HANDOFF) return 'manual_handoff';
  return 'pending_review';
}

function defaultStatusForOutputType(outputType) {
  if (outputType === 'customer_answer') return AI_ARTIFACT_STATUSES.SUGGESTION;
  if (outputType === 'material_checklist') return AI_ARTIFACT_STATUSES.NEEDS_MATERIALS;
  if (outputType === 'risk_hint') return AI_ARTIFACT_STATUSES.RISK_HINT;
  if (outputType === 'execution_suggestion') return AI_ARTIFACT_STATUSES.PENDING_REVIEW;
  return AI_ARTIFACT_STATUSES.DRAFT;
}

function riskLevelForOutputType(outputType) {
  if (['customer_answer', 'material_checklist', 'workflow_summary', 'handoff_note'].includes(outputType)) return 'L1';
  if (['voucher_draft', 'account_subject_suggestion', 'report_explanation', 'risk_hint', 'filing_preparation_draft'].includes(outputType)) return 'L2';
  return 'L3';
}

function agentTypeFromAction(agentType) {
  return {
    customer: 'customer_service',
    customer_service: 'customer_service',
    invoice: 'invoice',
    bookkeeping: 'bookkeeping',
    tax: 'tax_filing',
    tax_filing: 'tax_filing',
    risk: 'risk',
    supervisor: 'review_assistant',
    review_assistant: 'review_assistant',
    collection: 'financial_management',
    customer_success: 'customer_success'
  }[String(agentType || '')] || 'risk';
}

function outputTypeFromAction(outputType) {
  const value = String(outputType || '');
  if (AI_ARTIFACT_OUTPUT_TYPES.includes(value)) return value;
  if (value === 'voucher') return 'voucher_draft';
  if (value === 'task') return 'workflow_summary';
  if (value === 'message') return 'customer_answer';
  return 'workflow_summary';
}

function normalizeAgentType(value) {
  return enumText(agentTypeFromAction(value), AI_ARTIFACT_AGENT_TYPES, 'AI_ARTIFACT_AGENT_TYPE');
}

function normalizeArtifactStatus(value) {
  return enumText(value, Object.values(AI_ARTIFACT_STATUSES), 'AI_ARTIFACT_STATUS');
}

function normalizeRiskLevel(value) {
  return enumText(value, ['L1', 'L2', 'L3'], 'AI_ARTIFACT_RISK_LEVEL');
}

function resultLayerTypeForOutput(outputType) {
  if (['voucher_draft', 'filing_preparation_draft'].includes(outputType)) return RESULT_LAYER_TYPES.AI_DRAFT;
  if (outputType === 'risk_hint') return RESULT_LAYER_TYPES.RISK_INFORMATION;
  if (outputType === 'material_checklist') return RESULT_LAYER_TYPES.MISSING_INFORMATION;
  if (outputType === 'handoff_note') return RESULT_LAYER_TYPES.PENDING_HUMAN_CONFIRMATION;
  return RESULT_LAYER_TYPES.AI_SUGGESTION;
}

function businessCapabilityForAgentType(agentType) {
  return {
    customer: 'customer_service',
    customer_service: 'customer_service',
    invoice: 'invoice_processing',
    bookkeeping: 'bookkeeping_preparation',
    tax: 'filing_preparation',
    tax_filing: 'filing_preparation',
    risk: 'risk_monitoring',
    supervisor: 'review_center',
    review_assistant: 'review_center',
    collection: 'fee_management',
    financial_management: 'fee_management',
    customer_success: 'service_coordination'
  }[String(agentType || '')] || 'risk_monitoring';
}

function ensureArtifactResultLayers(artifact) {
  if (Array.isArray(artifact.resultLayers) && artifact.resultLayers.length) return [...artifact.resultLayers];
  if (artifact.resultLayer) return [artifact.resultLayer];
  const evidenceRefs = artifact.sourceRefs || [];
  const sourceLayer = evidenceRefs.length ? buildSourceResultLayer({
    capabilityId: artifact.businessCapabilityId || businessCapabilityForAgentType(artifact.agentType),
    tenantId: artifact.organizationId,
    enterpriseId: artifact.enterpriseId,
    taskId: artifact.taskId || artifact.targetRef?.resourceId || artifact.artifactId,
    version: positiveInteger(artifact.contentVersion || 1, 'AI_ARTIFACT_CONTENT_VERSION'),
    layerType: RESULT_LAYER_TYPES.SOURCE_BASIS,
    sourceType: RESULT_SOURCE_TYPES.CUSTOMER_PROVIDED,
    evidenceRefs
  }) : null;
  const aiLayer = buildAIResultLayer({
    capabilityId: artifact.businessCapabilityId || businessCapabilityForAgentType(artifact.agentType),
    tenantId: artifact.organizationId,
    enterpriseId: artifact.enterpriseId,
    taskId: artifact.taskId || artifact.targetRef?.resourceId || artifact.artifactId,
    version: positiveInteger(artifact.contentVersion || 1, 'AI_ARTIFACT_CONTENT_VERSION'),
    layerType: resultLayerTypeForOutput(artifact.outputType),
    riskLevel: artifact.riskLevel,
    evidenceRefs
  });
  return sourceLayer ? [sourceLayer, aiLayer] : [aiLayer];
}

function changedTopLevelFields(before, after) {
  const beforeObject = before && typeof before === 'object' ? before : {};
  const afterObject = after && typeof after === 'object' && !Array.isArray(after)
    ? after
    : {};
  return [...new Set([...Object.keys(beforeObject), ...Object.keys(afterObject)])]
    .filter((key) => JSON.stringify(beforeObject[key]) !== JSON.stringify(afterObject[key]))
    .slice(0, 80);
}

function normalizeRefs(value) {
  if (!Array.isArray(value)) throw codedError('INVALID_SOURCE_REFS');
  return value.slice(0, 80).map((item) => normalizeRef(item, 'SOURCE'));
}

function normalizeRef(item, prefix) {
  return {
    resourceType: requiredText(item.resourceType, `${prefix}_RESOURCE_TYPE`, 80),
    resourceId: requiredText(item.resourceId, `${prefix}_RESOURCE_ID`, 120),
    version: positiveInteger(item.version || 1, `${prefix}_VERSION`)
  };
}

function normalizeIdList(value) {
  if (!Array.isArray(value)) throw codedError('INVALID_ID_LIST');
  return value.map((item) => requiredText(item, 'ID', 120)).slice(0, 80);
}

function positiveInteger(value, field) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1) throw codedError(`INVALID_${field}`);
  return number;
}

function sanitizePayload(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw codedError('INVALID_AI_ARTIFACT_PAYLOAD');
  return JSON.parse(JSON.stringify(value)
    .replace(/("(?:password|token|apiKey|cookie|authorization|secret)"\s*:\s*)"[^"]*"/gi, '$1"[redacted]"'));
}

function assertEnterpriseAccess(store, context, enterpriseId) {
  if (!canAccessEnterprise(store, context, enterpriseId)) throw codedError('ENTERPRISE_NOT_FOUND');
}

function ensureCollections(store) {
  store.aiArtifacts = Array.isArray(store.aiArtifacts) ? store.aiArtifacts : [];
  store.aiArtifactEvents = Array.isArray(store.aiArtifactEvents) ? store.aiArtifactEvents : [];
  store.auditLogs = Array.isArray(store.auditLogs) ? store.auditLogs : [];
}

function basisPoints(value, field) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 0 || number > 10000) throw codedError(`INVALID_${field}`);
  return number;
}

function enumText(value, allowed, field) {
  const text = requiredText(value, field, 120);
  if (!allowed.includes(text)) throw codedError(`INVALID_${field}`);
  return text;
}

function cleanText(value, maxLength) {
  const text = String(value || '').trim();
  if (text.length > maxLength) throw codedError('FIELD_TOO_LONG');
  return text;
}

function requiredText(value, field, maxLength) {
  const text = cleanText(value, maxLength);
  if (!text) throw codedError(`REQUIRED_${field}`);
  return text;
}

function defaultTitle(outputType) {
  return {
    customer_answer: '客户咨询回答',
    material_checklist: '资料清单',
    voucher_draft: '凭证草稿',
    account_subject_suggestion: '科目建议',
    report_explanation: '报表解释',
    risk_hint: '风险提示',
    filing_preparation_draft: '申报准备草稿',
    execution_suggestion: '执行建议',
    workflow_summary: '任务摘要',
    handoff_note: '人工接管说明'
  }[outputType] || 'AI 产物';
}

function newId(prefix) {
  return `${prefix}_${crypto.randomUUID()}`;
}

function now() {
  return new Date().toISOString();
}

function codedError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}
