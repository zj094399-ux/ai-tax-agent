import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  createAttachmentSecurityScanner,
  isAttachmentSecurityScanRequired
} from '../providers/attachment-security-scanner.js';
import { createAttachmentStorageProvider } from '../providers/attachment-storage-provider.js';

const allowedTypes = new Map([
  ['application/pdf', { extension: '.pdf', signature: (buffer) => buffer.subarray(0, 4).toString() === '%PDF' }],
  ['image/png', { extension: '.png', signature: (buffer) => buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) }],
  ['image/jpeg', { extension: '.jpg', signature: (buffer) => buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff }]
]);

export async function saveChatAttachment(
  context,
  payload,
  { storageProvider, securityScanner, environment = process.env } = {}
) {
  const inspected = inspectChatAttachmentPayload(payload);
  const { name, mimeType, config, buffer, contentSha256 } = inspected;
  const root = path.resolve(process.env.UPLOAD_ROOT || path.join(process.cwd(), 'data', 'uploads'));
  const scope = [
    safeSegment(context.organizationId),
    safeSegment(context.enterpriseId)
  ];
  const id = normalizeAttachmentId(payload.attachmentId) || `attachment_${crypto.randomUUID()}`;
  const fileName = `${id}${config.extension}`;
  const storageKey = [...scope, contentSha256.slice(0, 16), fileName].join('/');
  const provider = storageProvider || createDefaultStorageProvider(root);
  let securityScan = null;
  if (isAttachmentSecurityScanRequired({
    env: environment,
    storageProvider: provider,
    securityScanner
  })) {
    const scanner = securityScanner || createAttachmentSecurityScanner({ env: environment });
    securityScan = validateCleanSecurityScanEvidence(await scanner.scan({
      buffer,
      contentSha256,
      mimeType
    }), {
      contentSha256,
      scannedBytes: buffer.length
    });
  }
  const stored = await provider.put({
    storageKey,
    buffer,
    contentType: mimeType,
    metadata: { name, mimeType, organizationId: context.organizationId, enterpriseId: context.enterpriseId }
  });
  const providerStatus = provider.status();
  return {
    id,
    organizationId: context.organizationId,
    enterpriseId: context.enterpriseId,
    name,
    mimeType,
    size: buffer.length,
    contentSha256,
    storageKey: stored?.storageKey || storageKey,
    storageVersionId: normalizeStorageVersionId(stored?.versionId),
    storageScope: scope.join('/'),
    storageProvider: providerStatus.provider,
    storageProviderProductionReady: providerStatus.productionReady,
    securityScan,
    etag: String(stored?.etag || '').slice(0, 160),
    ocrStatus: mimeType.startsWith('image/') ? 'reserved' : 'not_applicable',
    createdAt: new Date().toISOString()
  };
}

export function inspectChatAttachmentPayload(payload = {}) {
  const name = String(payload.name || '').trim().slice(0, 160);
  const mimeType = String(payload.mimeType || '').trim().toLowerCase();
  const config = allowedTypes.get(mimeType);
  if (!name || !config) throw codedError('ATTACHMENT_TYPE_NOT_ALLOWED');
  const extension = path.extname(name).toLowerCase();
  const allowedExtensions = config.extension === '.jpg' ? new Set(['.jpg', '.jpeg']) : new Set([config.extension]);
  if (!allowedExtensions.has(extension)) throw codedError('ATTACHMENT_EXTENSION_MISMATCH');
  const buffer = Buffer.from(String(payload.contentBase64 || ''), 'base64');
  if (!buffer.length || buffer.length > 1024 * 1024) throw codedError('ATTACHMENT_SIZE_INVALID');
  if (!config.signature(buffer)) throw codedError('ATTACHMENT_CONTENT_INVALID');
  return {
    name,
    mimeType,
    size: buffer.length,
    config,
    buffer,
    contentSha256: crypto.createHash('sha256').update(buffer).digest('hex')
  };
}

