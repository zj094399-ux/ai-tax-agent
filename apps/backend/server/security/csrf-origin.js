const UNSAFE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const DEFAULT_COOKIE_NAME = 'zhangling_session';
const UNAUTHENTICATED_MUTATION_PATHS = new Set([
  '/api/auth/login',
  '/api/auth/mfa/verify'
]);

export function isCookieAuthenticatedMutation(req, cookieName = DEFAULT_COOKIE_NAME) {
  if (!UNSAFE_METHODS.has(String(req?.method || '').toUpperCase())) return false;
  if (UNAUTHENTICATED_MUTATION_PATHS.has(requestPathname(req))) return false;
  if (String(req?.headers?.authorization || '').trim()) return false;
  return hasCookie(req?.headers?.cookie, cookieName);
}

function requestPathname(req) {
  const value = String(req?.url || '');
  if (!value) return '';
  try {
    return new URL(value, 'http://localhost').pathname;
  } catch {
    return '';
  }
}

export function validateCookieMutationOrigin(req, env = process.env) {
  if (!isCookieAuthenticatedMutation(req)) return { ok: true };

  const originHeader = String(req?.headers?.origin || '').trim();
  if (!originHeader) return { ok: false, error: 'CSRF_ORIGIN_REQUIRED' };

  let origin;
  try {
    origin = new URL(originHeader);
  } catch {
    return { ok: false, error: 'CSRF_ORIGIN_DENIED' };
  }
  if (origin.origin !== originHeader || origin.username || origin.password) {
    return { ok: false, error: 'CSRF_ORIGIN_DENIED' };
  }

  const trustedOrigins = parseTrustedOrigins(env.TRUSTED_WEB_ORIGINS);
  if (trustedOrigins.has(origin.origin)) return { ok: true };

  if (!isProduction(env)
    && isLoopbackHostname(origin.hostname)
    && isLoopbackHostname(requestHostname(req))) {
    return { ok: true };
  }
  return { ok: false, error: 'CSRF_ORIGIN_DENIED' };
}

export function parseTrustedOrigins(value) {
  const origins = new Set();
  for (const candidate of String(value || '').split(',')) {
    const text = candidate.trim();
    if (!text) continue;
    try {
      const url = new URL(text);
      if (url.origin !== text || url.username || url.password) continue;
      if (isProductionOrigin(url)) origins.add(url.origin);
    } catch {
      // Invalid entries are ignored and production readiness rejects an empty list.
    }
  }
  return origins;
}

function hasCookie(cookieHeader, name) {
  return String(cookieHeader || '').split(';').some((part) => {
    const separator = part.indexOf('=');
    return separator > 0 && part.slice(0, separator).trim() === name;
  });
}

function isProduction(env) {
  return String(env?.NODE_ENV || '').toLowerCase() === 'production'
    || String(env?.PRODUCTION_READINESS_REQUIRED || '').toLowerCase() === 'true';
}

function isProductionOrigin(url) {
  return url.protocol === 'https:' || isLoopbackHostname(url.hostname);
}

function requestHostname(req) {
  try {
    return new URL(`http://${String(req?.headers?.host || '')}`).hostname;
  } catch {
    return '';
  }
}

function isLoopbackHostname(hostname) {
  const normalized = String(hostname || '').toLowerCase();
  return normalized === 'localhost' || normalized === '127.0.0.1' || normalized === '[::1]';
}
