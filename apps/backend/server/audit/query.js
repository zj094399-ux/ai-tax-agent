import { PERMISSIONS } from '../db/statuses.js';
import { hasPermission } from '../security/access-context.js';

export function listAuditLogsForContext(store, context, {
  enterpriseId,
  action,
  result,
  page = 1,
  pageSize = 50,
  sortDirection = 'desc'
} = {}) {
  if (!hasPermission(context, PERMISSIONS.AUDIT_READ)) throw codedError('PERMISSION_DENIED');
  if (enterpriseId && !context.allowedEnterpriseIds.includes(enterpriseId)) {
    throw codedError('AUDIT_SCOPE_DENIED');
  }
  if (!['asc', 'desc'].includes(sortDirection)) throw codedError('INVALID_SORT_DIRECTION');
  const safePage = boundedInteger(page, 1, 100000, 'PAGE');
  const safePageSize = boundedInteger(pageSize, 1, 100, 'PAGE_SIZE');
  const logs = (store.auditLogs || []).filter((log) => {
    return (log.organizationId || log.tenantId) === context.organizationId
      && (!log.enterpriseId || context.allowedEnterpriseIds.includes(log.enterpriseId))
      && (!enterpriseId || log.enterpriseId === enterpriseId)
      && (!action || log.action === action)
      && (!result || log.result === result);
  }).map((log) => ({
    ...log,
    detail: sanitizeDetail(log.detail),
    details: undefined
  }));
  logs.sort((left, right) => {
    const comparison = String(left.createdAt || '').localeCompare(String(right.createdAt || ''));
    return sortDirection === 'asc' ? comparison : -comparison;
  });
  const offset = (safePage - 1) * safePageSize;
  return {
    items: logs.slice(offset, offset + safePageSize),
    total: logs.length,
    page: safePage,
    pageSize: safePageSize
  };
}

function sanitizeDetail(value) {
  return String(value || '')
    .replace(/("(?:password|token|apiKey|cookie|authorization)"\s*:\s*)"[^"]*"/gi, '$1"[redacted]"')
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[redacted-email]')
    .replace(/\b(?:Bearer\s+)?[a-f0-9]{32,}\b/gi, '[redacted-token]')
    .slice(0, 1000);
}

function boundedInteger(value, minimum, maximum, field) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < minimum || number > maximum) {
    throw codedError(`INVALID_${field}`);
  }
  return number;
}

function codedError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}
