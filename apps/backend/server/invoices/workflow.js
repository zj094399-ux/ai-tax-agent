import crypto from 'node:crypto';
import {
  INVOICE_BUSINESS_TRANSITIONS,
  PERMISSIONS
} from '../db/statuses.js';
import {
  appendAuthorizationAudit,
  canAccessEnterprise,
  hasPermission
} from '../security/access-context.js';
import {
  createApprovalDraft,
  transitionApproval
} from '../approvals/state-machine.js';
import { invokeSandboxOperation } from '../integrations/sandbox-gateway.js';
import {
  createExecutionAttempt,
  transitionExecution
} from '../executions/state-machine.js';
import { listInvoiceSupplementAttachments } from '../attachments/business-context.js';
import {
  RESULT_EXECUTION_MODES,
  buildExecutionResultLayer
} from '../../../../packages/api-contract/src/result-layering.js';

const now = () => new Date().toISOString();
const newId = (prefix) => `${prefix}_${crypto.randomUUID()}`;

export function createInvoiceWorkflowDraft(store, context, payload) {
  ensureCollections(store);
  assertPermission(context, PERMISSIONS.INVOICE_CREATE);
  assertScope(store, context, payload.enterpriseId);
  const duplicate = store.invoices.find((invoice) => {
    return invoice.organizationId === context.organizationId
      && invoice.enterpriseId === payload.enterpriseId
      && invoice.idempotencyKey === requiredText(payload.idempotencyKey, 'IDEMPOTENCY_KEY', 160);
  });
  if (duplicate) return { ok: true, duplicate: true, invoice: duplicate };
  const timestamp = now();
  const invoice = {
    id: newId('invoice'),
    tenantId: context.organizationId,
    organizationId: context.organizationId,
    enterpriseId: payload.enterpriseId,
    sessionId: payload.sessionId || null,
    customerUserId: context.actorUserId,
    createdBy: context.actorUserId,
    status: 'draft',
    statusLabel: statusLabel('draft'),
    title: cleanText(payload.title, 160),
    taxId: cleanTaxpayerId(payload.taxId),
    buyerName: cleanText(payload.buyerName || payload.title, 160),
    buyerTaxId: cleanTaxpayerId(payload.buyerTaxId || payload.taxId),
    sellerName: cleanText(payload.sellerName, 160),
    sellerTaxId: cleanTaxpayerId(payload.sellerTaxId),
    email: cleanEmail(payload.email),
    amount: 0,
    totalAmountCents: 0,
    totalTaxCents: 0,
    item: cleanText(payload.item, 160),
    items: normalizeItems(payload.items || [], { allowEmpty: true }),
    approvalId: null,
    idempotencyKey: payload.idempotencyKey.trim(),
    version: 1,
    createdAt: timestamp,
    updatedAt: timestamp
  };
  recalculateInvoice(invoice, payload);
  store.invoices.unshift(invoice);
  appendInvoiceAudit(store, context, invoice, 'invoice:draft_created');
  appendTicketEvent(store, context, invoice, 'invoice_draft_created');
  return { ok: true, duplicate: false, invoice };
}

export function updateInvoiceWorkflowDraft(store, context, payload) {
  const invoice = findScopedInvoice(store, context, payload.invoiceId);
  assertPermission(context, [
    PERMISSIONS.INVOICE_CREATE,
    PERMISSIONS.INVOICE_SUPPLEMENT
  ]);
  if (!['draft', 'supplement_required'].includes(invoice.status)) {
    throw codedError('INVOICE_NOT_EDITABLE');
  }
  assertVersion(invoice, payload.version);
  const before = invoiceSnapshot(invoice);
  applyInvoiceFields(invoice, payload);
  recalculateInvoice(invoice, payload);
  invoice.version += 1;
  invoice.updatedAt = now();
  appendInvoiceAudit(store, context, invoice, 'invoice:draft_updated', {
    before,
    after: invoiceSnapshot(invoice)
  });
  appendTicketEvent(store, context, invoice, 'invoice_draft_updated');
  return { ok: true, invoice };
}

export function requestCustomerConfirmation(store, context, payload) {
  const invoice = findScopedInvoice(store, context, payload.invoiceId);
  assertPermission(context, PERMISSIONS.INVOICE_CREATE);
  if (invoice.customerUserId !== context.actorUserId) throw codedError('INVOICE_CUSTOMER_REQUIRED');
  validateCompleteInvoice(invoice);
  transitionInvoice(invoice, 'awaiting_customer_confirmation', payload.version);
  appendInvoiceAudit(store, context, invoice, 'invoice:confirmation_requested');
  appendTicketEvent(store, context, invoice, 'invoice_confirmation_requested');
  return { ok: true, invoice };
}

