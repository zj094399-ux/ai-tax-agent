import crypto from 'node:crypto';
import {
  appendAuthorizationAudit,
  canAccessEnterprise
} from '../security/access-context.js';

export const EXECUTION_CONTROL_VERSION = '2026-07-07.p7-03-02.execution-control.v1';

export const RISK_LEVELS = Object.freeze({
  LOW: 'L1',
  MEDIUM: 'L2',
  HIGH: 'L3'
});

export const BUSINESS_COMMAND_STATUS = Object.freeze({
  CREATED: 'created',
  RECORDED: 'recorded',
  WAITING_CONFIRMATION: 'waiting_confirmation',
  CONFIRMED: 'confirmed',
  PENDING_APPROVAL: 'pending_approval',
  APPROVED: 'approved',
  REJECTED: 'rejected',
  EXECUTING: 'executing',
  SUCCEEDED: 'succeeded',
  FAILED: 'failed',
  CANCELLED: 'cancelled'
});

export const APPROVAL_REQUEST_STATUS = Object.freeze({
  PENDING: 'pending',
  APPROVED: 'approved',
  REJECTED: 'rejected',
  CANCELLED: 'cancelled'
});

export const EXECUTION_RECORD_STATUS = Object.freeze({
  CREATED: 'created',
  SUCCEEDED: 'succeeded',
  FAILED: 'failed',
  NEEDS_RECONCILIATION: 'needs_reconciliation'
});

export function createAIAction(store, context, input = {}) {
  ensureCollections(store);
  assertEnterpriseAccess(store, context, input.enterpriseId);
  const action = {
    aiActionId: newId('ai_action'),
    tenantId: context.organizationId,
    organizationId: context.organizationId,
    enterpriseId: requiredText(input.enterpriseId, 'ENTERPRISE_ID', 80),
    accountBookId: cleanText(input.accountBookId || '', 80),
    agentType: requiredText(input.agentType, 'AGENT_TYPE', 80),
    actionType: requiredText(input.actionType, 'ACTION_TYPE', 100),
    outputType: requiredText(input.outputType, 'OUTPUT_TYPE', 100),
    proposedOperation: cleanText(input.proposedOperation || '', 120),
    riskLevel: normalizeRiskLevel(input.riskLevel || inferRiskLevel(input.proposedOperation || input.actionType)),
    sourceRefs: normalizeRefs(input.sourceRefs || []),
    confidenceBasisPoints: basisPoints(input.confidenceBasisPoints ?? 0, 'AI_CONFIDENCE'),
    status: 'recorded',
    createdBy: context.actorUserId,
    createdAt: now(),
    version: EXECUTION_CONTROL_VERSION
  };
  store.aiActions.unshift(action);
  appendControlAudit(store, context, {
    action: 'execution_control:ai_action_recorded',
    enterpriseId: action.enterpriseId,
    resourceType: 'ai_action',
    resourceId: action.aiActionId,
    result: 'success',
    details: {
      agentType: action.agentType,
      actionType: action.actionType,
      outputType: action.outputType,
      riskLevel: action.riskLevel
    }
  });
  return action;
}

