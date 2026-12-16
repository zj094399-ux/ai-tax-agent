const DEFAULT_TIMEOUT_MS = 5000;
const MAX_TIMEOUT_MS = 30000;
const MIN_TIMEOUT_MS = 10;
const MAX_RETRIES = 2;

function clampInteger(value, fallback, minimum, maximum) {
  const number = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(maximum, Math.max(minimum, number));
}

function safeReference(value, fallback) {
  const normalized = String(value ?? '')
    .trim()
    .replace(/[^a-zA-Z0-9_.:-]/g, '_')
    .slice(0, 80);
  return normalized || fallback;
}

function safeNamespace(value) {
  const normalized = String(value ?? '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_]/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 80);
  return normalized || 'EXTERNAL_PROVIDER';
}

function statusFailure(status) {
  const normalized = Number(status);
  if (normalized === 429) return 'RATE_LIMITED';
  if (normalized >= 500 && normalized <= 599) return 'UNAVAILABLE';
  return null;
}

function failureResult({ namespace, provider, operation, attemptCount, failure }) {
  return {
    ok: false,
    provider,
    operation,
    attemptCount,
    errorCode: `${namespace}_${failure}`
  };
}

function waitForRetry(retryDelay, attempt) {
  if (typeof retryDelay === 'function') return retryDelay(attempt);
  return new Promise((resolve) => setTimeout(resolve, Math.min(500, 50 * 2 ** (attempt - 1))));
}

export async function executeProviderOperation(options = {}) {
  const namespace = safeNamespace(options.errorNamespace);
  const provider = safeReference(options.provider, 'unknown');
  const operation = safeReference(options.operation, 'request');
  const timeoutMs = clampInteger(options.timeoutMs, DEFAULT_TIMEOUT_MS, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS);
  const maxRetries = clampInteger(options.maxRetries, 0, 0, MAX_RETRIES);
  const invoke = options.invoke;
  const validateResult = options.validateResult;

  if (typeof invoke !== 'function' || typeof validateResult !== 'function') {
    return failureResult({
      namespace,
      provider,
      operation,
      attemptCount: 0,
      failure: 'REQUEST_FAILED'
    });
  }

  for (let attempt = 1; attempt <= maxRetries + 1; attempt += 1) {
    const controller = new AbortController();
    let timeoutHandle;

    try {
      const timeout = new Promise((_, reject) => {
        timeoutHandle = setTimeout(() => {
          controller.abort();
          const error = new Error('provider operation timed out');
          error.code = 'EXTERNAL_PROVIDER_TIMEOUT';
          reject(error);
        }, timeoutMs);
      });

      const result = await Promise.race([
        Promise.resolve().then(() => invoke({ signal: controller.signal, attempt })),
        timeout
      ]);
      const failure = statusFailure(result?.status ?? result?.statusCode);

      if (failure) {
        if (attempt <= maxRetries) {
          await waitForRetry(options.retryDelay, attempt);
          continue;
        }
        return failureResult({ namespace, provider, operation, attemptCount: attempt, failure });
      }

      if (!validateResult(result)) {
        return failureResult({
          namespace,
          provider,
          operation,
          attemptCount: attempt,
          failure: 'RESPONSE_INVALID'
        });
      }

      return {
        ok: true,
        provider,
        operation,
        attemptCount: attempt,
        result
      };
    } catch (error) {
      const failure = error?.code === 'EXTERNAL_PROVIDER_TIMEOUT'
        || error?.name === 'AbortError'
        || error?.name === 'TimeoutError'
        ? 'TIMEOUT'
        : statusFailure(error?.status ?? error?.statusCode) || 'REQUEST_FAILED';

      if ((failure === 'RATE_LIMITED' || failure === 'UNAVAILABLE') && attempt <= maxRetries) {
        await waitForRetry(options.retryDelay, attempt);
        continue;
      }

      return failureResult({ namespace, provider, operation, attemptCount: attempt, failure });
    } finally {
      clearTimeout(timeoutHandle);
    }
  }

  return failureResult({
    namespace,
    provider,
    operation,
    attemptCount: maxRetries + 1,
    failure: 'REQUEST_FAILED'
  });
}
