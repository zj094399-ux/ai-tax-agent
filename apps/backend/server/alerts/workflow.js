import crypto from 'node:crypto';
import { appendAuthorizationAudit, hasPermission } from '../security/access-context.js';
import { PERMISSIONS, ROLES, ROLE_PERMISSION_GRANTS } from '../db/statuses.js';
import { containsCredentialLeak } from '../observability/runtime.js';

const now = () => new Date().toISOString();
const COMMENT_REQUIRED_ACTIONS = new Set(['transferred', 'closed', 'reopened']);
const ALERT_ACTIONS = new Set([
  'acknowledged',
  'claimed',
  'transferred',
  'closed',
  'reopened'
]);

export function evaluateOperationalAlerts(store, context, { recentLog = '' } = {}) {
  ensureCollections(store);
  requireAlertPermission(context);
  const attempts = (store.businessExecutionAttempts || []).filter((item) => {
    return item.organizationId === context.organizationId;
  });
  const pendingApprovals = (store.approvals || []).filter((item) => {
    return item.organizationId === context.organizationId && item.currentState === 'pending_review';
  });
  const rules = [
    ['EXTERNAL_CALL_FAILURE_BURST', 'critical',
      attempts.filter((item) => item.externalApiCalled && item.status === 'failed').length >= 3,
      '外部沙箱调用连续失败'],
    ['EXTERNAL_TIMEOUT_BURST', 'critical',
      attempts.filter((item) => ['timed_out', 'unknown'].includes(item.status)).length >= 3,
      '外部沙箱调用超时或状态未知数量过高'],
    ['UNKNOWN_EXECUTION_STALE', 'critical',
      attempts.some((item) => item.status === 'unknown' && ageMinutes(item.finishedAt || item.startedAt) >= 15),
      '存在超过 15 分钟未核查的 unknown 执行'],
    ['APPROVAL_BACKLOG', 'warning', pendingApprovals.length >= 10, '人工审批积压超过阈值'],
    ['CREDENTIAL_LEAK_SUSPECTED', 'critical', containsCredentialLeak(recentLog), '日志疑似包含凭据'],
    ['IDEMPOTENCY_CONFLICT_BURST', 'warning',
      Number(store.runtimeSignals?.idempotencyConflicts || 0) >= 3,
      '重复幂等键冲突超过阈值'],
    ['TENANT_ISOLATION_ANOMALY', 'critical',
      Number(store.runtimeSignals?.tenantIsolationDenials || 0) >= 3,
      '租户隔离拒绝次数异常'],
    ['CALLBACK_SIGNATURE_FAILURE', 'critical',
      Number(store.runtimeSignals?.callbackSignatureFailures || 0) >= 1,
      '供应商回调验签失败'],
    ['CALLBACK_REPLAY_ATTACK', 'critical',
      Number(store.runtimeSignals?.callbackReplays || 0) >= 1,
      '供应商回调疑似重放攻击'],
    ['MANUAL_RECONCILIATION_BACKLOG', 'warning',
      attempts.filter((item) => item.status === 'manual_reconciliation_required').length >= 3,
      '人工对账任务积压'],
    ['KILL_SWITCH_CHANGED', 'warning',
      Number(store.runtimeSignals?.killSwitchOperations || 0) >= 1,
      '供应商 Kill Switch 已发生变更'],
    ['CREDENTIAL_LOAD_FAILURE', 'critical',
      Number(store.runtimeSignals?.credentialLoadFailures || 0) >= 1,
      '供应商凭据加载失败'],
    ['PROVIDER_WHITELIST_DENIAL', 'critical',
      Number(store.runtimeSignals?.providerWhitelistDenials || 0) >= 1,
      '供应商非白名单网络访问已拒绝'],
    ['ADMIN_BYPASS_ATTEMPT', 'critical',
      Number(store.runtimeSignals?.adminBypassAttempts || 0) >= 1,
      '检测到管理员绕过审批尝试'],
    ['DATABASE_RECOVERY_FAILURE', 'critical',
      Number(store.runtimeSignals?.databaseRecoveryFailures || 0) >= 1,
      '数据库恢复验证失败']
  ];
  const triggered = [];
  for (const [code, severity, active, summary] of rules) {
    if (active) triggered.push(upsertAlert(store, context, { code, severity, summary }));
  }
  return triggered;
}

export function listAlerts(store, context) {
  requireAlertPermission(context);
  return (store.alerts || [])
    .filter((item) => isPlatformAdministrator(context)
      || item.organizationId === context.organizationId)
    .sort(compareAlerts);
}

