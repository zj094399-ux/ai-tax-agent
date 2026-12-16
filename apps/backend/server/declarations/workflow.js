import crypto from 'node:crypto';
import { createApprovalDraft, transitionApproval } from '../approvals/state-machine.js';
import { PERMISSIONS } from '../db/statuses.js';
import { invokeSandboxOperation } from '../integrations/sandbox-gateway.js';
import {
  createExecutionAttempt,
  transitionExecution
} from '../executions/state-machine.js';
import {
  appendAuthorizationAudit,
  canAccessEnterprise,
  hasPermission
} from '../security/access-context.js';
import {
  RESULT_EXECUTION_MODES,
  buildExecutionResultLayer
} from '../../../../packages/api-contract/src/result-layering.js';

const TYPES = Object.freeze([
  'vat',
  'corporate_income_tax',
  'personal_income_tax',
  'social_security',
  'housing_fund'
]);
const BUSINESS_TYPES = Object.freeze({
  vat: 'vat_declaration',
  corporate_income_tax: 'corporate_income_tax_declaration',
  personal_income_tax: 'personal_income_tax_declaration',
  social_security: 'social_security_declaration',
  housing_fund: 'housing_fund_declaration'
});
const now = () => new Date().toISOString();
const newId = (prefix) => `${prefix}_${crypto.randomUUID()}`;

export function createDeclarationDraft(store, context, payload) {
  ensureCollections(store);
  requirePermission(context, PERMISSIONS.DECLARATION_CREATE);
  assertScope(store, context, payload.enterpriseId);
  const declarationType = TYPES.includes(payload.declarationType)
    ? payload.declarationType
    : null;
  if (!declarationType) throw codedError('DECLARATION_TYPE_INVALID');
  const idempotencyKey = requiredText(payload.idempotencyKey, 'IDEMPOTENCY_KEY', 160);
  const duplicate = store.declarations.find((item) => {
    return item.organizationId === context.organizationId
      && item.enterpriseId === payload.enterpriseId
      && item.idempotencyKey === idempotencyKey;
  });
  if (duplicate) return { ok: true, duplicate: true, declaration: duplicate };
  const timestamp = now();
  const declaration = {
    id: newId('declaration'),
    organizationId: context.organizationId,
    enterpriseId: payload.enterpriseId,
    createdBy: context.actorUserId,
    declarationType,
    period: normalizePeriod(payload.period),
    status: 'draft',
    approvalId: null,
    idempotencyKey,
    inputSummary: sanitizeSummary(payload.inputSummary),
    resultSummary: null,
    failureReason: null,
    version: 1,
    createdAt: timestamp,
    updatedAt: timestamp,
    completedAt: null
  };
  store.declarations.unshift(declaration);
  appendAudit(store, context, declaration, 'declaration:draft_created');
  return { ok: true, duplicate: false, declaration };
}

export function submitDeclaration(store, context, payload) {
  const declaration = findScopedDeclaration(store, context, payload.declarationId);
  requirePermission(context, PERMISSIONS.DECLARATION_CREATE);
  if (declaration.status !== 'draft') throw codedError('DECLARATION_NOT_DRAFT');
  assertVersion(declaration, payload.version);
  const created = createApprovalDraft(store, context, {
    enterpriseId: declaration.enterpriseId,
    businessType: BUSINESS_TYPES[declaration.declarationType],
    businessId: declaration.id,
    idempotencyKey: `declaration-approval:${declaration.id}:${declaration.version}`
  });
  const submitted = transitionApproval(store, context, {
    approvalId: created.approval.id,
    toState: 'pending_review',
    version: created.approval.version,
    comment: '申报草稿已提交人工审核'
  });
  if (!submitted.ok) throw codedError(submitted.error);
  declaration.approvalId = created.approval.id;
  declaration.status = 'pending_review';
  declaration.version += 1;
  declaration.updatedAt = now();
  appendAudit(store, context, declaration, 'declaration:submitted');
  return { ok: true, declaration, approval: created.approval };
}

export function reviewDeclaration(store, context, payload) {
  const declaration = findScopedDeclaration(store, context, payload.declarationId);
  requirePermission(context, PERMISSIONS.DECLARATION_REVIEW);
  if (declaration.status !== 'pending_review') throw codedError('DECLARATION_NOT_REVIEWABLE');
  const approval = store.approvals.find((item) => item.id === declaration.approvalId);
  if (!approval) throw codedError('APPROVAL_NOT_FOUND');
  const approved = payload.decision !== 'reject';
  const result = transitionApproval(store, context, {
    approvalId: approval.id,
    toState: approved ? 'approved' : 'rejected',
    version: payload.approvalVersion ?? approval.version,
    comment: String(payload.comment || '').slice(0, 500)
  });
  if (!result.ok) throw codedError(result.error);
  declaration.status = approved ? 'approved' : 'rejected';
  declaration.version += 1;
  declaration.updatedAt = now();
  appendAudit(store, context, declaration, approved ? 'declaration:approved' : 'declaration:rejected');
  return { ok: true, declaration, approval: result.approval };
}

