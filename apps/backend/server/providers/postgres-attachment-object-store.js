import crypto from 'node:crypto';
import { PostgresAttachmentObjectRepository } from '../repositories/postgres-attachment-object-repository.js';

const MAX_OBJECT_BYTES = 1024 * 1024;
const ALLOWED_CONTENT_TYPES = new Set(['application/pdf', 'image/png', 'image/jpeg']);

export function createPostgresAttachmentObjectStore({ pool, now = () => new Date().toISOString() } = {}) {
  const repository = new PostgresAttachmentObjectRepository(pool);

  return Object.freeze({
    productionReady: true,
    async put(input = {}) {
      const scoped = validateWriteInput(input);
      const sha256 = crypto.createHash('sha256').update(scoped.buffer).digest('hex');
      const existing = await repository.insertOrFind({
        ...scoped,
        sha256,
        createdAt: now()
      });
      if (!existing
        || existing.content_sha256 !== sha256
        || Number(existing.size_bytes) !== scoped.buffer.length) {
        throw codedError('OBJECT_STORAGE_IDEMPOTENCY_CONFLICT');
      }
      return { storageKey: scoped.storageKey, versionId: sha256, etag: sha256 };
    },
    async get(input = {}) {
      const scoped = validateReadInput(input);
      const row = await repository.find(scoped);
      if (!row) throw codedError('OBJECT_STORAGE_OBJECT_NOT_FOUND');
      if (scoped.versionId && row.content_sha256 !== scoped.versionId) {
        throw codedError('OBJECT_STORAGE_VERSION_MISMATCH');
      }
      const buffer = Buffer.isBuffer(row.content_bytes)
        ? row.content_bytes
        : Buffer.from(row.content_bytes || []);
      if (buffer.length !== Number(row.size_bytes)
        || crypto.createHash('sha256').update(buffer).digest('hex') !== row.content_sha256) {
        throw codedError('OBJECT_STORAGE_INTEGRITY_FAILED');
      }
      return { storageKey: scoped.storageKey, buffer, versionId: row.content_sha256 };
    },
    async head(input = {}) {
      const scoped = validateReadInput(input);
      const row = await repository.head(scoped);
      if (!row) throw codedError('OBJECT_STORAGE_OBJECT_NOT_FOUND');
      if (scoped.versionId && row.content_sha256 !== scoped.versionId) {
        throw codedError('OBJECT_STORAGE_VERSION_MISMATCH');
      }
      return {
        storageKey: scoped.storageKey,
        contentLength: Number(row.size_bytes),
        versionId: row.content_sha256
      };
    },
    async delete(input = {}) {
      const scoped = validateReadInput(input);
      const result = await repository.delete(scoped);
      if (scoped.versionId && result.existingVersionId) {
        throw codedError('OBJECT_STORAGE_VERSION_MISMATCH');
      }
      return { storageKey: scoped.storageKey, deleted: result.deleted };
    }
  });
}

function validateWriteInput(input) {
  const metadata = input?.metadata && typeof input.metadata === 'object' ? input.metadata : {};
  const organizationId = safeScope(metadata.organizationId);
  const enterpriseId = safeScope(metadata.enterpriseId);
  const storageKey = safeStorageKey(input.storageKey);
  if (!organizationId || !enterpriseId
    || !storageKey.startsWith(`${organizationId}/${enterpriseId}/`)) {
    throw codedError('OBJECT_STORAGE_SCOPE_INVALID');
  }
  const buffer = Buffer.isBuffer(input.buffer) ? input.buffer : null;
  const contentType = String(input.contentType || '').trim().toLowerCase();
  if (!buffer?.length || buffer.length > MAX_OBJECT_BYTES) {
    throw codedError('OBJECT_STORAGE_SIZE_INVALID');
  }
  if (!ALLOWED_CONTENT_TYPES.has(contentType)) throw codedError('OBJECT_STORAGE_CONTENT_TYPE_INVALID');
  return { organizationId, enterpriseId, storageKey, buffer, contentType };
}

function validateReadInput(input) {
  const storageKey = safeStorageKey(input.storageKey);
  const metadata = input?.metadata && typeof input.metadata === 'object' ? input.metadata : {};
  const organizationId = safeScope(metadata.organizationId);
  const enterpriseId = safeScope(metadata.enterpriseId);
  if (!organizationId || !enterpriseId
    || !storageKey.startsWith(`${organizationId}/${enterpriseId}/`)) {
    throw codedError('OBJECT_STORAGE_SCOPE_INVALID');
  }
  const versionId = String(input.versionId || '').trim().toLowerCase();
  if (versionId && !/^[a-f0-9]{64}$/.test(versionId)) {
    throw codedError('OBJECT_STORAGE_VERSION_INVALID');
  }
  return { organizationId, enterpriseId, storageKey, versionId };
}

function safeStorageKey(value) {
  const storageKey = String(value || '').trim();
  if (!storageKey
    || storageKey.length > 420
    || storageKey.startsWith('/')
    || storageKey.includes('..')
    || !/^[A-Za-z0-9_./-]+$/.test(storageKey)
    || storageKey.split('/').some((segment) => !segment)) {
    throw codedError('OBJECT_STORAGE_KEY_INVALID');
  }
  return storageKey;
}

function safeScope(value) {
  const text = String(value || '').trim();
  return /^[A-Za-z0-9_-]{1,120}$/.test(text) ? text : '';
}

function codedError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}
