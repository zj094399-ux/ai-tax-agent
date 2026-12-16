import dns from 'node:dns/promises';
import { createHash, randomUUID } from 'node:crypto';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { executeProviderOperation } from './external-provider-runtime.js';
import { resolveCredentialReference } from './credentials.js';
import { isForbiddenTargetAddress } from './config.js';
import {
  normalizeCorrelationId,
  normalizedTelemetryContext,
  normalizeOperationalLabel,
  sanitizeTelemetryText,
  sanitizeTelemetryValue
} from '../observability/sanitization.js';

const MAX_ALERTS_PER_DISPATCH = 50;

export function getAlertProviderStatus(env = process.env) {
  const reference = String(env.ALERT_WEBHOOK_URL_REF || '').trim();
  const provider = normalizeProvider(env.ALERT_PROVIDER, env.ALERT_WEBHOOK_URL, reference);
  const production = isProductionRuntime(env);
  const validReference = isCredentialReference(reference);
  const legacyUrlConfigured = !production && isHttpsUrl(env.ALERT_WEBHOOK_URL);
  const endpointConfigured = validReference || legacyUrlConfigured;
  const approvedHostnames = parseApprovedHostnames(env.ALERT_WEBHOOK_APPROVED_HOSTNAMES);
  const allowlistReason = production && endpointConfigured
    ? !approvedHostnames.valid
      ? 'ALERT_WEBHOOK_HOST_ALLOWLIST_INVALID'
      : !approvedHostnames.values.length
        ? 'ALERT_WEBHOOK_HOST_ALLOWLIST_REQUIRED'
        : ''
    : '';
  const configured = provider === 'https_webhook' && endpointConfigured && !allowlistReason;
  const reason = provider === 'https_webhook' && reference && !validReference
      ? 'ALERT_WEBHOOK_REFERENCE_INVALID'
      : provider === 'https_webhook' && production && Boolean(String(env.ALERT_WEBHOOK_URL || '').trim())
        ? 'ALERT_WEBHOOK_REFERENCE_REQUIRED'
        : allowlistReason
          || (configured ? 'PROVIDER_VALIDATION_PENDING' : 'ALERT_PROVIDER_NOT_CONFIGURED');
  return {
    capability: 'alerting',
    provider,
    configured,
    productionReady: false,
    reason
  };
}

export function createAlertProvider({
  env = process.env,
  fetchImpl = globalThis.fetch,
  requestImpl = pinnedHttpsRequest,
  credentialResolver = resolveCredentialReference,
  lookup = dns.lookup,
  dispatchIdFactory = randomUUID
} = {}) {
  const status = getAlertProviderStatus(env);
  const production = isProductionRuntime(env);
  const transportAvailable = production
    ? typeof requestImpl === 'function'
    : typeof fetchImpl === 'function';
  if (!status.configured || !transportAvailable) {
    return {
      status: () => status,
      dispatch: async () => ({
        sent: false,
        reason: status.reason,
        manualActionRequired: true
      })
    };
  }

  return {
    status: () => status,
    async dispatch(alerts = []) {
      const safeAlerts = (Array.isArray(alerts) ? alerts : [])
        .slice(0, MAX_ALERTS_PER_DISPATCH)
        .map((alert) => normalizeAlert(alert, env));
      if (!safeAlerts.length) return { sent: false, reason: 'NO_ACTIVE_ALERTS' };
      const endpointValue = await resolveAlertEndpoint(env, credentialResolver);
      if (!endpointValue) {
        return {
          sent: false,
          reason: 'ALERT_WEBHOOK_REFERENCE_UNRESOLVED',
          manualActionRequired: true,
          errorCode: 'ALERT_WEBHOOK_REFERENCE_UNRESOLVED',
          attemptCount: 0
        };
      }
      const endpoint = new URL(endpointValue);
      const targetValidation = await validateAlertTarget(endpoint, env, lookup);
      if (!targetValidation.ok) {
        return {
          sent: false,
          reason: targetValidation.errorCode,
          manualActionRequired: true,
          errorCode: targetValidation.errorCode,
          attemptCount: 0
        };
      }
      const generatedAt = new Date().toISOString();
      const dispatchId = buildDispatchId(dispatchIdFactory, {
        generatedAt,
        alerts: safeAlerts
      });
      const payload = JSON.stringify(sanitizeTelemetryValue({
        dispatchId,
        service: 'zhangling-ai',
        environment: normalizeOperationalLabel(
          env.ZHANGLING_DEPLOYMENT_TARGET || env.NODE_ENV,
          'unknown'
        ),
        release: normalizeOperationalLabel(
          env.RELEASE_TAG || env.APP_RELEASE || env.GIT_SHA,
          'unknown'
        ),
        generatedAt,
        alerts: safeAlerts
      }));
      const requestOptions = {
        method: 'POST',
        redirect: 'manual',
        headers: {
          'content-type': 'application/json',
          'Idempotency-Key': dispatchId
        },
        body: payload
      };
      const operation = await executeProviderOperation({
        errorNamespace: 'ALERT_PROVIDER',
        provider: 'https_webhook',
        operation: 'dispatch',
        timeoutMs: env.ALERT_PROVIDER_TIMEOUT_MS || 3000,
        maxRetries: env.ALERT_PROVIDER_MAX_RETRIES || 1,
        invoke: ({ signal }) => production
          ? requestImpl(endpoint, {
            ...requestOptions,
            signal,
            pinnedAddress: targetValidation.address,
            pinnedFamily: targetValidation.family,
            tlsServername: endpoint.hostname
          })
          : fetchImpl(endpoint, { ...requestOptions, signal }),
        validateResult: (response) => response?.ok === true && Number(response?.status) >= 200
          && Number(response?.status) < 300
      });
      if (!operation.ok) {
        return {
          sent: false,
          reason: operation.errorCode,
          manualActionRequired: true,
          errorCode: operation.errorCode,
          attemptCount: operation.attemptCount
        };
      }
      const response = operation.result;
      return {
        sent: true,
        count: safeAlerts.length,
        provider: 'https_webhook',
        receiptId: normalizeCorrelationId(response.headers?.get?.('x-request-id'))
      };
    }
  };
}

