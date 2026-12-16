import crypto from 'node:crypto';
import { appendAuthorizationAudit, canAccessEnterprise } from '../security/access-context.js';
import { MANUAL_EXECUTION_TASK_STATUSES } from '../db/statuses.js';
import { assertExecutionEvidenceReceipt, normalizeReceiptBusinessType } from './evidence-rules.js';
import {
  RESULT_EXECUTION_MODES,
  buildExecutionResultLayer
} from '../../../../packages/api-contract/src/result-layering.js';
import {
  applyTaskStateV2Transition,
  assertTaskStateV2Ready,
  humanOwner,
  isTaskStateV2
} from '../task-state-v2/runtime.js';
import { transitionT80TaxTaskWorkflow } from '../t80/standard-configuration.js';
import { isAttachmentSecurityScanRequired } from '../providers/attachment-security-scanner.js';

const now = () => new Date().toISOString();
const HIGH_RISK_MANUAL_BUSINESS_TYPES = new Set(['invoice', 'tax_filing', 'bookkeeping', 'invoice_verification']);
const T80_RECEIPT_BUSINESS_TYPE_BY_WORKFLOW = Object.freeze({
  customer_acceptance_handover: 'customer_handover',
  invoice_application_review: 'invoice',
  bookkeeping_review_posting: 'bookkeeping',
  filing_authorization_receipt: 'tax_filing',
  employee_departure_transfer: 'responsibility_transfer',
  customer_pause_termination_archive: 'service_archive'
});

export function startManualExecution(store, context, payload = {}) {
  const task = findScopedTask(store, context, payload.taskId);
  if (!task) throw codedError('MANUAL_EXECUTION_TASK_NOT_FOUND');
  if (task.t80Execution) {
    throw codedError('T80_STANDARD_WORKFLOW_TRANSITION_REQUIRED');
  }
  assertTaskStateV2Ready(task);
  assertVersion(task, payload.version);
  const idempotency = assertIdempotency(store, context, task.enterpriseId, {
    idempotencyKey: payload.idempotencyKey,
    businessType: 'manual_execution_start',
    businessId: task.id
  });
  if (idempotency.replayed) return { ...idempotency.result, duplicate: true };
  if (task.status !== MANUAL_EXECUTION_TASK_STATUSES.APPROVED_PENDING) {
    appendManualAudit(store, context, task, 'manual_execution:start_denied', {
      currentStatus: task.status,
      reason: 'APPROVAL_REQUIRED'
    }, 'denied');
    throw codedError('MANUAL_EXECUTION_APPROVAL_REQUIRED');
  }
  if (isTaskStateV2(task)) {
    const actor = humanOwner(context);
    applyTaskStateV2Transition(store, task, context, {
      eventType: 'updated',
      reason: payload.reason || '开始人工办理',
      patch: {
        mainStatus: 'processing',
        businessStage: 'external_result',
        waitingReason: 'waiting_receipt',
        executionMode: 'manual_external',
        owner: task.stateV2.owner || actor,
        execution: {
          executedBy: actor,
          receiptReviewedBy: null,
          providerId: '',
          providerValidated: false,
          accountingServiceWriteId: ''
        }
      }
    });
  }

  const before = taskSnapshot(task);
  task.status = MANUAL_EXECUTION_TASK_STATUSES.MANUAL_EXECUTING;
  task.statusLabel = '人工办理中，等待回执上传';
  task.reviewedBy = context.actorUserId;
  task.reviewedAt = now();
  task.updatedAt = task.reviewedAt;
  task.version = Number(task.version || 1) + 1;
  appendTaskEvent(store, task, context, 'manual_execution_started', before);
  appendManualAudit(store, context, task, 'manual_execution:started', {
    externalApiCalled: false,
    operation: payload.operation || 'manual_external_execution'
  }, 'success', before);

  const result = {
    ok: true,
    status: task.status,
    task: toTaskOsContract(task, store),
    rawTask: task,
    message: '已进入人工办理中，完成外部系统操作后需上传回执并复核'
  };
  recordIdempotency(store, context, task.enterpriseId, {
    idempotencyKey: payload.idempotencyKey,
    businessType: 'manual_execution_start',
    businessId: task.id,
    result: withoutRawTask(result)
  });
  return result;
}