export function submitConfirmedInvoice(store, context, payload) {
  const invoice = findScopedInvoice(store, context, payload.invoiceId);
  assertPermission(context, PERMISSIONS.INVOICE_CREATE);
  if (invoice.customerUserId !== context.actorUserId) throw codedError('INVOICE_CUSTOMER_REQUIRED');
  validateCompleteInvoice(invoice);
  transitionInvoice(invoice, 'submitted', payload.version);
  const approvalResult = createApprovalDraft(store, context, {
    enterpriseId: invoice.enterpriseId,
    businessType: 'invoice_issue',
    businessId: invoice.id,
    idempotencyKey: `invoice-approval:${invoice.id}:${invoice.version}`
  });
  const approval = approvalResult.approval;
  const submitted = transitionApproval(store, context, {
    approvalId: approval.id,
    toState: 'pending_review',
    version: approval.version,
    comment: '客户已确认并提交开票资料，等待人工审核'
  });
  if (!submitted.ok) throw codedError(submitted.error);
  invoice.approvalId = approval.id;
  invoice.submittedAt = now();
  appendInvoiceAudit(store, context, invoice, 'invoice:submitted');
  appendTicketEvent(store, context, invoice, 'invoice_submitted');
  return { ok: true, invoice, approval };
}

export function supplementInvoice(store, context, payload) {
  const invoice = findScopedInvoice(store, context, payload.invoiceId);
  assertPermission(context, PERMISSIONS.INVOICE_SUPPLEMENT);
  if (!['submitted', 'supplement_required'].includes(invoice.status)) {
    throw codedError('INVOICE_SUPPLEMENT_NOT_ALLOWED');
  }
  assertVersion(invoice, payload.version);
  if (invoice.status === 'supplement_required') {
    assertSupplementAttachmentsAccepted(store, invoice);
  }
  const before = invoiceSnapshot(invoice);
  applyInvoiceFields(invoice, payload);
  recalculateInvoice(invoice, payload);
  validateCompleteInvoice(invoice);
  invoice.status = 'under_review';
  invoice.statusLabel = statusLabel(invoice.status);
  invoice.failureReason = null;
  invoice.supplementSubmittedAt = now();
  invoice.version += 1;
  invoice.updatedAt = now();
  appendInvoiceAudit(store, context, invoice, 'invoice:supplemented', {
    before,
    after: invoiceSnapshot(invoice)
  });
  appendTicketEvent(store, context, invoice, 'invoice_supplemented');
  return { ok: true, invoice };
}

export function returnInvoiceForSupplement(store, context, payload) {
  const invoice = findScopedInvoice(store, context, payload.invoiceId);
  assertPermission(context, PERMISSIONS.INVOICE_REVIEW);
  if (!['submitted', 'under_review'].includes(invoice.status)) {
    throw codedError('INVOICE_RETURN_NOT_ALLOWED');
  }
  assertVersion(invoice, payload.version);
  invoice.status = 'supplement_required';
  invoice.statusLabel = statusLabel(invoice.status);
  invoice.failureReason = cleanText(payload.comment || '需要补充开票资料', 500);
  invoice.supplementCycle = Number(invoice.supplementCycle || 0) + 1;
  invoice.supplementRequestedAt = now();
  invoice.supplementAttachmentReviews = {};
  invoice.version += 1;
  invoice.updatedAt = invoice.supplementRequestedAt;
  appendInvoiceAudit(store, context, invoice, 'invoice:supplement_required');
  appendTicketEvent(store, context, invoice, 'invoice_supplement_required', {
    comment: invoice.failureReason
  });
  return { ok: true, invoice };
}