export async function executeDeclarationSandbox(store, context, payload) {
  ensureCollections(store);
  const declaration = findScopedDeclaration(store, context, payload.declarationId);
  requirePermission(context, PERMISSIONS.DECLARATION_EXECUTE_SANDBOX);
  if (declaration.status !== 'approved') throw codedError('DECLARATION_NOT_APPROVED');
  const approval = store.approvals.find((item) => item.id === declaration.approvalId);
  if (!approval || approval.currentState !== 'approved') throw codedError('APPROVAL_NOT_APPROVED');
  const prior = store.businessExecutionAttempts.filter((item) => {
    return item.businessType === 'declaration' && item.businessId === declaration.id;
  });
  if (prior.some((item) => item.status === 'succeeded')) {
    throw codedError('DUPLICATE_EXECUTION_BLOCKED');
  }
  const idempotencyKey = requiredText(payload.executionIdempotencyKey, 'IDEMPOTENCY_KEY', 160);
  if (store.businessExecutionAttempts.some((item) => {
    return item.organizationId === context.organizationId
      && item.enterpriseId === declaration.enterpriseId
      && item.idempotencyKey === idempotencyKey;
  })) throw codedError('DUPLICATE_EXECUTION_BLOCKED');

  const attempt = createExecutionAttempt(store, context, {
    enterpriseId: declaration.enterpriseId,
    approvalId: approval.id,
    businessType: 'declaration',
    businessId: declaration.id,
    attemptNumber: prior.length + 1,
    operation: `${declaration.declarationType}.submit`,
    inputSummary: {
      declarationType: declaration.declarationType,
      period: declaration.period,
      fieldCount: Object.keys(declaration.inputSummary || {}).length
    },
    idempotencyKey
  });
  transitionExecution(store, context, attempt, 'approved', {
    reason: 'independent approval verified'
  });
  const executing = transitionApproval(store, context, {
    approvalId: approval.id,
    toState: 'executing',
    version: approval.version,
    comment: '进入已批准的沙箱申报验证'
  });
  if (!executing.ok) throw codedError(executing.error);
  declaration.status = 'executing';
  declaration.version += 1;
  declaration.updatedAt = now();
  transitionExecution(store, context, attempt, 'calling', {
    reason: 'provider invocation started'
  });

  const result = await invokeSandboxOperation({
    domain: declaration.declarationType,
    operation: 'submit_declaration',
    payload: {
      declarationId: declaration.id,
      period: declaration.period,
      inputSummary: declaration.inputSummary
    },
    idempotencyKey,
    requestId: context.requestId,
    traceId: context.traceId,
    providerSettings: store.settings?.integrations?.sandboxProviders
  });
  const uncertain = result.errorCode === 'VENDOR_TIMEOUT_UNKNOWN';
  transitionExecution(store, context, attempt, result.ok ? 'succeeded' : uncertain ? 'timed_out' : 'failed', {
    provider: result.provider,
    providerRequestId: result.providerRequestId,
    mode: result.mode,
    externalApiCalled: result.externalApiCalled,
    outputSummary: result.responseSummary || null,
    errorCode: result.errorCode || null,
    errorMessage: result.errorMessage || '',
    reason: result.ok ? 'provider completed' : result.errorCode
  });
  if (uncertain) {
    transitionExecution(store, context, attempt, 'unknown', {
      provider: result.provider,
      externalApiCalled: result.externalApiCalled,
      errorCode: 'RECONCILIATION_REQUIRED',
      reason: 'timeout outcome requires manual reconciliation'
    });
  }

  const finalApproval = transitionApproval(store, context, {
    approvalId: approval.id,
    toState: result.ok ? 'succeeded' : 'failed',
    version: approval.version,
    internalExecution: true,
    executionResult: result.ok ? {
      environment: 'sandbox',
      externalApiCalled: result.externalApiCalled,
      sandboxReference: result.responseSummary?.sandboxReference || null
    } : null,
    failureReason: result.errorCode || null,
    comment: result.ok ? '沙箱申报验证成功' : uncertain ? '沙箱结果未知，需人工核查' : '沙箱申报验证失败'
  });
  if (!finalApproval.ok) throw codedError(finalApproval.error);
  declaration.status = result.ok ? 'completed' : 'failed';
  declaration.resultSummary = result.ok ? {
    environment: 'sandbox',
    mode: result.mode,
    provider: result.provider,
    legalEffect: false,
    externalApiCalled: result.externalApiCalled,
    sandboxReference: result.responseSummary?.sandboxReference || null
  } : null;
  declaration.failureReason = uncertain ? 'RECONCILIATION_REQUIRED' : result.errorCode || null;
  declaration.completedAt = result.ok ? now() : null;
  declaration.version += 1;
  declaration.updatedAt = now();
  const resultLayer = result.ok ? buildExecutionResultLayer({
    capabilityId: 'filing_preparation',
    tenantId: context.organizationId,
    enterpriseId: declaration.enterpriseId,
    taskId: declaration.id,
    version: declaration.version,
    executionMode: RESULT_EXECUTION_MODES.SANDBOX_VALIDATION,
    evidenceRefs: [{
      resourceType: 'execution_attempt',
      resourceId: attempt.id,
      version: attempt.version
    }],
    completedBy: context.actorUserId,
    completedAt: declaration.completedAt
  }) : null;
  declaration.resultLayer = resultLayer;
  declaration.resultLayers = resultLayer ? [resultLayer] : [];
  appendAudit(store, context, declaration, result.ok
    ? 'declaration:sandbox_execution_succeeded'
    : 'declaration:sandbox_execution_failed', {
    attemptId: attempt.id,
    externalApiCalled: attempt.externalApiCalled,
    provider: attempt.provider
  }, result.ok ? 'success' : 'failed');
  return {
    ok: result.ok,
    error: result.errorCode || null,
    declaration,
    approval,
    attempt,
    resultLayer
  };
}

