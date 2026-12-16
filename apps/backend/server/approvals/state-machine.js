import crypto from 'node:crypto';
import {
  APPROVAL_STATES,
  APPROVAL_TRANSITIONS,
  HIGH_RISK_BUSINESS_TYPES,
  PERMISSIONS,
  ROLES,
  assertEnum
} from '../db/statuses.js';
import {
  appendAuthorizationAudit,
  canAccessEnterprise
} from '../security/access-context.js';

const REVIEW_ROLES = Object.freeze([
  ROLES.SYSTEM_ADMIN,
  ROLES.ORGANIZATION_ADMIN,
  ROLES.REVIEWER
]);
const EXECUTION_ROLES = Object.freeze([
  ROLES.SYSTEM_ADMIN,
  ROLES.ORGANIZATION_ADMIN,
  ROLES.REVIEWER,
  ROLES.FINANCE_OPERATOR
]);

export function createApprovalDraft(store, context, payload) {
  ensureCollections(store);
  assertContext(store, context, payload.enterpriseId);
  assertEnum(payload.businessType, HIGH_RISK_BUSINESS_TYPES, 'business_type');
  const businessId = requiredText(payload.businessId, 'business_id', 120);
  const idempotencyKey = requiredText(payload.idempotencyKey, 'idempotency_key', 160);
  const duplicate = store.approvals.find((item) => {
    return item.organizationId === context.organizationId
      && item.enterpriseId === payload.enterpriseId
      && item.idempotencyKey === idempotencyKey;
  });
  if (duplicate) return { ok: true, duplicate: true, approval: duplicate };

  const timestamp = new Date().toISOString();
  const approval = {
    id: `approval_${crypto.randomUUID()}`,
    organizationId: context.organizationId,
    enterpriseId: payload.enterpriseId,
    businessType: payload.businessType,
    businessId,
    currentState: 'draft',
    submittedBy: context.actorUserId,
    reviewedBy: null,
    submittedAt: null,
    reviewedAt: null,
    reviewComment: '',
    executionResult: null,
    failureReason: null,
    idempotencyKey,
    version: 1,
    createdAt: timestamp,
    updatedAt: timestamp
  };
  store.approvals.unshift(approval);
  appendApprovalEvent(store, approval, context, null, 'draft', '创建高风险业务草稿');
  auditTransition(store, approval, context, 'approval:draft_created', 'success');
  return { ok: true, duplicate: false, approval };
}

export function transitionApproval(store, context, payload) {
  ensureCollections(store);
  const approval = findScopedApproval(store, context, payload.approvalId);
  const toState = assertEnum(payload.toState, APPROVAL_STATES, 'approval_state');
  const expectedVersion = Number(payload.version);
  if (!Number.isInteger(expectedVersion) || expectedVersion < 1 || expectedVersion !== approval.version) {
    auditTransition(store, approval, context, 'approval:version_conflict', 'denied');
    return failure('APPROVAL_VERSION_CONFLICT');
  }
  const allowed = APPROVAL_TRANSITIONS[approval.currentState] || [];
  if (!allowed.includes(toState)) {
    auditTransition(store, approval, context, 'approval:illegal_transition', 'denied', { toState });
    return failure('ILLEGAL_APPROVAL_TRANSITION');
  }
  if (['approved', 'rejected'].includes(toState)) {
    if (!context.roles.some((role) => REVIEW_ROLES.includes(role))) {
      auditTransition(store, approval, context, 'approval:review_denied', 'denied');
      return failure('REVIEW_ROLE_REQUIRED');
    }
  }
  if (toState === 'executing' && !context.roles.some((role) => EXECUTION_ROLES.includes(role))) {
    auditTransition(store, approval, context, 'approval:execution_denied', 'denied');
    return failure('EXECUTION_ROLE_REQUIRED');
  }
  if (['succeeded', 'failed'].includes(toState) && payload.internalExecution !== true) {
    auditTransition(store, approval, context, 'approval:result_forgery_denied', 'denied');
    return failure('INTERNAL_EXECUTION_ONLY');
  }

  const fromState = approval.currentState;
  approval.currentState = toState;
  approval.version += 1;
  approval.updatedAt = new Date().toISOString();
  if (toState === 'pending_review') approval.submittedAt = approval.updatedAt;
  if (['approved', 'rejected'].includes(toState)) {
    approval.reviewedBy = context.actorUserId;
    approval.reviewedAt = approval.updatedAt;
    approval.reviewComment = cleanComment(payload.comment);
  }
  if (toState === 'succeeded') approval.executionResult = sanitizeDetails(payload.executionResult || {});
  if (toState === 'failed') approval.failureReason = cleanComment(payload.failureReason || '模拟执行失败');
  appendApprovalEvent(store, approval, context, fromState, toState, payload.comment);
  auditTransition(store, approval, context, `approval:${toState}`, 'success');
  return { ok: true, approval };
}

