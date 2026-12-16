import crypto from 'node:crypto';
import { PERMISSIONS } from '../db/statuses.js';
import {
  appendAuthorizationAudit,
  canAccessEnterprise,
  hasPermission
} from '../security/access-context.js';
import { buildManualHandoffAuditDetails } from '../manual-handoff/audit.js';

const TRANSITIONS = Object.freeze({
  open: Object.freeze(['in_progress', 'cancelled']),
  in_progress: Object.freeze(['resolved', 'cancelled']),
  resolved: Object.freeze(['closed', 'in_progress']),
  closed: Object.freeze([]),
  cancelled: Object.freeze([])
});

export function createHumanHandoffTicket(store, context, {
  session,
  reason = '客户要求人工处理',
  priority = 'normal',
  reasonCode = '',
  requestId = '',
  originalRequest = ''
} = {}) {
  assertPermission(context, PERMISSIONS.TICKET_CREATE);
  if (!session
    || session.organizationId !== context.organizationId
    || !canAccessEnterprise(store, context, session.enterpriseId)
    || (context.roles.includes('enterprise_user') && session.customerUserId !== context.actorUserId)) {
    throw codedError('SESSION_NOT_FOUND');
  }
  const priorityLabels = { urgent: '紧急', high: '高', normal: '普通' };
  const safePriority = Object.hasOwn(priorityLabels, priority) ? priority : 'normal';
  const timestamp = new Date().toISOString();
  const ticket = {
    id: `ticket_${crypto.randomUUID()}`,
    sessionId: session.id,
    tenantId: context.organizationId,
    organizationId: context.organizationId,
    enterpriseId: session.enterpriseId,
    customerUserId: session.customerUserId || context.actorUserId,
    createdBy: context.actorUserId,
    type: 'human_handoff',
    typeLabel: '人工转接',
    reason: cleanText(reason, 1000) || '客户要求人工处理',
    priority: safePriority,
    priorityLabel: priorityLabels[safePriority],
    status: 'open',
    statusLabel: '待处理',
    assignedTo: null,
    version: 1,
    internalNote: '系统已附带客户对话、工具调用记录和当前流程状态。',
    createdAt: timestamp,
    updatedAt: timestamp
  };
  store.tickets = Array.isArray(store.tickets) ? store.tickets : [];
  store.tickets.unshift(ticket);
  appendEvent(store, context, ticket, 'ticket_created', {
    type: ticket.type,
    priority: ticket.priority
  });
  appendAudit(store, context, ticket, 'ticket:create', {
    type: ticket.type,
    priority: ticket.priority
  });
  const originalMessage = [...(session.messages || [])]
    .reverse()
    .find((message) => message.role === 'user')?.content || ticket.reason;
  appendAuthorizationAudit(store, {
    context,
    enterpriseId: ticket.enterpriseId,
    action: 'manual_handoff:created',
    resourceType: 'ticket',
    resourceId: ticket.id,
    result: 'success',
    details: buildManualHandoffAuditDetails({
      operatorId: context.actorUserId,
      reasonCode: reasonCode || manualHandoffReasonCode(ticket.reason),
      reason: ticket.reason,
      requestType: 'customer_chat',
      requestId,
      resourceId: ticket.id,
      summary: originalRequest || originalMessage,
      occurredAt: ticket.createdAt,
      finalStatus: 'pending_manual'
    })
  });
  return ticket;
}

