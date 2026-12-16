export const TASK_OS_TYPES = Object.freeze([
  'invoice',
  'bookkeeping',
  'tax_filing',
  'risk',
  'collection',
  'customer_success',
  'group_binding'
]);

export const TASK_OS_LIFECYCLE = Object.freeze([
  'created',
  'parsed',
  'assigned',
  'executing',
  'drafted',
  'reviewing',
  'authorized',
  'submitted',
  'completed',
  'archived'
]);

export const TASK_OS_AGENT_BY_TYPE = Object.freeze({
  invoice: 'invoice-agent',
  bookkeeping: 'bookkeeping-agent',
  tax_filing: 'tax-filing-agent',
  risk: 'risk-agent',
  collection: 'collection-agent',
  customer_success: 'customer-success-agent',
  group_binding: 'customer-agent'
});

const AUTH_REQUIRED_TYPES = new Set(['invoice', 'bookkeeping', 'tax_filing']);
const REVIEW_REQUIRED_TYPES = new Set([...AUTH_REQUIRED_TYPES, 'risk', 'group_binding']);

export function createTaskOsTask({
  id,
  type,
  organizationId,
  enterpriseId,
  source = 'entry_gateway',
  title = '',
  summary = '',
  createdBy = '',
  payload = {},
  accountingRef = null,
  now = new Date().toISOString()
} = {}) {
  assertTaskType(type);
  return {
    id: id || `task_os_${cryptoRandom()}`,
    organizationId: String(organizationId || ''),
    enterpriseId: String(enterpriseId || ''),
    type,
    assignedAgentId: TASK_OS_AGENT_BY_TYPE[type],
    source,
    title: title || defaultTitle(type),
    summary,
    payload,
    accountingRef: accountingRef ? normalizeAccountingRef(accountingRef) : null,
    status: 'created',
    version: 1,
    requiresReview: REVIEW_REQUIRED_TYPES.has(type),
    requiresAuthorization: AUTH_REQUIRED_TYPES.has(type),
    nextAction: 'parse',
    auditTrail: [{
      action: 'created',
      from: null,
      to: 'created',
      actorId: createdBy,
      at: now
    }],
    createdAt: now,
    updatedAt: now
  };
}

export function transitionTaskOsTask(task, nextStatus, {
  actorId = '',
  expectedVersion = task?.version,
  auditId = '',
  now = new Date().toISOString()
} = {}) {
  if (!task || !TASK_OS_TYPES.includes(task.type)) throw codedError('TASK_OS_TASK_INVALID');
  if (task.version !== expectedVersion) throw codedError('TASK_OS_VERSION_CONFLICT');
  const currentIndex = TASK_OS_LIFECYCLE.indexOf(task.status);
  const nextIndex = TASK_OS_LIFECYCLE.indexOf(nextStatus);
  if (currentIndex < 0 || nextIndex !== currentIndex + 1) throw codedError('TASK_OS_ILLEGAL_TRANSITION');
  if (nextStatus === 'submitted' && task.requiresAuthorization && !task.authorizationId) {
    throw codedError('TASK_OS_AUTHORIZATION_REQUIRED');
  }
  if (nextStatus === 'authorized') task.authorizedAt = now;
  const before = task.status;
  task.status = nextStatus;
  task.version += 1;
  task.updatedAt = now;
  task.nextAction = nextActionFor(nextStatus);
  task.auditTrail = Array.isArray(task.auditTrail) ? task.auditTrail : [];
  task.auditTrail.push({
    id: auditId || `audit_${cryptoRandom()}`,
    action: `task_os:${nextStatus}`,
    from: before,
    to: nextStatus,
    actorId,
    at: now
  });
  return summarizeTaskOsTransition(task);
}

export function attachTaskAuthorization(task, {
  authorizationId,
  durationType,
  scope = [],
  authorizedBy = '',
  now = new Date().toISOString()
} = {}) {
  if (!['24h', '72h', 'custom'].includes(durationType)) throw codedError('AUTHORIZATION_DURATION_INVALID');
  const allowedScopes = new Set(['invoice', 'tax_filing', 'voucher_generation']);
  if (!scope.length || scope.some((item) => !allowedScopes.has(item))) throw codedError('AUTHORIZATION_SCOPE_INVALID');
  task.authorizationId = authorizationId || `auth_${cryptoRandom()}`;
  task.authorization = {
    id: task.authorizationId,
    duration_type: durationType,
    scope,
    status: 'active',
    authorizedBy,
    authorizedAt: now,
    revokedAt: null
  };
  return task.authorization;
}

export function summarizeTaskOsTransition(task) {
  return {
    taskId: task.id,
    status: task.status,
    version: task.version,
    auditId: task.auditTrail.at(-1)?.id || '',
    nextAction: task.nextAction,
    requiresReview: task.requiresReview,
    requiresAuthorization: task.requiresAuthorization
  };
}

function nextActionFor(status) {
  return {
    created: 'parse',
    parsed: 'assign_agent',
    assigned: 'execute_agent',
    executing: 'create_draft',
    drafted: 'submit_review',
    reviewing: 'collect_authorization',
    authorized: 'submit_external_or_sandbox',
    submitted: 'wait_receipt',
    completed: 'archive',
    archived: 'none'
  }[status] || 'none';
}

function assertTaskType(type) {
  if (!TASK_OS_TYPES.includes(type)) throw codedError('TASK_OS_TYPE_INVALID');
}

function defaultTitle(type) {
  return {
    invoice: '开票任务',
    bookkeeping: '做账任务',
    tax_filing: '申报任务',
    risk: '风险任务',
    collection: '催票任务',
    customer_success: '客户成功任务',
    group_binding: '群绑定任务'
  }[type] || '任务';
}

function normalizeAccountingRef(ref) {
  return {
    tenantId: String(ref.tenantId || ref.organizationId || ''),
    organizationId: String(ref.organizationId || ref.tenantId || ''),
    enterpriseId: String(ref.enterpriseId || ''),
    accountBookId: String(ref.accountBookId || ''),
    period: String(ref.period || ''),
    workflowType: String(ref.workflowType || ''),
    resourceType: String(ref.resourceType || ''),
    resourceId: String(ref.resourceId || ''),
    source: String(ref.source || 'task_os')
  };
}

function codedError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

function cryptoRandom() {
  return Math.random().toString(36).slice(2, 10);
}
