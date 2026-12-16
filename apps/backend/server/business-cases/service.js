import crypto from 'node:crypto';
import { resolveTaskBusinessType } from '../business-types.js';

const now = () => new Date().toISOString();
const newId = (prefix) => `${prefix}_${crypto.randomUUID()}`;

export const BUSINESS_CASE_STATUSES = Object.freeze([
  'created',
  'materials_pending',
  'drafting',
  'draft_reviewing',
  'draft_rejected',
  'authorized',
  'manual_executing',
  'provider_executing',
  'receipt_uploaded',
  'receipt_reviewing',
  'receipt_rejected',
  'execution_failed',
  'customer_confirming',
  'customer_confirmed',
  'customer_disputed',
  'archived'
]);

const CUSTOMER_FINAL_STATUSES = new Set(['customer_confirmed', 'customer_disputed', 'archived']);

export function ensureBusinessCaseCollections(store) {
  store.businessCases = Array.isArray(store.businessCases) ? store.businessCases : [];
  store.businessCaseEvents = Array.isArray(store.businessCaseEvents) ? store.businessCaseEvents : [];
}

export function createOrSyncBusinessCaseForTask(store, task, businessObject = null, context = null) {
  if (!task?.id) return null;
  ensureBusinessCaseCollections(store);
  const timestamp = task.updatedAt || now();
  let businessCase = store.businessCases.find((item) => {
    return item.organizationId === task.organizationId
      && item.enterpriseId === task.enterpriseId
      && item.sourceTaskId === task.id;
  });
  const nextStatus = businessCaseStatusForTask(task, businessObject, businessCase);
  const nextFields = buildBusinessCaseFields(task, businessObject, businessCase, nextStatus);
  if (!businessCase) {
    businessCase = {
      id: newId('business_case'),
      organizationId: task.organizationId,
      enterpriseId: task.enterpriseId,
      source: task.source || 'enterprise_client',
      businessType: resolveTaskBusinessType(task, businessObject?.type),
      status: nextStatus,
      ...nextFields,
      currentOwnerUserId: businessCaseOwnerUserId(task, context),
      sourceTaskId: task.id,
      businessObjectId: businessObject?.id || null,
      idempotencyKey: task.idempotencyKey || `business-case:${task.id}`,
      payload: payloadForBusinessCase(task, businessObject),
      createdAt: task.createdAt || timestamp,
      updatedAt: timestamp
    };
    store.businessCases.unshift(businessCase);
    appendBusinessCaseEvent(store, businessCase, {
      actorUserId: task.createdBy || context?.actorUserId,
      action: 'created',
      fromStatus: null,
      toStatus: nextStatus,
      note: '统一业务单已创建并绑定来源任务。',
      detail: { sourceTaskId: task.id, businessObjectId: businessObject?.id || null },
      createdAt: task.createdAt || timestamp
    });
    return businessCase;
  }

  const beforeStatus = businessCase.status;
  Object.assign(businessCase, {
    source: task.source || businessCase.source || 'enterprise_client',
    businessType: resolveTaskBusinessType(
      task,
      businessObject?.type || businessCase.businessType
    ),
    status: nextStatus,
    ...nextFields,
    currentOwnerUserId: businessCaseOwnerUserId(task, context, businessCase.currentOwnerUserId),
    businessObjectId: businessObject?.id || businessCase.businessObjectId || null,
    payload: preserveCustomerPayload(payloadForBusinessCase(task, businessObject), businessCase.payload || {}, beforeStatus),
    updatedAt: timestamp
  });
  if (beforeStatus !== nextStatus) {
    appendBusinessCaseEvent(store, businessCase, {
      actorUserId: task.reviewedBy || context?.actorUserId || task.createdBy,
      action: actionForTaskStatus(task.status),
      fromStatus: beforeStatus,
      toStatus: nextStatus,
      note: noteForBusinessCaseTaskStatus(task.status),
      detail: { taskStatus: task.status, sourceTaskId: task.id },
      createdAt: task.reviewedAt || timestamp
    });
  }
  return businessCase;
}

