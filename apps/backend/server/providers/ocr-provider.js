import crypto from 'node:crypto';
import { executeProviderOperation } from './external-provider-runtime.js';
import { createTencentCloudOcrAdapter } from './tencent-cloud-ocr-adapter.js';

export function getOcrProviderStatus(env = process.env, adapters = {}) {
  const provider = normalizeProvider(env.OCR_PROVIDER, env.NODE_ENV);
  if (provider === 'local_deterministic') {
    return {
      capability: 'ocr',
      provider,
      configured: true,
      productionReady: false,
      simulation: true,
      reason: 'LOCAL_SIMULATION_ONLY'
    };
  }
  const configured = provider !== 'disabled' && (
    Boolean(adapters[provider])
    || (isTencentProvider(provider) && hasTencentConfiguration(env))
  );
  if (configured) {
    const productionReady = String(env.OCR_PROVIDER_PRODUCTION_VALIDATED || '').toLowerCase() === 'true'
      && Boolean(String(env.OCR_PROVIDER_VALIDATION_EVIDENCE_ID || '').trim());
    return {
      capability: 'ocr',
      provider,
      configured: true,
      productionReady,
      simulation: false,
      reason: productionReady ? 'PROVIDER_VALIDATED' : 'PROVIDER_VALIDATION_PENDING'
    };
  }
  return {
    capability: 'ocr',
    provider: provider === 'local_deterministic' ? provider : 'disabled',
    configured: false,
    productionReady: false,
    simulation: false,
    reason: 'OCR_PROVIDER_NOT_CONFIGURED'
  };
}

export function createOcrProvider({
  env = process.env,
  adapters = {},
  localRecognizer
} = {}) {
  const providerName = normalizeProvider(env.OCR_PROVIDER, env.NODE_ENV);
  if (providerName === 'local_deterministic' && typeof localRecognizer === 'function') {
    const status = getOcrProviderStatus(env, adapters);
    return {
      status: () => status,
      async recognize(input) {
        const result = await localRecognizer(input);
        return {
          ok: result?.status !== 'failed',
          ...result,
          provider: 'local_deterministic_ocr_v1',
          simulation: true,
          externalApiCalled: false
        };
      }
    };
  }
  let adapter = adapters[providerName];
  if (!adapter && isTencentProvider(providerName) && hasTencentConfiguration(env)) {
    try {
      adapter = createTencentCloudOcrAdapter({ env });
    } catch {
      adapter = null;
    }
  }
  if (providerName !== 'disabled' && adapter) {
    const status = getOcrProviderStatus(env, adapters);
    return {
      status: () => status,
      async recognize(input) {
        const providerInvocations = [];
        const operation = await executeProviderOperation({
          errorNamespace: 'OCR_PROVIDER',
          provider: providerName,
          operation: 'recognize',
          timeoutMs: env.OCR_PROVIDER_TIMEOUT_MS || 5000,
          maxRetries: env.OCR_PROVIDER_MAX_RETRIES || 1,
          invoke: async ({ signal, attempt }) => {
            const occurredAt = new Date().toISOString();
            const localInvocationId = `provider_invocation_${crypto.randomUUID()}`;
            try {
              const result = await adapter.recognize({
                ...input,
                signal,
                attempt
              });
              providerInvocations.push(ocrProviderInvocation({
                invocationId: safeProviderInvocationId(result?.providerRequestId) || localInvocationId,
                provider: providerName,
                result,
                occurredAt,
                env
              }));
              return result;
            } catch (error) {
              providerInvocations.push(ocrProviderInvocation({
                invocationId: localInvocationId,
                provider: providerName,
                error,
                occurredAt,
                env
              }));
              throw error;
            }
          },
          validateResult: isValidOcrResult
        });
        const invocations = completeOcrInvocations(
          providerInvocations,
          operation,
          providerName,
          env
        );
        if (!operation.ok) {
          return attachProviderInvocations({
            ok: false,
            status: 'needs_manual_review',
            provider: providerName,
            externalApiCalled: true,
            errorCode: operation.errorCode,
            attemptCount: operation.attemptCount
          }, invocations);
        }
        return attachProviderInvocations({
          ...operation.result,
          ok: operation.result.ok ?? operation.result.status !== 'failed',
          provider: providerName,
          externalApiCalled: true,
          attemptCount: operation.attemptCount
        }, invocations);
      }
    };
  }
  const status = getOcrProviderStatus(env, adapters);
  return {
    status: () => status,
    async recognize() {
      return {
        ok: false,
        status: 'needs_manual_review',
        provider: 'disabled',
        externalApiCalled: false,
        errorCode: 'OCR_PROVIDER_NOT_CONFIGURED'
      };
    }
  };
}