export function uploadManualExecutionReceipt(store, context, payload = {}, options = {}) {
  const task = findScopedTask(store, context, payload.taskId);
  if (!task) throw codedError('MANUAL_EXECUTION_TASK_NOT_FOUND');
  assertTaskStateV2Ready(task);
  if (task.t80Execution) {
    return uploadT80ManualExecutionReceipt(
      store,
      context,
      task,
      payload,
      trustedOperationTimestamp(options),
      options.requireCleanAttachmentSecurityScan === true
        || isAttachmentSecurityScanRequired({ env: process.env })
    );
  }
  assertVersion(task, payload.version);
  const idempotency = assertIdempotency(store, context, task.enterpriseId, {
    idempotencyKey: payload.idempotencyKey,
    businessType: 'manual_execution_receipt',
    businessId: task.id
  });
  if (idempotency.replayed) return { ...idempotency.result, duplicate: true };
  if (![MANUAL_EXECUTION_TASK_STATUSES.MANUAL_EXECUTING, MANUAL_EXECUTION_TASK_STATUSES.RECEIPT_REJECTED].includes(task.status)) {
    appendManualAudit(store, context, task, 'manual_execution:receipt_denied', {
      currentStatus: task.status,
      reason: 'MANUAL_EXECUTION_REQUIRED'
    }, 'denied');
    throw codedError('MANUAL_EXECUTION_STATE_INVALID');
  }

  const evidence = buildEvidenceRecord(task, context, payload);
  assertExecutionEvidenceReceipt(evidence, { requireComplete: true });
  if (isTaskStateV2(task)) {
    const receiptEvidence = {
      resourceType: 'manual_receipt',
      resourceId: evidence.id,
      version: evidence.version
    };
    const actor = humanOwner(context);
    applyTaskStateV2Transition(store, task, context, {
      eventType: 'updated',
      reason: payload.reason || '上传人工办理回执',
      evidenceRefs: [receiptEvidence],
      patch: {
        mainStatus: 'reviewing',
        businessStage: 'receipt_review',
        waitingReason: 'waiting_review',
        reviewStatus: 'pending',
        review: {
          submittedBy: actor,
          reviewedBy: null,
          reviewedAt: null,
          comment: ''
        },
        evidence: mergeTaskStateEvidence(task.stateV2.evidence, [receiptEvidence])
      }
    });
  }
  store.executionEvidenceRecords = Array.isArray(store.executionEvidenceRecords)
    ? store.executionEvidenceRecords
    : [];
  if (store.executionEvidenceRecords.some((item) => {
    return item.organizationId === context.organizationId
      && item.enterpriseId === task.enterpriseId
      && item.idempotencyKey === payload.idempotencyKey;
  })) {
    throw codedError('MANUAL_EXECUTION_IDEMPOTENCY_CONFLICT');
  }
  store.executionEvidenceRecords.unshift(evidence);
  const resultLayer = manualExecutionResultLayer(context, evidence);
  evidence.resultLayer = resultLayer;
  evidence.resultLayers = [resultLayer];

  const before = taskSnapshot(task);
  task.status = MANUAL_EXECUTION_TASK_STATUSES.RECEIPT_UPLOADED;
  task.statusLabel = '回执待复核';
  task.updatedAt = evidence.createdAt;
  task.version = Number(task.version || 1) + 1;
  task.resultLayer = resultLayer;
  task.resultLayers = [resultLayer];
  appendTaskEvent(store, task, context, 'manual_execution_receipt_uploaded', before);
  appendManualAudit(store, context, task, 'manual_execution:receipt_uploaded', {
    evidenceId: evidence.id,
    externalSystem: evidence.externalSystem,
    externalTaskId: evidence.externalTaskId,
    businessResult: evidence.businessResult
  }, 'success', before);

  const result = {
    ok: true,
    status: task.status,
    task: toTaskOsContract(task, store),
    rawTask: task,
    evidence,
    resultLayer
  };
  recordIdempotency(store, context, task.enterpriseId, {
    idempotencyKey: payload.idempotencyKey,
    businessType: 'manual_execution_receipt',
    businessId: task.id,
    result: withoutRawTask(result)
  });
  return result;
}