export function simulateApprovedExecution(store, context, payload) {
  ensureCollections(store);
  const approval = findScopedApproval(store, context, payload.approvalId);
  if (approval.currentState !== 'approved') {
    auditTransition(store, approval, context, 'approval:execution_denied', 'denied');
    return failure('APPROVAL_NOT_APPROVED');
  }
  const existing = store.idempotencyRecords.find((item) => {
    return item.organizationId === approval.organizationId
      && item.enterpriseId === approval.enterpriseId
      && item.idempotencyKey === approval.idempotencyKey;
  });
  if (existing) {
    auditTransition(store, approval, context, 'approval:duplicate_execution_blocked', 'denied');
    return failure('DUPLICATE_EXECUTION_BLOCKED');
  }
  const executing = transitionApproval(store, context, {
    approvalId: approval.id,
    toState: 'executing',
    version: approval.version,
    comment: '进入本地模拟执行'
  });
  if (!executing.ok) return executing;

  const shouldFail = payload.simulateFailure === true;
  const final = transitionApproval(store, context, {
    approvalId: approval.id,
    toState: shouldFail ? 'failed' : 'succeeded',
    version: approval.version,
    internalExecution: true,
    executionResult: shouldFail ? null : {
      mode: 'simulation',
      externalApiCalled: false,
      message: '高风险业务已完成本地模拟执行'
    },
    failureReason: shouldFail ? 'SIMULATED_EXECUTION_FAILURE' : null,
    comment: shouldFail ? '本地模拟失败' : '本地模拟成功'
  });
  if (final.ok) {
    store.idempotencyRecords.push({
      id: `idempotency_${crypto.randomUUID()}`,
      organizationId: approval.organizationId,
      enterpriseId: approval.enterpriseId,
      idempotencyKey: approval.idempotencyKey,
      businessType: approval.businessType,
      businessId: approval.businessId,
      result: approval.currentState,
      createdAt: new Date().toISOString()
    });
  }
  return final;
}

export function listApprovalsForContext(store, context) {
  ensureCollections(store);
  if (!context) return [];
  return store.approvals.filter((approval) => {
    return approval.organizationId === context.organizationId
      && context.allowedEnterpriseIds.includes(approval.enterpriseId);
  });
}

export function listUnifiedApprovalsForContext(store, context) {
  if (!context) return [];
  const businessApprovals = listApprovalsForContext(store, context).map((approval) => ({
    id: approval.id,
    sourceType: 'business_approval',
    enterpriseId: approval.enterpriseId,
    businessType: approval.businessType,
    businessId: approval.businessId,
    title: approvalTitle(approval.businessType),
    status: approval.currentState,
    submittedBy: approval.submittedBy,
    reviewedBy: approval.reviewedBy,
    version: approval.version,
    createdAt: approval.createdAt,
    canReview: approval.currentState === 'pending_review'
      && context.roles.some((role) => REVIEW_ROLES.includes(role)),
    destination: approvalDestination(approval.businessType, approval.enterpriseId, approval.businessId)
  }));
  const commandById = new Map((store.businessCommands || [])
    .filter((command) => command.organizationId === context.organizationId)
    .map((command) => [command.businessCommandId, command]));
  const accountingApprovals = (store.approvalRequests || [])
    .filter((approval) => approval.organizationId === context.organizationId
      && canAccessEnterprise(store, context, approval.enterpriseId))
    .map((approval) => {
      const command = commandById.get(approval.businessCommandId);
      const submittedBy = command?.requestedBy || approval.requestedBy || '';
      return {
        id: approval.approvalRequestId,
        sourceType: 'accounting_execution',
        enterpriseId: approval.enterpriseId,
        businessType: command?.operation || 'accounting.voucher_entry.post',
        businessId: command?.resourceId || approval.businessCommandId,
        title: '正式入账审批',
        status: approval.status,
        submittedBy,
        reviewedBy: approval.decidedBy || '',
        version: Number(approval.version || 1),
        createdAt: approval.createdAt,
        canReview: approval.status === 'pending'
          && context.permissions?.includes(PERMISSIONS.ACCOUNTING_REVIEW),
        destination: {
          workspace: 'customers',
          enterpriseId: approval.enterpriseId,
          section: 'accounting-posting',
          resourceId: command?.resourceId || ''
        }
      };
    });
  return [...businessApprovals, ...accountingApprovals]
    .sort((left, right) => String(right.createdAt || '').localeCompare(String(left.createdAt || '')));
}