export function listAlertAssignees(store, context) {
  requireAlertPermission(context);
  return (store.users || [])
    .filter((user) => user.status !== 'disabled' && !user.deletedAt)
    .filter((user) => user.organizationId === context.organizationId)
    .filter((user) => isAlertManager(user))
    .map((user) => ({
      id: user.id,
      organizationId: user.organizationId,
      name: boundedText(user.name || user.username || '未命名人员', 80),
      roles: Array.isArray(user.roles) ? [...user.roles] : []
    }))
    .sort((left, right) => left.name.localeCompare(right.name, 'zh-CN'));
}

export function listAlertEvents(store, context, alertId) {
  requireAlertPermission(context);
  const alert = findScopedAlert(store, context, alertId);
  if (!alert) throw codedError('ALERT_NOT_FOUND');
  return (store.alertEvents || [])
    .filter((item) => item.alertId === alert.id
      && item.organizationId === alert.organizationId)
    .sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)))
    .map((item) => ({
      id: item.id,
      alertId: item.alertId,
      actorUserId: item.actorUserId,
      action: item.details?.workflowAction || item.action,
      details: {
        comment: boundedText(item.details?.comment, 300),
        previousAssigneeUserId: item.details?.previousAssigneeUserId || null,
        assigneeUserId: item.details?.assigneeUserId || null
      },
      createdAt: item.createdAt
    }));
}

export function transitionAlert(store, context, payload) {
  ensureCollections(store);
  requireAlertPermission(context);
  const alert = findScopedAlert(store, context, payload.alertId);
  if (!alert) throw codedError('ALERT_NOT_FOUND');
  if (alert.organizationId !== context.organizationId) {
    throw codedError('ALERT_ACTOR_SCOPE_DENIED');
  }
  const action = String(payload.action || '');
  if (!ALERT_ACTIONS.has(action)) throw codedError('ALERT_ACTION_INVALID');
  if (['acknowledged', 'claimed'].includes(action) && alert.status !== 'open') {
    throw codedError('ALERT_STATE_INVALID');
  }
  if (action === 'transferred' && !['open', 'acknowledged'].includes(alert.status)) {
    throw codedError('ALERT_STATE_INVALID');
  }
  if (payload.action === 'closed' && !['open', 'acknowledged'].includes(alert.status)) {
    throw codedError('ALERT_STATE_INVALID');
  }
  if (action === 'reopened' && alert.status !== 'closed') {
    throw codedError('ALERT_STATE_INVALID');
  }
  const comment = boundedText(payload.comment, 300).trim();
  if (COMMENT_REQUIRED_ACTIONS.has(action) && comment.length < 2) {
    throw codedError('ALERT_COMMENT_REQUIRED');
  }

  const previousAssigneeUserId = alert.acknowledgedBy || null;
  let assigneeUserId = previousAssigneeUserId;
  if (['acknowledged', 'claimed'].includes(action)) {
    alert.status = 'acknowledged';
    alert.acknowledgedBy = context.actorUserId;
    alert.acknowledgedAt = now();
    assigneeUserId = alert.acknowledgedBy;
  } else if (action === 'transferred') {
    const assignee = findEligibleAssignee(store, context, payload.assigneeUserId);
    if (!assignee) throw codedError('ALERT_ASSIGNEE_SCOPE_DENIED');
    if (assignee.id === previousAssigneeUserId) throw codedError('ALERT_ASSIGNEE_UNCHANGED');
    alert.status = 'acknowledged';
    alert.acknowledgedBy = assignee.id;
    alert.acknowledgedAt = now();
    assigneeUserId = assignee.id;
  } else if (action === 'closed') {
    alert.status = 'closed';
    if (!alert.acknowledgedBy) {
      alert.acknowledgedBy = context.actorUserId;
      alert.acknowledgedAt = now();
    }
    alert.closedBy = context.actorUserId;
    alert.closedAt = now();
    assigneeUserId = alert.acknowledgedBy;
  } else {
    alert.status = 'open';
    alert.acknowledgedBy = null;
    alert.acknowledgedAt = null;
    alert.closedBy = null;
    alert.closedAt = null;
    assigneeUserId = null;
  }
  appendAlertEvent(store, context, alert, action, {
    comment,
    previousAssigneeUserId,
    assigneeUserId
  });
  appendAuthorizationAudit(store, {
    context,
    action: `alert:${action}`,
    resourceType: 'operational_alert',
    resourceId: alert.id,
    result: 'success',
    details: {
      ruleCode: alert.ruleCode,
      status: alert.status,
      alertOrganizationId: alert.organizationId,
      previousAssigneeUserId,
      assigneeUserId,
      comment
    }
  });
  return { ok: true, alert };
}