export function reviewManualExecutionReceipt(store, context, payload = {}, options = {}) {
  const task = findScopedTask(store, context, payload.taskId);
  if (!task) throw codedError('MANUAL_EXECUTION_TASK_NOT_FOUND');
  assertTaskStateV2Ready(task);
  if (task.t80Execution) {
    return reviewT80ManualExecutionReceipt(
      store,
      context,
      task,
      payload,
      trustedOperationTimestamp(options),
      options.requireCleanAttachmentSecurityScan === true
        || isAttachmentSecurityScanRequired({ env: process.env })
    );
  }
  assertVersion(task, payload.version);
  const idempotency = assertIdempotency(store, context, task.enterpriseId, {
    idempotencyKey: payload.idempotencyKey,
    businessType: 'manual_execution_review',
    businessId: task.id
  });
  if (idempotency.replayed) return { ...idempotency.result, duplicate: true };
  const decision = String(payload.decision || '').trim();
  if (!['approve', 'reject'].includes(decision)) throw codedError('MANUAL_EXECUTION_REVIEW_DECISION_INVALID');
  if (![MANUAL_EXECUTION_TASK_STATUSES.RECEIPT_UPLOADED, MANUAL_EXECUTION_TASK_STATUSES.RECEIPT_REVIEWING].includes(task.status)) {
    appendManualAudit(store, context, task, 'manual_execution:review_denied', {
      currentStatus: task.status,
      reason: 'RECEIPT_REQUIRED'
    }, 'denied');
    throw codedError('MANUAL_EXECUTION_RECEIPT_REQUIRED');
  }
  const evidence = findEvidenceForReview(store, context, task, payload.evidenceId);
  if (!evidence) throw codedError('MANUAL_EXECUTION_EVIDENCE_NOT_FOUND');
  if (!['uploaded', 'reviewing'].includes(evidence.reviewStatus)) {
    throw codedError('MANUAL_EXECUTION_ALREADY_REVIEWED');
  }
  if (isTaskStateV2(task)) {
    const actor = humanOwner(context);
    const reviewEvidence = {
      resourceType: 'review_record',
      resourceId: evidence.id,
      version: Number(evidence.version || 1) + 1
    };
    const stateEvidence = mergeTaskStateEvidence(task.stateV2.evidence, [reviewEvidence]);
    applyTaskStateV2Transition(store, task, context, {
      eventType: decision === 'approve' ? 'reviewed' : 'review_returned',
      reason: payload.comment || (decision === 'approve' ? '回执复核通过' : '回执复核退回'),
      evidenceRefs: [reviewEvidence],
      patch: decision === 'approve'
        ? {
            mainStatus: 'completed',
            waitingReason: null,
            reviewStatus: 'approved',
            review: {
              submittedBy: task.stateV2.review?.submittedBy || task.stateV2.execution?.executedBy,
              reviewedBy: actor,
              reviewedAt: payload.now || new Date().toISOString(),
              comment: payload.comment || ''
            },
            execution: {
              ...task.stateV2.execution,
              receiptReviewedBy: actor
            },
            evidence: stateEvidence
          }
        : {
            mainStatus: 'processing',
            businessStage: 'receipt_upload',
            waitingReason: 'waiting_receipt',
            reviewStatus: 'returned',
            review: {
              submittedBy: task.stateV2.review?.submittedBy || task.stateV2.execution?.executedBy,
              reviewedBy: actor,
              reviewedAt: payload.now || new Date().toISOString(),
              comment: payload.failureReason || payload.comment || '回执复核未通过'
            },
            evidence: stateEvidence
          }
    });
  }

  const before = taskSnapshot(task);
  const timestamp = now();
  evidence.reviewerUserId = context.actorUserId;
  evidence.reviewedAt = timestamp;
  evidence.reviewStatus = decision === 'approve' ? 'approved' : 'rejected';
  evidence.failureReason = decision === 'reject'
    ? cleanText(payload.failureReason || payload.comment || '回执复核未通过', 500)
    : cleanText(payload.comment || '', 500);
  evidence.version = Number(evidence.version || 1) + 1;
  evidence.updatedAt = timestamp;
  const resultLayer = manualExecutionResultLayer(context, evidence);
  evidence.resultLayer = resultLayer;
  evidence.resultLayers = [resultLayer];

  task.status = decision === 'approve'
    ? MANUAL_EXECUTION_TASK_STATUSES.COMPLETED_WITH_EVIDENCE
    : MANUAL_EXECUTION_TASK_STATUSES.RECEIPT_REJECTED;
  task.statusLabel = decision === 'approve' ? '已完成，回执已复核' : '回执已驳回，需重新上传';
  task.reviewedBy = context.actorUserId;
  task.reviewedAt = timestamp;
  task.updatedAt = timestamp;
  task.version = Number(task.version || 1) + 1;
  task.resultLayer = resultLayer;
  task.resultLayers = [resultLayer];
  appendTaskEvent(store, task, context, decision === 'approve'
    ? 'manual_execution_receipt_approved'
    : 'manual_execution_receipt_rejected', before);
  appendManualAudit(store, context, task, decision === 'approve'
    ? 'manual_execution:review_approved'
    : 'manual_execution:review_rejected', {
    evidenceId: evidence.id,
    comment: payload.comment || '',
    failureReason: evidence.failureReason
  }, 'success', before);

  const result = {
    ok: true,
    status: task.status,
    task: toTaskOsContract(task, store),
    rawTask: task,
    evidence,
    resultLayer
  };
  recordIdempotency(store, context, task.enterpriseId, {
    idempotencyKey: payload.idempotencyKey,
    businessType: 'manual_execution_review',
    businessId: task.id,
    result: withoutRawTask(result)
  });
  return result;
}