function approvalTitle(businessType) {
  return {
    invoice_issue: '开票审批',
    tax_declaration: '申报审批',
    account_posting: '入账审批',
    payment: '付款审批',
    data_export: '数据导出审批'
  }[businessType] || '业务审批';
}

function approvalDestination(businessType, enterpriseId, resourceId) {
  const section = businessType === 'invoice_issue'
    ? 'invoice'
    : businessType === 'tax_declaration'
      ? 'filing'
      : businessType === 'data_export'
        ? 'data-export'
        : 'business-approval';
  return { workspace: businessType === 'data_export' ? 'data' : 'customers', enterpriseId, section, resourceId };
}

function findScopedApproval(store, context, approvalId) {
  const approval = store.approvals.find((item) => item.id === approvalId);
  if (!approval
    || !context
    || approval.organizationId !== context.organizationId
    || !canAccessEnterprise(store, context, approval.enterpriseId)) {
    appendAuthorizationAudit(store, {
      context,
      enterpriseId: null,
      action: 'authorization:denied',
      resourceType: 'approval',
      resourceId: approvalId,
      details: { reason: 'APPROVAL_NOT_FOUND' }
    });
    const error = new Error('APPROVAL_NOT_FOUND');
    error.code = 'APPROVAL_NOT_FOUND';
    throw error;
  }
  return approval;
}

function assertContext(store, context, enterpriseId) {
  if (!context || !canAccessEnterprise(store, context, enterpriseId)) {
    appendAuthorizationAudit(store, {
      context,
      enterpriseId: null,
      action: 'authorization:denied',
      resourceType: 'approval',
      details: { reason: 'ENTERPRISE_SCOPE_DENIED' }
    });
    const error = new Error('RESOURCE_NOT_FOUND');
    error.code = 'RESOURCE_NOT_FOUND';
    throw error;
  }
}

function appendApprovalEvent(store, approval, context, fromState, toState, comment = '') {
  store.approvalEvents.unshift({
    id: `approval_event_${crypto.randomUUID()}`,
    approvalId: approval.id,
    organizationId: approval.organizationId,
    enterpriseId: approval.enterpriseId,
    fromState,
    toState,
    actorUserId: context.actorUserId,
    actorRole: context.roles[0] || 'unknown',
    comment: cleanComment(comment),
    createdAt: new Date().toISOString(),
    details: { version: approval.version }
  });
}

function auditTransition(store, approval, context, action, result, details = {}) {
  appendAuthorizationAudit(store, {
    context,
    enterpriseId: approval.enterpriseId,
    action,
    resourceType: 'approval',
    resourceId: approval.id,
    result,
    details: { state: approval.currentState, version: approval.version, ...details }
  });
}

function requiredText(value, field, maxLength) {
  const text = String(value || '').trim();
  if (!text || text.length > maxLength) {
    const error = new Error(`INVALID_${field.toUpperCase()}`);
    error.code = error.message;
    throw error;
  }
  return text;
}

function cleanComment(value) {
  return String(value || '').trim().slice(0, 500);
}

function sanitizeDetails(value) {
  return JSON.parse(JSON.stringify(value ?? {})
    .replace(/("(?:password|token|apiKey|cookie)"\s*:\s*)"[^"]*"/gi, '$1"[redacted]"'));
}

function ensureCollections(store) {
  store.approvals = Array.isArray(store.approvals) ? store.approvals : [];
  store.approvalEvents = Array.isArray(store.approvalEvents) ? store.approvalEvents : [];
  store.idempotencyRecords = Array.isArray(store.idempotencyRecords) ? store.idempotencyRecords : [];
  store.auditLogs = Array.isArray(store.auditLogs) ? store.auditLogs : [];
}

function failure(error) {
  return { ok: false, error };
}
