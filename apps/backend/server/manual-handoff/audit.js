const HANDOFF_STATUSES = new Set([
  'pending_manual',
  'in_progress',
  'resolved',
  'closed',
  'cancelled'
]);

export function buildManualHandoffAuditDetails(input = {}) {
  return {
    manualHandoff: {
      operatorId: safeReference(input.operatorId, 160, 'system'),
      reasonCode: safeReference(input.reasonCode, 120, 'MANUAL_HANDOFF_REQUIRED'),
      reason: safeText(input.reason, 300),
      originalRequest: {
        requestType: safeReference(input.requestType, 120, 'unknown'),
        requestId: safeReference(input.requestId, 160, ''),
        resourceId: safeReference(input.resourceId, 160, ''),
        summary: safeText(input.summary, 300)
      },
      occurredAt: safeTimestamp(input.occurredAt),
      finalStatus: HANDOFF_STATUSES.has(String(input.finalStatus || ''))
        ? String(input.finalStatus)
        : 'pending_manual'
    }
  };
}

function safeReference(value, maximumLength, fallback) {
  const text = String(value || '')
    .trim()
    .replace(/[^A-Za-z0-9_.:/-]/g, '_')
    .slice(0, maximumLength);
  return text || fallback;
}

function safeText(value, maximumLength) {
  return String(value || '')
    .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/\b(?:authorization|cookie|token|apiKey|password)\s*[:=]\s*[^\s,，;；]+/gi, '$1=[redacted]')
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[redacted-email]')
    .replace(/\b[0-9A-Z]{15,20}\b/g, '[redacted-identifier]')
    .replace(/\b[A-Za-z0-9_-]{24,}\b/g, '[redacted-token]')
    .trim()
    .slice(0, maximumLength);
}

function safeTimestamp(value) {
  const timestamp = new Date(String(value || ''));
  return Number.isFinite(timestamp.getTime()) ? timestamp.toISOString() : new Date().toISOString();
}
