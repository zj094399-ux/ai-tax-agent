import crypto from 'node:crypto';
import { hashPassword } from '../security/credentials.js';

const DELETE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const EXPORT_RETENTION_MS = 24 * 60 * 60 * 1000;
const NORMAL_TRANSFER_CUSTOMERS = 10;
const NORMAL_TRANSFER_OPEN_ITEMS = 20;
const STANDARD_EXPORT_SCOPES = new Set(['accounts', 'enterprises', 'account_lifecycle']);
const HIGH_EXPORT_SCOPES = new Set([
  'attachments', 'communications', 'formal_accounting', 'cross_year', 'all'
]);

export class PostgresLifecycleService {
  constructor(repository, authService, { environment = process.env } = {}) {
    this.repository = repository;
    this.authService = authService;
    this.environment = environment;
  }

  async listAccounts(token) {
    const authenticated = await this.requireFullAuthentication(token);
    requireOrganizationManager(authenticated.actor);
    const accounts = await this.repository.listAccounts({
      organizationId: authenticated.actor.organizationId
    });
    return {
      ok: true,
      accounts: accounts.filter((target) => canManageAccount(authenticated.actor, target))
    };
  }

  async transitionAccount(token, input = {}) {
    const authenticated = await this.requireFullAuthentication(token);
    requireOrganizationManager(authenticated.actor);
    await this.assertOrganizationAllowsLifecycle(authenticated.actor.organizationId, authenticated.actor);
    const accounts = await this.repository.listAccounts({
      organizationId: authenticated.actor.organizationId
    });
    const target = accounts.find((account) => account.id === clean(input.userId));
    if (!target || !canManageAccount(authenticated.actor, target)) throw codedError('PERMISSION_DENIED', 403);
    if (target.roles.includes('organization_owner') || target.roles.includes('system_admin')) {
      throw codedError('ACCOUNT_LIFECYCLE_PROTECTED', 403);
    }
    const reason = requiredText(input.reason, 'ACCOUNT_LIFECYCLE_REASON_REQUIRED');
    const result = await this.repository.transitionAccount({
      organizationId: authenticated.actor.organizationId,
      userId: target.id,
      action: enumValue(input.action, [
        'disable', 'restore', 'request_deletion', 'cancel_deletion'
      ], 'ACCOUNT_LIFECYCLE_ACTION_INVALID'),
      reason,
      expectedVersion: optionalInteger(input.version),
      actor: authenticated.actor,
      sessionId: authenticated.session.id,
      retentionMs: DELETE_RETENTION_MS,
      timestamp: new Date().toISOString()
    });
    return { ok: true, accountLifecycle: result };
  }

  async listResponsibilityTransfers(token) {
    const authenticated = await this.requireFullAuthentication(token);
    if (!isOrganizationStaff(authenticated.actor)) throw codedError('PERMISSION_DENIED', 403);
    const transfers = await this.repository.listTransfers({
      organizationId: authenticated.actor.organizationId
    });
    return {
      ok: true,
      transfers: transfers.filter((batch) => (
        isOrganizationManager(authenticated.actor)
        || [batch.sourceUserId, batch.targetUserId, batch.initiatedBy].includes(authenticated.actor.id)
      ))
    };
  }