export function transitionBusinessCase(store, context, payload = {}) {
  ensureBusinessCaseCollections(store);
  const businessCase = findScopedBusinessCase(store, context, payload.businessCaseId || payload.id, payload.sourceTaskId);
  if (!businessCase) throw codedError('BUSINESS_CASE_NOT_FOUND');
  const toStatus = cleanText(payload.toStatus || payload.status, 80);
  if (!BUSINESS_CASE_STATUSES.includes(toStatus)) throw codedError('BUSINESS_CASE_STATUS_INVALID');
  const fromStatus = businessCase.status;
  if (fromStatus === toStatus) return { ok: true, status: businessCase.status, businessCase };
  assertAllowedTransition(fromStatus, toStatus);
  const timestamp = now();
  businessCase.status = toStatus;
  Object.assign(businessCase, statusFieldsFor(toStatus));
  businessCase.currentOwnerUserId = context?.actorUserId || businessCase.currentOwnerUserId || null;
  businessCase.payload = {
    ...(businessCase.payload || {}),
    customerConfirmationStatus: businessCase.customerConfirmationStatus,
    customerConfirmedAt: toStatus === 'customer_confirmed' ? timestamp : businessCase.payload?.customerConfirmedAt || null,
    customerConfirmedBy: toStatus === 'customer_confirmed' ? context?.actorUserId || null : businessCase.payload?.customerConfirmedBy || null,
    customerConfirmationComment: toStatus === 'customer_confirmed' ? cleanText(payload.comment, 500) : businessCase.payload?.customerConfirmationComment || '',
    customerDisputedAt: toStatus === 'customer_disputed' ? timestamp : businessCase.payload?.customerDisputedAt || null,
    customerDisputedBy: toStatus === 'customer_disputed' ? context?.actorUserId || null : businessCase.payload?.customerDisputedBy || null,
    customerDisputeReason: toStatus === 'customer_disputed' ? cleanText(payload.reason || payload.comment, 1000) : businessCase.payload?.customerDisputeReason || ''
  };
  businessCase.updatedAt = timestamp;
  appendBusinessCaseEvent(store, businessCase, {
    actorUserId: context?.actorUserId,
    action: cleanText(payload.action || toStatus, 120),
    fromStatus,
    toStatus,
    note: cleanText(payload.note || noteForTransition(toStatus), 1000),
    detail: payload.detail || {},
    createdAt: timestamp
  });
  appendBusinessCaseAudit(store, context, businessCase, payload.auditAction || `business_case:${toStatus}`, {
    beforeStatus: fromStatus,
    afterStatus: toStatus
  });
  return { ok: true, status: businessCase.status, businessCase };
}

export function businessCaseStatusForTask(task, businessObject = null, existingCase = null) {
  const t80MainStatus = task.t80Execution?.state?.mainStatus;
  const readyForCustomerConfirmation = task.status === 'completed_with_evidence'
    || t80MainStatus === 'completed';
  if (existingCase
    && CUSTOMER_FINAL_STATUSES.has(existingCase.status)
    && readyForCustomerConfirmation) {
    return existingCase.status;
  }
  if (businessObject
    && CUSTOMER_FINAL_STATUSES.has(businessObject.status)
    && readyForCustomerConfirmation) {
    return businessObject.status;
  }
  if (t80MainStatus === 'completed') return 'customer_confirming';
  if (t80MainStatus === 'archived') return 'archived';
  if (['paused', 'terminated'].includes(t80MainStatus)) return 'execution_failed';
  if (task.t80Execution?.state?.receiptId) return 'receipt_reviewing';
  if (t80MainStatus === 'processing'
    && task.t80Execution?.state?.reviewStatus === 'approved') return 'manual_executing';
  if (t80MainStatus === 'reviewing') return 'draft_reviewing';
  if (task.status === 'approved_pending_manual_execution') return 'authorized';
  if (task.status === 'manual_executing') return 'manual_executing';
  if (task.status === 'receipt_uploaded') return 'receipt_uploaded';
  if (task.status === 'receipt_reviewing') return 'receipt_reviewing';
  if (task.status === 'completed_with_evidence') return 'customer_confirming';
  if (task.status === 'receipt_rejected') return 'receipt_rejected';
  if (['manual_execution_failed', 'failed'].includes(task.status)) return 'execution_failed';
  if (task.status === 'processing') return 'draft_reviewing';
  if (task.status === 'done') return task.source === 'enterprise_onboarding' ? 'archived' : 'authorized';
  return 'created';
}

function buildBusinessCaseFields(task, businessObject, existingCase, status) {
  const fields = statusFieldsFor(status);
  return {
    materialStatus: existingCase?.materialStatus || 'not_required',
    draftStatus: fields.draftStatus,
    reviewStatus: fields.reviewStatus,
    executionMode: validExecutionMode(existingCase?.executionMode) || 'manual_external',
    executionStatus: fields.executionStatus,
    customerConfirmationStatus: fields.customerConfirmationStatus
  };
}

