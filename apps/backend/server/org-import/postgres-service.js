import crypto from 'node:crypto';
import { hashPassword } from '../security/credentials.js';
import {
  buildCustomerImportDigest,
  normalizeCustomerImportRows,
  preflightCustomerImport
} from './customer-batch-import.js';

const SUPPORTED_IMPORT_TYPE = 'customers';
const CONFIRMATION_TEXT = '确认导入';

export class PostgresOrganizationImportService {
  constructor(repository, authService) {
    this.repository = repository;
    this.authService = authService;
  }

  async connectors(token) {
    await this.authorize(token);
    return {
      ok: true,
      connectors: [{
        id: 'manual_file',
        name: '表格文件',
        status: 'available',
        importTypes: [SUPPORTED_IMPORT_TYPE],
        maxRows: 100,
        fields: [
          { key: 'company', label: '企业名称', required: true },
          { key: 'contactName', label: '联系人', required: true },
          { key: 'username', label: '登录账号', required: true },
          { key: 'initialPassword', label: '初始密码', required: false, sensitive: true }
        ]
      }]
    };
  }

  async preflight(token, input = {}) {
    const authenticated = await this.authorize(token);
    requireSupportedImportType(input.importType);
    const organizationId = authenticated.actor.organizationId;
    const responsibleUserId = cleanText(input.responsibleUserId);
    const rows = normalizeCustomerImportRows(input.rows);
    const context = await this.repository.getCustomerImportContext({
      organizationId,
      responsibleUserId,
      usernames: rows.map((row) => row.username),
      companyNames: rows.map((row) => row.company)
    });
    return preflightCustomerImport({
      organizationId,
      responsibleUserId,
      rows,
      ...context
    });
  }

  async commit(token, input = {}) {
    const authenticated = await this.authorize(token);
    requireSupportedImportType(input.importType);
    if (cleanText(input.confirmationText) !== CONFIRMATION_TEXT) {
      throw codedError('IMPORT_CONFIRMATION_REQUIRED', 400);
    }
    const idempotencyKey = cleanText(input.idempotencyKey);
    if (!/^[A-Za-z0-9._:-]{8,120}$/.test(idempotencyKey)) {
      throw codedError('IMPORT_IDEMPOTENCY_KEY_INVALID', 400);
    }

    const organizationId = authenticated.actor.organizationId;
    const responsibleUserId = cleanText(input.responsibleUserId);
    const rows = normalizeCustomerImportRows(input.rows);
    const preflightHash = cleanText(input.preflightHash);
    const expectedHash = buildCustomerImportDigest({
      organizationId,
      responsibleUserId,
      rows
    });
    if (!preflightHash || preflightHash !== expectedHash) {
      throw codedError('IMPORT_PREFLIGHT_STALE', 409);
    }
    if (typeof this.repository.findCustomerImportJobByIdempotency === 'function') {
      const replay = await this.repository.findCustomerImportJobByIdempotency({
        organizationId,
        idempotencyKey
      });
      if (replay) {
        if (replay.payloadSummary?.preflightHash !== preflightHash) {
          throw codedError('IMPORT_IDEMPOTENCY_CONFLICT', 409);
        }
        return {
          ok: true,
          replayed: true,
          job: replay,
          accounts: []
        };
      }
    }
    const context = await this.repository.getCustomerImportContext({
      organizationId,
      responsibleUserId,
      usernames: rows.map((row) => row.username),
      companyNames: rows.map((row) => row.company)
    });
    const preflight = preflightCustomerImport({
      organizationId,
      responsibleUserId,
      rows,
      ...context
    });
    if (!preflight.ok) {
      const error = codedError('IMPORT_PREFLIGHT_FAILED', 400);
      error.details = preflight;
      throw error;
    }

    const customers = rows.map((row) => {
      const initialPassword = row.initialPassword || temporaryPassword();
      return {
        id: `user_${crypto.randomUUID()}`,
        enterpriseId: `enterprise_${crypto.randomUUID()}`,
        username: row.username,
        name: row.contactName,
        company: row.company,
        initialPassword,
        passwordHash: hashPassword(initialPassword)
      };
    });

    let committed;
    try {
      committed = await this.repository.commitCustomerBatchImport({
        actor: authenticated.actor,
        sessionId: authenticated.session.id,
        organizationId,
        responsibleUserId,
        customers,
        importType: SUPPORTED_IMPORT_TYPE,
        connectorId: 'manual_file',
        source: safeFileName(input.fileName),
        idempotencyKey,
        preflightHash,
        traceId: cleanText(input.traceId)
      });
    } catch (error) {
      if (error?.code === '23505') throw codedError('IMPORT_DUPLICATE_CONFLICT', 409);
      throw error;
    }

    return {
      ok: true,
      replayed: Boolean(committed?.replayed),
      job: committed.job,
      accounts: committed.replayed ? [] : committed.accounts
    };
  }

  async list(token, input = {}) {
    const authenticated = await this.authorize(token);
    return {
      ok: true,
      jobs: await this.repository.listCustomerImportJobs({
        organizationId: authenticated.actor.organizationId,
        limit: Math.min(50, Math.max(1, Number(input.limit) || 20))
      })
    };
  }

  async legacyCreate(token) {
    await this.authorize(token);
    throw codedError('IMPORT_PREFLIGHT_REQUIRED', 410);
  }

  async authorize(token) {
    const authenticated = await this.authService.authenticate(token);
    const actor = authenticated?.actor;
    if (!actor || authenticated?.session?.authenticationLevel !== 'full') {
      throw codedError('UNAUTHORIZED', 401);
    }
    if (!actor.roles?.some((role) => (
      role === 'organization_owner' || role === 'organization_admin'
    ))) {
      throw codedError('PERMISSION_DENIED', 403);
    }
    return authenticated;
  }
}

function requireSupportedImportType(value) {
  if (cleanText(value) !== SUPPORTED_IMPORT_TYPE) {
    throw codedError('IMPORT_TYPE_NOT_SUPPORTED', 400);
  }
}

function temporaryPassword() {
  return `Tmp${crypto.randomBytes(12).toString('base64url')}8`;
}

function safeFileName(value) {
  const name = cleanText(value).replaceAll('\\', '/').split('/').pop() || '客户导入.csv';
  return name.replace(/[^\p{L}\p{N}._（）() -]/gu, '_').slice(0, 160);
}

function cleanText(value) {
  return String(value || '').trim();
}

function codedError(code, httpStatus) {
  const error = new Error(code);
  error.code = code;
  error.httpStatus = httpStatus;
  return error;
}