function uploadT80ManualExecutionReceipt(
  store,
  context,
  task,
  payload,
  operationTimestamp,
  requireCleanAttachmentSecurityScan
) {
  const execution = task.t80Execution;
  const businessType = T80_RECEIPT_BUSINESS_TYPE_BY_WORKFLOW[execution.workflowId];
  if (!businessType) throw codedError('T80_RECEIPT_NOT_REQUIRED');
  const effectiveReceiptSummary = t80ReceiptSummary(execution, payload.receiptSummary);
  const requestFingerprint = fingerprintT80ManualRequest({
    operation: 'record_receipt',
    taskId: task.id,
    actorUserId: context.actorUserId,
    expectedVersion: Number(payload.version),
    evidenceCycle: Number(execution.state?.protectedEvidenceCycles?.length || 0) + 1,
    businessType,
    businessId: task.id,
    externalSystem: cleanText(payload.externalSystem || '', 160),
    externalTaskId: cleanText(payload.externalTaskId || '', 160),
    businessResult: cleanText(payload.businessResult || 'succeeded', 40),
    legalEffect: payload.legalEffect === true,
    executedAt: cleanText(payload.executedAt || '', 80),
    receiptSummary: effectiveReceiptSummary,
    receiptFileRefs: normalizedReceiptFileRefs(payload.receiptFileRefs),
    externalAuthorizationId: execution.state?.externalAuthorizationId || null,
    accountingServiceWriteId: execution.state?.accountingServiceWriteId
      || execution.state?.execution?.accountingServiceWriteId
      || null
  });
  const idempotency = assertIdempotency(store, context, task.enterpriseId, {
    idempotencyKey: payload.idempotencyKey,
    businessType: 'manual_execution_receipt',
    businessId: task.id,
    requestFingerprint
  });
  const actorRole = cleanText(execution.state?.owner?.role || '', 120);
  if (idempotency.replayed) {
    const receiptId = cleanText(
      execution.state?.receiptId || idempotency.result?.evidence?.id || '',
      180
    );
    const evidence = findEvidenceForReview(store, context, task, receiptId);
    if (!receiptId || !evidence || evidence.id !== receiptId) {
      throw codedError('T80_RECEIPT_EVIDENCE_NOT_FOUND');
    }
    assertExecutionEvidenceReceipt(evidence, {
      requireComplete: true,
      requireExternalIdentity: true
    });
    const timestamp = operationTimestamp;
    transitionT80TaxTaskWorkflow(store, context, {
      taskId: task.id,
      expectedVersion: task.version,
      action: 'record_receipt',
      actorRole,
      reason: payload.reason || '幂等重放人工办理回执',
      receiptId
    }, { now: timestamp });
    return t80ReceiptResult(store, context, task, evidence, { duplicate: true });
  }

  assertVersion(task, payload.version);
  if (payload.legalEffect !== true) {
    throw codedError('T80_RECEIPT_LEGAL_EFFECT_ATTESTATION_REQUIRED');
  }
  if (payload.businessResult && payload.businessResult !== 'succeeded') {
    throw codedError('T80_RECEIPT_BUSINESS_RESULT_INVALID');
  }
  const timestamp = operationTimestamp;
  const receiptFileRefs = validateT80ReceiptAttachments(
    store,
    context,
    task,
    payload.receiptFileRefs,
    timestamp,
    {
      expectedUploaderUserId: context.actorUserId,
      requireCleanSecurityScan: requireCleanAttachmentSecurityScan
    }
  );
  const evidence = buildEvidenceRecord(task, context, {
    ...payload,
    businessType,
    businessId: task.id,
    businessResult: 'succeeded',
    legalEffect: true,
    receiptSummary: effectiveReceiptSummary,
    receiptFileRefs
  }, { timestamp, businessType });
  assertExecutionEvidenceReceipt(evidence, {
    requireComplete: true,
    requireExternalIdentity: true
  });
  store.executionEvidenceRecords = Array.isArray(store.executionEvidenceRecords)
    ? store.executionEvidenceRecords
    : [];
  if (store.executionEvidenceRecords.some((item) => {
    return item.organizationId === context.organizationId
      && item.enterpriseId === task.enterpriseId
      && item.idempotencyKey === payload.idempotencyKey;
  })) {
    throw codedError('MANUAL_EXECUTION_IDEMPOTENCY_CONFLICT');
  }

  const before = taskSnapshot(task);
  const rollback = snapshotT80ReceiptMutation(store, task);
  try {
    store.executionEvidenceRecords.unshift(evidence);
    transitionT80TaxTaskWorkflow(store, context, {
      taskId: task.id,
      expectedVersion: payload.version,
      action: 'record_receipt',
      actorRole,
      reason: payload.reason || '上传并绑定人工办理回执',
      receiptId: evidence.id
    }, { now: timestamp });
    const result = t80ReceiptResult(store, context, task, evidence);
    appendManualAudit(store, context, task, 'manual_execution:t80_receipt_recorded', {
      evidenceId: evidence.id,
      workflowId: execution.workflowId,
      businessType,
      externalSystem: evidence.externalSystem,
      externalTaskId: evidence.externalTaskId
    }, 'success', before);
    recordIdempotency(store, context, task.enterpriseId, {
      idempotencyKey: payload.idempotencyKey,
      businessType: 'manual_execution_receipt',
      businessId: task.id,
      result: idempotencyResult(result, requestFingerprint)
    });
    return result;
  } catch (error) {
    rollback();
    throw error;
  }
}