function statusFieldsFor(status) {
  if (status === 'created') {
    return {
      draftStatus: 'not_started',
      reviewStatus: 'not_started',
      executionStatus: 'not_started',
      customerConfirmationStatus: 'not_started'
    };
  }
  if (['materials_pending'].includes(status)) {
    return { draftStatus: 'not_started', reviewStatus: 'not_started', executionStatus: 'not_started', customerConfirmationStatus: 'not_started' };
  }
  if (['drafting', 'draft_reviewing'].includes(status)) {
    return { draftStatus: status === 'drafting' ? 'drafting' : 'ready', reviewStatus: 'reviewing', executionStatus: 'not_started', customerConfirmationStatus: 'not_started' };
  }
  if (status === 'draft_rejected') {
    return { draftStatus: 'ready', reviewStatus: 'rejected', executionStatus: 'not_started', customerConfirmationStatus: 'not_started' };
  }
  if (status === 'authorized') {
    return { draftStatus: 'ready', reviewStatus: 'approved', executionStatus: 'not_started', customerConfirmationStatus: 'not_started' };
  }
  if (['manual_executing', 'provider_executing'].includes(status)) {
    return { draftStatus: 'ready', reviewStatus: 'approved', executionStatus: status, customerConfirmationStatus: 'not_started' };
  }
  if (['receipt_uploaded', 'receipt_reviewing'].includes(status)) {
    return { draftStatus: 'ready', reviewStatus: 'approved', executionStatus: 'receipt_reviewing', customerConfirmationStatus: 'not_started' };
  }
  if (status === 'receipt_rejected') {
    return { draftStatus: 'ready', reviewStatus: 'rejected', executionStatus: 'receipt_rejected', customerConfirmationStatus: 'not_started' };
  }
  if (status === 'execution_failed') {
    return { draftStatus: 'ready', reviewStatus: 'approved', executionStatus: 'failed', customerConfirmationStatus: 'not_started' };
  }
  if (status === 'customer_confirming') {
    return { draftStatus: 'ready', reviewStatus: 'approved', executionStatus: 'receipt_approved', customerConfirmationStatus: 'pending' };
  }
  if (status === 'customer_confirmed' || status === 'archived') {
    return { draftStatus: 'ready', reviewStatus: 'approved', executionStatus: 'receipt_approved', customerConfirmationStatus: 'confirmed' };
  }
  if (status === 'customer_disputed') {
    return { draftStatus: 'ready', reviewStatus: 'approved', executionStatus: 'receipt_approved', customerConfirmationStatus: 'disputed' };
  }
  return { draftStatus: 'not_started', reviewStatus: 'not_started', executionStatus: 'not_started', customerConfirmationStatus: 'not_started' };
}

function assertAllowedTransition(fromStatus, toStatus) {
  const allowed = new Set([
    'created:materials_pending',
    'created:drafting',
    'created:draft_reviewing',
    'drafting:draft_reviewing',
    'draft_reviewing:draft_rejected',
    'draft_reviewing:authorized',
    'draft_rejected:drafting',
    'authorized:manual_executing',
    'authorized:provider_executing',
    'manual_executing:receipt_uploaded',
    'provider_executing:receipt_uploaded',
    'receipt_uploaded:receipt_reviewing',
    'receipt_uploaded:receipt_rejected',
    'receipt_uploaded:customer_confirming',
    'receipt_reviewing:receipt_rejected',
    'receipt_reviewing:customer_confirming',
    'receipt_rejected:manual_executing',
    'manual_executing:execution_failed',
    'provider_executing:execution_failed',
    'execution_failed:manual_executing',
    'customer_confirming:customer_confirmed',
    'customer_confirming:customer_disputed',
    'customer_disputed:manual_executing',
    'customer_confirmed:archived'
  ]);
  if (!allowed.has(`${fromStatus}:${toStatus}`)) throw codedError('BUSINESS_CASE_TRANSITION_INVALID');
}

function payloadForBusinessCase(task, businessObject) {
  return {
    title: task.title || businessObject?.payload?.title || '',
    summary: task.summary || businessObject?.payload?.summary || '',
    source: task.source || businessObject?.payload?.source || '',
    sourceMessage: task.sourceMessage || businessObject?.payload?.sourceMessage || '',
    taskStatus: task.status || '',
    taskStatusLabel: task.statusLabel || '',
    t80WorkflowId: task.t80Execution?.workflowId || null,
    t80MainStatus: task.t80Execution?.state?.mainStatus || null,
    businessObjectId: businessObject?.id || null,
    reviewedBy: task.reviewedBy || null,
    reviewedAt: task.reviewedAt || null
  };
}