  async createResponsibilityTransfer(token, input = {}) {
    const authenticated = await this.requireFullAuthentication(token);
    requireOrganizationManager(authenticated.actor);
    await this.assertOrganizationAllowsLifecycle(authenticated.actor.organizationId, authenticated.actor);
    const sourceUserId = requiredText(input.sourceUserId, 'TRANSFER_SOURCE_REQUIRED');
    const targetUserId = requiredText(input.targetUserId, 'TRANSFER_TARGET_REQUIRED');
    const accounts = await this.repository.listAccounts({
      organizationId: authenticated.actor.organizationId
    });
    const source = accounts.find((account) => account.id === sourceUserId);
    const target = accounts.find((account) => account.id === targetUserId);
    if (!source || !target) throw codedError('TRANSFER_ACCOUNT_NOT_FOUND', 404);
    if (!canManageAccount(authenticated.actor, source)) throw codedError('PERMISSION_DENIED', 403);
    const reason = requiredText(input.reason, 'TRANSFER_REASON_REQUIRED');
    const idempotencyKey = requiredText(input.idempotencyKey, 'IDEMPOTENCY_KEY_REQUIRED').slice(0, 160);
    const transfer = await this.repository.prepareResponsibilityTransfer({
      organizationId: authenticated.actor.organizationId,
      sourceUserId,
      targetUserId,
      reason,
      idempotencyKey,
      reverseOfBatchId: clean(input.reverseOfBatchId) || null,
      normalCustomerLimit: NORMAL_TRANSFER_CUSTOMERS,
      normalOpenItemLimit: NORMAL_TRANSFER_OPEN_ITEMS,
      actor: authenticated.actor,
      sessionId: authenticated.session.id,
      timestamp: new Date().toISOString()
    });
    return { ok: true, transfer };
  }

  async actOnResponsibilityTransfer(token, input = {}) {
    const authenticated = await this.requireFullAuthentication(token);
    if (!isOrganizationStaff(authenticated.actor)) throw codedError('PERMISSION_DENIED', 403);
    const action = enumValue(input.action, ['receiver_confirm', 'review', 'retry'], 'TRANSFER_ACTION_INVALID');
    if (action === 'review' && !isIndependentReviewer(authenticated.actor)) {
      throw codedError('TRANSFER_REVIEW_PERMISSION_DENIED', 403);
    }
    if (action === 'retry' && !isOrganizationManager(authenticated.actor)) {
      throw codedError('PERMISSION_DENIED', 403);
    }
    const transfer = await this.repository.actOnResponsibilityTransfer({
      organizationId: authenticated.actor.organizationId,
      batchId: requiredText(input.batchId, 'TRANSFER_BATCH_REQUIRED'),
      action,
      approved: action === 'review' ? Boolean(input.approved) : undefined,
      comment: clean(input.comment).slice(0, 500),
      expectedVersion: optionalInteger(input.version),
      actor: authenticated.actor,
      sessionId: authenticated.session.id,
      timestamp: new Date().toISOString()
    });
    return { ok: true, transfer };
  }

  async getOrganizationLifecycle(token, input = {}) {
    const authenticated = await this.requireFullAuthentication(token);
    const systemScope = hasRole(authenticated.actor, 'system_admin');
    if (!systemScope && !isOrganizationManager(authenticated.actor)) throw codedError('PERMISSION_DENIED', 403);
    const organizationId = systemScope
      ? requiredText(input.organizationId, 'ORGANIZATION_REQUIRED')
      : authenticated.actor.organizationId;
    return {
      ok: true,
      organizationLifecycle: await this.repository.getOrganizationLifecycle(organizationId, { systemScope })
    };
  }

  async transitionOrganization(token, input = {}) {
    const authenticated = await this.requireFullAuthentication(token);
    if (!hasRole(authenticated.actor, 'system_admin')) throw codedError('PERMISSION_DENIED', 403);
    const result = await this.repository.transitionOrganization({
      organizationId: requiredText(input.organizationId, 'ORGANIZATION_REQUIRED'),
      action: enumValue(input.action, [
        'disable', 'restore', 'freeze', 'request_deletion', 'cancel_deletion'
      ], 'ORGANIZATION_LIFECYCLE_ACTION_INVALID'),
      reason: requiredText(input.reason, 'ORGANIZATION_LIFECYCLE_REASON_REQUIRED'),
      expectedVersion: optionalInteger(input.version),
      retentionMs: DELETE_RETENTION_MS,
      actor: authenticated.actor,
      timestamp: new Date().toISOString()
    });
    return { ok: true, organizationLifecycle: result };
  }