function reviewT80ManualExecutionReceipt(
  store,
  context,
  task,
  payload,
  operationTimestamp,
  requireCleanAttachmentSecurityScan
) {
  const execution = task.t80Execution;
  const currentReceiptId = cleanText(execution.state?.receiptId || '', 180);
  const requestFingerprint = fingerprintT80ManualRequest({
    operation: 'review_receipt',
    taskId: task.id,
    actorUserId: context.actorUserId,
    expectedVersion: Number(payload.version),
    evidenceCycle: Number(execution.state?.protectedEvidenceCycles?.length || 0) + 1,
    evidenceId: cleanText(payload.evidenceId || currentReceiptId, 180),
    decision: cleanText(payload.decision || '', 20),
    comment: cleanText(payload.comment || '', 500)
  });
  const idempotency = assertIdempotency(store, context, task.enterpriseId, {
    idempotencyKey: payload.idempotencyKey,
    businessType: 'manual_execution_review',
    businessId: task.id,
    requestFingerprint
  });
  const receiptId = currentReceiptId;
  if (!receiptId || (payload.evidenceId && payload.evidenceId !== receiptId)) {
    throw codedError('T80_RECEIPT_EVIDENCE_NOT_FOUND');
  }
  const evidence = findEvidenceForReview(store, context, task, receiptId);
  if (!evidence || evidence.id !== receiptId) {
    throw codedError('T80_RECEIPT_EVIDENCE_NOT_FOUND');
  }
  assertExecutionEvidenceReceipt(evidence, {
    requireComplete: true,
    requireExternalIdentity: true
  });
  validateT80ReceiptAttachments(
    store,
    context,
    task,
    evidence.receiptFileRefs,
    operationTimestamp,
    {
      expectedUploaderUserId: evidence.operatorUserId,
      requireCleanSecurityScan: requireCleanAttachmentSecurityScan
    }
  );
  assertT80ReceiptAttachmentsInspected(
    store,
    context,
    task,
    evidence,
    operationTimestamp
  );
  const actorRole = cleanText(
    execution.configurationSnapshot?.responsibilityRoles?.independentReviewRole
      || 'reviewer',
    120
  );
  if (idempotency.replayed) {
    const timestamp = operationTimestamp;
    transitionT80TaxTaskWorkflow(store, context, {
      taskId: task.id,
      expectedVersion: task.version,
      action: 'review_receipt',
      actorRole,
      reason: payload.comment || '幂等重放独立回执复核'
    }, { now: timestamp });
    return t80ReceiptResult(store, context, task, evidence, { duplicate: true });
  }

  assertVersion(task, payload.version);
  const decision = cleanText(payload.decision || '', 20);
  if (decision !== 'approve') {
    throw codedError('T80_RECEIPT_REVIEW_REJECTION_UNSUPPORTED');
  }
  const timestamp = operationTimestamp;
  const before = taskSnapshot(task);
  const rollback = snapshotT80ReceiptMutation(store, task);
  try {
    transitionT80TaxTaskWorkflow(store, context, {
      taskId: task.id,
      expectedVersion: payload.version,
      action: 'review_receipt',
      actorRole,
      reason: payload.comment || '确认人工办理回执与附件一致'
    }, { now: timestamp });
    transitionT80TaxTaskWorkflow(store, context, {
      taskId: task.id,
      expectedVersion: task.version,
      action: 'complete',
      actorRole,
      reason: payload.comment || '回执已确认，完成当前业务流程'
    }, { now: timestamp });

    const result = t80ReceiptResult(store, context, task, evidence);
    appendManualAudit(store, context, task, 'manual_execution:t80_receipt_approved', {
      evidenceId: evidence.id,
      workflowId: execution.workflowId,
      reviewerUserId: context.actorUserId
    }, 'success', before);
    recordIdempotency(store, context, task.enterpriseId, {
      idempotencyKey: payload.idempotencyKey,
      businessType: 'manual_execution_review',
      businessId: task.id,
      result: idempotencyResult(result, requestFingerprint)
    });
    return result;
  } catch (error) {
    rollback();
    throw error;
  }
}

function t80ReceiptResult(store, context, task, evidence, { duplicate = false } = {}) {
  const resultLayer = manualExecutionResultLayer(context, evidence);
  evidence.resultLayer = resultLayer;
  evidence.resultLayers = [resultLayer];
  return {
    ok: true,
    status: task.t80Execution.state.mainStatus,
    task: toTaskOsContract(task, store),
    rawTask: task,
    evidence,
    resultLayer,
    ...(duplicate ? { duplicate: true } : {})
  };
}

function t80ReceiptSummary(execution, incoming) {
  const summary = incoming && typeof incoming === 'object' && !Array.isArray(incoming)
    ? { ...incoming }
    : {};
  delete summary.authorizationId;
  delete summary.authorization_id;
  if (execution.state?.externalAuthorizationId) {
    summary.authorizationId = execution.state.externalAuthorizationId;
  }
  return summary;
}

