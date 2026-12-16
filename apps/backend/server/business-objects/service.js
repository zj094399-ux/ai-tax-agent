import crypto from 'node:crypto';
import {
  createOrSyncBusinessCaseForTask,
  transitionBusinessCase
} from '../business-cases/service.js';
import { createCustomerDisputeTicket } from '../tickets/workflow.js';
import { getT80WorkflowReceiptRequired } from '../t80/standard-configuration.js';
import { resolveTaskBusinessType } from '../business-types.js';

const now = () => new Date().toISOString();
const newId = (prefix) => `${prefix}_${crypto.randomUUID()}`;

export const BUSINESS_OBJECT_STATUSES = Object.freeze([
  'generated',
  'reviewing',
  'approved',
  'rejected',
  'completed',
  'customer_confirming',
  'customer_confirmed',
  'customer_disputed',
  'archived'
]);

const CUSTOMER_CONTROLLED_STATUSES = new Set([
  'customer_confirming',
  'customer_confirmed',
  'customer_disputed',
  'archived'
]);

export function synchronizeBusinessObjectsForTasks(store, context = null) {
  store.businessObjects = Array.isArray(store.businessObjects) ? store.businessObjects : [];
  store.businessObjectEvents = Array.isArray(store.businessObjectEvents)
    ? store.businessObjectEvents
    : [];
  const tasks = (store.taxTasks || []).filter((task) => {
    if (!context) return true;
    return task.organizationId === context.organizationId
      && context.allowedEnterpriseIds.includes(task.enterpriseId);
  });
  return tasks.map((task) => createOrSyncBusinessObject(store, task, context));
}

export function createOrSyncBusinessObject(store, task, context = null, typeOverride = '') {
  store.businessObjects = Array.isArray(store.businessObjects) ? store.businessObjects : [];
  store.businessObjectEvents = Array.isArray(store.businessObjectEvents)
    ? store.businessObjectEvents
    : [];
  let businessObject = store.businessObjects.find((item) => {
    return item.organizationId === task.organizationId
      && item.enterpriseId === task.enterpriseId
      && item.sourceTaskId === task.id;
  });
  const targetStatus = customerControlledStatusForTask(businessObject, task) || businessStatusForTask(task);
  const timestamp = task.updatedAt || now();
  if (!businessObject) {
    businessObject = {
      id: newId('business_object'),
      organizationId: task.organizationId,
      enterpriseId: task.enterpriseId,
      type: resolveTaskBusinessType(task, typeOverride),
      status: targetStatus,
      sourceTaskId: task.id,
      payload: payloadForTask(task),
      createdAt: task.createdAt || timestamp,
      updatedAt: timestamp
    };
    store.businessObjects.unshift(businessObject);
    appendBusinessObjectEvent(store, businessObject, {
      actorUserId: task.createdBy,
      action: 'generated',
      fromStatus: null,
      toStatus: targetStatus,
      note: 'AI 已生成业务任务并同步至财税运营中心。',
      createdAt: task.createdAt || timestamp
    });
    const businessCase = createOrSyncBusinessCaseForTask(store, task, businessObject, context);
    if (businessCase) businessObject.payload.businessCaseId = businessCase.id;
    return businessObject;
  }

  const beforeStatus = businessObject.status;
  const previousPayload = businessObject.payload || {};
  businessObject.type = resolveTaskBusinessType(
    task,
    typeOverride || businessObject.type
  );
  businessObject.payload = preserveCustomerConfirmationPayload(
    payloadForTask(task),
    previousPayload,
    businessObject.status
  );
  businessObject.status = targetStatus;
  businessObject.updatedAt = timestamp;
  if (beforeStatus !== targetStatus) {
    appendBusinessObjectEvent(store, businessObject, {
      actorUserId: task.reviewedBy || context?.actorUserId || task.createdBy,
      action: targetStatus === 'customer_confirming'
        ? 'operator_confirmed'
        : task.status === 'processing' ? 'operator_updated' : 'operator_confirmed',
      fromStatus: beforeStatus,
      toStatus: targetStatus,
      note: businessObjectEventNoteForTask(task, targetStatus),
      createdAt: task.reviewedAt || timestamp
    });
  }
  const businessCase = createOrSyncBusinessCaseForTask(store, task, businessObject, context);
  if (businessCase) businessObject.payload.businessCaseId = businessCase.id;
  return businessObject;
}

