import dns from 'node:dns/promises';
import crypto from 'node:crypto';
import {
  isForbiddenTargetAddress,
  resolveProviderConfig
} from './config.js';
import { resolveCredentialReference } from './credentials.js';

const SAFE_RESPONSE_FIELDS = Object.freeze([
  'success',
  'code',
  'message',
  'sandboxReference',
  'status',
  'result',
  'requestId'
]);

export class SandboxProviderAdapter {
  constructor({
    domain,
    settings,
    env = process.env,
    fetchImpl = fetch,
    lookup = dns.lookup,
    credentialResolver = (reference) => resolveCredentialReference(reference, {
      secretRoot: env.P3_SECRET_ROOT
    })
  }) {
    this.domain = domain;
    this.config = resolveProviderConfig(domain, settings, env);
    this.fetchImpl = fetchImpl;
    this.lookup = lookup;
    this.credentialResolver = credentialResolver;
    this.circuit = { failures: 0, openUntil: 0 };
  }

  status() {
    return {
      domain: this.domain,
      mode: this.config.mode || 'production_disabled',
      provider: this.config.provider,
      environment: 'sandbox',
      ready: this.config.ready,
      errorCode: this.config.ready ? null : this.config.errorCode,
      circuitOpen: Date.now() < this.circuit.openUntil
    };
  }

  async execute({ operation, payload, idempotencyKey, requestId, traceId }) {
    const startedAt = new Date().toISOString();
    if (!this.config.ready) return failure(this.config.errorCode, false, this.config, startedAt);
    if (!idempotencyKey) return failure('IDEMPOTENCY_KEY_REQUIRED', false, this.config, startedAt);
    if (this.config.mode === 'local_mock') {
      return {
        ok: true,
        externalApiCalled: false,
        provider: 'local_mock',
        providerRequestId: `local-${requestId || idempotencyKey}`.slice(0, 160),
        environment: 'sandbox',
        mode: 'local_mock',
        startedAt,
        finishedAt: new Date().toISOString(),
        responseSummary: {
          success: true,
          status: 'local_mock_completed',
          message: '本地虚构沙箱完成，不产生正式业务效力'
        },
        auditSummary: {
          domain: this.domain,
          operation,
          fieldCount: Object.keys(payload || {}).length
        }
      };
    }
    if (Date.now() < this.circuit.openUntil) {
      return failure('PROVIDER_CIRCUIT_OPEN', false, this.config, startedAt);
    }
    const validation = await this.validateNetworkTarget(this.config.endpoint);
    if (!validation.ok) return failure(validation.errorCode, false, this.config, startedAt);
    return this.callVendor({
      operation,
      payload,
      idempotencyKey,
      requestId,
      traceId,
      startedAt
    });
  }

  async validateNetworkTarget(url) {
    if (!(url instanceof URL) || url.protocol !== 'https:') {
      return { ok: false, errorCode: 'VENDOR_HTTPS_REQUIRED' };
    }
    if (!this.config.approvedHostnames.includes(url.hostname.toLowerCase())) {
      return { ok: false, errorCode: 'VENDOR_HOST_NOT_APPROVED' };
    }
    let records;
    try {
      records = await this.lookup(url.hostname, { all: true, verbatim: true });
    } catch {
      return { ok: false, errorCode: 'VENDOR_DNS_LOOKUP_FAILED' };
    }
    if (!Array.isArray(records) || !records.length
      || records.some((record) => isForbiddenTargetAddress(record.address))) {
      return { ok: false, errorCode: 'VENDOR_TARGET_ADDRESS_FORBIDDEN' };
    }
    return { ok: true };
  }

