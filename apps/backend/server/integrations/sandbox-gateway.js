import { createProviderAdapter } from '../providers/adapters.js';
import {
  PROVIDER_DOMAINS,
  normalizeProviderSettings
} from '../providers/config.js';

const LEGACY_LOCAL_ENV = Object.freeze({
  invoice: 'INVOICE_SANDBOX_API_URL',
  vat: 'VAT_SANDBOX_API_URL',
  corporate_income_tax: 'CORPORATE_INCOME_TAX_SANDBOX_API_URL',
  personal_income_tax: 'PERSONAL_INCOME_TAX_SANDBOX_API_URL',
  social_security: 'SOCIAL_SECURITY_SANDBOX_API_URL',
  housing_fund: 'HOUSING_FUND_SANDBOX_API_URL'
});

export async function invokeSandboxOperation({
  domain,
  operation,
  payload,
  idempotencyKey,
  requestId,
  traceId,
  providerSettings,
  adapterOptions = {}
}) {
  const legacyLocal = legacyLocalConfig(domain);
  if (legacyLocal) {
    return invokeLegacyLocalSandbox(legacyLocal, {
      domain,
      operation,
      payload,
      idempotencyKey,
      requestId
    });
  }
  const adapter = createProviderAdapter(domain, {
    settings: normalizeProviderSettings(providerSettings),
    ...adapterOptions
  });
  return adapter.execute({
    operation,
    payload,
    idempotencyKey,
    requestId,
    traceId
  });
}

export function getSandboxIntegrationStatus(providerSettings = {}) {
  const settings = normalizeProviderSettings(providerSettings);
  return PROVIDER_DOMAINS.map((domain) => {
    const legacyLocal = legacyLocalConfig(domain);
    if (legacyLocal) {
      return {
        domain,
        mode: 'local_mock',
        provider: legacyLocal.provider,
        environment: 'sandbox',
        ready: true,
        errorCode: null,
        circuitOpen: false
      };
    }
    return createProviderAdapter(domain, { settings }).status();
  });
}

function legacyLocalConfig(domain) {
  if (process.env.P2_SANDBOX_API_ENABLED !== 'true') return null;
  const raw = String(process.env[LEGACY_LOCAL_ENV[domain]] || '').trim();
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '::1'].includes(url.hostname)) {
      return null;
    }
    return {
      url,
      provider: String(process.env.P2_SANDBOX_PROVIDER || 'legacy-local-test').slice(0, 80)
    };
  } catch {
    return null;
  }
}

async function invokeLegacyLocalSandbox(config, input) {
  const startedAt = new Date().toISOString();
  try {
    const response = await fetch(config.url, {
      method: 'POST',
      redirect: 'error',
      headers: {
        'content-type': 'application/json',
        'x-idempotency-key': input.idempotencyKey,
        'x-request-id': input.requestId || ''
      },
      body: JSON.stringify({
        environment: 'sandbox',
        domain: input.domain,
        operation: input.operation,
        payload: input.payload
      })
    });
    const body = await response.json();
    return {
      ok: response.ok,
      externalApiCalled: true,
      provider: config.provider,
      providerRequestId: String(body.sandboxReference || '').slice(0, 160),
      environment: 'sandbox',
      mode: 'local_mock',
      startedAt,
      finishedAt: new Date().toISOString(),
      responseSummary: body,
      errorCode: response.ok ? null : `SANDBOX_HTTP_${response.status}`,
      errorMessage: response.ok ? '' : '本地兼容沙箱调用失败'
    };
  } catch {
    return {
      ok: false,
      externalApiCalled: true,
      provider: config.provider,
      providerRequestId: '',
      environment: 'sandbox',
      mode: 'local_mock',
      startedAt,
      finishedAt: new Date().toISOString(),
      errorCode: 'SANDBOX_REQUEST_FAILED',
      errorMessage: '本地兼容沙箱调用失败'
    };
  }
}
