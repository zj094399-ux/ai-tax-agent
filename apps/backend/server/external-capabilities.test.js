import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import {
  createAlertProvider,
  getAlertProviderStatus
} from './providers/alert-provider.js';
import {
  createOcrProvider,
  getOcrProviderStatus
} from './providers/ocr-provider.js';
import {
  createAttachmentStorageProvider,
  getAttachmentStorageProviderStatus
} from './providers/attachment-storage-provider.js';
import { createTencentCosAdapter } from './providers/tencent-cos-adapter.js';
import {
  CAPABILITY_CLASSIFICATIONS,
  getCentralLoggingProviderStatus,
  getExternalCapabilityStatuses,
  normalizeCapabilityPolicyStatus
} from './providers/external-capabilities.js';
import { dispatchRuntimeAlerts } from './observability/runtime.js';
import { saveChatAttachment } from './attachments/chat-attachment-service.js';

test('unconfigured alert provider fails closed without making a network request', async () => {
  let fetchCalled = false;
  const provider = createAlertProvider({
    env: { ALERT_PROVIDER: 'disabled' },
    fetchImpl: async () => {
      fetchCalled = true;
      throw new Error('network must not be called');
    }
  });

  assert.deepEqual(getAlertProviderStatus({ ALERT_PROVIDER: 'disabled' }), {
    capability: 'alerting',
    provider: 'disabled',
    configured: false,
    productionReady: false,
    reason: 'ALERT_PROVIDER_NOT_CONFIGURED'
  });
  assert.deepEqual(await provider.dispatch([{ code: 'DATABASE_ERROR_RATE_HIGH' }]), {
    sent: false,
    reason: 'ALERT_PROVIDER_NOT_CONFIGURED',
    manualActionRequired: true
  });
  assert.equal(fetchCalled, false);
});

test('HTTPS alert provider emits a bounded secret-free provider contract', async () => {
  let request = null;
  const env = {
    ALERT_PROVIDER: 'https_webhook',
    ALERT_WEBHOOK_URL: 'https://monitor.example/hooks/private-routing-token',
    ZHANGLING_DEPLOYMENT_TARGET: 'test'
  };
  const provider = createAlertProvider({
    env,
    fetchImpl: async (url, options) => {
      request = { url: String(url), options };
      return {
        ok: true,
        status: 202,
        headers: new Headers({ 'x-request-id': 'alert-receipt-1' })
      };
    }
  });

  const result = await provider.dispatch([{
    code: 'AI_ERROR_RATE_HIGH',
    severity: 'critical',
    value: 4,
    threshold: 3
  }]);

  assert.deepEqual(getAlertProviderStatus(env), {
    capability: 'alerting',
    provider: 'https_webhook',
    configured: true,
    productionReady: false,
    reason: 'PROVIDER_VALIDATION_PENDING'
  });
  assert.deepEqual(result, {
    sent: true,
    count: 1,
    provider: 'https_webhook',
    receiptId: 'alert-receipt-1'
  });
  assert.equal(request.options.method, 'POST');
  assert.equal(request.options.body.includes('private-routing-token'), false);
  assert.equal(JSON.parse(request.options.body).alerts[0].code, 'AI_ERROR_RATE_HIGH');
});

test('HTTPS alert provider retries one rate limit and then succeeds', async () => {
  let attempts = 0;
  const provider = createAlertProvider({
    env: {
      ALERT_PROVIDER: 'https_webhook',
      ALERT_WEBHOOK_URL: 'https://monitor.example/hooks/synthetic',
      ALERT_PROVIDER_TIMEOUT_MS: '100',
      ALERT_PROVIDER_MAX_RETRIES: '1'
    },
    fetchImpl: async () => {
      attempts += 1;
      if (attempts === 1) return { ok: false, status: 429, headers: new Headers() };
      return {
        ok: true,
        status: 202,
        headers: new Headers({ 'x-request-id': 'alert-receipt-retry' })
      };
    }
  });

  const result = await provider.dispatch([{ code: 'AI_ERROR_RATE_HIGH' }]);

  assert.equal(attempts, 2);
  assert.equal(result.sent, true);
  assert.equal(result.receiptId, 'alert-receipt-retry');
});