export function listBusinessObjectsForContext(store, context) {
  return (store.businessObjects || []).filter((item) => {
    return item.organizationId === context.organizationId
      && context.allowedEnterpriseIds.includes(item.enterpriseId);
  });
}

export function confirmBusinessCaseByCustomer(store, context, payload = {}) {
  const businessObject = findScopedBusinessObject(store, context, payload.businessObjectId || payload.id);
  if (!businessObject) throw codedError('BUSINESS_CASE_NOT_FOUND');
  assertCustomerContext(context);
  assertApprovedReceipt(store, businessObject);
  if (!['customer_confirming', 'completed'].includes(businessObject.status)) {
    if (businessObject.status === 'customer_confirmed') {
      return { ok: true, status: businessObject.status, businessObject };
    }
    throw codedError('BUSINESS_CASE_CONFIRMATION_STATE_INVALID');
  }
  const beforeStatus = businessObject.status;
  const timestamp = now();
  businessObject.status = 'customer_confirmed';
  businessObject.updatedAt = timestamp;
  businessObject.payload = {
    ...(businessObject.payload || {}),
    customerConfirmationStatus: 'confirmed',
    customerConfirmedAt: timestamp,
    customerConfirmedBy: context.actorUserId,
    customerConfirmationComment: cleanText(payload.comment, 500)
  };
  appendBusinessObjectEvent(store, businessObject, {
    actorUserId: context.actorUserId,
    action: 'customer_confirmed',
    fromStatus: beforeStatus,
    toStatus: businessObject.status,
    note: '企业客户已确认该业务结果。',
    createdAt: timestamp
  });
  appendBusinessObjectAudit(store, context, businessObject, 'business_case:customer_confirmed', {
    beforeStatus,
    afterStatus: businessObject.status
  });
  const transition = transitionBusinessCase(store, context, {
    sourceTaskId: businessObject.sourceTaskId,
    toStatus: 'customer_confirmed',
    action: 'customer_confirmed',
    auditAction: 'business_case_core:customer_confirmed',
    comment: payload.comment,
    note: '企业客户已确认该业务结果。'
  });
  businessObject.payload.businessCaseId = transition.businessCase.id;
  return { ok: true, status: businessObject.status, businessObject };
}

export function disputeBusinessCaseByCustomer(store, context, payload = {}) {
  const businessObject = findScopedBusinessObject(store, context, payload.businessObjectId || payload.id);
  if (!businessObject) throw codedError('BUSINESS_CASE_NOT_FOUND');
  assertCustomerContext(context);
  assertApprovedReceipt(store, businessObject);
  if (!['customer_confirming', 'completed'].includes(businessObject.status)) {
    throw codedError('BUSINESS_CASE_CONFIRMATION_STATE_INVALID');
  }
  const reason = cleanText(payload.reason || payload.comment, 1000);
  if (!reason) throw codedError('BUSINESS_CASE_DISPUTE_REASON_REQUIRED');
  const beforeStatus = businessObject.status;
  const timestamp = now();
  businessObject.status = 'customer_disputed';
  businessObject.updatedAt = timestamp;
  businessObject.payload = {
    ...(businessObject.payload || {}),
    customerConfirmationStatus: 'disputed',
    customerDisputedAt: timestamp,
    customerDisputedBy: context.actorUserId,
    customerDisputeReason: reason
  };
  appendBusinessObjectEvent(store, businessObject, {
    actorUserId: context.actorUserId,
    action: 'customer_disputed',
    fromStatus: beforeStatus,
    toStatus: businessObject.status,
    note: `企业客户提出异议：${reason}`,
    createdAt: timestamp
  });
  appendBusinessObjectAudit(store, context, businessObject, 'business_case:customer_disputed', {
    beforeStatus,
    afterStatus: businessObject.status,
    reason
  });
  const transition = transitionBusinessCase(store, context, {
    sourceTaskId: businessObject.sourceTaskId,
    toStatus: 'customer_disputed',
    action: 'customer_disputed',
    auditAction: 'business_case_core:customer_disputed',
    reason,
    note: `企业客户提出异议：${reason}`
  });
  businessObject.payload.businessCaseId = transition.businessCase.id;
  const ticket = createCustomerDisputeTicket(store, context, {
    businessObject,
    businessCase: transition.businessCase,
    reason
  });
  return { ok: true, status: businessObject.status, businessObject, ticket };
}

