import { CapacityBusyError } from './admission-controller.js';

export const APPROVAL_REVIEW_PERMISSION = 'approval.review';

export const CRITICAL_ROUTE_PERMISSIONS = new Map([
  ['POST /api/approvals/review', APPROVAL_REVIEW_PERMISSION],
  ['POST /api/accounting/voucher-drafts/approve', 'accounting.review'],
  ['POST /api/accounting/voucher-drafts/review', 'accounting.review'],
  ['POST /api/accounting/vouchers/request-posting', 'accounting.post'],
  ['POST /api/accounting/posting-requests/review', 'accounting.review'],
  ['POST /api/accounting/vouchers/post', 'accounting.post'],
  ['POST /api/accounting/filing-receipts/archive', 'accounting.review'],
  ['GET /api/metrics', 'audit.read']
]);

export async function resolveAdmissionLane(request = {}, deps = {}) {
  const method = String(request.method || '').trim().toUpperCase();
  const pathname = normalizedPathname(request.pathname);
  const permission = CRITICAL_ROUTE_PERMISSIONS.get(`${method} ${pathname}`);
  if (!permission || typeof deps.authenticate !== 'function' || typeof deps.permissionCheck !== 'function') {
    return 'standard';
  }
  let authenticated;
  try {
    authenticated = await deps.authenticate(request.credential);
  } catch {
    return 'standard';
  }
  const actor = authenticated?.actor;
  if (!actor
    || authenticated?.session?.authenticationLevel !== 'full'
    || actor.mustChangePassword
    || actor.status === 'disabled') {
    return 'standard';
  }
  try {
    return deps.permissionCheck(actor, permission, { method, pathname }) ? 'critical' : 'standard';
  } catch {
    return 'standard';
  }
}

export function createRequestAdmission({
  profile,
  controller,
  authenticate,
  permissionCheck,
  onCompletion = () => {},
  onRejection = () => {},
  logger = () => {}
} = {}) {
  const admissionEnabled = profile?.admissionEnabled === true;
  if (admissionEnabled && typeof controller?.run !== 'function') {
    throw new TypeError('admission controller is required when admission is enabled');
  }

  async function run(request = {}, work) {
    if (typeof work !== 'function') throw new TypeError('request work must be a function');
    if (!admissionEnabled) return work();
    const lane = request.pathname === '/internal/capacity/hold'
      && ['critical', 'standard'].includes(request.validatedSyntheticLane)
      ? request.validatedSyntheticLane
      : await resolveAdmissionLane(request, { authenticate, permissionCheck });
    const routeTemplate = safeRouteTemplate(request.routeTemplate || request.pathname);
    try {
      return await controller.run({
        lane,
        signal: request.signal,
        routeTemplate
      }, async ({ waitMs = 0 } = {}) => {
        const startedAt = Date.now();
        try {
          return await work();
        } finally {
          safelyCall(onCompletion, {
            lane,
            routeTemplate,
            waitMs: boundedNumber(waitMs),
            durationMs: boundedNumber(Date.now() - startedAt)
          });
        }
      });
    } catch (error) {
      if (!(error instanceof CapacityBusyError) && error?.code !== 'SYSTEM_CAPACITY_BUSY') throw error;
      const fields = {
        lane,
        routeTemplate,
        reason: safeReason(error.reason),
        waitMs: boundedNumber(error.waitMs)
      };
      safelyCall(onRejection, fields);
      safelyCall(logger, 'request_admission_rejected', fields);
      throw error;
    }
  }

  return Object.freeze({
    run,
    retryAfterSeconds: Number(profile?.admission?.retryAfterSeconds || 5)
  });
}

export function writeCapacityBusyResponse(res, error, {
  retryAfterSeconds = 5,
  traceId = ''
} = {}) {
  const body = JSON.stringify({
    ok: false,
    error: 'SYSTEM_CAPACITY_BUSY',
    message: '系统繁忙，请稍后重试',
    retryable: true,
    traceId: String(traceId || '').slice(0, 120)
  });
  res.writeHead(503, {
    'content-type': 'application/json; charset=utf-8',
    'x-content-type-options': 'nosniff',
    'cache-control': 'no-store',
    'retry-after': String(Math.max(1, Math.round(Number(retryAfterSeconds) || 5))),
    'content-length': Buffer.byteLength(body)
  });
  res.end(body);
  return error;
}

export function safeRouteTemplate(pathname) {
  const normalized = normalizedPathname(pathname);
  if ([...CRITICAL_ROUTE_PERMISSIONS.keys()].some((key) => key.endsWith(` ${normalized}`))) {
    return normalized;
  }
  const match = normalized.match(/^\/api\/([a-z0-9-]+)/i);
  if (match) return `/api/${match[1].toLowerCase()}/*`;
  return normalized.startsWith('/health') ? '/health/*' : 'other';
}

function normalizedPathname(value) {
  const pathname = String(value || '').split('?')[0].trim();
  return pathname.startsWith('/') && pathname.length <= 512 ? pathname : '';
}

function safeReason(value) {
  const reason = String(value || 'capacity_unavailable');
  return ['queue_full', 'queue_timeout', 'aborted', 'capacity_unavailable'].includes(reason)
    ? reason
    : 'capacity_unavailable';
}

function boundedNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(0, Math.round(number)) : 0;
}

function safelyCall(callback, ...args) {
  try {
    callback(...args);
  } catch {
    // Metrics and logging must not change the public request result.
  }
}
