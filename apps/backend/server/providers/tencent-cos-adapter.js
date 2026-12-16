import COS from 'cos-nodejs-sdk-v5';
import { resolveCredentialReference } from './credentials.js';

const MAX_STORAGE_KEY_BYTES = 1024;
const MAX_ATTACHMENT_BYTES = 1024 * 1024;

export function createTencentCosAdapter({
  env = process.env,
  clientFactory = (options) => new COS(options),
  credentialResolver = (reference) => resolveCredentialReference(reference, {
    secretRoot: env.P3_SECRET_ROOT
  })
} = {}) {
  const config = resolveCosConfig(env);
  let clientPromise;

  async function getClient() {
    if (!clientPromise) {
      clientPromise = Promise.resolve()
        .then(() => credentialResolver(config.credentialRef))
        .then(parseCredential)
        .then((credential) => clientFactory({
          SecretId: credential.secretId,
          SecretKey: credential.secretKey,
          ...(credential.securityToken ? { SecurityToken: credential.securityToken } : {}),
          Protocol: 'https:'
        }));
    }
    return clientPromise;
  }

  function commonParams(storageKey) {
    return {
      Bucket: config.bucket,
      Region: config.region,
      Key: validateStorageKey(storageKey)
    };
  }

  return {
    async put({ storageKey, buffer, contentType, signal }) {
      if (!Buffer.isBuffer(buffer)) throw internalError('OBJECT_STORAGE_INPUT_INVALID');
      const client = await getClient();
      const params = {
        ...commonParams(storageKey),
        Body: buffer,
        ContentLength: buffer.length,
        ...(contentType ? { ContentType: String(contentType).slice(0, 160) } : {})
      };
      const result = await callCos(client, 'putObject', params, signal);
      return {
        storageKey: params.Key,
        etag: normalizeEtag(result?.ETag),
        versionId: versionIdFrom(result),
        requestId: requestIdFrom(result),
        size: buffer.length
      };
    },

    async get({ storageKey, versionId, signal }) {
      const exactVersionId = requireVersionId(versionId);
      const client = await getClient();
      const params = {
        ...commonParams(storageKey),
        VersionId: exactVersionId,
        Range: `bytes=0-${MAX_ATTACHMENT_BYTES}`
      };
      const result = await callCos(client, 'getObject', params, signal);
      const buffer = normalizeBody(result?.Body);
      if (buffer.length < 1 || buffer.length > MAX_ATTACHMENT_BYTES) {
        throw internalError('OBJECT_STORAGE_RESPONSE_SIZE_INVALID');
      }
      const headers = normalizeHeaders(result?.headers);
      return {
        storageKey: params.Key,
        versionId: requireMatchingVersionId(result, exactVersionId),
        buffer,
        etag: normalizeEtag(result?.ETag || headers.etag),
        requestId: requestIdFrom(result),
        contentLength: contentLengthFrom(headers, buffer.length),
        contentType: String(headers['content-type'] || '').slice(0, 160)
      };
    },

    async head({ storageKey, versionId, signal }) {
      const exactVersionId = requireVersionId(versionId);
      const client = await getClient();
      const params = {
        ...commonParams(storageKey),
        VersionId: exactVersionId
      };
      const result = await callCos(client, 'headObject', params, signal);
      const headers = normalizeHeaders(result?.headers);
      return {
        storageKey: params.Key,
        versionId: requireMatchingVersionId(result, exactVersionId),
        etag: normalizeEtag(result?.ETag || headers.etag),
        requestId: requestIdFrom(result),
        contentLength: contentLengthFrom(headers),
        contentType: String(headers['content-type'] || '').slice(0, 160)
      };
    },

    async delete({ storageKey, versionId, signal }) {
      const exactVersionId = requireVersionId(versionId);
      const client = await getClient();
      const params = {
        ...commonParams(storageKey),
        VersionId: exactVersionId
      };
      const result = await callCos(client, 'deleteObject', params, signal);
      return {
        storageKey: params.Key,
        versionId: requireMatchingVersionId(result, exactVersionId, { allowMissing: true }),
        deleted: true,
        requestId: requestIdFrom(result)
      };
    }
  };
}

