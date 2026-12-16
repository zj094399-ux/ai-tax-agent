import { executeProviderOperation } from './external-provider-runtime.js';
import { createTencentCosAdapter } from './tencent-cos-adapter.js';

export function getAttachmentStorageProviderStatus(env = process.env, adapters = {}) {
  const provider = String(env.ATTACHMENT_STORAGE_PROVIDER || 'local_filesystem').trim().toLowerCase();
  if (provider === 'local_filesystem') {
    return {
      capability: 'object_storage',
      provider,
      configured: true,
      productionReady: false,
      reason: 'EXTERNAL_OBJECT_STORAGE_NOT_CONFIGURED'
    };
  }
  const injectedAdapter = Boolean(adapters[provider]);
  const postgresObjectStore = provider === 'postgres_object_store'
    && ['postgres', 'postgresql'].includes(String(env.STORAGE_DRIVER || '').trim().toLowerCase());
  const configured = postgresObjectStore
    || injectedAdapter
    || (isTencentCosProvider(provider) && hasCompleteCosConfig(env));
  const productionReady = postgresObjectStore
    || Boolean(injectedAdapter && adapters[provider]?.productionReady === true);
  return {
    capability: 'object_storage',
    provider,
    configured,
    productionReady,
    reason: productionReady
      ? provider === 'postgres_object_store'
        ? 'POSTGRES_OBJECT_STORAGE_READY'
        : 'OBJECT_STORAGE_ADAPTER_READY'
      : configured
      ? 'PROVIDER_VALIDATION_PENDING'
      : isTencentCosProvider(provider)
        ? 'OBJECT_STORAGE_CONFIGURATION_INCOMPLETE'
        : 'OBJECT_STORAGE_ADAPTER_NOT_CONFIGURED'
  };
}

export function createAttachmentStorageProvider({
  env = process.env,
  adapters = {},
  cosClientFactory,
  credentialResolver
} = {}) {
  let status = getAttachmentStorageProviderStatus(env, adapters);
  let adapter = adapters[status.provider];
  if (!adapter && status.configured && isTencentCosProvider(status.provider)) {
    try {
      adapter = createTencentCosAdapter({
        env,
        ...(cosClientFactory ? { clientFactory: cosClientFactory } : {}),
        ...(credentialResolver ? { credentialResolver } : {})
      });
    } catch {
      status = {
        ...status,
        configured: false,
        reason: 'OBJECT_STORAGE_CONFIGURATION_INVALID'
      };
    }
  }
  if (!status.configured || !adapter) return unavailableProvider(status);
  if (status.provider === 'local_filesystem') {
    return {
      status: () => status,
      put: (input) => adapter.put(input),
      get: (input) => adapter.get(input),
      head: (input) => adapter.head(input),
      delete: (input) => adapter.delete(input)
    };
  }
  return {
    status: () => status,
    put: (input) => executeStorageOperation({
      env,
      provider: status.provider,
      operation: 'put',
      input,
      invoke: adapter.put.bind(adapter),
      validateResult: (result) => result && typeof result === 'object'
        && String(result.storageKey || '') === String(input?.storageKey || '')
    }),
    get: (input) => executeStorageOperation({
      env,
      provider: status.provider,
      operation: 'get',
      input,
      invoke: adapter.get?.bind(adapter),
      validateResult: (result) => result && typeof result === 'object'
        && Buffer.isBuffer(result.buffer)
        && String(result.storageKey || '') === String(input?.storageKey || '')
    }),
    head: (input) => executeStorageOperation({
      env,
      provider: status.provider,
      operation: 'head',
      input,
      invoke: adapter.head?.bind(adapter),
      validateResult: (result) => result && typeof result === 'object'
        && Number.isSafeInteger(result.contentLength)
        && result.contentLength >= 0
        && String(result.storageKey || '') === String(input?.storageKey || '')
    }),
    delete: (input) => executeStorageOperation({
      env,
      provider: status.provider,
      operation: 'delete',
      input,
      invoke: adapter.delete.bind(adapter),
      validateResult: (result) => result === undefined || (result !== null && typeof result === 'object')
    })
  };
}

async function executeStorageOperation({ env, provider, operation, input, invoke, validateResult }) {
  const result = await executeProviderOperation({
    errorNamespace: 'OBJECT_STORAGE_PROVIDER',
    provider,
    operation,
    timeoutMs: env.OBJECT_STORAGE_PROVIDER_TIMEOUT_MS || 10000,
    maxRetries: env.OBJECT_STORAGE_PROVIDER_MAX_RETRIES || 0,
    invoke: ({ signal, attempt }) => invoke({ ...input, signal, attempt }),
    validateResult
  });
  if (!result.ok) {
    const error = codedError(result.errorCode);
    error.attemptCount = result.attemptCount;
    throw error;
  }
  return result.result;
}

function unavailableProvider(status) {
  return {
    status: () => status,
    async put() {
      throw codedError('OBJECT_STORAGE_ADAPTER_NOT_CONFIGURED');
    },
    async get() {
      throw codedError('OBJECT_STORAGE_ADAPTER_NOT_CONFIGURED');
    },
    async head() {
      throw codedError('OBJECT_STORAGE_ADAPTER_NOT_CONFIGURED');
    },
    async delete() {
      throw codedError('OBJECT_STORAGE_ADAPTER_NOT_CONFIGURED');
    }
  };
}

function isTencentCosProvider(provider) {
  return provider === 'cos' || provider === 'tencent_cos';
}

function hasCompleteCosConfig(env) {
  return [
    'OBJECT_STORAGE_ENDPOINT',
    'OBJECT_STORAGE_BUCKET',
    'OBJECT_STORAGE_REGION',
    'OBJECT_STORAGE_CREDENTIAL_REF'
  ].every((name) => Boolean(String(env[name] || '').trim()));
}

function codedError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}