export async function deleteChatAttachmentFile(attachment, { storageProvider } = {}) {
  const root = path.resolve(process.env.UPLOAD_ROOT || path.join(process.cwd(), 'data', 'uploads'));
  const provider = storageProvider || createDefaultStorageProvider(root);
  await provider.delete({
    storageKey: String(attachment?.storageKey || ''),
    metadata: attachmentStorageScope(attachment),
    ...(attachment?.storageVersionId
      ? { versionId: normalizeStorageVersionId(attachment.storageVersionId) }
      : {})
  });
}

export function encodeAttachmentStorageVersionIdForAudit(value) {
  const normalized = normalizeStorageVersionId(value);
  if (!normalized) return null;
  return Buffer.from(normalized, 'utf8')
    .toString('base64url')
    .match(/.{1,24}/g)
    .join('.');
}

export async function readChatAttachmentFile(attachment, { storageProvider } = {}) {
  const root = path.resolve(process.env.UPLOAD_ROOT || path.join(process.cwd(), 'data', 'uploads'));
  const provider = storageProvider || createDefaultStorageProvider(root);
  const stored = await provider.get({
    storageKey: String(attachment?.storageKey || ''),
    metadata: attachmentStorageScope(attachment),
    ...(attachment?.storageVersionId
      ? { versionId: normalizeStorageVersionId(attachment.storageVersionId) }
      : {})
  });
  const buffer = Buffer.isBuffer(stored?.buffer) ? stored.buffer : null;
  if (!buffer || !buffer.length || buffer.length > 1024 * 1024) {
    throw codedError('ATTACHMENT_STORAGE_RESPONSE_INVALID');
  }
  const expectedSize = Number(attachment?.size || 0);
  const expectedSha256 = String(attachment?.contentSha256 || '');
  if ((expectedSize > 0 && expectedSize !== buffer.length)
    || (expectedSha256 && crypto.createHash('sha256').update(buffer).digest('hex') !== expectedSha256)) {
    throw codedError('ATTACHMENT_STORAGE_INTEGRITY_FAILED');
  }
  return { buffer };
}

function attachmentStorageScope(attachment) {
  return {
    organizationId: String(attachment?.organizationId || ''),
    enterpriseId: String(attachment?.enterpriseId || '')
  };
}

export function deriveChatAttachmentId(context, payload = {}) {
  const idempotencyKey = String(payload.idempotencyKey || '').trim();
  if (!idempotencyKey) return '';
  if (idempotencyKey.length < 8 || idempotencyKey.length > 200
    || !/^[A-Za-z0-9:_./-]+$/.test(idempotencyKey)) {
    throw codedError('ATTACHMENT_IDEMPOTENCY_KEY_INVALID');
  }
  const digest = crypto.createHash('sha256').update(JSON.stringify({
    organizationId: String(context.organizationId || ''),
    enterpriseId: String(context.enterpriseId || ''),
    actorUserId: String(context.actorUserId || ''),
    sessionId: String(context.sessionId || ''),
    purpose: String(payload.purpose || 'customer_material'),
    idempotencyKey
  })).digest('hex').slice(0, 40);
  return `attachment_${digest}`;
}

export function publicChatAttachment(attachment = {}) {
  return {
    id: String(attachment.id || ''),
    name: String(attachment.name || ''),
    mimeType: String(attachment.mimeType || ''),
    size: Number(attachment.size || 0),
    ocrStatus: attachment.ocrStatus || null,
    reviewStatus: attachment.reviewStatus || null,
    reviewVersion: attachment.reviewVersion || null,
    replacesAttachmentId: attachment.replacesAttachmentId || null,
    invoiceId: attachment.invoiceId || null,
    supplementCycle: attachment.supplementCycle || null,
    purpose: attachment.purpose || 'customer_material',
    taskId: attachment.taskId || null,
    createdAt: attachment.createdAt || null
  };
}