export function createBusinessCommand(store, context, input = {}) {
  ensureCollections(store);
  assertEnterpriseAccess(store, context, input.enterpriseId);
  const idempotencyKey = requiredText(input.idempotencyKey, 'IDEMPOTENCY_KEY', 160);
  const duplicate = store.businessCommands.find((item) => {
    return item.organizationId === context.organizationId
      && item.enterpriseId === input.enterpriseId
      && item.idempotencyKey === idempotencyKey;
  });
  if (duplicate) return { ok: true, duplicate: true, command: duplicate };

  const operation = requiredText(input.operation, 'OPERATION', 120);
  const riskLevel = normalizeRiskLevel(input.riskLevel || inferRiskLevel(operation));
  const authorizationContext = input.authorizationContext === undefined
    || input.authorizationContext === null
    ? null
    : sanitizeSummary(input.authorizationContext);
  const command = {
    businessCommandId: newId('business_command'),
    tenantId: context.organizationId,
    organizationId: context.organizationId,
    enterpriseId: requiredText(input.enterpriseId, 'ENTERPRISE_ID', 80),
    accountBookId: cleanText(input.accountBookId || '', 80),
    resourceType: requiredText(input.resourceType, 'RESOURCE_TYPE', 80),
    resourceId: cleanText(input.resourceId || '', 100),
    operation,
    riskLevel,
    sourceType: enumText(input.sourceType || 'human', ['human', 'ai', 'integration', 'system'], 'SOURCE_TYPE'),
    aiActionId: cleanText(input.aiActionId || '', 100),
    status: initialCommandStatus(riskLevel),
    idempotencyKey,
    requestedBy: context.actorUserId,
    confirmedBy: null,
    confirmedAt: null,
    approvalRequestId: null,
    approvedBy: null,
    approvedAt: null,
    rejectedBy: null,
    rejectedAt: null,
    rejectionReason: '',
    authorizationContext,
    authorizationContextFingerprint: authorizationContext
      ? fingerprintAuthorizationContext(authorizationContext)
      : '',
    createdAt: now(),
    updatedAt: now(),
    version: 1,
    controlVersion: EXECUTION_CONTROL_VERSION
  };
  store.businessCommands.unshift(command);
  appendControlAudit(store, context, {
    action: 'execution_control:business_command_created',
    enterpriseId: command.enterpriseId,
    resourceType: 'business_command',
    resourceId: command.businessCommandId,
    result: 'success',
    details: {
      operation: command.operation,
      riskLevel: command.riskLevel,
      status: command.status,
      sourceType: command.sourceType
    }
  });
  if (command.riskLevel === RISK_LEVELS.HIGH) {
    const approval = createApprovalRequestForCommand(store, context, {
      businessCommandId: command.businessCommandId,
      reason: input.approvalReason || 'L3 高风险动作需要审批'
    });
    command.approvalRequestId = approval.approvalRequestId;
  }
  return { ok: true, duplicate: false, command };
}

export function confirmBusinessCommand(store, context, input = {}) {
  ensureCollections(store);
  const command = findCommand(store, context, input.businessCommandId);
  if (command.riskLevel !== RISK_LEVELS.MEDIUM) throw codedError('COMMAND_CONFIRMATION_NOT_REQUIRED');
  if (command.status !== BUSINESS_COMMAND_STATUS.WAITING_CONFIRMATION) throw codedError('COMMAND_NOT_WAITING_CONFIRMATION');
  command.status = BUSINESS_COMMAND_STATUS.CONFIRMED;
  command.confirmedBy = context.actorUserId;
  command.confirmedAt = now();
  command.updatedAt = command.confirmedAt;
  command.version += 1;
  appendControlAudit(store, context, {
    action: 'execution_control:business_command_confirmed',
    enterpriseId: command.enterpriseId,
    resourceType: 'business_command',
    resourceId: command.businessCommandId,
    result: 'success',
    details: { riskLevel: command.riskLevel, operation: command.operation }
  });
  return command;
}

export function createApprovalRequestForCommand(store, context, input = {}) {
  ensureCollections(store);
  const command = findCommand(store, context, input.businessCommandId);
  if (command.riskLevel !== RISK_LEVELS.HIGH) throw codedError('APPROVAL_NOT_REQUIRED');
  const existing = store.approvalRequests.find((item) => item.businessCommandId === command.businessCommandId);
  if (existing) return existing;
  const approval = {
    approvalRequestId: newId('approval_request'),
    tenantId: command.tenantId,
    organizationId: command.organizationId,
    enterpriseId: command.enterpriseId,
    accountBookId: command.accountBookId,
    businessCommandId: command.businessCommandId,
    status: APPROVAL_REQUEST_STATUS.PENDING,
    requestedBy: context.actorUserId,
    reviewedBy: null,
    reviewedAt: null,
    decisionReason: '',
    reason: cleanText(input.reason || '', 300),
    authorizationContextFingerprint: command.authorizationContextFingerprint || '',
    createdAt: now(),
    updatedAt: now(),
    version: 1,
    controlVersion: EXECUTION_CONTROL_VERSION
  };
  store.approvalRequests.unshift(approval);
  command.status = BUSINESS_COMMAND_STATUS.PENDING_APPROVAL;
  command.approvalRequestId = approval.approvalRequestId;
  command.updatedAt = approval.createdAt;
  command.version += 1;
  appendControlAudit(store, context, {
    action: 'execution_control:approval_requested',
    enterpriseId: command.enterpriseId,
    resourceType: 'approval_request',
    resourceId: approval.approvalRequestId,
    result: 'success',
    details: { businessCommandId: command.businessCommandId, operation: command.operation }
  });
  return approval;
}