export function reviewInvoiceSupplementAttachment(store, context, payload) {
  const invoice = findScopedInvoice(store, context, payload.invoiceId);
  assertPermission(context, PERMISSIONS.INVOICE_REVIEW);
  if (invoice.status !== 'supplement_required') {
    throw codedError('INVOICE_SUPPLEMENT_REVIEW_NOT_ALLOWED');
  }
  assertVersion(invoice, payload.invoiceVersion);
  const decision = String(payload.decision || '');
  if (!['accept', 'reject'].includes(decision)) {
    throw codedError('INVOICE_SUPPLEMENT_REVIEW_DECISION_INVALID');
  }
  const attachment = listInvoiceSupplementAttachments(store, invoice)
    .find((item) => item.id === payload.attachmentId);
  if (!attachment) throw codedError('INVOICE_SUPPLEMENT_ATTACHMENT_NOT_FOUND');

  const reviews = normalizeSupplementAttachmentReviews(invoice.supplementAttachmentReviews);
  const previous = reviews[attachment.id];
  const currentReviewVersion = Number(previous?.version || attachment.reviewVersion || 1);
  if (!Number.isInteger(Number(payload.reviewVersion))
    || Number(payload.reviewVersion) !== currentReviewVersion) {
    throw codedError('INVOICE_SUPPLEMENT_REVIEW_VERSION_CONFLICT');
  }
  const reason = decision === 'reject'
    ? cleanText(payload.reason, 500)
    : '';
  if (decision === 'reject' && !reason) {
    throw codedError('INVOICE_SUPPLEMENT_REJECTION_REASON_REQUIRED');
  }

  const timestamp = now();
  const review = {
    attachmentId: attachment.id,
    status: decision === 'accept' ? 'accepted' : 'rejected',
    reason,
    reviewedBy: context.actorUserId,
    reviewedAt: timestamp,
    version: currentReviewVersion + 1
  };
  invoice.supplementAttachmentReviews = {
    ...reviews,
    [attachment.id]: review
  };
  invoice.version += 1;
  invoice.updatedAt = timestamp;
  appendInvoiceAudit(
    store,
    context,
    invoice,
    decision === 'accept'
      ? 'invoice:supplement_attachment_accepted'
      : 'invoice:supplement_attachment_rejected',
    {
      attachmentId: attachment.id,
      attachmentName: attachment.name,
      attachmentReviewVersion: review.version,
      reason: review.reason || undefined
    }
  );
  appendTicketEvent(
    store,
    context,
    invoice,
    decision === 'accept'
      ? 'invoice_supplement_attachment_accepted'
      : 'invoice_supplement_attachment_rejected',
    {
      attachmentId: attachment.id,
      attachmentName: attachment.name,
      attachmentReviewVersion: review.version,
      reason: review.reason || undefined
    }
  );
  return { ok: true, invoice, review };
}

export function reviewInvoice(store, context, payload) {
  const invoice = findScopedInvoice(store, context, payload.invoiceId);
  assertPermission(context, PERMISSIONS.INVOICE_REVIEW);
  if (!['submitted', 'under_review'].includes(invoice.status)) {
    throw codedError('INVOICE_REVIEW_NOT_ALLOWED');
  }
  const approval = store.approvals.find((item) => item.id === invoice.approvalId);
  if (!approval) throw codedError('APPROVAL_NOT_FOUND');
  const decision = payload.decision === 'reject' ? 'rejected' : 'approved';
  const reviewed = transitionApproval(store, context, {
    approvalId: approval.id,
    toState: decision,
    version: payload.approvalVersion ?? approval.version,
    comment: cleanText(payload.comment, 500)
  });
  if (!reviewed.ok) throw codedError(reviewed.error);
  invoice.status = decision === 'approved' ? 'approved' : 'rejected';
  invoice.statusLabel = statusLabel(invoice.status);
  invoice.version += 1;
  invoice.updatedAt = now();
  appendInvoiceAudit(store, context, invoice, `invoice:${invoice.status}`);
  appendTicketEvent(store, context, invoice, `invoice_${invoice.status}`);
  return { ok: true, invoice, approval: reviewed.approval };
}