  async requestDataExport(token, input = {}) {
    const authenticated = await this.requireFullAuthentication(token);
    requireOrganizationManager(authenticated.actor);
    const organizationState = await this.repository.getOrganizationLifecycle(
      authenticated.actor.organizationId
    );
    if (!['active', 'disabled', 'frozen', 'pending_deletion'].includes(organizationState.state)) {
      throw codedError('EXPORT_ORGANIZATION_STATE_INVALID', 409);
    }
    const scope = normalizeExportScope(input.scope);
    const highScope = scope.some((item) => HIGH_EXPORT_SCOPES.has(item));
    const approvalRequired = highScope || organizationState.impact.customers >= 100;
    if (
      highScope
      && !['s3', 'oss', 'cos', 'minio'].includes(
        String(
          this.environment.ATTACHMENT_STORAGE_PROVIDER
          || this.environment.OBJECT_STORAGE_PROVIDER
          || 'disabled'
        ).toLowerCase()
      )
    ) {
      throw codedError('SENSITIVE_EXPORT_STORAGE_NOT_AVAILABLE', 503);
    }
    const request = await this.repository.createExportRequest({
      organizationId: authenticated.actor.organizationId,
      actor: authenticated.actor,
      sessionId: authenticated.session.id,
      purpose: requiredText(input.purpose, 'EXPORT_PURPOSE_REQUIRED').slice(0, 500),
      scope,
      approvalRequired,
      timestamp: new Date().toISOString()
    });
    const completed = approvalRequired ? request : await this.generateExportArtifact(request);
    return { ok: true, exportRequest: publicExport(completed) };
  }

  async listDataExports(token, input = {}) {
    const authenticated = await this.requireFullAuthentication(token);
    const systemScope = hasRole(authenticated.actor, 'system_admin');
    if (!systemScope && !isOrganizationManager(authenticated.actor)) throw codedError('PERMISSION_DENIED', 403);
    const organizationId = systemScope
      ? requiredText(input.organizationId, 'ORGANIZATION_REQUIRED')
      : authenticated.actor.organizationId;
    const requests = await this.repository.listExportRequests({ organizationId, systemScope });
    return {
      ok: true,
      exports: requests.map((request) => systemScope ? platformExportProjection(request) : request)
    };
  }

  async reviewDataExport(token, input = {}) {
    const authenticated = await this.requireFullAuthentication(token);
    if (!isIndependentReviewer(authenticated.actor)) throw codedError('PERMISSION_DENIED', 403);
    const reviewed = await this.repository.reviewExportRequest({
      organizationId: authenticated.actor.organizationId,
      requestId: requiredText(input.requestId, 'EXPORT_REQUEST_REQUIRED'),
      approved: Boolean(input.approved),
      comment: clean(input.comment).slice(0, 500),
      actor: authenticated.actor,
      sessionId: authenticated.session.id,
      timestamp: new Date().toISOString()
    });
    const completed = input.approved ? await this.generateExportArtifact(reviewed) : reviewed;
    return { ok: true, exportRequest: publicExport(completed) };
  }

  async downloadDataExport(token, input = {}) {
    const authenticated = await this.requireFullAuthentication(token);
    requireOrganizationManager(authenticated.actor);
    const artifact = await this.repository.loadExportArtifact({
      organizationId: authenticated.actor.organizationId,
      requestId: requiredText(input.requestId, 'EXPORT_REQUEST_REQUIRED'),
      timestamp: new Date().toISOString()
    });
    const payload = decryptExport(artifact, exportEncryptionKey(this.environment));
    const digest = crypto.createHash('sha256').update(payload).digest('hex');
    if (digest !== artifact.content_sha256) throw codedError('EXPORT_DIGEST_MISMATCH', 500);
    return {
      ok: true,
      fileName: `zhangling-export-${artifact.id}.json`,
      mediaType: 'application/json',
      contentBase64: Buffer.from(payload).toString('base64'),
      contentSha256: digest,
      expiresAt: artifact.artifact_expires_at
    };
  }