export function businessStatusForTask(task) {
  const t80MainStatus = task.t80Execution?.state?.mainStatus;
  if (t80MainStatus === 'completed') return 'customer_confirming';
  if (t80MainStatus === 'archived') return 'archived';
  if (['paused', 'terminated'].includes(t80MainStatus)) return 'rejected';
  if (t80MainStatus === 'reviewing') return 'reviewing';
  if (task.status === 'processing') return 'reviewing';
  if (task.status === 'approved_pending_manual_execution') return 'approved';
  if (['manual_executing', 'receipt_uploaded', 'receipt_reviewing'].includes(task.status)) return 'reviewing';
  if (task.status === 'completed_with_evidence') return 'customer_confirming';
  if (['receipt_rejected', 'manual_execution_failed', 'failed'].includes(task.status)) return 'rejected';
  if (task.status === 'done') {
    return task.source === 'enterprise_onboarding' ? 'completed' : 'approved';
  }
  return 'generated';
}

function businessObjectEventNoteForTask(task, targetStatus) {
  if (task.t80Execution?.state?.mainStatus === 'completed') {
    return '办理结果已确认，等待企业客户确认。';
  }
  if (task.status === 'processing') return '财税运营中心已更新审核内容。';
  if (task.status === 'approved_pending_manual_execution') return '财税运营已审批，等待人工在外部系统办理。';
  if (task.status === 'manual_executing') return '财税人员正在外部系统人工办理。';
  if (['receipt_uploaded', 'receipt_reviewing'].includes(task.status)) return '外部办理回执已上传，等待主管复核。';
  if (task.status === 'completed_with_evidence') return '外部办理回执已复核通过，等待企业客户确认。';
  if (['receipt_rejected', 'manual_execution_failed', 'failed'].includes(task.status)) return '办理或回执复核未通过，需要补充后继续处理。';
  if (targetStatus === 'completed') return '企业初始化结果已由财税运营中心确认完成。';
  return '财税运营中心已完成审核，等待后续受控执行。';
}

function payloadForTask(task) {
  const t80Completed = task.t80Execution?.state?.mainStatus === 'completed';
  const t80Reviewer = task.t80Execution?.state?.execution?.receiptReviewedBy;
  return {
    title: task.title,
    summary: task.summary || '',
    source: task.source,
    sourceMessage: task.sourceMessage || '',
    taskStatus: task.status,
    taskStatusLabel: task.statusLabel || '',
    riskLevel: resolveTaskBusinessType(task) === 'risk' ? 'attention' : '',
    reviewedBy: t80Reviewer?.userId || task.reviewedBy || null,
    reviewedAt: t80Completed ? task.updatedAt || null : task.reviewedAt || null,
    internalCompletedAt: t80Completed || task.status === 'completed_with_evidence'
      ? task.reviewedAt || task.updatedAt || null
      : null,
    customerConfirmationStatus: t80Completed || task.status === 'completed_with_evidence'
      ? 'pending'
      : '',
    t80WorkflowId: task.t80Execution?.workflowId || null,
    t80MainStatus: task.t80Execution?.state?.mainStatus || null
  };
}

function customerControlledStatusForTask(businessObject, task) {
  if (!businessObject
    || (task.status !== 'completed_with_evidence'
      && task.t80Execution?.state?.mainStatus !== 'completed')) return null;
  return CUSTOMER_CONTROLLED_STATUSES.has(businessObject.status) ? businessObject.status : null;
}

function preserveCustomerConfirmationPayload(nextPayload, previousPayload, status) {
  if (!CUSTOMER_CONTROLLED_STATUSES.has(status)) return nextPayload;
  return {
    ...nextPayload,
    customerConfirmationStatus: previousPayload.customerConfirmationStatus || nextPayload.customerConfirmationStatus,
    customerConfirmedAt: previousPayload.customerConfirmedAt || null,
    customerConfirmedBy: previousPayload.customerConfirmedBy || null,
    customerConfirmationComment: previousPayload.customerConfirmationComment || '',
    customerDisputedAt: previousPayload.customerDisputedAt || null,
    customerDisputedBy: previousPayload.customerDisputedBy || null,
    customerDisputeReason: previousPayload.customerDisputeReason || ''
  };
}