test('HTTPS alert provider times out with a stable manual-action result', async () => {
  const secret = 'fictional-alert-secret-token-1234567890';
  const provider = createAlertProvider({
    env: {
      ALERT_PROVIDER: 'https_webhook',
      ALERT_WEBHOOK_URL: 'https://monitor.example/hooks/synthetic',
      ALERT_PROVIDER_TIMEOUT_MS: '10',
      ALERT_PROVIDER_MAX_RETRIES: '0'
    },
    fetchImpl: async () => new Promise((_, reject) => {
      setTimeout(() => {
        const error = new Error(`request aborted Bearer ${secret}`);
        error.name = 'AbortError';
        reject(error);
      }, 15);
    })
  });

  const result = await provider.dispatch([{ code: 'DATABASE_ERROR_RATE_HIGH' }]);

  assert.equal(result.sent, false);
  assert.equal(result.manualActionRequired, true);
  assert.equal(result.errorCode, 'ALERT_PROVIDER_TIMEOUT');
  assert.equal(JSON.stringify(result).includes(secret), false);
});

test('runtime alert dispatch uses the provider boundary and keeps its public result stable', async () => {
  let fetchCalled = false;
  const disabled = await dispatchRuntimeAlerts({
    activeAlerts: [{ code: 'DATABASE_ERROR_RATE_HIGH', value: 1, threshold: 1 }]
  }, {
    ALERT_PROVIDER: 'disabled'
  }, async () => {
    fetchCalled = true;
    throw new Error('network must not be called');
  });
  assert.deepEqual(disabled, {
    sent: false,
    reason: 'ALERT_PROVIDER_NOT_CONFIGURED',
    manualActionRequired: true
  });
  assert.equal(fetchCalled, false);
});

test('OCR provider distinguishes local simulation from deferred production configuration', async () => {
  const disabled = createOcrProvider({
    env: { NODE_ENV: 'production', OCR_PROVIDER: 'disabled' }
  });
  assert.deepEqual(getOcrProviderStatus({ NODE_ENV: 'production', OCR_PROVIDER: 'disabled' }), {
    capability: 'ocr',
    provider: 'disabled',
    configured: false,
    productionReady: false,
    simulation: false,
    reason: 'OCR_PROVIDER_NOT_CONFIGURED'
  });
  assert.deepEqual(await disabled.recognize({ documentId: 'document-1' }), {
    ok: false,
    status: 'needs_manual_review',
    provider: 'disabled',
    externalApiCalled: false,
    errorCode: 'OCR_PROVIDER_NOT_CONFIGURED'
  });

  const local = createOcrProvider({
    env: { NODE_ENV: 'test', OCR_PROVIDER: 'local_deterministic' },
    localRecognizer: async () => ({ status: 'needs_review', extractedFields: { amountCents: 100 } })
  });
  const localResult = await local.recognize({ documentId: 'document-2' });
  assert.equal(localResult.ok, true);
  assert.equal(localResult.provider, 'local_deterministic_ocr_v1');
  assert.equal(localResult.simulation, true);
  assert.equal(localResult.externalApiCalled, false);
});

test('configured OCR provider fails closed on an invalid response', async () => {
  const provider = createOcrProvider({
    env: {
      NODE_ENV: 'production',
      OCR_PROVIDER: 'vendor_ocr',
      OCR_PROVIDER_TIMEOUT_MS: '100',
      OCR_PROVIDER_MAX_RETRIES: '1'
    },
    adapters: {
      vendor_ocr: {
        recognize: async () => ({ unexpected: true })
      }
    }
  });

  const result = await provider.recognize({ documentId: 'document-invalid-response' });

  assert.deepEqual(result, {
    ok: false,
    status: 'needs_manual_review',
    provider: 'vendor_ocr',
    externalApiCalled: true,
    errorCode: 'OCR_PROVIDER_RESPONSE_INVALID',
    attemptCount: 1
  });
});