function upsertAlert(store, context, { code, severity, summary }) {
  const existing = store.alerts.find((item) => {
    return item.organizationId === context.organizationId
      && item.ruleCode === code
      && item.status !== 'closed';
  });
  if (existing) {
    existing.occurrenceCount += 1;
    existing.lastSeenAt = now();
    appendAlertEvent(store, context, existing, 'repeated');
    return existing;
  }
  const alert = {
    id: `alert_${crypto.randomUUID()}`,
    organizationId: context.organizationId,
    enterpriseId: null,
    ruleCode: code,
    severity,
    status: 'open',
    summary,
    occurrenceCount: 1,
    firstSeenAt: now(),
    lastSeenAt: now(),
    acknowledgedBy: null,
    acknowledgedAt: null,
    closedBy: null,
    closedAt: null
  };
  store.alerts.unshift(alert);
  appendAlertEvent(store, context, alert, 'created');
  return alert;
}

function appendAlertEvent(store, context, alert, action, details = {}) {
  const persistedAction = ['claimed', 'transferred', 'reopened'].includes(action)
    ? 'acknowledged'
    : action;
  store.alertEvents.unshift({
    id: `alert_event_${crypto.randomUUID()}`,
    alertId: alert.id,
    organizationId: alert.organizationId,
    actorUserId: context.actorUserId,
    action: persistedAction,
    details: {
      comment: boundedText(details.comment, 300),
      workflowAction: action,
      previousAssigneeUserId: details.previousAssigneeUserId || null,
      assigneeUserId: details.assigneeUserId || null
    },
    createdAt: now()
  });
}

function requireAlertPermission(context) {
  if (!hasPermission(context, PERMISSIONS.ALERT_MANAGE)
    && !isPlatformAdministrator(context)) {
    throw codedError('PERMISSION_DENIED');
  }
}

function ensureCollections(store) {
  store.alerts = Array.isArray(store.alerts) ? store.alerts : [];
  store.alertEvents = Array.isArray(store.alertEvents) ? store.alertEvents : [];
}

function ageMinutes(timestamp) {
  return (Date.now() - new Date(timestamp || 0).getTime()) / 60000;
}

function findScopedAlert(store, context, alertId) {
  return (store.alerts || []).find((item) => {
    return item.id === alertId
      && (isPlatformAdministrator(context)
        || item.organizationId === context.organizationId);
  });
}

function findEligibleAssignee(store, context, assigneeUserId) {
  const allowedIds = new Set(listAlertAssignees(store, context).map((item) => item.id));
  if (!allowedIds.has(String(assigneeUserId || ''))) return null;
  return (store.users || []).find((item) => item.id === assigneeUserId) || null;
}

function isAlertManager(user) {
  const roles = Array.isArray(user.roles) && user.roles.length
    ? user.roles
    : [user.role === 'admin' ? ROLES.ORGANIZATION_ADMIN : user.role === 'service'
      ? ROLES.FINANCE_OPERATOR : ROLES.ENTERPRISE_USER];
  if (roles.includes(ROLES.SYSTEM_ADMIN)) return true;
  const permissions = Array.isArray(user.permissions) && user.permissions.length
    ? user.permissions
    : [...new Set(roles.flatMap((role) => ROLE_PERMISSION_GRANTS[role] || []))];
  return permissions.includes(PERMISSIONS.ALERT_MANAGE);
}

function isPlatformAdministrator(context) {
  return Boolean(context?.roles?.includes(ROLES.SYSTEM_ADMIN));
}

function compareAlerts(left, right) {
  const stateOrder = { open: 0, acknowledged: 1, closed: 2 };
  const severityOrder = { critical: 0, warning: 1, info: 2 };
  return (stateOrder[left.status] ?? 9) - (stateOrder[right.status] ?? 9)
    || (severityOrder[left.severity] ?? 9) - (severityOrder[right.severity] ?? 9)
    || String(right.lastSeenAt).localeCompare(String(left.lastSeenAt));
}

function boundedText(value, maximumLength) {
  return String(value || '').slice(0, maximumLength);
}

function codedError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}