export function createCustomerDisputeTicket(store, context, { businessObject, businessCase, reason }) {
  const sourceTask = (store.taxTasks || []).find((task) => task.id === businessObject.sourceTaskId);
  const conversation = (store.sessions || []).find((session) => {
    if (sourceTask?.sessionId && session.id === sourceTask.sessionId) return true;
    return session.organizationId === context.organizationId
      && session.enterpriseId === businessObject.enterpriseId
      && session.customerUserId === context.actorUserId;
  });
  const timestamp = new Date().toISOString();
  const priorOwnerUserId = businessCase?.currentOwnerUserId || sourceTask?.reviewedBy || sourceTask?.assignedTo || null;
  const ticket = {
    id: `ticket_${crypto.randomUUID()}`,
    sessionId: conversation?.id,
    tenantId: context.organizationId,
    organizationId: context.organizationId,
    enterpriseId: businessObject.enterpriseId,
    customerUserId: context.actorUserId,
    createdBy: context.actorUserId,
    type: 'customer_dispute',
    typeLabel: '客户异议',
    reason: cleanText(reason, 1000),
    priority: 'high',
    priorityLabel: '高',
    status: 'open',
    statusLabel: '待处理',
    assignedTo: priorOwnerUserId,
    businessObjectId: businessObject.id,
    businessCaseId: businessCase?.id || null,
    version: 1,
    createdAt: timestamp,
    updatedAt: timestamp
  };
  store.tickets = Array.isArray(store.tickets) ? store.tickets : [];
  store.tickets.unshift(ticket);
  appendEvent(store, context, ticket, 'ticket_created', {
    type: ticket.type,
    priority: ticket.priority,
    businessObjectId: businessObject.id
  });
  appendAudit(store, context, ticket, 'ticket:customer_dispute_created', {
    businessObjectId: businessObject.id
  });
  return ticket;
}

export function assignTicket(store, context, payload) {
  assertPermission(context, PERMISSIONS.TICKET_ASSIGN);
  const ticket = findScopedTicket(store, context, payload.ticketId);
  assertVersion(ticket, payload.version);
  const assignee = (store.users || []).find((user) => {
    return user.id === payload.assignedTo
      && (user.organizationId || user.tenantId) === context.organizationId
      && user.status !== 'disabled';
  });
  if (!assignee) throw codedError('ASSIGNEE_NOT_FOUND');
  const allowed = (store.userEnterpriseAccess || []).some((grant) => {
    return grant.organizationId === context.organizationId
      && grant.enterpriseId === ticket.enterpriseId
      && grant.userId === assignee.id;
  }) || assignee.roles?.some((role) => ['system_admin', 'organization_admin'].includes(role));
  if (!allowed) throw codedError('ASSIGNEE_SCOPE_DENIED');
  const before = ticket.assignedTo || null;
  ticket.assignedTo = assignee.id;
  ticket.version = Number(ticket.version || 1) + 1;
  ticket.updatedAt = new Date().toISOString();
  appendEvent(store, context, ticket, 'ticket_assigned', { before, after: assignee.id });
  appendAudit(store, context, ticket, 'ticket:assigned', { before, after: assignee.id });
  return { ok: true, ticket };
}

