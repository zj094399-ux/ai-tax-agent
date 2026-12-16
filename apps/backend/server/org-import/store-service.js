import crypto from 'node:crypto';
import {
  buildCustomerImportDigest,
  normalizeCustomerImportRows,
  preflightCustomerImport
} from './customer-batch-import.js';
import {
  effectiveTenantCapacityLimit,
  getTenantPlanCapacityLimit
} from '../billing/credits.js';

export function preflightCustomerImportForStore(store, input = {}) {
  requireCustomerType(input.importType);
  const context = importContext(store, input);
  return preflightCustomerImport({
    organizationId: context.organizationId,
    responsibleUserId: context.responsibleUserId,
    rows: input.rows,
    ...context
  });
}

export function commitCustomerImportForStore(store, input = {}, createCustomer) {
  requireCustomerType(input.importType);
  if (cleanText(input.confirmationText) !== '确认导入') {
    return failed('IMPORT_CONFIRMATION_REQUIRED');
  }
  const idempotencyKey = cleanText(input.idempotencyKey);
  if (!/^[A-Za-z0-9._:-]{8,120}$/.test(idempotencyKey)) {
    return failed('IMPORT_IDEMPOTENCY_KEY_INVALID');
  }
  const context = importContext(store, input);
  const existing = (store.platformImportJobs || []).find((job) => (
    job.organizationId === context.organizationId
      && job.importType === 'customers'
      && job.payloadSummary?.idempotencyKey === idempotencyKey
  ));
  if (existing) {
    if (existing.payloadSummary?.preflightHash !== cleanText(input.preflightHash)) {
      return failed('IMPORT_IDEMPOTENCY_CONFLICT');
    }
    return { ok: true, replayed: true, job: existing, accounts: [] };
  }

  const preflight = preflightCustomerImport({
    organizationId: context.organizationId,
    responsibleUserId: context.responsibleUserId,
    rows: input.rows,
    ...context
  });
  if (!preflight.ok) {
    return {
      ok: false,
      error: 'IMPORT_PREFLIGHT_FAILED',
      message: '导入内容校验未通过，请先修正错误',
      details: preflight
    };
  }
  const expectedHash = buildCustomerImportDigest({
    organizationId: context.organizationId,
    responsibleUserId: context.responsibleUserId,
    rows: input.rows
  });
  if (cleanText(input.preflightHash) !== expectedHash) {
    return failed('IMPORT_PREFLIGHT_STALE');
  }

  const snapshot = structuredClone(store);
  const rows = normalizeCustomerImportRows(input.rows);
  const accounts = [];
  for (const row of rows) {
    const created = createCustomer(store, {
      actorId: input.actorId,
      accessContext: input.accessContext,
      company: row.company,
      name: row.contactName,
      username: row.username,
      initialPassword: row.initialPassword,
      responsibleUserId: context.responsibleUserId,
      approvalMode: 'active',
      importedBy: input.actorId
    });
    if (!created.ok) {
      restoreStore(store, snapshot);
      return {
        ok: false,
        error: normalizeCreateError(created.error),
        message: '导入过程中检测到数据冲突，未创建任何账号'
      };
    }
    accounts.push({
      id: created.customer.id,
      enterpriseId: created.enterprise.id,
      company: created.customer.company,
      contactName: created.customer.name,
      username: created.customer.username,
      initialPassword: created.initialPassword
    });
  }

  const timestamp = new Date().toISOString();
  const job = {
    id: `import_${crypto.randomUUID()}`,
    organizationId: context.organizationId,
    enterpriseId: null,
    connectorId: 'manual_file',
    importType: 'customers',
    status: 'completed',
    source: safeFileName(input.fileName),
    payloadSummary: {
      totalRows: rows.length,
      importedRows: rows.length,
      errorRows: 0,
      preflightHash: expectedHash,
      idempotencyKey
    },
    createdBy: input.actorId,
    createdAt: timestamp,
    updatedAt: timestamp
  };
  store.platformImportJobs = Array.isArray(store.platformImportJobs)
    ? store.platformImportJobs
    : [];
  store.platformImportJobs.unshift(job);
  store.auditLogs = Array.isArray(store.auditLogs) ? store.auditLogs : [];
  store.auditLogs.unshift({
    id: `audit_${crypto.randomUUID()}`,
    tenantId: context.organizationId,
    organizationId: context.organizationId,
    enterpriseId: null,
    actorId: input.actorId,
    actorUserId: input.actorId,
    sessionId: input.sessionId || null,
    action: 'customer_import:completed',
    resourceType: 'platform_import_job',
    resourceId: job.id,
    result: 'success',
    detail: `批量导入企业客户 ${rows.length} 户`,
    createdAt: timestamp
  });
  return { ok: true, replayed: false, job, accounts };
}