function resolveCosConfig(env) {
  const endpoint = String(env.OBJECT_STORAGE_ENDPOINT || '').trim();
  const bucket = String(env.OBJECT_STORAGE_BUCKET || '').trim();
  const region = String(env.OBJECT_STORAGE_REGION || '').trim();
  const credentialRef = String(env.OBJECT_STORAGE_CREDENTIAL_REF || '').trim();
  if (!endpoint || !bucket || !region || !credentialRef) {
    throw internalError('OBJECT_STORAGE_CONFIGURATION_INCOMPLETE');
  }
  let endpointUrl;
  try {
    endpointUrl = new URL(endpoint);
  } catch {
    throw internalError('OBJECT_STORAGE_ENDPOINT_INVALID');
  }
  if (endpointUrl.protocol !== 'https:' || endpointUrl.username || endpointUrl.password) {
    throw internalError('OBJECT_STORAGE_ENDPOINT_INVALID');
  }
  const expectedHost = `cos.${region}.myqcloud.com`;
  if (endpointUrl.hostname !== expectedHost && !endpointUrl.hostname.endsWith(`.${expectedHost}`)) {
    throw internalError('OBJECT_STORAGE_ENDPOINT_INVALID');
  }
  if (!/^[a-z0-9][a-z0-9-]{1,62}-[0-9]{5,20}$/.test(bucket)) {
    throw internalError('OBJECT_STORAGE_BUCKET_INVALID');
  }
  if (!/^[a-z]{2,12}-[a-z0-9-]{2,40}$/.test(region)) {
    throw internalError('OBJECT_STORAGE_REGION_INVALID');
  }
  if (!/^file:[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/.test(credentialRef)) {
    throw internalError('OBJECT_STORAGE_CREDENTIAL_REF_INVALID');
  }
  return { endpoint, bucket, region, credentialRef };
}

function parseCredential(raw) {
  let value;
  try {
    value = JSON.parse(String(raw || ''));
  } catch {
    throw internalError('OBJECT_STORAGE_CREDENTIAL_INVALID');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw internalError('OBJECT_STORAGE_CREDENTIAL_INVALID');
  }
  const keys = Object.keys(value);
  if (keys.some((key) => !['secretId', 'secretKey', 'securityToken'].includes(key))) {
    throw internalError('OBJECT_STORAGE_CREDENTIAL_INVALID');
  }
  const secretId = String(value.secretId || '').trim();
  const secretKey = String(value.secretKey || '').trim();
  const securityToken = String(value.securityToken || '').trim();
  if (!secretId || !secretKey || secretId.length > 256 || secretKey.length > 512
    || securityToken.length > 4096) {
    throw internalError('OBJECT_STORAGE_CREDENTIAL_INVALID');
  }
  return { secretId, secretKey, securityToken };
}

function validateStorageKey(value) {
  const key = String(value || '');
  if (!key || key.startsWith('/') || key.includes('\\') || key.includes('\0')
    || key.split('/').some((segment) => !segment || segment === '.' || segment === '..')
    || Buffer.byteLength(key, 'utf8') > MAX_STORAGE_KEY_BYTES) {
    throw internalError('OBJECT_STORAGE_KEY_INVALID');
  }
  return key;
}

function callCos(client, method, params, signal) {
  return new Promise((resolve, reject) => {
    let request;
    let settled = false;
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', abort);
      callback(value);
    };
    const abort = () => {
      try {
        request?.abort?.();
      } catch {
        // The stable outer provider error is more important than an SDK abort detail.
      }
      const error = internalError('OBJECT_STORAGE_REQUEST_ABORTED');
      error.name = 'AbortError';
      finish(reject, error);
    };
    if (signal?.aborted) {
      abort();
      return;
    }
    signal?.addEventListener('abort', abort, { once: true });
    try {
      request = client[method](params, (error, data) => {
        if (error) {
          finish(reject, sanitizeSdkError(error));
          return;
        }
        finish(resolve, data || {});
      });
    } catch (error) {
      finish(reject, sanitizeSdkError(error));
    }
  });
}

function sanitizeSdkError(error) {
  const safe = internalError('OBJECT_STORAGE_SDK_REQUEST_FAILED');
  if (Number.isFinite(Number(error?.statusCode))) safe.statusCode = Number(error.statusCode);
  if (Number.isFinite(Number(error?.status))) safe.status = Number(error.status);
  return safe;
}

function normalizeBody(value) {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value);
  if (typeof value === 'string') return Buffer.from(value);
  throw internalError('OBJECT_STORAGE_RESPONSE_BODY_INVALID');
}

function normalizeHeaders(value) {
  if (!value || typeof value !== 'object') return {};
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [String(key).toLowerCase(), item])
  );
}

function contentLengthFrom(headers, fallback) {
  const value = Number(headers['content-length']);
  if (Number.isSafeInteger(value) && value >= 0) return value;
  if (Number.isSafeInteger(fallback) && fallback >= 0) return fallback;
  throw internalError('OBJECT_STORAGE_RESPONSE_LENGTH_INVALID');
}

function requestIdFrom(result) {
  const headers = normalizeHeaders(result?.headers);
  return String(headers['x-cos-request-id'] || result?.RequestId || '').slice(0, 160);
}

function versionIdFrom(result) {
  const headers = normalizeHeaders(result?.headers);
  return requireVersionId(result?.VersionId || headers['x-cos-version-id']);
}

function requireMatchingVersionId(result, expected, { allowMissing = false } = {}) {
  const headers = normalizeHeaders(result?.headers);
  const returned = String(result?.VersionId || headers['x-cos-version-id'] || '').trim();
  if (!returned && allowMissing) return expected;
  const normalized = requireVersionId(returned);
  if (normalized !== expected) throw internalError('OBJECT_STORAGE_VERSION_ID_MISMATCH');
  return normalized;
}

function requireVersionId(value) {
  const normalized = String(value || '').trim();
  if (!normalized) throw internalError('OBJECT_STORAGE_VERSION_ID_REQUIRED');
  if (normalized.length > 1024
    || hasDisallowedVersionCharacter(normalized)
    || !/^[A-Za-z0-9._=:+/-]+$/.test(normalized)) {
    throw internalError('OBJECT_STORAGE_VERSION_ID_INVALID');
  }
  return normalized;
}

function hasDisallowedVersionCharacter(value) {
  return Array.from(value).some((character) => {
    const codePoint = character.codePointAt(0);
    return codePoint <= 0x1f || codePoint === 0x7f || character.trim() === '';
  });
}

function normalizeEtag(value) {
  return String(value || '').replace(/^"|"$/g, '').slice(0, 256);
}

function internalError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}