test('attachment storage provider exposes a replaceable adapter without claiming local storage is production ready', async () => {
  const localStatus = getAttachmentStorageProviderStatus({ ATTACHMENT_STORAGE_PROVIDER: 'local_filesystem' });
  assert.deepEqual(localStatus, {
    capability: 'object_storage',
    provider: 'local_filesystem',
    configured: true,
    productionReady: false,
    reason: 'EXTERNAL_OBJECT_STORAGE_NOT_CONFIGURED'
  });

  const calls = [];
  const provider = createAttachmentStorageProvider({
    env: { ATTACHMENT_STORAGE_PROVIDER: 'cos' },
    adapters: {
      cos: {
        put: async (input) => {
          calls.push(['put', input.storageKey]);
          return { storageKey: input.storageKey, etag: 'etag-1' };
        },
        delete: async (input) => {
          calls.push(['delete', input.storageKey]);
        }
      }
    }
  });
  assert.equal(provider.status().provider, 'cos');
  assert.equal(provider.status().configured, true);
  await provider.put({ storageKey: 'tenant/company/file.pdf', buffer: Buffer.from('fixture') });
  await provider.delete({ storageKey: 'tenant/company/file.pdf' });
  assert.deepEqual(calls, [
    ['put', 'tenant/company/file.pdf'],
    ['delete', 'tenant/company/file.pdf']
  ]);
});

test('attachment storage provider exposes only stable errors for invalid or failed puts', async () => {
  const secret = 'fictional-storage-secret-token-1234567890';
  const invalidProvider = createAttachmentStorageProvider({
    env: {
      ATTACHMENT_STORAGE_PROVIDER: 'cos',
      OBJECT_STORAGE_PROVIDER_TIMEOUT_MS: '100',
      OBJECT_STORAGE_PROVIDER_MAX_RETRIES: '0'
    },
    adapters: {
      cos: {
        put: async () => ({ unexpected: true }),
        delete: async () => undefined
      }
    }
  });

  await assert.rejects(
    invalidProvider.put({ storageKey: 'tenant/company/invalid.pdf', buffer: Buffer.from('fixture') }),
    (error) => error.code === 'OBJECT_STORAGE_PROVIDER_RESPONSE_INVALID'
      && error.message === 'OBJECT_STORAGE_PROVIDER_RESPONSE_INVALID'
  );

  const failedProvider = createAttachmentStorageProvider({
    env: {
      ATTACHMENT_STORAGE_PROVIDER: 'cos',
      OBJECT_STORAGE_PROVIDER_TIMEOUT_MS: '100',
      OBJECT_STORAGE_PROVIDER_MAX_RETRIES: '0'
    },
    adapters: {
      cos: {
        put: async () => {
          throw new Error(`Bearer ${secret}`);
        },
        delete: async () => undefined
      }
    }
  });

  await assert.rejects(
    failedProvider.put({ storageKey: 'tenant/company/failed.pdf', buffer: Buffer.from('fixture') }),
    (error) => error.code === 'OBJECT_STORAGE_PROVIDER_REQUEST_FAILED'
      && error.message.includes(secret) === false
  );
});

test('Tencent COS storage requires a complete secret-reference configuration', () => {
  assert.deepEqual(getAttachmentStorageProviderStatus({
    ATTACHMENT_STORAGE_PROVIDER: 'cos',
    OBJECT_STORAGE_ENDPOINT: 'https://cos.ap-guangzhou.myqcloud.com',
    OBJECT_STORAGE_BUCKET: 'zhangling-private-1234567890',
    OBJECT_STORAGE_REGION: 'ap-guangzhou',
    OBJECT_STORAGE_CREDENTIAL_REF: ''
  }), {
    capability: 'object_storage',
    provider: 'cos',
    configured: false,
    productionReady: false,
    reason: 'OBJECT_STORAGE_CONFIGURATION_INCOMPLETE'
  });
});