  async listCleanupJobs(token, input = {}) {
    const authenticated = await this.requireFullAuthentication(token);
    const systemScope = hasRole(authenticated.actor, 'system_admin');
    if (!systemScope && !isOrganizationManager(authenticated.actor)) throw codedError('PERMISSION_DENIED', 403);
    const organizationId = systemScope
      ? requiredText(input.organizationId, 'ORGANIZATION_REQUIRED')
      : authenticated.actor.organizationId;
    return {
      ok: true,
      jobs: await this.repository.listCleanupJobs({ organizationId, systemScope })
    };
  }

  async runCleanup(token, input = {}) {
    const authenticated = await this.requireFullAuthentication(token);
    if (!hasRole(authenticated.actor, 'system_admin')) throw codedError('PERMISSION_DENIED', 403);
    const timestamp = input.at ? new Date(input.at).toISOString() : new Date().toISOString();
    const results = await this.repository.runCleanup({
      timestamp,
      limit: Math.min(100, Math.max(1, Number(input.limit || 50))),
      passwordHash: hashPassword(crypto.randomBytes(36).toString('base64url'))
    });
    const backlog = await this.repository.getCleanupBacklog({ timestamp });
    const failed = results.filter((item) => item.status === 'failed').length;
    return {
      ok: true,
      summary: {
        processed: results.length,
        completed: results.filter((item) => item.status === 'completed').length,
        failed,
        backlog,
        alertRequired: failed > 0 || backlog.total > 0
      },
      jobs: results
    };
  }

  async retryCleanup(token, input = {}) {
    const authenticated = await this.requireFullAuthentication(token);
    if (!hasRole(authenticated.actor, 'system_admin')) throw codedError('PERMISSION_DENIED', 403);
    const job = await this.repository.retryCleanup({
      organizationId: requiredText(input.organizationId, 'ORGANIZATION_REQUIRED'),
      jobId: requiredText(input.jobId, 'CLEANUP_JOB_REQUIRED'),
      timestamp: new Date().toISOString()
    });
    return { ok: true, job };
  }

  async generateExportArtifact(request) {
    const { payload } = await this.repository.buildExportPayload({
      organizationId: request.organization_id,
      requestId: request.id
    });
    const plainText = JSON.stringify(payload);
    const encrypted = encryptExport(plainText, exportEncryptionKey(this.environment));
    const timestamp = new Date().toISOString();
    return this.repository.saveExportArtifact({
      organizationId: request.organization_id,
      requestId: request.id,
      ...encrypted,
      digest: crypto.createHash('sha256').update(plainText).digest('hex'),
      byteSize: Buffer.byteLength(plainText),
      timestamp,
      expiresAt: new Date(new Date(timestamp).getTime() + EXPORT_RETENTION_MS).toISOString()
    });
  }

  async assertOrganizationAllowsLifecycle(organizationId, actor) {
    const lifecycle = await this.repository.getOrganizationLifecycle(organizationId);
    if (lifecycle.state === 'deleted') throw codedError('ORGANIZATION_DELETED', 410);
    if (lifecycle.state === 'pending_deletion' && !hasRole(actor, 'organization_owner')) {
      throw codedError('ORGANIZATION_PENDING_DELETION', 423);
    }
  }

  async requireFullAuthentication(token) {
    const authenticated = await this.authService.authenticate(token);
    if (!authenticated?.actor || authenticated?.session?.authenticationLevel !== 'full') {
      throw codedError('UNAUTHORIZED', 401);
    }
    return authenticated;
  }
}

