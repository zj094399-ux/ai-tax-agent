import crypto from 'node:crypto';
import { validateProductionPassword } from '../security/password-policy.js';

const MAX_IMPORT_ROWS = 100;
const USERNAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{2,63}$/;

export function buildCustomerImportDigest({
  organizationId,
  responsibleUserId,
  rows
} = {}) {
  const payload = {
    organizationId: text(organizationId),
    responsibleUserId: text(responsibleUserId),
    rows: normalizeCustomerImportRows(rows).map((row) => ({
      company: row.company,
      contactName: row.contactName,
      username: row.username,
      initialPassword: row.initialPassword
    }))
  };
  return crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

export function normalizeCustomerImportRows(rows) {
  if (!Array.isArray(rows)) return [];
  return rows.map((row) => ({
    company: text(row?.company).slice(0, 200),
    contactName: text(row?.contactName).slice(0, 100),
    username: text(row?.username).slice(0, 64),
    initialPassword: String(row?.initialPassword || '').trim()
  }));
}

export function preflightCustomerImport({
  organizationId,
  responsibleUserId,
  rows,
  existingUsernames = [],
  existingCompanyNames = [],
  currentCustomerCount = 0,
  customerLimit = 100,
  responsibleUserValid = false
} = {}) {
  const normalizedRows = normalizeCustomerImportRows(rows);
  const errors = [];
  const existingUsernameSet = normalizedSet(existingUsernames);
  const existingCompanySet = normalizedSet(existingCompanyNames);
  const usernamesInFile = new Map();
  const companiesInFile = new Map();

  if (!normalizedRows.length) {
    errors.push(globalError('IMPORT_ROWS_REQUIRED', '请至少提供一行客户数据'));
  }
  if (normalizedRows.length > MAX_IMPORT_ROWS) {
    errors.push(globalError(
      'IMPORT_ROW_LIMIT_EXCEEDED',
      `单次最多导入 ${MAX_IMPORT_ROWS} 家企业客户`
    ));
  }
  if (!responsibleUserValid) {
    errors.push(globalError(
      'IMPORT_RESPONSIBLE_USER_INVALID',
      '负责人不存在、已停用或不在当前机构'
    ));
  }
  if (Number(currentCustomerCount) + normalizedRows.length > Number(customerLimit)) {
    errors.push(globalError(
      'IMPORT_CUSTOMER_QUOTA_EXCEEDED',
      `导入后将超过当前 ${Number(customerLimit)} 家企业客户上限`
    ));
  }

  normalizedRows.forEach((row, index) => {
    const rowNumber = index + 2;
    const normalizedUsername = normalizedKey(row.username);
    const normalizedCompany = normalizedKey(row.company);

    if (!row.company) {
      errors.push(rowError(rowNumber, 'company', 'IMPORT_COMPANY_REQUIRED', '企业名称不能为空'));
    }
    if (!row.contactName) {
      errors.push(rowError(
        rowNumber,
        'contactName',
        'IMPORT_CONTACT_NAME_REQUIRED',
        '联系人不能为空'
      ));
    }
    if (!USERNAME_PATTERN.test(row.username)) {
      errors.push(rowError(
        rowNumber,
        'username',
        'IMPORT_USERNAME_INVALID',
        '登录账号需为 3 至 64 位字母、数字、点、下划线或短横线'
      ));
    }
    if (row.initialPassword) {
      const password = validateProductionPassword(row.initialPassword, {
        username: row.username
      });
      if (!password.ok) {
        errors.push(rowError(
          rowNumber,
          'initialPassword',
          'IMPORT_PASSWORD_POLICY_INVALID',
          '初始密码不符合生产密码策略'
        ));
      }
    }

    if (normalizedUsername) {
      if (existingUsernameSet.has(normalizedUsername) || usernamesInFile.has(normalizedUsername)) {
        errors.push(rowError(
          rowNumber,
          'username',
          'IMPORT_USERNAME_DUPLICATE',
          '登录账号已存在或在文件中重复'
        ));
      } else {
        usernamesInFile.set(normalizedUsername, rowNumber);
      }
    }
    if (normalizedCompany) {
      if (existingCompanySet.has(normalizedCompany) || companiesInFile.has(normalizedCompany)) {
        errors.push(rowError(
          rowNumber,
          'company',
          'IMPORT_COMPANY_DUPLICATE',
          '企业名称已存在或在文件中重复'
        ));
      } else {
        companiesInFile.set(normalizedCompany, rowNumber);
      }
    }
  });

  const invalidRows = new Set(
    errors.filter((item) => item.rowNumber > 0).map((item) => item.rowNumber)
  );
  return {
    ok: errors.length === 0,
    preflightHash: buildCustomerImportDigest({
      organizationId,
      responsibleUserId,
      rows: normalizedRows
    }),
    summary: {
      totalRows: normalizedRows.length,
      validRows: Math.max(0, normalizedRows.length - invalidRows.size),
      errorRows: invalidRows.size
    },
    preview: normalizedRows.map(({ company, contactName, username }) => ({
      company,
      contactName,
      username
    })),
    errors
  };
}

export const CUSTOMER_IMPORT_MAX_ROWS = MAX_IMPORT_ROWS;

function normalizedSet(values) {
  return new Set((Array.isArray(values) ? values : []).map(normalizedKey).filter(Boolean));
}

function normalizedKey(value) {
  return text(value).toLocaleLowerCase('zh-CN');
}

function text(value) {
  return String(value || '').trim();
}

function globalError(code, message) {
  return { rowNumber: 0, field: '', code, message };
}

function rowError(rowNumber, field, code, message) {
  return { rowNumber, field, code, message };
}