function validateT80ReceiptAttachments(
  store,
  context,
  task,
  rawRefs,
  timestamp,
  {
    expectedUploaderUserId = context.actorUserId,
    requireCleanSecurityScan = false
  } = {}
) {
  const receiptFileRefs = normalizedReceiptFileRefs(rawRefs);
  if (!receiptFileRefs.length || receiptFileRefs.length > 20) {
    throw codedError('T80_RECEIPT_ATTACHMENT_REQUIRED');
  }
  const actionAt = Date.parse(timestamp);
  for (const attachmentId of receiptFileRefs) {
    const attachment = (store.chatAttachments || []).find(
      (item) => item.id === attachmentId
    );
    const audit = latestAttachmentUploadAudit(store, attachmentId);
    const purpose = attachment?.purpose || audit?.details?.purpose;
    const attachmentTaskId = attachment?.taskId || audit?.details?.taskId;
    const createdAt = Date.parse(attachment?.createdAt || '');
    if (!attachment
      || attachment.organizationId !== context.organizationId
      || attachment.enterpriseId !== task.enterpriseId
      || attachment.uploadedBy !== expectedUploaderUserId
      || attachment.processingStatus !== 'processed'
      || purpose !== 'execution_receipt'
      || attachmentTaskId !== task.id
      || !Number.isFinite(createdAt)
      || createdAt > actionAt) {
      throw codedError('T80_RECEIPT_ATTACHMENT_NOT_FOUND');
    }
    if (requireCleanSecurityScan
      && !hasTrustedCleanAttachmentSecurityScan(attachment, actionAt)) {
      throw codedError('T80_RECEIPT_ATTACHMENT_SECURITY_SCAN_REQUIRED');
    }
  }
  return receiptFileRefs;
}

function hasTrustedCleanAttachmentSecurityScan(attachment, actionAt) {
  const scan = attachment?.securityScan;
  const scannedAt = Date.parse(scan?.scannedAt || '');
  return scan?.verdict === 'clean'
    && scan.contentSha256 === attachment.contentSha256
    && Number(scan.scannedBytes) === Number(attachment.size)
    && Boolean(cleanText(scan.provider || '', 64))
    && Boolean(cleanText(scan.engineVersion || '', 80))
    && Boolean(cleanText(scan.signatureVersion || '', 80))
    && Number.isSafeInteger(Number(scan.attemptCount))
    && Number(scan.attemptCount) >= 1
    && Number.isFinite(scannedAt)
    && scannedAt <= actionAt;
}

function normalizedReceiptFileRefs(rawRefs) {
  return Array.isArray(rawRefs)
    ? [...new Set(rawRefs.map((item) => cleanText(item, 180)).filter(Boolean))].sort()
    : [];
}

function latestAttachmentUploadAudit(store, attachmentId) {
  return (store.auditLogs || [])
    .filter((item) => item.resourceType === 'attachment'
      && item.resourceId === attachmentId
      && item.action === 'attachment:uploaded'
      && item.result === 'success')
    .sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)))[0];
}

function assertT80ReceiptAttachmentsInspected(
  store,
  context,
  task,
  evidence,
  operationTimestamp
) {
  const reviewedAt = Date.parse(operationTimestamp);
  const evidenceCreatedAt = Date.parse(evidence.createdAt || '');
  for (const attachmentId of normalizedReceiptFileRefs(evidence.receiptFileRefs)) {
    const attachment = (store.chatAttachments || []).find(
      (item) => item.id === attachmentId
    );
    const inspected = (store.auditLogs || []).some((item) => {
      const details = auditDetails(item);
      const inspectedAt = Date.parse(item.createdAt || '');
      return item.action === 'attachment:content_downloaded'
        && item.resourceType === 'attachment'
        && item.resourceId === attachmentId
        && item.result === 'success'
        && item.organizationId === context.organizationId
        && item.enterpriseId === task.enterpriseId
        && item.actorUserId === context.actorUserId
        && details.purpose === 'execution_receipt'
        && details.taskId === task.id
        && details.conversationId === attachment?.conversationId
        && Number.isFinite(inspectedAt)
        && inspectedAt <= reviewedAt
        && (!Number.isFinite(evidenceCreatedAt) || inspectedAt >= evidenceCreatedAt);
    });
    if (!inspected) {
      throw codedError('T80_RECEIPT_ATTACHMENT_INSPECTION_REQUIRED');
    }
  }
}