test('Tencent COS adapter resolves file credentials and supports put, get, head and delete', async (t) => {
  const secretRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'zhangling-cos-secret-'));
  t.after(() => fs.rm(secretRoot, { recursive: true, force: true }));
  const secretValue = {
    secretId: 'synthetic-secret-id',
    secretKey: 'synthetic-secret-key',
    securityToken: 'synthetic-security-token'
  };
  await fs.writeFile(path.join(secretRoot, 'cos-credentials'), JSON.stringify(secretValue), {
    mode: 0o600
  });

  const calls = [];
  let clientOptions = null;
  const bodies = new Map();
  const fakeClientFactory = (options) => {
    clientOptions = options;
    return {
      putObject(params, callback) {
        calls.push(['put', params.Bucket, params.Region, params.Key]);
        bodies.set(params.Key, Buffer.from(params.Body));
        callback(null, {
          ETag: '"etag-put"',
          VersionId: 'version-put',
          headers: {
            'x-cos-request-id': 'request-put',
            'x-cos-version-id': 'version-put'
          }
        });
        return { abort() {} };
      },
      getObject(params, callback) {
        calls.push(['get', params.Bucket, params.Region, params.Key]);
        callback(null, {
          Body: bodies.get(params.Key),
          ETag: '"etag-get"',
          VersionId: params.VersionId,
          headers: {
            'content-type': 'application/pdf',
            'content-length': String(bodies.get(params.Key).length),
            'x-cos-request-id': 'request-get',
            'x-cos-version-id': params.VersionId
          }
        });
        return { abort() {} };
      },
      headObject(params, callback) {
        calls.push(['head', params.Bucket, params.Region, params.Key]);
        callback(null, {
          ETag: '"etag-head"',
          VersionId: params.VersionId,
          headers: {
            'content-type': 'application/pdf',
            'content-length': String(bodies.get(params.Key).length),
            'x-cos-request-id': 'request-head',
            'x-cos-version-id': params.VersionId
          }
        });
        return { abort() {} };
      },
      deleteObject(params, callback) {
        calls.push(['delete', params.Bucket, params.Region, params.Key]);
        bodies.delete(params.Key);
        callback(null, {
          headers: { 'x-cos-request-id': 'request-delete' }
        });
        return { abort() {} };
      }
    };
  };

  const adapter = createTencentCosAdapter({
    env: {
      P3_SECRET_ROOT: secretRoot,
      OBJECT_STORAGE_ENDPOINT: 'https://cos.ap-guangzhou.myqcloud.com',
      OBJECT_STORAGE_BUCKET: 'zhangling-private-1234567890',
      OBJECT_STORAGE_REGION: 'ap-guangzhou',
      OBJECT_STORAGE_CREDENTIAL_REF: 'file:cos-credentials'
    },
    clientFactory: fakeClientFactory
  });

  const putResult = await adapter.put({
    storageKey: 'tenant_a/enterprise_a/file.pdf',
    buffer: Buffer.from('private fixture'),
    contentType: 'application/pdf'
  });
  const getResult = await adapter.get({
    storageKey: 'tenant_a/enterprise_a/file.pdf',
    versionId: putResult.versionId
  });
  const headResult = await adapter.head({
    storageKey: 'tenant_a/enterprise_a/file.pdf',
    versionId: putResult.versionId
  });
  const deleteResult = await adapter.delete({
    storageKey: 'tenant_a/enterprise_a/file.pdf',
    versionId: putResult.versionId
  });

  assert.deepEqual(clientOptions, {
    SecretId: secretValue.secretId,
    SecretKey: secretValue.secretKey,
    SecurityToken: secretValue.securityToken,
    Protocol: 'https:'
  });
  assert.deepEqual(putResult, {
    storageKey: 'tenant_a/enterprise_a/file.pdf',
    etag: 'etag-put',
    versionId: 'version-put',
    requestId: 'request-put',
    size: 15
  });
  assert.equal(getResult.storageKey, 'tenant_a/enterprise_a/file.pdf');
  assert.equal(getResult.versionId, 'version-put');
  assert.equal(getResult.buffer.toString('utf8'), 'private fixture');
  assert.equal(getResult.etag, 'etag-get');
  assert.equal(getResult.contentLength, 15);
  assert.equal(getResult.contentType, 'application/pdf');
  assert.deepEqual(headResult, {
    storageKey: 'tenant_a/enterprise_a/file.pdf',
    versionId: 'version-put',
    etag: 'etag-head',
    requestId: 'request-head',
    contentLength: 15,
    contentType: 'application/pdf'
  });
  assert.deepEqual(deleteResult, {
    storageKey: 'tenant_a/enterprise_a/file.pdf',
    versionId: 'version-put',
    deleted: true,
    requestId: 'request-delete'
  });
  assert.deepEqual(calls.map(([operation]) => operation), ['put', 'get', 'head', 'delete']);
});