export function executeInvoiceSimulation(store, context, payload) {
  ensureCollections(store);
  const invoice = findScopedInvoice(store, context, payload.invoiceId);
  assertPermission(context, PERMISSIONS.INVOICE_EXECUTE_SIMULATION);
  if (invoice.status !== 'approved') throw codedError('INVOICE_NOT_APPROVED');
  const approval = store.approvals.find((item) => item.id === invoice.approvalId);
  if (!approval || approval.currentState !== 'approved') throw codedError('APPROVAL_NOT_APPROVED');
  const duplicateSuccess = store.approvalExecutionAttempts.some((attempt) => {
    return attempt.approvalId === approval.id && attempt.status === 'succeeded';
  });
  if (duplicateSuccess) throw codedError('DUPLICATE_EXECUTION_BLOCKED');
  const attemptNumber = store.approvalExecutionAttempts
    .filter((attempt) => attempt.approvalId === approval.id).length + 1;
  const executionKey = cleanText(
    payload.executionIdempotencyKey || `${approval.id}:attempt:${attemptNumber}`,
    160
  );
  if (store.approvalExecutionAttempts.some((attempt) => {
    return attempt.organizationId === context.organizationId
      && attempt.enterpriseId === invoice.enterpriseId
      && attempt.idempotencyKey === executionKey;
  })) {
    throw codedError('DUPLICATE_EXECUTION_BLOCKED');
  }
  const attempt = {
    id: newId('execution_attempt'),
    approvalId: approval.id,
    organizationId: context.organizationId,
    enterpriseId: invoice.enterpriseId,
    attemptNumber,
    status: 'started',
    startedAt: now(),
    finishedAt: null,
    inputSummary: {
      invoiceId: invoice.id,
      amountCents: invoice.totalAmountCents,
      itemCount: invoice.items.length
    },
    outputSummary: null,
    errorCode: null,
    errorMessage: '',
    externalApiCalled: false,
    executorVersion: 'local-invoice-simulator-v1',
    idempotencyKey: executionKey,
    actorUserId: context.actorUserId,
    version: 1
  };
  store.approvalExecutionAttempts.push(attempt);

  if (payload.simulateInterruption === true) {
    attempt.status = 'interrupted';
    attempt.finishedAt = now();
    attempt.errorCode = 'SIMULATED_EXECUTION_INTERRUPTION';
    attempt.errorMessage = '本地模拟执行在状态提交前中断';
    appendInvoiceAudit(store, context, invoice, 'invoice:execution_interrupted', {
      attemptId: attempt.id
    }, 'failed');
    return { ok: false, error: attempt.errorCode, invoice, approval, attempt };
  }

  const executing = transitionApproval(store, context, {
    approvalId: approval.id,
    toState: 'executing',
    version: approval.version,
    comment: '进入本地开票模拟执行'
  });
  if (!executing.ok) throw codedError(executing.error);
  invoice.status = 'executing';
  invoice.statusLabel = statusLabel(invoice.status);
  invoice.version += 1;
  invoice.updatedAt = now();

  const failed = payload.simulateFailure === true;
  const finalApproval = transitionApproval(store, context, {
    approvalId: approval.id,
    toState: failed ? 'failed' : 'succeeded',
    version: approval.version,
    internalExecution: true,
    executionResult: failed ? null : {
      mode: 'simulation',
      externalApiCalled: false,
      invoiceId: invoice.id,
      message: '模拟开票流程完成，未生成具有法律效力的正式发票'
    },
    failureReason: failed ? 'SIMULATED_INVOICE_EXECUTION_FAILURE' : null,
    comment: failed ? '本地开票模拟失败' : '本地开票模拟成功'
  });
  if (!finalApproval.ok) throw codedError(finalApproval.error);
  attempt.status = failed ? 'failed' : 'succeeded';
  attempt.finishedAt = now();
  attempt.outputSummary = failed ? null : {
    mode: 'simulation',
    externalApiCalled: false,
    legalEffect: false,
    message: '模拟开票结果，仅供内部流程测试'
  };
  attempt.errorCode = failed ? 'SIMULATED_INVOICE_EXECUTION_FAILURE' : null;
  attempt.errorMessage = failed ? '本地模拟执行失败，未调用外部接口' : '';
  attempt.version += 1;
  invoice.status = failed ? 'failed' : 'completed';
  invoice.statusLabel = statusLabel(invoice.status);
  invoice.completedAt = failed ? null : now();
  invoice.resultSummary = failed
    ? null
    : '模拟开票已完成，未生成正式发票，externalApiCalled=false';
  invoice.failureReason = failed ? attempt.errorCode : null;
  invoice.version += 1;
  invoice.updatedAt = now();
  const resultLayer = failed ? null : buildExecutionResultLayer({
    capabilityId: 'invoice_processing',
    tenantId: context.organizationId,
    enterpriseId: invoice.enterpriseId,
    taskId: invoice.id,
    version: invoice.version,
    executionMode: RESULT_EXECUTION_MODES.SANDBOX_VALIDATION,
    evidenceRefs: [{
      resourceType: 'execution_attempt',
      resourceId: attempt.id,
      version: attempt.version
    }],
    completedBy: context.actorUserId,
    completedAt: invoice.completedAt
  });
  invoice.resultLayer = resultLayer;
  invoice.resultLayers = resultLayer ? [resultLayer] : [];
  appendInvoiceAudit(
    store,
    context,
    invoice,
    failed ? 'invoice:execution_failed' : 'invoice:execution_succeeded',
    { attemptId: attempt.id, externalApiCalled: false },
    failed ? 'failed' : 'success'
  );
  appendTicketEvent(
    store,
    context,
    invoice,
    failed ? 'invoice_execution_failed' : 'invoice_execution_succeeded',
    { attemptId: attempt.id, externalApiCalled: false }
  );
  return {
    ok: !failed,
    error: failed ? attempt.errorCode : null,
    invoice,
    approval,
    attempt,
    resultLayer
  };
}