  async callVendor({ operation, payload, idempotencyKey, requestId, traceId, startedAt }) {
    const timeoutMs = this.config.connectTimeoutMs + this.config.readTimeoutMs;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let externalApiCalled = false;
    try {
      const credential = await this.credentialResolver(this.config.credentialRef);
      if (!credential) return failure('VENDOR_CREDENTIAL_UNAVAILABLE', false, this.config, startedAt);
      const requestBody = JSON.stringify({
        environment: 'sandbox',
        domain: this.domain,
        operation,
        payload: sanitizeValue(payload)
      });
      const requestSignature = crypto.createHmac('sha256', credential)
        .update(`${idempotencyKey}.${requestBody}`)
        .digest('hex');
      let response;
      for (let attempt = 0; attempt <= this.config.maxRetries; attempt += 1) {
        externalApiCalled = true;
        response = await this.fetchImpl(this.config.endpoint, {
          method: 'POST',
          redirect: 'manual',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${credential}`,
            'x-idempotency-key': idempotencyKey,
            'x-request-id': requestId || '',
            'x-trace-id': traceId || '',
            'x-sandbox-signature': requestSignature
          },
          body: requestBody,
          signal: controller.signal
        });
        if (![429].includes(response.status) && response.status < 500) break;
        if (attempt >= this.config.maxRetries) break;
        await delay(Math.min(100 * (2 ** attempt), 500));
      }
      if (response.status >= 300 && response.status < 400) {
        this.recordFailure();
        return failure('VENDOR_REDIRECT_BLOCKED', true, this.config, startedAt);
      }
      const body = await readLimitedJson(response, this.config.maxResponseBytes);
      if (!response.ok) {
        this.recordFailure();
        return {
          ...failure(mapHttpError(response.status), true, this.config, startedAt),
          responseSummary: summarizeResponse(body)
        };
      }
      this.circuit.failures = 0;
      return {
        ok: true,
        externalApiCalled: true,
        provider: this.config.provider,
        providerRequestId: String(
          response.headers.get('x-request-id') || body.requestId || body.sandboxReference || ''
        ).slice(0, 160),
        environment: 'sandbox',
        mode: 'vendor_sandbox',
        startedAt,
        finishedAt: new Date().toISOString(),
        responseSummary: summarizeResponse(body),
        auditSummary: {
          domain: this.domain,
          operation,
          responseStatus: response.status
        }
      };
    } catch (error) {
      this.recordFailure();
      const code = error.name === 'AbortError'
        ? 'VENDOR_TIMEOUT_UNKNOWN'
        : error.code === 'RESPONSE_TOO_LARGE'
          ? 'VENDOR_RESPONSE_TOO_LARGE'
          : error.code === 'INVALID_VENDOR_JSON'
            ? 'VENDOR_RESPONSE_INVALID_JSON'
            : 'VENDOR_REQUEST_FAILED';
      return failure(code, externalApiCalled, this.config, startedAt, sanitizeError(error));
    } finally {
      clearTimeout(timer);
    }
  }

  recordFailure() {
    this.circuit.failures += 1;
    if (this.circuit.failures >= 3) this.circuit.openUntil = Date.now() + 30000;
  }
}

export class InvoiceProviderAdapter extends SandboxProviderAdapter {
  constructor(options) {
    super({ ...options, domain: 'invoice' });
  }
}

export class TaxProviderAdapter extends SandboxProviderAdapter {}

export class SocialSecurityProviderAdapter extends SandboxProviderAdapter {
  constructor(options) {
    super({ ...options, domain: 'social_security' });
  }
}

export class HousingFundProviderAdapter extends SandboxProviderAdapter {
  constructor(options) {
    super({ ...options, domain: 'housing_fund' });
  }
}

export function createProviderAdapter(domain, options = {}) {
  if (domain === 'invoice') return new InvoiceProviderAdapter(options);
  if (domain === 'social_security') return new SocialSecurityProviderAdapter(options);
  if (domain === 'housing_fund') return new HousingFundProviderAdapter(options);
  return new TaxProviderAdapter({ ...options, domain });
}

async function readLimitedJson(response, maxBytes) {
  const chunks = [];
  let total = 0;
  if (!response.body) return {};
  for await (const chunk of response.body) {
    total += chunk.length;
    if (total > maxBytes) {
      const error = new Error('response exceeds configured limit');
      error.code = 'RESPONSE_TOO_LARGE';
      throw error;
    }
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    const error = new Error('invalid vendor json');
    error.code = 'INVALID_VENDOR_JSON';
    throw error;
  }
}

function failure(errorCode, externalApiCalled, config, startedAt, errorMessage = '') {
  return {
    ok: false,
    externalApiCalled,
    provider: config.provider || 'disabled',
    providerRequestId: '',
    environment: 'sandbox',
    mode: config.mode || 'production_disabled',
    startedAt,
    finishedAt: new Date().toISOString(),
    errorCode,
    errorMessage
  };
}

function mapHttpError(status) {
  if ([401, 403, 429].includes(status)) return `VENDOR_HTTP_${status}`;
  return status >= 500 ? 'VENDOR_HTTP_5XX' : `VENDOR_HTTP_${status}`;
}

function summarizeResponse(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(SAFE_RESPONSE_FIELDS
    .filter((key) => value[key] !== undefined)
    .map((key) => [key, sanitizeValue(value[key])]));
}

function sanitizeValue(value) {
  return JSON.parse(JSON.stringify(value ?? {})
    .replace(/("(?:password|token|apiKey|cookie|authorization|certificate)"\s*:\s*)"[^"]*"/gi, '$1"[redacted]"'));
}

function sanitizeError(error) {
  return String(error?.message || 'vendor request failed')
    .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/[A-Za-z0-9_-]{24,}/g, '[redacted]')
    .slice(0, 300);
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