export function decideApprovalRequest(store, context, input = {}) {
  ensureCollections(store);
  const approval = findApproval(store, context, input.approvalRequestId);
  if (approval.status !== APPROVAL_REQUEST_STATUS.PENDING) throw codedError('APPROVAL_NOT_PENDING');
  const command = findCommand(store, context, approval.businessCommandId);
  assertBusinessCommandAuthorizationContextIntegrity(command, approval);
  const decision = enumText(input.decision, ['approve', 'reject'], 'APPROVAL_DECISION');
  const timestamp = now();
  approval.status = decision === 'approve' ? APPROVAL_REQUEST_STATUS.APPROVED : APPROVAL_REQUEST_STATUS.REJECTED;
  approval.reviewedBy = context.actorUserId;
  approval.reviewedAt = timestamp;
  approval.decisionReason = cleanText(input.reason || '', 500);
  approval.updatedAt = timestamp;
  approval.version += 1;
  command.status = decision === 'approve' ? BUSINESS_COMMAND_STATUS.APPROVED : BUSINESS_COMMAND_STATUS.REJECTED;
  command.approvedBy = decision === 'approve' ? context.actorUserId : null;
  command.approvedAt = decision === 'approve' ? timestamp : null;
  command.rejectedBy = decision === 'reject' ? context.actorUserId : null;
  command.rejectedAt = decision === 'reject' ? timestamp : null;
  command.rejectionReason = decision === 'reject' ? approval.decisionReason : '';
  command.updatedAt = timestamp;
  command.version += 1;
  appendControlAudit(store, context, {
    action: decision === 'approve'
      ? 'execution_control:approval_approved'
      : 'execution_control:approval_rejected',
    enterpriseId: command.enterpriseId,
    resourceType: 'approval_request',
    resourceId: approval.approvalRequestId,
    result: decision === 'approve' ? 'success' : 'denied',
    details: { businessCommandId: command.businessCommandId, operation: command.operation }
  });
  return { approval, command };
}

export function createExecutionRecord(store, context, input = {}) {
  ensureCollections(store);
  const command = findCommand(store, context, input.businessCommandId);
  assertCommandAuthorizedForExecution(command, input);
  const duplicate = store.executionRecords.find((item) => item.businessCommandId === command.businessCommandId);
  if (duplicate) return { ok: true, duplicate: true, executionRecord: duplicate };
  const record = {
    executionRecordId: newId('execution_record'),
    tenantId: command.tenantId,
    organizationId: command.organizationId,
    enterpriseId: command.enterpriseId,
    accountBookId: command.accountBookId,
    businessCommandId: command.businessCommandId,
    approvalRequestId: command.approvalRequestId || null,
    operation: command.operation,
    riskLevel: command.riskLevel,
    mode: cleanText(input.mode || 'local_controlled', 80),
    provider: cleanText(input.provider || 'internal', 80),
    status: EXECUTION_RECORD_STATUS.CREATED,
    writesAccountingFact: Boolean(input.writesAccountingFact),
    externalApiCalled: Boolean(input.externalApiCalled),
    executedBy: context.actorUserId,
    inputSummary: sanitizeSummary(input.inputSummary || {}),
    outputSummary: null,
    errorCode: '',
    errorMessage: '',
    createdAt: now(),
    completedAt: null,
    controlVersion: EXECUTION_CONTROL_VERSION
  };
  store.executionRecords.unshift(record);
  command.status = BUSINESS_COMMAND_STATUS.EXECUTING;
  command.updatedAt = record.createdAt;
  command.version += 1;
  appendControlAudit(store, context, {
    action: 'execution_control:execution_record_created',
    enterpriseId: command.enterpriseId,
    resourceType: 'execution_record',
    resourceId: record.executionRecordId,
    result: 'success',
    details: {
      businessCommandId: command.businessCommandId,
      operation: command.operation,
      riskLevel: command.riskLevel,
      writesAccountingFact: record.writesAccountingFact,
      externalApiCalled: record.externalApiCalled
    }
  });
  return { ok: true, duplicate: false, executionRecord: record };
}