function auditDetails(audit) {
  if (audit?.details && typeof audit.details === 'object'
    && !Array.isArray(audit.details)) return audit.details;
  try {
    const parsed = JSON.parse(String(audit?.detail || '{}'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed
      : {};
  } catch {
    return {};
  }
}

function trustedOperationTimestamp(options) {
  const trustedNow = cleanText(options?.trustedNow || '', 80);
  return Number.isFinite(Date.parse(trustedNow)) ? trustedNow : now();
}

function snapshotT80ReceiptMutation(store, task) {
  const taskBefore = structuredClone(task);
  const collections = Object.fromEntries([
    't80WorkflowExecutions',
    'taxTaskEvents',
    'executionEvidenceRecords',
    'idempotencyRecords',
    'auditLogs'
  ].map((key) => [key, structuredClone(store[key] || [])]));
  return () => {
    for (const key of Object.keys(task)) delete task[key];
    Object.assign(task, taskBefore);
    for (const [key, value] of Object.entries(collections)) store[key] = value;
    const executionIndex = store.t80WorkflowExecutions.findIndex(
      (item) => item.id === task.t80Execution?.id
    );
    if (executionIndex !== -1) {
      store.t80WorkflowExecutions[executionIndex] = task.t80Execution;
    }
  };
}

export function listManualExecutionEvidence(store, context, payload = {}) {
  const taskId = cleanText(payload.taskId || '', 160);
  const records = (store.executionEvidenceRecords || [])
    .filter((item) => {
      return item.organizationId === context.organizationId
        && context.allowedEnterpriseIds.includes(item.enterpriseId)
        && (!taskId || item.taskId === taskId);
    })
    .sort((left, right) => String(right.updatedAt || right.createdAt).localeCompare(String(left.updatedAt || left.createdAt)));
  return { ok: true, evidenceRecords: records };
}

function buildEvidenceRecord(task, context, payload, options = {}) {
  const timestamp = options.timestamp || now();
  return {
    id: `execution_evidence_${crypto.randomUUID()}`,
    organizationId: context.organizationId,
    enterpriseId: task.enterpriseId,
    taskId: task.id,
    businessType: normalizeReceiptBusinessType(
      options.businessType || payload.businessType || inferBusinessType(task)
    ),
    businessId: cleanText(payload.businessId || task.id, 160),
    executionMode: 'manual_external',
    externalSystem: cleanText(payload.externalSystem || '', 160),
    externalTaskId: cleanText(payload.externalTaskId || '', 160),
    evidenceSource: 'manual_attestation',
    manualAttested: true,
    providerVerified: false,
    providerRequestId: '',
    providerResponseHash: '',
    providerCallbackId: '',
    businessResult: cleanText(payload.businessResult || 'succeeded', 40),
    legalEffect: Boolean(payload.legalEffect),
    receiptSummary: payload.receiptSummary && typeof payload.receiptSummary === 'object' ? payload.receiptSummary : {},
    receiptFileRefs: Array.isArray(payload.receiptFileRefs) ? payload.receiptFileRefs.slice(0, 20) : [],
    operatorUserId: context.actorUserId,
    executedAt: cleanText(payload.executedAt || timestamp, 80),
    reviewerUserId: null,
    reviewedAt: null,
    reviewStatus: 'uploaded',
    failureReason: '',
    idempotencyKey: cleanText(payload.idempotencyKey || '', 180),
    version: 1,
    createdAt: timestamp,
    updatedAt: timestamp
  };
}

function findScopedTask(store, context, taskId) {
  return (store.taxTasks || []).find((item) => {
    return item.id === taskId
      && item.organizationId === context?.organizationId
      && canAccessEnterprise(store, context, item.enterpriseId);
  });
}

function findEvidenceForReview(store, context, task, evidenceId) {
  const evidenceRecords = (store.executionEvidenceRecords || []).filter((item) => {
    return item.organizationId === context.organizationId
      && item.enterpriseId === task.enterpriseId
      && item.taskId === task.id
      && (!evidenceId || item.id === evidenceId);
  });
  return evidenceRecords.sort((left, right) => String(right.updatedAt || right.createdAt).localeCompare(String(left.updatedAt || left.createdAt)))[0];
}

function assertVersion(task, version) {
  if (version === undefined || version === null) throw codedError('MANUAL_EXECUTION_VERSION_REQUIRED');
  if (Number(version) !== Number(task.version || 1)) throw codedError('MANUAL_EXECUTION_VERSION_CONFLICT');
}

function assertIdempotency(store, context, enterpriseId, {
  idempotencyKey,
  businessType,
  businessId,
  requestFingerprint = ''
}) {
  const key = cleanText(idempotencyKey || '', 180);
  if (!key) throw codedError('MANUAL_EXECUTION_IDEMPOTENCY_REQUIRED');
  store.idempotencyRecords = Array.isArray(store.idempotencyRecords) ? store.idempotencyRecords : [];
  const existing = store.idempotencyRecords.find((item) => {
    return item.organizationId === context.organizationId
      && item.enterpriseId === enterpriseId
      && item.idempotencyKey === key;
  });
  if (!existing) return { key, replayed: false };
  if (existing.businessType !== businessType || existing.businessId !== businessId) {
    throw codedError('MANUAL_EXECUTION_IDEMPOTENCY_CONFLICT');
  }
  if (requestFingerprint
    && existing.result?._requestFingerprint !== requestFingerprint) {
    throw codedError('MANUAL_EXECUTION_IDEMPOTENCY_CONFLICT');
  }
  return { key, replayed: true, result: existing.result };
}

function recordIdempotency(store, context, enterpriseId, { idempotencyKey, businessType, businessId, result }) {
  store.idempotencyRecords = Array.isArray(store.idempotencyRecords) ? store.idempotencyRecords : [];
  const key = cleanText(idempotencyKey || '', 180);
  if (store.idempotencyRecords.some((item) => {
    return item.organizationId === context.organizationId
      && item.enterpriseId === enterpriseId
      && item.idempotencyKey === key;
  })) return;
  store.idempotencyRecords.push({
    id: `idempotency_${crypto.randomUUID()}`,
    organizationId: context.organizationId,
    enterpriseId,
    idempotencyKey: key,
    businessType,
    businessId,
    result,
    createdAt: now()
  });
}

function appendTaskEvent(store, task, context, action, before) {
  store.taxTaskEvents = Array.isArray(store.taxTaskEvents) ? store.taxTaskEvents : [];
  store.taxTaskEvents.unshift({
    id: `tax_task_event_${crypto.randomUUID()}`,
    taxTaskId: task.id,
    organizationId: task.organizationId,
    enterpriseId: task.enterpriseId,
    actorUserId: context.actorUserId,
    action: 'updated',
    before,
    after: {
      title: task.title,
      summary: task.summary,
      status: task.status,
      statusLabel: task.statusLabel,
      taskOsAction: action
    },
    createdAt: now()
  });
}

function appendManualAudit(store, context, task, action, details, result, before = null) {
  appendAuthorizationAudit(store, {
    context,
    enterpriseId: task.enterpriseId,
    action,
    resourceType: 'manual_execution',
    resourceId: task.id,
    result,
    details: {
      taskId: task.id,
      organizationId: task.organizationId,
      enterpriseId: task.enterpriseId,
      actorUserId: context.actorUserId,
      beforeStatus: before?.status || task.status,
      afterStatus: task.status,
      beforeVersion: before?.version || task.version,
      afterVersion: task.version,
      ...details
    }
  });
}

function taskSnapshot(task) {
  return {
    status: task.status,
    statusLabel: task.statusLabel,
    version: task.version
  };
}

function toTaskOsContract(task, store) {
  const enterprise = (store.enterprises || []).find((item) => item.id === task.enterpriseId);
  return {
    id: task.id,
    type: inferBusinessType(task),
    status: task.status,
    tenantId: task.organizationId,
    enterpriseId: task.enterpriseId,
    enterpriseName: enterprise?.name || '',
    payload: {
      title: task.title,
      source: task.source,
      sourceMessage: task.sourceMessage,
      statusLabel: task.statusLabel
    },
    aiSummary: task.summary || '',
    riskLevel: ['invoice', 'tax_filing', 'bookkeeping'].includes(inferBusinessType(task)) ? 'medium' : 'low',
    stateModelVersion: task.stateModelVersion || 'legacy',
    stateV2: task.stateV2 || null,
    stateProjectionStatus: task.stateProjectionStatus || 'legacy_unverified',
    configurationSnapshot: task.configurationSnapshot || null,
    t80Execution: task.t80Execution || null
  };
}

function inferBusinessType(task) {
  if (task.type === 'invoice') return 'invoice';
  if (task.type === 'bookkeeping') return 'bookkeeping';
  if (task.type === 'tax' && /做账|记账|凭证|流水/.test(`${task.title || ''} ${task.summary || ''}`)) return 'bookkeeping';
  if (task.type === 'tax' || task.type === 'tax_filing') return 'tax_filing';
  if (task.type === 'invoice_verification') return 'invoice_verification';
  return normalizeReceiptBusinessType(task.type);
}

function manualExecutionResultLayer(context, evidence) {
  return buildExecutionResultLayer({
    capabilityId: capabilityForManualBusinessType(evidence.businessType),
    tenantId: context.organizationId,
    enterpriseId: evidence.enterpriseId,
    taskId: evidence.taskId,
    version: Number(evidence.version || 1),
    executionMode: RESULT_EXECUTION_MODES.MANUAL_PROCESSING,
    evidenceRefs: [{
      resourceType: 'execution_evidence',
      resourceId: evidence.id,
      version: Number(evidence.version || 1)
    }],
    completedBy: evidence.operatorUserId,
    completedAt: evidence.executedAt,
    reviewStatus: evidence.reviewStatus,
    reviewedBy: evidence.reviewerUserId || '',
    reviewedAt: evidence.reviewedAt || '',
    reviewComment: evidence.failureReason || '',
    legalEffect: evidence.legalEffect
  });
}

function capabilityForManualBusinessType(businessType) {
  return {
    invoice: 'invoice_processing',
    tax_filing: 'filing_preparation',
    bookkeeping: 'bookkeeping_preparation',
    invoice_verification: 'review_center'
  }[normalizeReceiptBusinessType(businessType)] || 'service_coordination';
}

function mergeTaskStateEvidence(current = [], additions = []) {
  const merged = new Map(current.map((item) => [
    `${item.resourceType}:${item.resourceId}:${item.version}`,
    item
  ]));
  for (const item of additions) {
    merged.set(`${item.resourceType}:${item.resourceId}:${item.version}`, item);
  }
  return [...merged.values()];
}

function withoutRawTask(result) {
  const { rawTask, ...rest } = result;
  return rest;
}

function idempotencyResult(result, requestFingerprint) {
  return {
    ...withoutRawTask(result),
    _requestFingerprint: requestFingerprint
  };
}

function fingerprintT80ManualRequest(value) {
  return crypto.createHash('sha256')
    .update(JSON.stringify(canonicalJsonValue(value)))
    .digest('hex');
}

function canonicalJsonValue(value) {
  if (Array.isArray(value)) return value.map(canonicalJsonValue);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map(
    (key) => [key, canonicalJsonValue(value[key])]
  ));
}

function cleanText(value, maxLength) {
  return String(value || '').trim().slice(0, maxLength);
}

function codedError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}