test('attachment provider auto-wires COS and returns stable secret-free credential errors', async (t) => {
  const secretRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'zhangling-cos-invalid-secret-'));
  t.after(() => fs.rm(secretRoot, { recursive: true, force: true }));
  const secret = 'synthetic-private-key-must-not-leak';
  await fs.writeFile(path.join(secretRoot, 'cos-credentials'), JSON.stringify({
    secretId: 'synthetic-id',
    secretKey: secret,
    unexpected: true
  }));

  const provider = createAttachmentStorageProvider({
    env: {
      P3_SECRET_ROOT: secretRoot,
      ATTACHMENT_STORAGE_PROVIDER: 'cos',
      OBJECT_STORAGE_ENDPOINT: 'https://cos.ap-guangzhou.myqcloud.com',
      OBJECT_STORAGE_BUCKET: 'zhangling-private-1234567890',
      OBJECT_STORAGE_REGION: 'ap-guangzhou',
      OBJECT_STORAGE_CREDENTIAL_REF: 'file:cos-credentials',
      OBJECT_STORAGE_PROVIDER_TIMEOUT_MS: '100',
      OBJECT_STORAGE_PROVIDER_MAX_RETRIES: '0'
    },
    cosClientFactory() {
      throw new Error('client must not be created with invalid credentials');
    }
  });

  assert.equal(provider.status().configured, true);
  await assert.rejects(
    provider.put({
      storageKey: 'tenant_a/enterprise_a/file.pdf',
      buffer: Buffer.from('fixture')
    }),
    (error) => error.code === 'OBJECT_STORAGE_PROVIDER_REQUEST_FAILED'
      && error.message.includes(secret) === false
      && JSON.stringify(error).includes(secret) === false
  );
});

test('Tencent COS SDK requests are aborted at the existing provider timeout boundary', async (t) => {
  const secretRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'zhangling-cos-timeout-'));
  t.after(() => fs.rm(secretRoot, { recursive: true, force: true }));
  await fs.writeFile(path.join(secretRoot, 'cos-credentials'), JSON.stringify({
    secretId: 'synthetic-id',
    secretKey: 'synthetic-key'
  }));
  let abortCount = 0;
  const provider = createAttachmentStorageProvider({
    env: {
      P3_SECRET_ROOT: secretRoot,
      ATTACHMENT_STORAGE_PROVIDER: 'cos',
      OBJECT_STORAGE_ENDPOINT: 'https://cos.ap-guangzhou.myqcloud.com',
      OBJECT_STORAGE_BUCKET: 'zhangling-private-1234567890',
      OBJECT_STORAGE_REGION: 'ap-guangzhou',
      OBJECT_STORAGE_CREDENTIAL_REF: 'file:cos-credentials',
      OBJECT_STORAGE_PROVIDER_TIMEOUT_MS: '10',
      OBJECT_STORAGE_PROVIDER_MAX_RETRIES: '0'
    },
    cosClientFactory() {
      return {
        putObject() {
          return {
            abort() {
              abortCount += 1;
            }
          };
        }
      };
    },
    credentialResolver() {
      return JSON.stringify({
        secretId: 'synthetic-id',
        secretKey: 'synthetic-key'
      });
    }
  });

  await assert.rejects(
    provider.put({
      storageKey: 'tenant_a/enterprise_a/file.pdf',
      buffer: Buffer.from('fixture')
    }),
    (error) => error.code === 'OBJECT_STORAGE_PROVIDER_TIMEOUT'
      && error.attemptCount === 1
  );
  assert.equal(abortCount, 1);
});