function createDefaultStorageProvider(root) {
  const provider = String(process.env.ATTACHMENT_STORAGE_PROVIDER || 'local_filesystem').trim().toLowerCase();
  if (provider !== 'local_filesystem') return createAttachmentStorageProvider({ env: process.env });
  if (process.env.NODE_ENV === 'production' || process.env.APP_ENV === 'production') {
    throw codedError('LOCAL_ATTACHMENT_STORAGE_FORBIDDEN');
  }
  return createLocalStorageProvider(root);
}

function createLocalStorageProvider(root) {
  return createAttachmentStorageProvider({
    env: { ATTACHMENT_STORAGE_PROVIDER: 'local_filesystem' },
    adapters: {
      local_filesystem: {
        async put({ storageKey, buffer }) {
          const target = scopedStorageTarget(root, storageKey);
          await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
          await fs.writeFile(target, buffer, { mode: 0o600, flag: 'wx' });
          return { storageKey };
        },
        async delete({ storageKey }) {
          await fs.rm(scopedStorageTarget(root, storageKey), { force: true });
        },
        async get({ storageKey }) {
          const target = scopedStorageTarget(root, storageKey);
          return { storageKey, buffer: await fs.readFile(target) };
        },
        async head({ storageKey }) {
          const target = scopedStorageTarget(root, storageKey);
          const stat = await fs.stat(target);
          return { storageKey, contentLength: stat.size };
        }
      }
    }
  });
}

function scopedStorageTarget(root, storageKey) {
  const target = path.resolve(root, String(storageKey || ''));
  if (!target.startsWith(`${root}${path.sep}`)) throw codedError('ATTACHMENT_STORAGE_KEY_INVALID');
  return target;
}

function safeSegment(value) {
  return String(value || '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 120) || 'unknown';
}

function normalizeAttachmentId(value) {
  const id = String(value || '');
  if (!id) return '';
  if (!/^attachment_[a-zA-Z0-9_-]{8,80}$/.test(id)) throw codedError('ATTACHMENT_ID_INVALID');
  return id;
}

function normalizeStorageVersionId(value) {
  const normalized = String(value || '').trim();
  if (!normalized) return null;
  if (normalized.length > 1024
    || hasDisallowedVersionCharacter(normalized)
    || !/^[A-Za-z0-9._=:+/-]+$/.test(normalized)) {
    throw codedError('ATTACHMENT_STORAGE_VERSION_INVALID');
  }
  return normalized;
}

function hasDisallowedVersionCharacter(value) {
  return Array.from(value).some((character) => {
    const codePoint = character.codePointAt(0);
    return codePoint <= 0x1f || codePoint === 0x7f || character.trim() === '';
  });
}

function validateCleanSecurityScanEvidence(value, expected) {
  const provider = String(value?.provider || '').trim().toLowerCase();
  const contentSha256 = String(value?.contentSha256 || '').trim().toLowerCase();
  const scannedAtMs = Date.parse(String(value?.scannedAt || ''));
  const now = Date.now();
  const valid = value?.verdict === 'clean'
    && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(provider)
    && contentSha256 === expected.contentSha256
    && Number.isSafeInteger(value?.scannedBytes)
    && value.scannedBytes === expected.scannedBytes
    && safeScanVersion(value?.engineVersion)
    && safeScanVersion(value?.signatureVersion)
    && Number.isFinite(scannedAtMs)
    && scannedAtMs <= now + 30_000
    && scannedAtMs >= now - 5 * 60 * 1000;
  if (!valid) throw codedError('ATTACHMENT_SECURITY_SCAN_EVIDENCE_INVALID');
  return {
    provider,
    verdict: 'clean',
    contentSha256,
    scannedBytes: value.scannedBytes,
    engineVersion: String(value.engineVersion),
    signatureVersion: String(value.signatureVersion),
    ruleVersion: safeScanVersion(value.ruleVersion) ? String(value.ruleVersion) : null,
    attemptCount: Number.isSafeInteger(value.attemptCount) && value.attemptCount > 0
      ? value.attemptCount
      : 1,
    scannedAt: new Date(scannedAtMs).toISOString()
  };
}

function safeScanVersion(value) {
  return /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,79}$/.test(String(value || ''));
}

function codedError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}