function preserveCustomerPayload(nextPayload, previousPayload, status) {
  if (!CUSTOMER_FINAL_STATUSES.has(status)) return nextPayload;
  return {
    ...nextPayload,
    customerConfirmedAt: previousPayload.customerConfirmedAt || null,
    customerConfirmedBy: previousPayload.customerConfirmedBy || null,
    customerConfirmationComment: previousPayload.customerConfirmationComment || '',
    customerDisputedAt: previousPayload.customerDisputedAt || null,
    customerDisputedBy: previousPayload.customerDisputedBy || null,
    customerDisputeReason: previousPayload.customerDisputeReason || ''
  };
}

function actionForTaskStatus(status) {
  if (status === 'manual_executing') return 'manual_execution_started';
  if (status === 'receipt_uploaded') return 'receipt_uploaded';
  if (status === 'receipt_reviewing') return 'receipt_reviewing';
  if (status === 'completed_with_evidence') return 'receipt_approved';
  if (status === 'receipt_rejected') return 'receipt_rejected';
  if (status === 'approved_pending_manual_execution') return 'authorized';
  return 'task_status_synced';
}

function noteForBusinessCaseTaskStatus(status) {
  if (status === 'manual_executing') return '财税人员已开始在外部系统人工办理。';
  if (status === 'receipt_uploaded') return '人工办理回执已上传，等待复核。';
  if (status === 'receipt_reviewing') return '人工办理回执进入复核。';
  if (status === 'completed_with_evidence') return '回执复核通过，等待企业客户确认。';
  if (status === 'receipt_rejected') return '回执复核未通过，需要重新办理或补充证明。';
  if (status === 'approved_pending_manual_execution') return '业务已授权，等待受控执行。';
  return '来源任务状态已同步到统一业务单。';
}

function noteForTransition(status) {
  if (status === 'customer_confirmed') return '企业客户已确认业务完成。';
  if (status === 'customer_disputed') return '企业客户对业务结果提出异议。';
  return '统一业务单状态已流转。';
}

function appendBusinessCaseEvent(store, businessCase, event) {
  ensureBusinessCaseCollections(store);
  store.businessCaseEvents.unshift({
    id: newId('business_case_event'),
    businessCaseId: businessCase.id,
    organizationId: businessCase.organizationId,
    enterpriseId: businessCase.enterpriseId,
    actorUserId: event.actorUserId || businessCase.currentOwnerUserId || '',
    action: event.action,
    fromStatus: event.fromStatus,
    toStatus: event.toStatus,
    note: event.note || '',
    detail: event.detail || {},
    createdAt: event.createdAt || now()
  });
}

function appendBusinessCaseAudit(store, context, businessCase, action, detail) {
  store.auditLogs = Array.isArray(store.auditLogs) ? store.auditLogs : [];
  store.auditLogs.unshift({
    id: newId('audit'),
    tenantId: businessCase.organizationId,
    organizationId: businessCase.organizationId,
    enterpriseId: businessCase.enterpriseId,
    actorId: context?.actorUserId || '',
    actorUserId: context?.actorUserId || '',
    sessionId: context?.sessionId || null,
    requestId: context?.requestId || null,
    ipAddress: context?.ipAddress || '',
    userAgent: context?.userAgent || '',
    action,
    resourceType: 'business_case',
    resourceId: businessCase.id,
    result: 'success',
    detail,
    createdAt: now()
  });
}

function findScopedBusinessCase(store, context, businessCaseId, sourceTaskId) {
  const caseId = cleanText(businessCaseId || '', 180);
  const taskId = cleanText(sourceTaskId || '', 180);
  if (!context || (!caseId && !taskId)) return null;
  return (store.businessCases || []).find((item) => {
    return (!caseId || item.id === caseId)
      && (!taskId || item.sourceTaskId === taskId)
      && item.organizationId === context.organizationId
      && context.allowedEnterpriseIds.includes(item.enterpriseId);
  }) || null;
}

function businessCaseOwnerUserId(task, context, previousOwnerUserId = null) {
  if (task.reviewedBy) return task.reviewedBy;
  if (context?.roles?.includes('enterprise_user')) return previousOwnerUserId;
  return context?.actorUserId || previousOwnerUserId || null;
}

function validExecutionMode(value) {
  return ['manual_external', 'provider_sandbox', 'provider_production'].includes(value) ? value : '';
}

function cleanText(value, maxLength) {
  return String(value || '').trim().slice(0, maxLength);
}

function codedError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}
