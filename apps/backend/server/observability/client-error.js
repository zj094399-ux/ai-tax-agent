import crypto from 'node:crypto';

import { incrementMetric, structuredLog } from './runtime.js';

const ALLOWED_CATEGORIES = new Set([
  'render_error',
  'window_error',
  'unhandled_rejection'
]);
const ALLOWED_BOUNDARIES = new Set(['global', 'window', 'workspace']);
const WORKSPACE_ROUTES = [
  '/app/internal/org-admin',
  '/app/internal',
  '/app/customer',
  '/app/platform',
  '/app'
];

export function createClientErrorRecorder({
  now = Date.now,
  windowMs = 60_000,
  maxPerWindow = 5,
  logger = structuredLog,
  increment = incrementMetric
} = {}) {
  const windows = new Map();
  const boundedWindowMs = Math.max(10_000, Math.min(300_000, Number(windowMs) || 60_000));
  const boundedMaximum = Math.max(1, Math.min(20, Number(maxPerWindow) || 5));

  return {
    record({
      actor,
      input = {},
      requestId = '',
      traceId = '',
      trustedContext = {}
    } = {}) {
      const actorUserId = String(actor?.id || '').trim();
      const organizationId = String(actor?.organizationId || '').trim();
      if (!actorUserId || !organizationId) {
        return { accepted: false, reason: 'CLIENT_ERROR_UNAUTHORIZED' };
      }

      const report = normalizeReport(input);
      if (!report) return { accepted: false, reason: 'CLIENT_ERROR_REPORT_INVALID' };
      const timestamp = Number(now()) || Date.now();
      const rateKey = `${organizationId}:${actorUserId}`;
      if (!consumeRateLimit(windows, rateKey, timestamp, boundedWindowMs, boundedMaximum)) {
        return { accepted: false, reason: 'CLIENT_ERROR_RATE_LIMITED' };
      }

      const fingerprintHex = crypto
        .createHash('sha256')
        .update(
          `${report.category}:${report.route}:${report.boundary}:${report.errorDigest || ''}`
        )
        .digest('hex')
        .slice(0, 32);
      const fingerprint = `fp_${fingerprintHex.match(/.{1,8}/g).join('-')}`;
      increment('frontend_error_total');
      logger('frontend_client_error', {
        requestId,
        traceId,
        sourceRequestId: report.sourceRequestId,
        clientEventId: report.clientEventId,
        organizationId,
        enterpriseId: trustedContext.enterpriseId,
        taskId: trustedContext.taskId,
        actorUserId,
        responsibleUserId: actorUserId,
        errorFingerprint: fingerprint,
        operation: `frontend.${report.category}:${report.route}`,
        resultStatus: 'failed',
        errorCode: `FRONTEND_${report.category.toUpperCase()}`
      });
      return {
        accepted: true,
        fingerprint,
        report: publicReport(report),
        trustedContext: normalizeTrustedContext(trustedContext)
      };
    }
  };
}

export async function processClientErrorReport({
  credential,
  authenticate,
  recorder,
  input,
  validateContext,
  onAccepted,
  requestId = '',
  traceId = ''
} = {}) {
  if (!credential || typeof authenticate !== 'function') {
    return { status: 401, body: { ok: false, error: 'UNAUTHORIZED' } };
  }
  let authenticated = null;
  try {
    authenticated = await authenticate(credential);
  } catch {
    authenticated = null;
  }
  if (!eligibleAuthenticatedSession(authenticated) || !recorder?.record) {
    return { status: 401, body: { ok: false, error: 'UNAUTHORIZED' } };
  }
  const normalizedReport = normalizeReport(input);
  if (!normalizedReport) {
    return {
      status: 400,
      body: { ok: false, error: 'CLIENT_ERROR_REPORT_INVALID' }
    };
  }
  const requestedContext = requestedBusinessContext(input);
  const trustedContext = await validateBusinessContext(
    authenticated.actor,
    requestedContext,
    validateContext
  );
  const result = recorder.record({
    actor: authenticated.actor,
    input,
    requestId,
    traceId,
    trustedContext
  });
  if (result.reason === 'CLIENT_ERROR_REPORT_INVALID') {
    return {
      status: 400,
      body: { ok: false, error: 'CLIENT_ERROR_REPORT_INVALID' }
    };
  }
  if (result.accepted === true && typeof onAccepted === 'function') {
    safelyNotify(onAccepted, {
      requestId,
      traceId,
      sourceRequestId: normalizedReport.sourceRequestId,
      organizationId: authenticated.actor.organizationId,
      enterpriseId: trustedContext.enterpriseId,
      taskId: trustedContext.taskId,
      actorUserId: authenticated.actor.id,
      responsibleUserId: authenticated.actor.id,
      clientEventId: normalizedReport.clientEventId,
      errorFingerprint: result.fingerprint || ''
    });
  }
  return {
    status: 202,
    body: {
      ok: true,
      accepted: result.accepted === true,
      ...(result.fingerprint ? { fingerprint: result.fingerprint } : {})
    }
  };
}