export function transitionTicket(store, context, payload) {
  assertPermission(context, PERMISSIONS.TICKET_UPDATE);
  const ticket = findScopedTicket(store, context, payload.ticketId);
  assertVersion(ticket, payload.version);
  const toStatus = String(payload.toStatus || '');
  if (!(TRANSITIONS[ticket.status] || []).includes(toStatus)) {
    throw codedError('ILLEGAL_TICKET_TRANSITION');
  }
  if (ticket.assignedTo && ticket.assignedTo !== context.actorUserId
    && !context.roles.some((role) => ['system_admin', 'organization_admin'].includes(role))) {
    throw codedError('TICKET_ASSIGNEE_REQUIRED');
  }
  if (!ticket.assignedTo && toStatus === 'in_progress') {
    assignTicket(store, context, {
      ticketId: ticket.id,
      version: ticket.version,
      assignedTo: context.actorUserId
    });
  }
  const fromStatus = ticket.status;
  ticket.status = toStatus;
  ticket.statusLabel = statusLabel(toStatus);
  ticket.version = Number(ticket.version || 1) + 1;
  ticket.updatedAt = new Date().toISOString();
  const conversation = (store.sessions || []).find((session) => session.id === ticket.sessionId);
  if (conversation) {
    conversation.workflowState = {
      in_progress: '人工服务处理中',
      resolved: '人工服务已解决',
      closed: '人工服务已完成',
      cancelled: '人工服务已取消'
    }[toStatus] || conversation.workflowState;
    conversation.updatedAt = ticket.updatedAt;
  }
  appendEvent(store, context, ticket, 'ticket_status_changed', {
    fromStatus,
    toStatus,
    comment: cleanText(payload.comment)
  });
  appendAudit(store, context, ticket, 'ticket:status_changed', {
    fromStatus,
    toStatus,
    ...buildManualHandoffAuditDetails({
      operatorId: context.actorUserId,
      reasonCode: ticket.type === 'customer_dispute' ? 'CUSTOMER_DISPUTE' : 'HUMAN_HANDOFF_TICKET',
      reason: ticket.reason,
      requestType: ticket.type || 'human_handoff',
      requestId: context.requestId || '',
      resourceId: ticket.id,
      summary: ticket.reason,
      occurredAt: ticket.updatedAt,
      finalStatus: toStatus === 'open' ? 'pending_manual' : toStatus
    })
  });
  return { ok: true, ticket };
}

export function replyTicket(store, context, payload) {
  assertPermission(context, PERMISSIONS.TICKET_UPDATE);
  assertPermission(context, PERMISSIONS.CONVERSATION_WRITE);
  const ticket = findScopedTicket(store, context, payload.ticketId);
  assertVersion(ticket, payload.version);
  assertAssignedOperator(ticket, context);
  if (!['open', 'in_progress'].includes(ticket.status)) throw codedError('TICKET_NOT_REPLYABLE');
  const content = cleanText(payload.message, 2000);
  if (!content) throw codedError('TICKET_REPLY_REQUIRED');
  const conversation = (store.sessions || []).find((session) => {
    return session.id === ticket.sessionId
      && session.organizationId === context.organizationId
      && session.enterpriseId === ticket.enterpriseId;
  });
  if (!conversation) throw codedError('TICKET_CONVERSATION_NOT_FOUND');
  const timestamp = new Date().toISOString();
  const message = {
    id: `msg_${crypto.randomUUID()}`,
    role: 'assistant',
    content,
    ticketId: ticket.id,
    actorUserId: context.actorUserId,
    source: 'ticket_reply',
    createdAt: timestamp
  };
  conversation.messages = Array.isArray(conversation.messages) ? conversation.messages : [];
  conversation.messages.push(message);
  conversation.workflowState = '人工服务处理中';
  conversation.updatedAt = timestamp;
  ticket.lastReplyAt = timestamp;
  ticket.lastReplyBy = context.actorUserId;
  ticket.version = Number(ticket.version || 1) + 1;
  ticket.updatedAt = timestamp;
  appendEvent(store, context, ticket, 'ticket_replied', {
    messageId: message.id,
    replyPreview: content.slice(0, 80)
  });
  appendAudit(store, context, ticket, 'ticket:replied', { messageId: message.id });
  return { ok: true, ticket, message };
}

export function listTicketsForContext(store, context, {
  status,
  sortBy = 'createdAt',
  sortDirection = 'desc',
  page = 1,
  pageSize = 50
} = {}) {
  assertPermission(context, 'conversation.read');
  const allowedSorts = new Set(['createdAt', 'updatedAt', 'status', 'priority']);
  if (!allowedSorts.has(sortBy)) throw codedError('INVALID_SORT_FIELD');
  if (!['asc', 'desc'].includes(sortDirection)) throw codedError('INVALID_SORT_DIRECTION');
  const safePage = boundedInteger(page, 1, 100000, 'PAGE');
  const safePageSize = boundedInteger(pageSize, 1, 100, 'PAGE_SIZE');
  const enterpriseUser = context.roles.includes('enterprise_user');
  const filtered = (store.tickets || []).filter((ticket) => {
    return ticket.organizationId === context.organizationId
      && context.allowedEnterpriseIds.includes(ticket.enterpriseId)
      && (!status || ticket.status === status)
      && (!enterpriseUser || ticket.customerUserId === context.actorUserId);
  });
  filtered.sort((left, right) => {
    const order = String(left[sortBy] || '').localeCompare(String(right[sortBy] || ''));
    return sortDirection === 'asc' ? order : -order;
  });
  const offset = (safePage - 1) * safePageSize;
  return {
    items: filtered.slice(offset, offset + safePageSize),
    total: filtered.length,
    page: safePage,
    pageSize: safePageSize
  };
}