export async function executeInvoiceSandbox(store, context, payload) {
  ensureCollections(store);
  store.businessExecutionAttempts = Array.isArray(store.businessExecutionAttempts)
    ? store.businessExecutionAttempts
    : [];
  const invoice = findScopedInvoice(store, context, payload.invoiceId);
  assertPermission(context, PERMISSIONS.INVOICE_EXECUTE_SIMULATION);
  if (invoice.status !== 'approved') throw codedError('INVOICE_NOT_APPROVED');
  const approval = store.approvals.find((item) => item.id === invoice.approvalId);
  if (!approval || approval.currentState !== 'approved') throw codedError('APPROVAL_NOT_APPROVED');
  const previous = store.businessExecutionAttempts.filter((item) => {
    return item.businessType === 'invoice' && item.businessId === invoice.id;
  });
  if (previous.some((item) => item.status === 'succeeded')) {
    throw codedError('DUPLICATE_EXECUTION_BLOCKED');
  }
  const executionKey = requiredText(payload.executionIdempotencyKey, 'IDEMPOTENCY_KEY', 160);
  if (store.businessExecutionAttempts.some((item) => item.idempotencyKey === executionKey
    && item.organizationId === context.organizationId
    && item.enterpriseId === invoice.enterpriseId)) {
    throw codedError('DUPLICATE_EXECUTION_BLOCKED');
  }
  const attempt = createExecutionAttempt(store, context, {
    enterpriseId: invoice.enterpriseId,
    approvalId: approval.id,
    businessType: 'invoice',
    businessId: invoice.id,
    attemptNumber: previous.length + 1,
    operation: 'invoice.issue',
    inputSummary: {
      amountCents: invoice.totalAmountCents,
      taxCents: invoice.totalTaxCents,
      itemCount: invoice.items.length
    },
    idempotencyKey: executionKey
  });
  transitionExecution(store, context, attempt, 'approved', {
    reason: 'independent approval verified'
  });
  const executing = transitionApproval(store, context, {
    approvalId: approval.id,
    toState: 'executing',
    version: approval.version,
    comment: '进入已批准的发票沙箱执行'
  });
  if (!executing.ok) throw codedError(executing.error);
  invoice.status = 'executing';
  invoice.statusLabel = statusLabel(invoice.status);
  invoice.version += 1;
  invoice.updatedAt = now();
  transitionExecution(store, context, attempt, 'calling', {
    reason: 'provider invocation started'
  });
  const result = await invokeSandboxOperation({
    domain: 'invoice',
    operation: 'issue_invoice',
    payload: {
      invoiceId: invoice.id,
      buyerName: invoice.buyerName,
      sellerName: invoice.sellerName,
      amountCents: invoice.totalAmountCents,
      taxCents: invoice.totalTaxCents,
      items: invoice.items.map((item) => ({
        itemName: item.itemName,
        amountCents: item.amountCents,
        taxRateBasisPoints: item.taxRateBasisPoints
      }))
    },
    idempotencyKey: executionKey,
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
      mode: 'sandbox',
      externalApiCalled: result.externalApiCalled,
      sandboxReference: result.responseSummary?.sandboxReference || null
    } : null,
    failureReason: result.errorCode || null,
    comment: result.ok ? '发票沙箱执行成功' : uncertain ? '沙箱结果未知，需人工核查' : '发票沙箱执行失败'
  });
  if (!finalApproval.ok) throw codedError(finalApproval.error);
  invoice.status = result.ok ? 'completed' : 'failed';
  invoice.statusLabel = statusLabel(invoice.status);
  invoice.resultSummary = result.ok
    ? `${result.mode === 'vendor_sandbox' ? '供应商沙箱' : '本地虚构沙箱'}执行完成，未生成正式发票，externalApiCalled=${result.externalApiCalled}`
    : null;
  invoice.failureReason = uncertain ? 'RECONCILIATION_REQUIRED' : result.errorCode || null;
  invoice.completedAt = result.ok ? now() : null;
  invoice.version += 1;
  invoice.updatedAt = now();
  const resultLayer = result.ok ? buildExecutionResultLayer({
    capabilityId: 'invoice_processing',
    tenantId: context.organizationId,
    enterpriseId: invoice.enterpriseId,
    taskId: invoice.id,
    version: invoice.version,
    executionMode: RESULT_EXECUTION_MODES.SANDBOX_VALIDATION,
    evidenceRefs: [{
      resourceType: 'execution_attempt',
      resourceId: attempt.id,
      version: attempt.version
    }],
    completedBy: context.actorUserId,
    completedAt: invoice.completedAt
  }) : null;
  invoice.resultLayer = resultLayer;
  invoice.resultLayers = resultLayer ? [resultLayer] : [];
  appendInvoiceAudit(store, context, invoice, result.ok
    ? 'invoice:sandbox_execution_succeeded'
    : 'invoice:sandbox_execution_failed', {
    attemptId: attempt.id,
    externalApiCalled: attempt.externalApiCalled,
    provider: attempt.provider
  }, result.ok ? 'success' : 'failed');
  return {
    ok: result.ok,
    error: result.errorCode || null,
    invoice,
    approval,
    attempt,
    resultLayer
  };
}