test('attachment validation delegates persistence to an injected storage provider', async () => {
  const calls = [];
  const storageProvider = {
    status: () => ({ provider: 'cos', productionReady: false }),
    async put(input) {
      calls.push(input);
      return { storageKey: input.storageKey, etag: 'etag-attachment-1' };
    },
    async delete() {}
  };
  const attachment = await saveChatAttachment({
    organizationId: 'tenant_a',
    enterpriseId: 'enterprise_a'
  }, {
    name: 'receipt.png',
    mimeType: 'image/png',
    contentBase64: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0]).toString('base64')
  }, {
    storageProvider,
    securityScanner: {
      async scan({ buffer, contentSha256 }) {
        return {
          provider: 'fixture_scanner',
          verdict: 'clean',
          contentSha256,
          scannedBytes: buffer.length,
          engineVersion: 'fixture-1.0',
          signatureVersion: 'signatures-20260729',
          attemptCount: 1,
          scannedAt: new Date().toISOString()
        };
      }
    }
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].storageKey.startsWith('tenant_a/enterprise_a/'), true);
  assert.match(calls[0].storageKey, /\/attachment_[a-zA-Z0-9_-]+\.(?:png|jpg|pdf)$/);
  assert.equal(attachment.storageProvider, 'cos');
  assert.equal(attachment.storageProviderProductionReady, false);
  assert.equal(attachment.etag, 'etag-attachment-1');
  assert.equal(attachment.securityScan.verdict, 'clean');
});

test('external capability registry is secret-free and keeps unvalidated providers pending', () => {
  const secret = 'fictional-private-secret-value';
  const env = {
    MODEL_PROVIDER: 'deepseek',
    DEEPSEEK_API_KEY: secret,
    OCR_PROVIDER: 'disabled',
    ATTACHMENT_STORAGE_PROVIDER: 'local_filesystem',
    ALERT_PROVIDER: 'https_webhook',
    ALERT_WEBHOOK_URL: `https://monitor.example/hooks/${secret}`,
    CENTRAL_LOGGING_PROVIDER: 'tencent_cls_loglistener',
    DOCKER_LOGGING_DRIVER: 'json-file',
    WECOM_CALLBACK_TOKEN: secret
  };

  assert.deepEqual(getCentralLoggingProviderStatus(env), {
    capability: 'central_logging',
    provider: 'tencent_cls_loglistener',
    configured: true,
    productionReady: false,
    reason: 'PROVIDER_VALIDATION_PENDING'
  });
  const statuses = getExternalCapabilityStatuses(env);
  assert.deepEqual(statuses.map((item) => item.capability), [
    'model',
    'search',
    'ocr',
    'object_storage',
    'alerting',
    'central_logging',
    'enterprise_messaging'
  ]);
  assert.equal(JSON.stringify(statuses).includes(secret), false);
  assert.equal(statuses.every((item) => typeof item.configured === 'boolean'), true);
  assert.equal(statuses.every((item) => item.productionReady === false), true);
});

test('CLS LogListener is available only with json-file buffering and bounded validation evidence', () => {
  const pending = getExternalCapabilityStatuses({
    MODEL_PROVIDER: 'disabled',
    OCR_PROVIDER: 'disabled',
    ATTACHMENT_STORAGE_PROVIDER: 'local_filesystem',
    ALERT_PROVIDER: 'disabled',
    CENTRAL_LOGGING_PROVIDER: 'tencent_cls_loglistener',
    DOCKER_LOGGING_DRIVER: 'json-file'
  }).find((item) => item.capability === 'central_logging');
  assert.equal(pending?.state, 'degraded');
  assert.equal(pending?.activationAllowed, false);

  const available = getExternalCapabilityStatuses({
    MODEL_PROVIDER: 'disabled',
    OCR_PROVIDER: 'disabled',
    ATTACHMENT_STORAGE_PROVIDER: 'local_filesystem',
    ALERT_PROVIDER: 'disabled',
    CENTRAL_LOGGING_PROVIDER: 'tencent_cls_loglistener',
    DOCKER_LOGGING_DRIVER: 'json-file',
    CENTRAL_LOGGING_PROVIDER_PRODUCTION_VALIDATED: 'true',
    CENTRAL_LOGGING_PROVIDER_VALIDATION_EVIDENCE_ID:
      'cls-query-1c8cc845-fd04-441b-a48e-6dd26e920c3e'
  }).find((item) => item.capability === 'central_logging');
  assert.equal(available?.state, 'available');
  assert.equal(available?.activationAllowed, true);

  const invalidDriver = getCentralLoggingProviderStatus({
    CENTRAL_LOGGING_PROVIDER: 'tencent_cls_loglistener',
    DOCKER_LOGGING_DRIVER: 'fluentd'
  });
  assert.equal(invalidDriver.configured, false);
});

