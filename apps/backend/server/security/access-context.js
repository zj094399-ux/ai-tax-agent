import crypto from 'node:crypto';
import {
  PERMISSIONS,
  ROLES,
  ROLE_PERMISSION_GRANTS
} from '../db/statuses.js';

const LEGACY_ROLE_MAP = Object.freeze({
  admin: ROLES.ORGANIZATION_ADMIN,
  service: ROLES.FINANCE_OPERATOR,
  customer: ROLES.ENTERPRISE_USER
});

export function buildTrustedAccessContext(store, actor, sessionId = null) {
  if (!actor || actor.status === 'disabled') return null;
  const organizationId = actor.organizationId || actor.tenantId;
  const organization = (store.organizations || []).find((item) => item.id === organizationId);
  if (organization?.status === 'disabled' || organization?.deletedAt) return null;
  const roles = Array.isArray(actor.roles) && actor.roles.length
    ? actor.roles
    : [LEGACY_ROLE_MAP[actor.role] || ROLES.ENTERPRISE_USER];
  const elevated = roles.includes(ROLES.SYSTEM_ADMIN) || roles.includes(ROLES.ORGANIZATION_ADMIN);
  const grants = (store.userEnterpriseAccess || []).filter((grant) => {
    return grant.organizationId === organizationId && grant.userId === actor.id;
  });
  const allowedEnterpriseIds = elevated
    ? (store.enterprises || [])
      .filter((enterprise) => enterprise.organizationId === organizationId && enterprise.status !== 'disabled' && !enterprise.deletedAt)
      .map((enterprise) => enterprise.id)
    : grants.map((grant) => grant.enterpriseId);
  const permissions = Array.isArray(actor.permissions) && actor.permissions.length
    ? actor.permissions
    : [...new Set(roles.flatMap((role) => ROLE_PERMISSION_GRANTS[role] || []))];
  return {
    actorUserId: actor.id,
    organizationId,
    roles,
    permissions,
    allowedEnterpriseIds: [...new Set(allowedEnterpriseIds)],
    sessionId
  };
}

export function hasPermission(context, permission) {
  return Boolean(context?.permissions?.includes(permission));
}

export function requireAnyPermission(context, permissions) {
  return permissions.some((permission) => hasPermission(context, permission));
}

export { PERMISSIONS };

export function canAccessEnterprise(store, context, enterpriseId, requiredRoles = []) {
  if (!context || !enterpriseId) return false;
  if (requiredRoles.length && !requiredRoles.some((role) => context.roles.includes(role))) return false;
  const enterprise = (store.enterprises || []).find((item) => {
    return item.id === enterpriseId
      && item.organizationId === context.organizationId
      && item.status !== 'disabled'
      && !item.deletedAt;
  });
  return Boolean(enterprise && context.allowedEnterpriseIds.includes(enterpriseId));
}

export function appendAuthorizationAudit(store, {
  context,
  enterpriseId = null,
  action,
  resourceType,
  resourceId = null,
  result = 'denied',
  details = {}
}) {
  store.auditLogs = Array.isArray(store.auditLogs) ? store.auditLogs : [];
  const organizationId = context?.organizationId || store.organizations?.[0]?.id || 'unknown';
  store.auditLogs.unshift({
    id: `audit_${crypto.randomUUID()}`,
    tenantId: organizationId,
    organizationId,
    enterpriseId,
    actorId: context?.actorUserId || 'unknown',
    actorUserId: context?.actorUserId || 'unknown',
    sessionId: context?.sessionId || null,
    ipAddress: context?.ipAddress || '',
    userAgent: context?.userAgent || '',
    requestId: context?.requestId || null,
    action,
    resourceType,
    resourceId,
    result,
    detail: sanitizeAuditDetails({ requestId: context?.requestId || null, ...details }),
    createdAt: new Date().toISOString()
  });
}

function sanitizeAuditDetails(value) {
  const sanitized = JSON.stringify(value ?? {})
    .replace(/("(?:password|token|apiKey|cookie|authorization)"\s*:\s*)"[^"]*"/gi, '$1"[redacted]"')
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[redacted-email]')
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]{8,}/gi, 'Bearer [redacted]')
    .replace(/\b(?:Bearer\s+)?[a-f0-9]{32,}\b/gi, '[redacted-token]');
  if (sanitized.length <= 1000) return sanitized;
  try {
    const parsed = JSON.parse(sanitized);
    if (parsed.manualHandoff && typeof parsed.manualHandoff === 'object') {
      return JSON.stringify({
        requestId: boundedAuditText(parsed.requestId, 64),
        manualHandoff: compactManualHandoff(parsed.manualHandoff),
        truncated: true
      });
    }
  } catch {
    // Fall through to a bounded, valid JSON preview.
  }
  return JSON.stringify({
    truncated: true,
    preview: sanitized.slice(0, 700)
  });
}

function compactManualHandoff(handoff) {
  const originalRequest = handoff.originalRequest && typeof handoff.originalRequest === 'object'
    ? handoff.originalRequest
    : {};
  return {
    operatorId: boundedAuditText(handoff.operatorId, 64),
    reasonCode: boundedAuditText(handoff.reasonCode, 64),
    reason: boundedAuditText(handoff.reason, 120),
    originalRequest: {
      requestType: boundedAuditText(originalRequest.requestType, 48),
      requestId: boundedAuditText(originalRequest.requestId, 64),
      resourceId: boundedAuditText(originalRequest.resourceId, 64),
      summary: boundedAuditText(originalRequest.summary, 120)
    },
    occurredAt: boundedAuditText(handoff.occurredAt, 40),
    finalStatus: boundedAuditText(handoff.finalStatus, 32)
  };
}

function boundedAuditText(value, maximumLength) {
  return String(value ?? '').slice(0, maximumLength);
}