export function prepareInvoiceExecutionRetry(store, context, payload) {
  const invoice = findScopedInvoice(store, context, payload.invoiceId);
  assertPermission(context, PERMISSIONS.INVOICE_EXECUTE_SIMULATION);
  if (invoice.status !== 'failed') throw codedError('INVOICE_RETRY_NOT_ALLOWED');
  const priorApproval = store.approvals.find((item) => item.id === invoice.approvalId);
  const retryNumber = store.approvals.filter((item) => {
    return item.businessId === invoice.id && item.businessType === 'invoice_issue';
  }).length + 1;
  const created = createApprovalDraft(store, context, {
    enterpriseId: invoice.enterpriseId,
    businessType: 'invoice_issue',
    businessId: invoice.id,
    idempotencyKey: `invoice-retry:${invoice.id}:${retryNumber}`
  });
  const submitted = transitionApproval(store, context, {
    approvalId: created.approval.id,
    toState: 'pending_review',
    version: created.approval.version,
    comment: `基于失败审批 ${priorApproval?.id || 'unknown'} 创建新的重试审批`
  });
  if (!submitted.ok) throw codedError(submitted.error);
  invoice.approvalId = created.approval.id;
  invoice.status = 'under_review';
  invoice.statusLabel = statusLabel(invoice.status);
  invoice.failureReason = null;
  invoice.version += 1;
  invoice.updatedAt = now();
  appendInvoiceAudit(store, context, invoice, 'invoice:retry_approval_created', {
    priorApprovalId: priorApproval?.id || null,
    approvalId: created.approval.id
  });
  return { ok: true, invoice, approval: created.approval };
}

export function listInvoicesForContext(store, context) {
  if (!context) return [];
  return (store.invoices || []).filter((invoice) => {
    return invoice.organizationId === context.organizationId
      && context.allowedEnterpriseIds.includes(invoice.enterpriseId)
      && (context.roles.includes('enterprise_user')
        ? invoice.customerUserId === context.actorUserId
        : true);
  });
}

function findScopedInvoice(store, context, invoiceId) {
  const invoice = (store.invoices || []).find((item) => item.id === invoiceId);
  if (!invoice
    || !context
    || invoice.organizationId !== context.organizationId
    || !canAccessEnterprise(store, context, invoice.enterpriseId)) {
    appendAuthorizationAudit(store, {
      context,
      action: 'authorization:denied',
      resourceType: 'invoice',
      resourceId: invoiceId,
      details: { reason: 'INVOICE_NOT_FOUND' }
    });
    throw codedError('INVOICE_NOT_FOUND');
  }
  if (context.roles.includes('enterprise_user') && invoice.customerUserId !== context.actorUserId) {
    throw codedError('INVOICE_NOT_FOUND');
  }
  return invoice;
}

function applyInvoiceFields(invoice, payload) {
  if (payload.title !== undefined) invoice.title = cleanText(payload.title, 160);
  if (payload.taxId !== undefined) invoice.taxId = cleanTaxpayerId(payload.taxId);
  if (payload.buyerName !== undefined) invoice.buyerName = cleanText(payload.buyerName, 160);
  if (payload.buyerTaxId !== undefined) invoice.buyerTaxId = cleanTaxpayerId(payload.buyerTaxId);
  if (payload.sellerName !== undefined) invoice.sellerName = cleanText(payload.sellerName, 160);
  if (payload.sellerTaxId !== undefined) invoice.sellerTaxId = cleanTaxpayerId(payload.sellerTaxId);
  if (payload.email !== undefined) invoice.email = cleanEmail(payload.email);
  if (payload.item !== undefined) invoice.item = cleanText(payload.item, 160);
  if (payload.items !== undefined) invoice.items = normalizeItems(payload.items);
}