function appendBusinessObjectEvent(store, businessObject, event) {
  store.businessObjectEvents.unshift({
    id: newId('business_object_event'),
    businessObjectId: businessObject.id,
    organizationId: businessObject.organizationId,
    enterpriseId: businessObject.enterpriseId,
    actorUserId: event.actorUserId,
    action: event.action,
    fromStatus: event.fromStatus,
    toStatus: event.toStatus,
    note: event.note,
    createdAt: event.createdAt || now()
  });
}

function findScopedBusinessObject(store, context, businessObjectId) {
  const id = String(businessObjectId || '').trim();
  if (!id || !context) return null;
  return (store.businessObjects || []).find((item) => {
    return item.id === id
      && item.organizationId === context.organizationId
      && context.allowedEnterpriseIds.includes(item.enterpriseId);
  }) || null;
}

function assertCustomerContext(context) {
  if (!context?.roles?.includes('enterprise_user')) throw codedError('BUSINESS_CASE_CUSTOMER_REQUIRED');
}

function assertApprovedReceipt(store, businessObject) {
  const sourceTask = (store.taxTasks || []).find((task) => {
    return task.id === businessObject.sourceTaskId
      && task.organizationId === businessObject.organizationId
      && task.enterpriseId === businessObject.enterpriseId;
  });
  const t80Source = Boolean(
    sourceTask?.t80Execution
      || businessObject.payload?.t80WorkflowId
  );
  if (t80Source) {
    if (sourceTask?.t80Execution?.state?.mainStatus !== 'completed') {
      throw codedError('BUSINESS_CASE_CONFIRMATION_STATE_INVALID');
    }
    const receiptRequired = getT80WorkflowReceiptRequired(
      sourceTask.t80Execution.workflowId,
      sourceTask.t80Execution.configurationSnapshot?.workflowVersionId
        || sourceTask.configurationSnapshot?.workflowVersionId
    );
    if (receiptRequired === null) {
      throw codedError('BUSINESS_CASE_CONFIRMATION_STATE_INVALID');
    }
    if (!receiptRequired) return;
    const currentReceiptId = cleanText(
      sourceTask.t80Execution.state.receiptId,
      180
    );
    if (!currentReceiptId) throw codedError('BUSINESS_CASE_RECEIPT_NOT_APPROVED');
    const currentReceiptRecords = (store.executionEvidenceRecords || []).filter(
      (record) => record.id === currentReceiptId
    );
    const currentReceipt = currentReceiptRecords.length === 1
      ? currentReceiptRecords[0]
      : null;
    const approved = currentReceipt
      && currentReceipt.organizationId === businessObject.organizationId
      && currentReceipt.enterpriseId === businessObject.enterpriseId
      && currentReceipt.taskId === businessObject.sourceTaskId
      && (!currentReceipt.businessId
        || currentReceipt.businessId === businessObject.sourceTaskId)
      && currentReceipt.reviewStatus === 'approved';
    if (!approved) throw codedError('BUSINESS_CASE_RECEIPT_NOT_APPROVED');
    return;
  }
  const approved = (store.executionEvidenceRecords || []).some((record) => {
    return record.organizationId === businessObject.organizationId
      && record.enterpriseId === businessObject.enterpriseId
      && record.taskId === businessObject.sourceTaskId
      && record.reviewStatus === 'approved';
  });
  if (!approved) throw codedError('BUSINESS_CASE_RECEIPT_NOT_APPROVED');
}

function appendBusinessObjectAudit(store, context, businessObject, action, detail) {
  store.auditLogs = Array.isArray(store.auditLogs) ? store.auditLogs : [];
  store.auditLogs.unshift({
    id: newId('audit'),
    tenantId: businessObject.organizationId,
    organizationId: businessObject.organizationId,
    enterpriseId: businessObject.enterpriseId,
    actorId: context.actorUserId,
    actorUserId: context.actorUserId,
    sessionId: context.sessionId || null,
    requestId: context.requestId || null,
    ipAddress: context.ipAddress || '',
    userAgent: context.userAgent || '',
    action,
    resourceType: 'business_object',
    resourceId: businessObject.id,
    result: 'success',
    detail,
    createdAt: now()
  });
}

function cleanText(value, maxLength) {
  return String(value || '').trim().slice(0, maxLength);
}

function codedError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}