export function completeExecutionRecord(store, context, input = {}) {
  ensureCollections(store);
  const record = findExecutionRecord(store, context, input.executionRecordId);
  if (record.status !== EXECUTION_RECORD_STATUS.CREATED) throw codedError('EXECUTION_RECORD_NOT_OPEN');
  const outcome = enumText(input.outcome, ['succeeded', 'failed', 'needs_reconciliation'], 'EXECUTION_OUTCOME');
  const command = findCommand(store, context, record.businessCommandId);
  record.status = outcome;
  record.outputSummary = sanitizeSummary(input.outputSummary || {});
  record.errorCode = cleanText(input.errorCode || '', 100);
  record.errorMessage = cleanText(input.errorMessage || '', 300);
  record.completedAt = now();
  command.status = outcome === 'succeeded'
    ? BUSINESS_COMMAND_STATUS.SUCCEEDED
    : BUSINESS_COMMAND_STATUS.FAILED;
  command.updatedAt = record.completedAt;
  command.version += 1;
  appendControlAudit(store, context, {
    action: `execution_control:execution_${outcome}`,
    enterpriseId: record.enterpriseId,
    resourceType: 'execution_record',
    resourceId: record.executionRecordId,
    result: outcome === 'succeeded' ? 'success' : 'failed',
    details: { businessCommandId: record.businessCommandId, operation: record.operation }
  });
  return { executionRecord: record, command };
}

export function inferRiskLevel(operation = '') {
  const text = String(operation || '').trim();
  if (/customer\.answer|progress\.query|knowledge\.explain|workflow\.explain/.test(text)) return RISK_LEVELS.LOW;
  if (/voucher_draft|report\.explain|risk\.suggest|account_subject\.suggest|document\.recognize/.test(text)) return RISK_LEVELS.MEDIUM;
  if (/voucher_entry\.post|ledger\.write|statement\.confirm|period\.close|invoice\.(issue|void|red)|filing\.(submit|execute)|external\./.test(text)) {
    return RISK_LEVELS.HIGH;
  }
  return RISK_LEVELS.MEDIUM;
}

function assertCommandAuthorizedForExecution(command, input = {}) {
  assertBusinessCommandAuthorizationContextIntegrity(command);
  if (input.actorType === 'agent' && (input.writesAccountingFact || input.externalApiCalled)) {
    throw codedError('AI_DIRECT_EXECUTION_FORBIDDEN');
  }
  if (input.writesAccountingFact && command.riskLevel !== RISK_LEVELS.HIGH) {
    throw codedError('ACCOUNTING_FACT_WRITE_REQUIRES_L3');
  }
  if (command.riskLevel === RISK_LEVELS.LOW) {
    if (command.status !== BUSINESS_COMMAND_STATUS.RECORDED) throw codedError('COMMAND_NOT_AUTHORIZED');
    return;
  }
  if (command.riskLevel === RISK_LEVELS.MEDIUM) {
    if (command.status !== BUSINESS_COMMAND_STATUS.CONFIRMED) throw codedError('COMMAND_NOT_CONFIRMED');
    return;
  }
  if (command.riskLevel === RISK_LEVELS.HIGH) {
    if (command.status !== BUSINESS_COMMAND_STATUS.APPROVED) throw codedError('COMMAND_NOT_APPROVED');
    return;
  }
  throw codedError('UNKNOWN_RISK_LEVEL');
}

function initialCommandStatus(riskLevel) {
  if (riskLevel === RISK_LEVELS.LOW) return BUSINESS_COMMAND_STATUS.RECORDED;
  if (riskLevel === RISK_LEVELS.MEDIUM) return BUSINESS_COMMAND_STATUS.WAITING_CONFIRMATION;
  if (riskLevel === RISK_LEVELS.HIGH) return BUSINESS_COMMAND_STATUS.PENDING_APPROVAL;
  throw codedError('UNKNOWN_RISK_LEVEL');
}

function findCommand(store, context, businessCommandId) {
  const command = store.businessCommands.find((item) => item.businessCommandId === businessCommandId);
  if (!command || command.organizationId !== context.organizationId
    || !canAccessEnterprise(store, context, command.enterpriseId)) {
    throw codedError('BUSINESS_COMMAND_NOT_FOUND');
  }
  return command;
}