function normalizeReport(input) {
  const clientEventId = String(input?.clientEventId || '').trim();
  const category = String(input?.category || '').trim().toLowerCase();
  const boundary = String(input?.boundary || '').trim().toLowerCase();
  const route = normalizeWorkspaceRoute(input?.route);
  const sourceRequestId = normalizeOptionalIdentifier(input?.sourceRequestId);
  const errorDigest = normalizeErrorDigest(input?.errorDigest);
  if (!/^client_error_[A-Za-z0-9_-]{8,80}$/.test(clientEventId)
    || !ALLOWED_CATEGORIES.has(category)
    || !ALLOWED_BOUNDARIES.has(boundary)
    || !route
    || (input?.sourceRequestId && !sourceRequestId)
    || (input?.errorDigest && !errorDigest)) {
    return null;
  }
  return {
    clientEventId,
    category,
    boundary,
    route,
    sourceRequestId,
    errorDigest
  };
}

function normalizeWorkspaceRoute(value) {
  const raw = String(value || '').trim();
  if (!raw.startsWith('/') || raw.startsWith('//')) return '';
  const pathname = raw.split(/[?#]/, 1)[0].replace(/\/+$/, '') || '/';
  return WORKSPACE_ROUTES.find((route) => (
    pathname === route || pathname.startsWith(`${route}/`)
  )) || '';
}

function consumeRateLimit(windows, key, timestamp, windowMs, maximum) {
  const current = windows.get(key);
  if (!current || timestamp - current.startedAt >= windowMs) {
    if (windows.size >= 10_000) pruneWindows(windows, timestamp, windowMs);
    windows.set(key, { startedAt: timestamp, count: 1 });
    return true;
  }
  if (current.count >= maximum) return false;
  current.count += 1;
  return true;
}

function pruneWindows(windows, timestamp, windowMs) {
  for (const [key, entry] of windows) {
    if (timestamp - entry.startedAt >= windowMs) windows.delete(key);
  }
  if (windows.size < 10_000) return;
  for (const key of windows.keys()) {
    windows.delete(key);
    if (windows.size < 9_000) break;
  }
}

function eligibleAuthenticatedSession(authenticated) {
  return Boolean(
    authenticated?.actor
    && authenticated?.actor?.status === 'active'
    && authenticated?.session?.authenticationLevel === 'full'
  );
}

function requestedBusinessContext(input) {
  return {
    enterpriseId: normalizeOptionalIdentifier(input?.enterpriseId),
    taskId: normalizeOptionalIdentifier(input?.taskId)
  };
}

async function validateBusinessContext(actor, requested, validateContext) {
  const actorEnterpriseId = normalizeOptionalIdentifier(actor?.enterpriseId);
  const fallback = {
    enterpriseId: actorEnterpriseId,
    taskId: ''
  };
  if ((!requested.enterpriseId && !requested.taskId)
    || typeof validateContext !== 'function') {
    return fallback;
  }
  try {
    const validated = await validateContext(actor, requested);
    if (!validated) return fallback;
    return {
      enterpriseId: normalizeOptionalIdentifier(validated.enterpriseId)
        || actorEnterpriseId,
      taskId: normalizeOptionalIdentifier(validated.taskId)
    };
  } catch {
    return fallback;
  }
}

function normalizeTrustedContext(value) {
  return {
    enterpriseId: normalizeOptionalIdentifier(value?.enterpriseId),
    taskId: normalizeOptionalIdentifier(value?.taskId)
  };
}

function publicReport(report) {
  return {
    clientEventId: report.clientEventId,
    sourceRequestId: report.sourceRequestId,
    category: report.category,
    route: report.route,
    boundary: report.boundary
  };
}

function normalizeOptionalIdentifier(value) {
  const text = String(value || '').trim();
  return /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/.test(text) ? text : '';
}

function normalizeErrorDigest(value) {
  const text = String(value || '').trim().toLowerCase();
  return /^sha256:[a-f0-9]{64}$/.test(text) ? text : '';
}

function safelyNotify(callback, details) {
  try {
    Promise.resolve(callback(details)).catch(() => {});
  } catch {
    // Error reporting must never replace the user's original result.
  }
}