function recalculateInvoice(invoice, payload = {}) {
  if (!invoice.items.length && (payload.amount !== undefined || invoice.amount)) {
    const amountCents = moneyToCents(payload.amount ?? invoice.amount);
    const rate = rateToBasisPoints(payload.taxRate ?? 0);
    invoice.items = [{
      id: `${invoice.id}_item`,
      itemName: invoice.item || '待补充项目',
      item: invoice.item || '待补充项目',
      specification: '',
      unit: '',
      quantityMilli: 1000,
      unitPriceCents: amountCents,
      amountCents,
      taxRateBasisPoints: rate,
      taxAmountCents: calculateTax(amountCents, rate)
    }];
  }
  invoice.totalAmountCents = invoice.items.reduce((sum, item) => sum + item.amountCents, 0);
  invoice.totalTaxCents = invoice.items.reduce((sum, item) => sum + item.taxAmountCents, 0);
  invoice.amount = invoice.totalAmountCents / 100;
  invoice.item = invoice.items[0]?.itemName || invoice.item || '';
}

function normalizeItems(items, { allowEmpty = false } = {}) {
  if (!Array.isArray(items)) throw codedError('INVALID_INVOICE_ITEMS');
  if (!items.length) {
    if (allowEmpty) return [];
    throw codedError('INVOICE_ITEMS_REQUIRED');
  }
  if (items.length > 100) throw codedError('INVOICE_ITEMS_LIMIT_EXCEEDED');
  return items.map((item, index) => {
    const quantityMilli = positiveInteger(item.quantityMilli ?? 1000, 'QUANTITY_MILLI');
    const unitPriceCents = nonNegativeInteger(
      item.unitPriceCents ?? moneyToCents(item.unitPrice ?? item.amount),
      'UNIT_PRICE_CENTS'
    );
    const amountCents = nonNegativeInteger(
      item.amountCents ?? roundDivide(unitPriceCents * quantityMilli, 1000),
      'AMOUNT_CENTS'
    );
    const taxRateBasisPoints = rateToBasisPoints(
      item.taxRateBasisPoints !== undefined
        ? Number(item.taxRateBasisPoints) / 100
        : item.taxRate ?? 0
    );
    return {
      id: cleanText(item.id, 160) || `invoice_item_${index + 1}_${crypto.randomUUID()}`,
      itemName: requiredText(item.itemName || item.item, 'ITEM_NAME', 160),
      item: requiredText(item.itemName || item.item, 'ITEM_NAME', 160),
      specification: cleanText(item.specification, 120),
      unit: cleanText(item.unit, 40),
      quantityMilli,
      unitPriceCents,
      amountCents,
      taxRateBasisPoints,
      taxAmountCents: calculateTax(amountCents, taxRateBasisPoints)
    };
  });
}

function validateCompleteInvoice(invoice) {
  const required = [
    ['buyerName', invoice.buyerName || invoice.title],
    ['buyerTaxId', invoice.buyerTaxId || invoice.taxId],
    ['sellerName', invoice.sellerName],
    ['sellerTaxId', invoice.sellerTaxId],
    ['email', invoice.email]
  ];
  const missing = required.filter(([, value]) => !String(value || '').trim()).map(([field]) => field);
  if (missing.length || !invoice.items.length || invoice.totalAmountCents <= 0) {
    const error = codedError('INVOICE_VALIDATION_FAILED');
    error.details = { missing };
    throw error;
  }
}

function transitionInvoice(invoice, toState, expectedVersion) {
  assertVersion(invoice, expectedVersion);
  const allowed = INVOICE_BUSINESS_TRANSITIONS[invoice.status] || [];
  if (!allowed.includes(toState)) throw codedError('ILLEGAL_INVOICE_TRANSITION');
  invoice.status = toState;
  invoice.statusLabel = statusLabel(toState);
  invoice.version += 1;
  invoice.updatedAt = now();
}

function assertVersion(invoice, version) {
  if (!Number.isInteger(Number(version)) || Number(version) !== invoice.version) {
    throw codedError('INVOICE_VERSION_CONFLICT');
  }
}

function assertSupplementAttachmentsAccepted(store, invoice) {
  const attachments = listInvoiceSupplementAttachments(store, invoice);
  if (!attachments.length) throw codedError('INVOICE_SUPPLEMENT_ATTACHMENTS_REQUIRED');
  const reviews = normalizeSupplementAttachmentReviews(invoice.supplementAttachmentReviews);
  if (!attachments.every((attachment) => reviews[attachment.id]?.status === 'accepted')) {
    throw codedError('INVOICE_SUPPLEMENT_ATTACHMENTS_UNREVIEWED');
  }
}

function normalizeSupplementAttachmentReviews(value) {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value
    : {};
}

function assertScope(store, context, enterpriseId) {
  if (!canAccessEnterprise(store, context, enterpriseId)) throw codedError('INVOICE_NOT_FOUND');
}