function findApproval(store, context, approvalRequestId) {
  const approval = store.approvalRequests.find((item) => item.approvalRequestId === approvalRequestId);
  if (!approval || approval.organizationId !== context.organizationId
    || !canAccessEnterprise(store, context, approval.enterpriseId)) {
    throw codedError('APPROVAL_REQUEST_NOT_FOUND');
  }
  return approval;
}

function findExecutionRecord(store, context, executionRecordId) {
  const record = store.executionRecords.find((item) => item.executionRecordId === executionRecordId);
  if (!record || record.organizationId !== context.organizationId
    || !canAccessEnterprise(store, context, record.enterpriseId)) {
    throw codedError('EXECUTION_RECORD_NOT_FOUND');
  }
  return record;
}

function assertEnterpriseAccess(store, context, enterpriseId) {
  if (!canAccessEnterprise(store, context, enterpriseId)) throw codedError('ENTERPRISE_NOT_FOUND');
}

function appendControlAudit(store, context, event) {
  store.executionControlEvents.unshift({
    eventId: newId('execution_control_event'),
    tenantId: context.organizationId,
    organizationId: context.organizationId,
    enterpriseId: event.enterpriseId || null,
    actorUserId: context.actorUserId,
    action: event.action,
    resourceType: event.resourceType,
    resourceId: event.resourceId,
    result: event.result || 'success',
    details: sanitizeSummary(event.details || {}),
    createdAt: now()
  });
  appendAuthorizationAudit(store, {
    context,
    enterpriseId: event.enterpriseId || null,
    action: event.action,
    resourceType: event.resourceType,
    resourceId: event.resourceId,
    result: event.result || 'success',
    details: event.details || {}
  });
}

function ensureCollections(store) {
  store.aiActions = Array.isArray(store.aiActions) ? store.aiActions : [];
  store.businessCommands = Array.isArray(store.businessCommands) ? store.businessCommands : [];
  store.approvalRequests = Array.isArray(store.approvalRequests) ? store.approvalRequests : [];
  store.executionRecords = Array.isArray(store.executionRecords) ? store.executionRecords : [];
  store.executionControlEvents = Array.isArray(store.executionControlEvents) ? store.executionControlEvents : [];
  store.auditLogs = Array.isArray(store.auditLogs) ? store.auditLogs : [];
}

function normalizeRiskLevel(value) {
  return enumText(value, Object.values(RISK_LEVELS), 'RISK_LEVEL');
}

function normalizeRefs(value) {
  if (!Array.isArray(value)) throw codedError('INVALID_SOURCE_REFS');
  return value.slice(0, 50).map((item) => ({
    resourceType: requiredText(item.resourceType, 'SOURCE_RESOURCE_TYPE', 80),
    resourceId: requiredText(item.resourceId, 'SOURCE_RESOURCE_ID', 120)
  }));
}

function sanitizeSummary(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw codedError('INVALID_SUMMARY');
  return JSON.parse(JSON.stringify(value)
    .replace(/("(?:password|token|apiKey|cookie|authorization)"\s*:\s*)"[^"]*"/gi, '$1"[redacted]"'));
}

export function assertBusinessCommandAuthorizationContextIntegrity(command, approval = null) {
  const context = command.authorizationContext;
  const recordedFingerprint = cleanText(command.authorizationContextFingerprint || '', 64);
  if (!context) {
    if (recordedFingerprint || approval?.authorizationContextFingerprint) {
      throw codedError('COMMAND_AUTHORIZATION_CONTEXT_INTEGRITY_INVALID');
    }
    return;
  }
  const actualFingerprint = fingerprintAuthorizationContext(context);
  if (!recordedFingerprint || actualFingerprint !== recordedFingerprint) {
    throw codedError('COMMAND_AUTHORIZATION_CONTEXT_INTEGRITY_INVALID');
  }
  if (approval && cleanText(approval.authorizationContextFingerprint || '', 64) !== recordedFingerprint) {
    throw codedError('COMMAND_AUTHORIZATION_CONTEXT_INTEGRITY_INVALID');
  }
}

function fingerprintAuthorizationContext(value) {
  return crypto.createHash('sha256')
    .update(JSON.stringify(stableAuthorizationContextValue(value)))
    .digest('hex');
}

function stableAuthorizationContextValue(value) {
  if (Array.isArray(value)) return value.map(stableAuthorizationContextValue);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, stableAuthorizationContextValue(value[key])])
  );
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