test('external capability policy separates interface, configuration and validation states', () => {
  assert.deepEqual(Object.values(CAPABILITY_CLASSIFICATIONS), [
    'required_core',
    'deferred_safe',
    'optional_channel'
  ]);

  assert.deepEqual(normalizeCapabilityPolicyStatus({
    capability: 'synthetic_core',
    provider: 'disabled',
    configured: false,
    productionReady: false,
    reason: 'NOT_CONFIGURED'
  }, CAPABILITY_CLASSIFICATIONS.REQUIRED_CORE), {
    capability: 'synthetic_core',
    provider: 'disabled',
    configured: false,
    productionReady: false,
    reason: 'NOT_CONFIGURED',
    classification: 'required_core',
    state: 'disabled',
    interfaceReady: true,
    providerConfigured: false,
    productionValidated: false,
    activationAllowed: false,
    releaseImpact: 'block'
  });

  const configured = normalizeCapabilityPolicyStatus({
    capability: 'synthetic_provider',
    provider: 'example',
    configured: true,
    productionReady: false,
    reason: 'PROVIDER_VALIDATION_PENDING'
  }, CAPABILITY_CLASSIFICATIONS.DEFERRED_SAFE);
  assert.equal(configured.state, 'degraded');
  assert.equal(configured.releaseImpact, 'block');
  assert.equal(configured.activationAllowed, false);

  const validated = normalizeCapabilityPolicyStatus({
    capability: 'synthetic_channel',
    provider: 'example',
    configured: true,
    productionReady: true,
    reason: 'PROVIDER_VALIDATED'
  }, CAPABILITY_CLASSIFICATIONS.OPTIONAL_CHANNEL);
  assert.equal(validated.state, 'available');
  assert.equal(validated.releaseImpact, 'pass');
  assert.equal(validated.activationAllowed, true);
});

test('external capability registry assigns release classifications without exposing secrets', () => {
  const secret = 'fictional-capability-policy-secret';
  const statuses = getExternalCapabilityStatuses({
    MODEL_PROVIDER: 'deepseek',
    DEEPSEEK_API_KEY: secret,
    OCR_PROVIDER: 'disabled',
    ATTACHMENT_STORAGE_PROVIDER: 'local_filesystem',
    ALERT_PROVIDER: 'disabled',
    CENTRAL_LOGGING_PROVIDER: 'disabled',
    WECOM_CALLBACK_TOKEN: secret
  });

  assert.deepEqual(Object.fromEntries(statuses.map((item) => [item.capability, item.classification])), {
    model: 'deferred_safe',
    search: 'deferred_safe',
    ocr: 'deferred_safe',
    object_storage: 'deferred_safe',
    alerting: 'deferred_safe',
    central_logging: 'deferred_safe',
    enterprise_messaging: 'optional_channel'
  });
  assert.equal(statuses.every((item) => item.interfaceReady === true), true);
  assert.equal(statuses.every((item) => ['disabled', 'degraded', 'available'].includes(item.state)), true);
  assert.equal(statuses.find((item) => item.capability === 'object_storage')?.state, 'disabled');
  assert.equal(JSON.stringify(statuses).includes(secret), false);
});