function ocrProviderInvocation({ invocationId, provider, result, error, occurredAt, env }) {
  const failed = Boolean(error)
    || result?.ok === false
    || result?.status === 'failed'
    || result?.status === 'needs_manual_review'
    || Number(result?.statusCode || result?.status) >= 400;
  return {
    invocationId,
    provider,
    capability: 'ocr',
    outcome: failed ? 'failed' : 'succeeded',
    units: 1,
    costMicros: pricePerThousandToCallMicros(
      env.OCR_PRICE_PER_1000_CNY ?? env.TENCENT_OCR_PRICE_PER_1000_CNY
    ),
    fallbackResult: failed ? safeOcrFailureCode(result, error) : '',
    occurredAt,
    externalApiCalled: true
  };
}

function completeOcrInvocations(invocations, operation, provider, env) {
  const completed = invocations.slice(0, Number(operation?.attemptCount || 0));
  while (completed.length < Number(operation?.attemptCount || 0)) {
    completed.push(ocrProviderInvocation({
      invocationId: `provider_invocation_${crypto.randomUUID()}`,
      provider,
      error: { code: operation?.errorCode || 'OCR_PROVIDER_REQUEST_FAILED' },
      occurredAt: new Date().toISOString(),
      env
    }));
  }
  if (!operation?.ok && completed.length) {
    completed[completed.length - 1] = {
      ...completed[completed.length - 1],
      outcome: 'failed',
      fallbackResult: String(operation.errorCode || 'OCR_PROVIDER_REQUEST_FAILED')
    };
  }
  return completed;
}

function attachProviderInvocations(result, invocations) {
  Object.defineProperty(result, 'providerInvocations', {
    value: invocations,
    enumerable: false,
    configurable: false,
    writable: false
  });
  return result;
}

function safeOcrFailureCode(result, error) {
  const explicit = String(result?.errorCode || error?.code || '').trim().toUpperCase();
  if (/^[A-Z0-9_.:-]{1,120}$/.test(explicit)) return explicit;
  const status = Number(result?.statusCode || result?.status || error?.status || error?.statusCode);
  if (status === 429) return 'OCR_PROVIDER_RATE_LIMITED';
  if (status >= 500) return 'OCR_PROVIDER_UNAVAILABLE';
  return 'OCR_PROVIDER_REQUEST_FAILED';
}

function safeProviderInvocationId(value) {
  const normalized = String(value || '').trim();
  return /^[A-Za-z0-9_.:-]{1,160}$/.test(normalized) ? normalized : '';
}

function pricePerThousandToCallMicros(value) {
  if (value === undefined || value === null || String(value).trim() === '') return 0;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return 0;
  return Math.max(0, Math.round(number * 1_000));
}

function isValidOcrResult(result) {
  return Boolean(result && typeof result === 'object' && [
    'succeeded',
    'needs_review',
    'needs_manual_review',
    'failed'
  ].includes(result.status));
}

function normalizeProvider(value, nodeEnv) {
  const provider = String(value || '').trim().toLowerCase();
  if (provider) return provider;
  return String(nodeEnv || '').toLowerCase() === 'production' ? 'disabled' : 'local_deterministic';
}

function isTencentProvider(value) {
  return value === 'tencent_cloud' || value === 'tencent_ocr';
}

function hasTencentConfiguration(env) {
  return Boolean(
    String(env.TENCENT_OCR_SECRET_ID || env.TENCENTCLOUD_SECRET_ID || '').trim()
    && String(env.TENCENT_OCR_SECRET_KEY || env.TENCENTCLOUD_SECRET_KEY || '').trim()
  );
}