function canManageAccount(actor, target) {
  if (actor.id === target.id) return false;
  if (target.organizationId !== actor.organizationId) return false;
  if (target.roles.includes('system_admin')) return false;
  if (hasRole(actor, 'organization_owner')) return !target.roles.includes('organization_owner');
  if (hasRole(actor, 'organization_admin')) {
    return !target.roles.includes('organization_owner') && !target.roles.includes('organization_admin');
  }
  return false;
}

function requireOrganizationManager(actor) {
  if (!isOrganizationManager(actor)) throw codedError('PERMISSION_DENIED', 403);
}

function isOrganizationManager(actor) {
  return hasRole(actor, 'organization_owner') || hasRole(actor, 'organization_admin');
}

function isOrganizationStaff(actor) {
  return isOrganizationManager(actor) || hasRole(actor, 'finance_operator') || hasRole(actor, 'reviewer');
}

function isIndependentReviewer(actor) {
  return hasRole(actor, 'organization_owner')
    || hasRole(actor, 'organization_admin')
    || hasRole(actor, 'reviewer');
}

function hasRole(actor, role) {
  return Boolean(actor?.roles?.includes(role));
}

function normalizeExportScope(value) {
  const provided = Array.isArray(value) ? value.map(clean).filter(Boolean) : [];
  const scope = provided.length ? [...new Set(provided)] : [...STANDARD_EXPORT_SCOPES];
  const allowed = new Set([...STANDARD_EXPORT_SCOPES, ...HIGH_EXPORT_SCOPES]);
  if (scope.some((item) => !allowed.has(item))) throw codedError('EXPORT_SCOPE_INVALID', 400);
  return scope;
}

function exportEncryptionKey(environment) {
  const secret = String(
    environment.DATA_EXPORT_ENCRYPTION_KEY
    || environment.ENCRYPTION_KEY
    || environment.TOKEN_SECRET
    || ''
  );
  if (secret.length < 32) throw codedError('EXPORT_ENCRYPTION_KEY_REQUIRED', 503);
  return crypto.createHash('sha256').update(secret).digest();
}

function encryptExport(plainText, key) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const cipherText = Buffer.concat([cipher.update(plainText, 'utf8'), cipher.final()]);
  return {
    cipherText: cipherText.toString('base64'),
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64')
  };
}

function decryptExport(artifact, key) {
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    key,
    Buffer.from(artifact.cipher_iv, 'base64')
  );
  decipher.setAuthTag(Buffer.from(artifact.cipher_tag, 'base64'));
  return Buffer.concat([
    decipher.update(Buffer.from(artifact.cipher_text, 'base64')),
    decipher.final()
  ]).toString('utf8');
}

function publicExport(row) {
  return {
    id: row.id,
    organizationId: row.organization_id,
    status: row.status,
    sensitivity: row.sensitivity,
    approvalRequired: Boolean(row.approval_required),
    expiresAt: row.expires_at,
    contentSha256: row.content_sha256,
    byteSize: Number(row.byte_size || 0),
    version: Number(row.version || 0),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function platformExportProjection(request) {
  return {
    id: request.id,
    organizationId: request.organizationId,
    status: request.status,
    sensitivity: request.sensitivity,
    approvalRequired: request.approvalRequired,
    expiresAt: request.expiresAt,
    byteSize: request.byteSize,
    createdAt: request.createdAt,
    updatedAt: request.updatedAt
  };
}

function requiredText(value, code) {
  const text = clean(value);
  if (!text) throw codedError(code, 400);
  return text;
}

function clean(value) {
  return String(value || '').trim();
}

function optionalInteger(value) {
  if (value === undefined || value === null || value === '') return undefined;
  const number = Number(value);
  if (!Number.isInteger(number) || number < 0) throw codedError('VERSION_INVALID', 400);
  return number;
}

function enumValue(value, allowed, code) {
  const text = clean(value);
  if (!allowed.includes(text)) throw codedError(code, 400);
  return text;
}

function codedError(code, httpStatus) {
  const error = new Error(code);
  error.code = code;
  error.httpStatus = httpStatus;
  return error;
}