test('configured external providers become production validated only with bounded evidence', () => {
  const baseEnv = {
    MODEL_PROVIDER: 'disabled',
    OCR_PROVIDER: 'disabled',
    ATTACHMENT_STORAGE_PROVIDER: 'local_filesystem',
    ALERT_PROVIDER: 'https_webhook',
    ALERT_WEBHOOK_URL: 'https://monitor.example/hooks/synthetic',
    CENTRAL_LOGGING_PROVIDER: 'disabled'
  };
  const pending = getExternalCapabilityStatuses(baseEnv)
    .find((item) => item.capability === 'alerting');
  assert.equal(pending.state, 'degraded');
  assert.equal(pending.productionValidated, false);
  assert.equal(pending.activationAllowed, false);

  const validated = getExternalCapabilityStatuses({
    ...baseEnv,
    ALERT_PROVIDER_PRODUCTION_VALIDATED: 'true',
    ALERT_PROVIDER_VALIDATION_EVIDENCE_ID: 'run-29250000000'
  }).find((item) => item.capability === 'alerting');
  assert.equal(validated.state, 'available');
  assert.equal(validated.productionValidated, true);
  assert.equal(validated.activationAllowed, true);
  assert.equal(JSON.stringify(validated).includes('run-29250000000'), false);

  const invalidEvidence = getExternalCapabilityStatuses({
    ...baseEnv,
    ALERT_PROVIDER_PRODUCTION_VALIDATED: 'true',
    ALERT_PROVIDER_VALIDATION_EVIDENCE_ID: 'contains whitespace and is invalid'
  }).find((item) => item.capability === 'alerting');
  assert.equal(invalidEvidence.productionValidated, false);
});

test('production runtime attestation applies to external credential providers, not PostgreSQL object storage', () => {
  const postgresObjectStorage = getExternalCapabilityStatuses({
    NODE_ENV: 'production',
    PRODUCTION_READINESS_REQUIRED: 'true',
    STORAGE_DRIVER: 'postgres',
    MODEL_PROVIDER: 'disabled',
    OCR_PROVIDER: 'disabled',
    ALERT_PROVIDER: 'disabled',
    CENTRAL_LOGGING_PROVIDER: 'disabled',
    ATTACHMENT_STORAGE_PROVIDER: 'postgres_object_store',
    OBJECT_STORAGE_PROVIDER_PRODUCTION_VALIDATED: 'true',
    OBJECT_STORAGE_PROVIDER_VALIDATION_EVIDENCE_ID: 'postgres-object-store-v1',
    T77_RUNTIME_ATTESTATION_REF: 'disabled'
  }).find((item) => item.capability === 'object_storage');
  assert.equal(postgresObjectStorage?.provider, 'postgres_object_store');
  assert.equal(postgresObjectStorage?.state, 'available');
  assert.equal(postgresObjectStorage?.activationAllowed, true);

  const externalObjectStorage = getExternalCapabilityStatuses({
    NODE_ENV: 'production',
    PRODUCTION_READINESS_REQUIRED: 'true',
    MODEL_PROVIDER: 'disabled',
    OCR_PROVIDER: 'disabled',
    ALERT_PROVIDER: 'disabled',
    CENTRAL_LOGGING_PROVIDER: 'disabled',
    ATTACHMENT_STORAGE_PROVIDER: 'tencent_cos',
    OBJECT_STORAGE_ENDPOINT: 'https://cos.example.test',
    OBJECT_STORAGE_BUCKET: 'bucket',
    OBJECT_STORAGE_REGION: 'ap-guangzhou',
    OBJECT_STORAGE_CREDENTIAL_REF: 'file:object-storage-credentials',
    OBJECT_STORAGE_PROVIDER_PRODUCTION_VALIDATED: 'true',
    OBJECT_STORAGE_PROVIDER_VALIDATION_EVIDENCE_ID: 'cos-probe-test',
    T77_RUNTIME_ATTESTATION_REF: 'disabled'
  }).find((item) => item.capability === 'object_storage');
  assert.equal(externalObjectStorage?.state, 'degraded');
  assert.equal(externalObjectStorage?.activationAllowed, false);
});