function findScopedTicket(store, context, ticketId) {
  const ticket = (store.tickets || []).find((item) => item.id === ticketId);
  if (!ticket
    || !context
    || ticket.organizationId !== context.organizationId
    || !canAccessEnterprise(store, context, ticket.enterpriseId)) {
    appendAuthorizationAudit(store, {
      context,
      action: 'authorization:denied',
      resourceType: 'ticket',
      resourceId: ticketId,
      details: { reason: 'TICKET_NOT_FOUND' }
    });
    throw codedError('TICKET_NOT_FOUND');
  }
  if (context.roles.includes('enterprise_user') && ticket.customerUserId !== context.actorUserId) {
    throw codedError('TICKET_NOT_FOUND');
  }
  return ticket;
}

function appendEvent(store, context, ticket, eventType, details) {
  store.ticketEvents = Array.isArray(store.ticketEvents) ? store.ticketEvents : [];
  store.ticketEvents.unshift({
    id: `ticket_event_${crypto.randomUUID()}`,
    organizationId: ticket.organizationId,
    enterpriseId: ticket.enterpriseId,
    ticketId: ticket.id,
    actorUserId: context.actorUserId,
    eventType,
    details,
    createdAt: new Date().toISOString()
  });
}

function appendAudit(store, context, ticket, action, details) {
  appendAuthorizationAudit(store, {
    context,
    enterpriseId: ticket.enterpriseId,
    action,
    resourceType: 'ticket',
    resourceId: ticket.id,
    result: 'success',
    details: { version: ticket.version, ...details }
  });
}

function assertPermission(context, permission) {
  if (!hasPermission(context, permission)) throw codedError('PERMISSION_DENIED');
}

function assertVersion(ticket, version) {
  if (!Number.isInteger(Number(version)) || Number(version) !== Number(ticket.version || 1)) {
    throw codedError('TICKET_VERSION_CONFLICT');
  }
}

function boundedInteger(value, minimum, maximum, field) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < minimum || number > maximum) {
    throw codedError(`INVALID_${field}`);
  }
  return number;
}

function cleanText(value, limit = 500) {
  return String(value || '').trim().slice(0, limit);
}

function manualHandoffReasonCode(reason) {
  if (/发票查验/.test(reason)) return 'INVOICE_VERIFICATION_PROVIDER_NOT_CONFIGURED';
  if (/复杂|稽查|争议/.test(reason)) return 'PROFESSIONAL_REVIEW_REQUIRED';
  if (/风险体检/.test(reason)) return 'RISK_REVIEW_REQUESTED';
  return 'CUSTOMER_REQUESTED_HUMAN';
}

function assertAssignedOperator(ticket, context) {
  const isOrganizationAdmin = context.roles.some((role) => role === 'organization_admin');
  if (!ticket.assignedTo || (ticket.assignedTo !== context.actorUserId && !isOrganizationAdmin)) {
    throw codedError('TICKET_ASSIGNEE_REQUIRED');
  }
}

function statusLabel(status) {
  return {
    open: '待处理',
    in_progress: '处理中',
    resolved: '已解决',
    closed: '已关闭',
    cancelled: '已取消'
  }[status] || status;
}

function codedError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}