function normalizeProvider(value, endpoint, reference) {
  const configured = String(value || '').trim().toLowerCase();
  if (configured === 'https_webhook') return configured;
  if (!configured && (String(endpoint || '').trim() || String(reference || '').trim())) {
    return 'https_webhook';
  }
  return 'disabled';
}

function normalizeAlert(alert = {}, env = process.env) {
  const code = stableAlertCode(alert.code);
  const {
    release: _release,
    environment: _environment,
    ...correlation
  } = normalizedTelemetryContext(alert, env);
  const acknowledgementMinutes = boundedNumber(
    alert.sla?.acknowledgeWithinMinutes
      ?? alert.acknowledgeWithinMinutes
      ?? env.ALERT_ACK_SLA_MINUTES,
    1,
    10_080,
    15
  );
  const resolutionMinutes = Math.max(acknowledgementMinutes, boundedNumber(
    alert.sla?.resolveWithinMinutes
      ?? alert.resolveWithinMinutes
      ?? env.ALERT_RESOLUTION_SLA_MINUTES,
    1,
    43_200,
    60
  ));
  const sourceRequestId = normalizeCorrelationId(alert.sourceRequestId);
  const clientEventId = normalizeCorrelationId(alert.clientEventId);
  const errorFingerprint = normalizeCorrelationId(alert.errorFingerprint);
  return {
    code,
    severity: safeSeverity(alert.severity),
    value: finiteNumber(alert.value),
    threshold: finiteNumber(alert.threshold),
    ...correlation,
    ...(sourceRequestId ? { sourceRequestId } : {}),
    ...(clientEventId ? { clientEventId } : {}),
    ...(errorFingerprint ? { errorFingerprint } : {}),
    owner: safeOperationalText(
      alert.owner
        || env.ALERT_DEFAULT_OWNER
        || correlation.responsibleUserId
        || 'platform_operations',
      80,
      'platform_operations'
    ),
    sla: {
      acknowledgeWithinMinutes: acknowledgementMinutes,
      resolveWithinMinutes: resolutionMinutes
    },
    runbook: safeOperationalText(
      alert.runbook || env.ALERT_DEFAULT_RUNBOOK || `runtime-alerts/${code.toLowerCase()}`,
      240,
      `runtime-alerts/${code.toLowerCase()}`
    )
  };
}

function finiteNumber(value) {
  const number = Number(value || 0);
  return Number.isFinite(number) ? number : 0;
}

async function resolveAlertEndpoint(env, credentialResolver) {
  const reference = String(env.ALERT_WEBHOOK_URL_REF || '').trim();
  if (reference) {
    if (!isCredentialReference(reference) || typeof credentialResolver !== 'function') return '';
    try {
      const value = await credentialResolver(reference, {
        secretRoot: env.P3_SECRET_ROOT
      });
      return isHttpsUrl(value) ? String(value).trim() : '';
    } catch {
      return '';
    }
  }
  if (!isProductionRuntime(env) && isHttpsUrl(env.ALERT_WEBHOOK_URL)) {
    return String(env.ALERT_WEBHOOK_URL).trim();
  }
  return '';
}