function assertPermission(context, permissions) {
  const required = Array.isArray(permissions) ? permissions : [permissions];
  if (!required.some((permission) => hasPermission(context, permission))) {
    throw codedError('PERMISSION_DENIED');
  }
}

function appendInvoiceAudit(store, context, invoice, action, details = {}, result = 'success') {
  appendAuthorizationAudit(store, {
    context,
    enterpriseId: invoice.enterpriseId,
    action,
    resourceType: 'invoice',
    resourceId: invoice.id,
    result,
    details: {
      status: invoice.status,
      version: invoice.version,
      ...details
    }
  });
}

function appendTicketEvent(store, context, invoice, eventType, details = {}) {
  const ticket = (store.tickets || []).find((item) => {
    return item.invoiceId === invoice.id
      || (item.sessionId === invoice.sessionId && item.type === 'invoice');
  });
  if (!ticket) return;
  store.ticketEvents.unshift({
    id: newId('ticket_event'),
    organizationId: invoice.organizationId,
    enterpriseId: invoice.enterpriseId,
    ticketId: ticket.id,
    actorUserId: context.actorUserId,
    eventType,
    details,
    createdAt: now()
  });
}

function invoiceSnapshot(invoice) {
  return {
    status: invoice.status,
    title: invoice.title,
    taxId: maskTaxpayerId(invoice.taxId),
    buyerName: invoice.buyerName,
    buyerTaxId: maskTaxpayerId(invoice.buyerTaxId),
    sellerName: invoice.sellerName,
    sellerTaxId: maskTaxpayerId(invoice.sellerTaxId),
    totalAmountCents: invoice.totalAmountCents,
    totalTaxCents: invoice.totalTaxCents,
    version: invoice.version
  };
}

function cleanTaxpayerId(value) {
  const text = cleanText(value, 20).toUpperCase();
  if (text && !/^[0-9A-Z]{15,20}$/.test(text)) throw codedError('INVALID_TAXPAYER_IDENTIFIER');
  return text;
}

function cleanEmail(value) {
  const text = cleanText(value, 200);
  if (text && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text)) throw codedError('INVALID_EMAIL');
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

function moneyToCents(value) {
  const text = String(value ?? '').trim();
  if (!/^\d+(?:\.\d{1,2})?$/.test(text)) throw codedError('INVALID_MONEY');
  const [whole, fraction = ''] = text.split('.');
  const cents = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  if (!Number.isSafeInteger(cents) || cents < 0 || cents > 100000000000) {
    throw codedError('MONEY_OUT_OF_RANGE');
  }
  return cents;
}

function rateToBasisPoints(value) {
  const numeric = Number(value || 0);
  if (!Number.isFinite(numeric) || numeric < 0 || numeric > 100) {
    throw codedError('INVALID_TAX_RATE');
  }
  return Math.round(numeric * 100);
}

function calculateTax(amountCents, rateBasisPoints) {
  return roundDivide(amountCents * rateBasisPoints, 10000);
}

function roundDivide(value, divisor) {
  return Math.floor((value + Math.floor(divisor / 2)) / divisor);
}

function positiveInteger(value, field) {
  const number = Number(value);
  if (!Number.isInteger(number) || number <= 0) throw codedError(`INVALID_${field}`);
  return number;
}

function nonNegativeInteger(value, field) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 0) throw codedError(`INVALID_${field}`);
  return number;
}

function maskTaxpayerId(value) {
  const text = String(value || '');
  return text.length > 8 ? `${text.slice(0, 4)}****${text.slice(-4)}` : '[redacted]';
}

function statusLabel(status) {
  return {
    draft: '草稿',
    awaiting_customer_confirmation: '待客户确认',
    submitted: '已提交',
    supplement_required: '待补充',
    under_review: '审核中',
    approved: '已批准',
    executing: '模拟执行中',
    completed: '模拟完成',
    failed: '模拟失败',
    rejected: '已拒绝',
    cancelled: '已取消'
  }[status] || status;
}

function ensureCollections(store) {
  store.invoices = Array.isArray(store.invoices) ? store.invoices : [];
  store.approvals = Array.isArray(store.approvals) ? store.approvals : [];
  store.approvalEvents = Array.isArray(store.approvalEvents) ? store.approvalEvents : [];
  store.approvalExecutionAttempts = Array.isArray(store.approvalExecutionAttempts)
    ? store.approvalExecutionAttempts
    : [];
  store.ticketEvents = Array.isArray(store.ticketEvents) ? store.ticketEvents : [];
  store.auditLogs = Array.isArray(store.auditLogs) ? store.auditLogs : [];
}

function codedError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}