export function listCustomerImportJobsForStore(store, input = {}) {
  const organizationId = cleanText(input.accessContext?.organizationId);
  const limit = Math.min(50, Math.max(1, Number(input.limit) || 20));
  return {
    ok: true,
    jobs: (store.platformImportJobs || [])
      .filter((job) => (
        job.organizationId === organizationId && job.importType === 'customers'
      ))
      .slice(0, limit)
  };
}

export function listCustomerImportConnectorsForStore() {
  return {
    ok: true,
    connectors: [{
      id: 'manual_file',
      name: '表格文件',
      status: 'available',
      importTypes: ['customers'],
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

function importContext(store, input) {
  const organizationId = cleanText(input.accessContext?.organizationId);
  const responsibleUserId = cleanText(input.responsibleUserId);
  const rows = normalizeCustomerImportRows(input.rows);
  const responsibleUser = (store.users || []).find((user) => (
    user.id === responsibleUserId
      && user.organizationId === organizationId
      && user.status !== 'disabled'
      && !user.deletedAt
      && (user.roles || []).some((role) => (
        role === 'organization_admin' || role === 'finance_operator' || role === 'reviewer'
      ))
  ));
  const currentCustomerCount = (store.users || []).filter((user) => (
    user.organizationId === organizationId
      && !user.deletedAt
      && user.roles?.includes('enterprise_user')
      && (user.status === 'active' || user.approvalStatus === 'pending')
  )).length;
  const customerLimit = effectiveTenantCapacityLimit({
    resource: 'customer_account',
    planLimit: getTenantPlanCapacityLimit(store, {
      organizationId,
      resource: 'customer_account'
    }),
    enforceLaunchLimit: true
  });
  const requestedUsernames = new Set(rows.map((row) => normalized(row.username)).filter(Boolean));
  const requestedCompanies = new Set(rows.map((row) => normalized(row.company)).filter(Boolean));
  return {
    organizationId,
    responsibleUserId,
    currentCustomerCount,
    customerLimit,
    responsibleUserValid: Boolean(responsibleUser),
    existingUsernames: (store.users || [])
      .filter((user) => requestedUsernames.has(normalized(user.username)) && !user.deletedAt)
      .map((user) => user.username),
    existingCompanyNames: (store.enterprises || [])
      .filter((enterprise) => (
        enterprise.organizationId === organizationId
          && requestedCompanies.has(normalized(enterprise.name))
          && !enterprise.deletedAt
      ))
      .map((enterprise) => enterprise.name)
  };
}

function restoreStore(store, snapshot) {
  for (const key of Object.keys(store)) delete store[key];
  Object.assign(store, snapshot);
}

function requireCustomerType(value) {
  if (cleanText(value) !== 'customers') {
    const error = new Error('IMPORT_TYPE_NOT_SUPPORTED');
    error.code = 'IMPORT_TYPE_NOT_SUPPORTED';
    throw error;
  }
}

function safeFileName(value) {
  const name = cleanText(value).replaceAll('\\', '/').split('/').pop() || '客户导入.csv';
  return name.replace(/[^\p{L}\p{N}._（）() -]/gu, '_').slice(0, 160);
}

function normalizeCreateError(code) {
  if (code === 'SERVICE_OWNER_NOT_FOUND' || code === 'SERVICE_OWNER_REQUIRED') {
    return 'IMPORT_RESPONSIBLE_USER_INVALID';
  }
  if (String(code || '').startsWith('LAUNCH_')) return code;
  return 'IMPORT_DUPLICATE_CONFLICT';
}

function failed(error) {
  return { ok: false, error };
}

function normalized(value) {
  return cleanText(value).toLocaleLowerCase('zh-CN');
}

function cleanText(value) {
  return String(value || '').trim();
}
