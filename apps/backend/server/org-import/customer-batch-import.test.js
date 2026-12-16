import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCustomerImportDigest,
  preflightCustomerImport
} from './customer-batch-import.js';

const rows = [
  {
    company: '杭州甲企业管理有限公司',
    contactName: '张经理',
    username: 'customer_alpha',
    initialPassword: 'Customer@2026'
  },
  {
    company: '杭州乙科技有限公司',
    contactName: '李经理',
    username: 'customer_beta'
  }
];

test('customer import preflight returns a stable digest and password-free preview', () => {
  const result = preflightCustomerImport({
    organizationId: 'tenant_a',
    responsibleUserId: 'operator_a',
    rows,
    existingUsernames: [],
    existingCompanyNames: [],
    currentCustomerCount: 4,
    customerLimit: 100,
    responsibleUserValid: true
  });

  assert.equal(result.ok, true);
  assert.equal(result.summary.totalRows, 2);
  assert.equal(result.summary.validRows, 2);
  assert.equal(result.summary.errorRows, 0);
  assert.match(result.preflightHash, /^[a-f0-9]{64}$/);
  assert.equal(result.preview[0].company, rows[0].company);
  assert.equal(JSON.stringify(result.preview).includes('Customer@2026'), false);
  assert.equal(
    result.preflightHash,
    buildCustomerImportDigest({
      organizationId: 'tenant_a',
      responsibleUserId: 'operator_a',
      rows
    })
  );
});

test('customer import preflight rejects duplicate, invalid and over-quota rows without mutation', () => {
  const result = preflightCustomerImport({
    organizationId: 'tenant_a',
    responsibleUserId: 'missing_operator',
    rows: [
      rows[0],
      { ...rows[1], username: rows[0].username },
      { company: '', contactName: '王经理', username: 'bad username' }
    ],
    existingUsernames: ['customer_alpha'],
    existingCompanyNames: ['杭州甲企业管理有限公司'],
    currentCustomerCount: 99,
    customerLimit: 100,
    responsibleUserValid: false
  });

  assert.equal(result.ok, false);
  assert.ok(result.errors.some((item) => item.code === 'IMPORT_RESPONSIBLE_USER_INVALID'));
  assert.ok(result.errors.some((item) => item.code === 'IMPORT_USERNAME_DUPLICATE'));
  assert.ok(result.errors.some((item) => item.code === 'IMPORT_COMPANY_DUPLICATE'));
  assert.ok(result.errors.some((item) => item.code === 'IMPORT_COMPANY_REQUIRED'));
  assert.ok(result.errors.some((item) => item.code === 'IMPORT_USERNAME_INVALID'));
  assert.ok(result.errors.some((item) => item.code === 'IMPORT_CUSTOMER_QUOTA_EXCEEDED'));
});

test('customer import preflight is limited to 100 structured rows', () => {
  const tooManyRows = Array.from({ length: 101 }, (_, index) => ({
    company: `测试企业${index}`,
    contactName: `联系人${index}`,
    username: `customer_${index}`
  }));

  const result = preflightCustomerImport({
    organizationId: 'tenant_a',
    responsibleUserId: 'operator_a',
    rows: tooManyRows,
    responsibleUserValid: true,
    currentCustomerCount: 0,
    customerLimit: 100
  });

  assert.equal(result.ok, false);
  assert.ok(result.errors.some((item) => item.code === 'IMPORT_ROW_LIMIT_EXCEEDED'));
});