export function listDeclarations(store, context) {
  return (store.declarations || []).filter((item) => {
    return item.organizationId === context?.organizationId
      && context.allowedEnterpriseIds.includes(item.enterpriseId);
  });
}

function findScopedDeclaration(store, context, declarationId) {
  const declaration = (store.declarations || []).find((item) => item.id === declarationId);
  if (!declaration || !canAccessEnterprise(store, context, declaration.enterpriseId)
    || declaration.organizationId !== context.organizationId) {
    appendAuthorizationAudit(store, {
      context,
      action: 'authorization:denied',
      resourceType: 'declaration',
      resourceId: declarationId,
      details: { reason: 'DECLARATION_NOT_FOUND' }
    });
    throw codedError('DECLARATION_NOT_FOUND');
  }
  return declaration;
}

function appendAudit(store, context, declaration, action, details = {}, result = 'success') {
  appendAuthorizationAudit(store, {
    context,
    enterpriseId: declaration.enterpriseId,
    action,
    resourceType: 'declaration',
    resourceId: declaration.id,
    result,
    details: {
      declarationType: declaration.declarationType,
      status: declaration.status,
      ...details
    }
  });
}

function assertScope(store, context, enterpriseId) {
  if (!canAccessEnterprise(store, context, enterpriseId)) throw codedError('DECLARATION_NOT_FOUND');
}

function requirePermission(context, permission) {
  if (!hasPermission(context, permission)) throw codedError('PERMISSION_DENIED');
}

function ensureCollections(store) {
  store.declarations = Array.isArray(store.declarations) ? store.declarations : [];
  store.businessExecutionAttempts = Array.isArray(store.businessExecutionAttempts)
    ? store.businessExecutionAttempts
    : [];
}

function normalizePeriod(value) {
  const period = String(value || '').trim();
  if (!/^\d{4}-(?:0[1-9]|1[0-2])$/.test(period)) throw codedError('DECLARATION_PERIOD_INVALID');
  return period;
}

function sanitizeSummary(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const json = JSON.stringify(value)
    .replace(/("(?:password|token|apiKey|cookie|authorization)"\s*:\s*)"[^"]*"/gi, '$1"[redacted]"');
  if (json.length > 5000) throw codedError('DECLARATION_INPUT_TOO_LARGE');
  return JSON.parse(json);
}

function assertVersion(item, version) {
  if (Number(version) !== Number(item.version)) throw codedError('DECLARATION_VERSION_CONFLICT');
}

function requiredText(value, field, maxLength) {
  const text = String(value || '').trim();
  if (!text) throw codedError(`${field}_REQUIRED`);
  return text.slice(0, maxLength);
}

function codedError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}