function isCredentialReference(value) {
  return /^file:[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/.test(String(value || ''));
}

function isProductionRuntime(env) {
  return String(env.NODE_ENV || '').trim().toLowerCase() === 'production'
    || String(env.APP_ENV || '').trim().toLowerCase() === 'production'
    || ['production', 'hongkong-gray', 'hk-gray'].includes(
      String(env.ZHANGLING_DEPLOYMENT_TARGET || '').trim().toLowerCase()
    );
}

async function validateAlertTarget(endpoint, env, lookup) {
  if (!isProductionRuntime(env)) return { ok: true };
  const approved = parseApprovedHostnames(env.ALERT_WEBHOOK_APPROVED_HOSTNAMES);
  if (!approved.valid || !approved.values.includes(endpoint.hostname.toLowerCase())) {
    return { ok: false, errorCode: 'ALERT_WEBHOOK_HOST_NOT_APPROVED' };
  }
  if (typeof lookup !== 'function') {
    return { ok: false, errorCode: 'ALERT_WEBHOOK_DNS_LOOKUP_FAILED' };
  }
  let records;
  try {
    records = await lookup(endpoint.hostname, { all: true, verbatim: true });
  } catch {
    return { ok: false, errorCode: 'ALERT_WEBHOOK_DNS_LOOKUP_FAILED' };
  }
  if (!Array.isArray(records) || !records.length
    || records.some((record) => isForbiddenTargetAddress(record?.address))) {
    return { ok: false, errorCode: 'ALERT_WEBHOOK_TARGET_ADDRESS_FORBIDDEN' };
  }
  const selected = records[0];
  return {
    ok: true,
    address: selected.address,
    family: net.isIP(selected.address)
  };
}

function buildDispatchId(factory, payload) {
  let candidate = '';
  try {
    candidate = normalizeCorrelationId(factory?.());
    if (candidate && sanitizeTelemetryText(candidate) === candidate) return candidate;
  } catch {
    // Fall through to a deterministic, non-secret digest.
  }
  const digest = createHash('sha256')
    .update(candidate || JSON.stringify(payload))
    .digest('hex')
    .slice(0, 40);
  return `alert_${digest.match(/.{8}/g).join('_')}`;
}

function pinnedHttpsRequest(endpoint, options = {}) {
  return new Promise((resolve, reject) => {
    const address = String(options.pinnedAddress || '').trim();
    const family = net.isIP(address);
    const servername = String(options.tlsServername || endpoint.hostname || '').trim();
    if (!family || isForbiddenTargetAddress(address) || servername !== endpoint.hostname) {
      const error = new Error('alert target validation failed');
      error.code = 'ALERT_WEBHOOK_TARGET_ADDRESS_FORBIDDEN';
      reject(error);
      return;
    }
    const request = https.request(endpoint, {
      method: options.method,
      headers: options.headers,
      signal: options.signal,
      redirect: 'manual',
      rejectUnauthorized: true,
      servername,
      checkServerIdentity: (_hostname, certificate) => (
        tls.checkServerIdentity(servername, certificate)
      ),
      lookup: (_hostname, _lookupOptions, callback) => {
        callback(null, address, family);
      }
    }, (response) => {
      response.resume();
      resolve({
        ok: Number(response.statusCode) >= 200 && Number(response.statusCode) < 300,
        status: Number(response.statusCode || 0),
        headers: {
          get(name) {
            const value = response.headers[String(name || '').toLowerCase()];
            return Array.isArray(value) ? value[0] || null : value || null;
          }
        }
      });
    });
    request.once('error', reject);
    request.end(options.body);
  });
}

function parseApprovedHostnames(value) {
  const raw = String(value || '').trim();
  if (!raw) return { values: [], valid: true };
  const entries = raw.split(',').map((entry) => entry.trim().toLowerCase());
  const valid = entries.every(isApprovedHostname);
  return {
    values: valid ? [...new Set(entries)] : [],
    valid
  };
}

function isApprovedHostname(value) {
  if (!value || value === 'localhost' || value.endsWith('.localhost') || net.isIP(value)) return false;
  if (value.length > 253 || value.includes('*')) return false;
  return value.split('.').every((label) => (
    label.length > 0
    && label.length <= 63
    && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label)
  ));
}

function stableAlertCode(value) {
  const code = String(value || '').trim().toUpperCase();
  return /^[A-Z][A-Z0-9_]{0,119}$/.test(code) ? code : 'ALERT_UNKNOWN';
}

function safeSeverity(value) {
  const severity = String(value || '').trim().toLowerCase();
  return ['info', 'warning', 'critical'].includes(severity) ? severity : 'critical';
}

function safeOperationalText(value, maximumLength, fallback) {
  const original = String(value || '').trim().slice(0, maximumLength);
  const safe = sanitizeTelemetryText(original);
  return safe && safe === original ? safe : fallback;
}

function boundedNumber(value, minimum, maximum, fallback) {
  const number = Number(value);
  return Number.isFinite(number)
    ? Math.max(minimum, Math.min(maximum, Math.trunc(number)))
    : fallback;
}

function isHttpsUrl(value) {
  try {
    const url = new URL(String(value || ''));
    return url.protocol === 'https:' && !url.username && !url.password;
  } catch {
    return false;
  }
}
