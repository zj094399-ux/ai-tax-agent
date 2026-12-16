import test from 'node:test';
import assert from 'node:assert/strict';
import {
  commitCustomerImportForStore,
  preflightCustomerImportForStore
} from './store-service.js';

function baseStore() {
  return {
    users: [{
      id: 'admin_a',
      organizationId: 'tenant_a',
      roles: ['organization_admin', 'reviewer'],
      status: 'active'
    }, {
      id: 'operator_a',
      organizationId: 'tenant_a',
      roles: ['finance_operator', 'reviewer'],
      status: 'active'
    }],
    enterprises: [],
    userEnterpriseAccess: [],
    platformImportJobs: [],
    auditLogs: []
  };
}

function baseInput() {
  return {
    actorId: 'admin_a',
    sessionId: 'session_a',
    accessContext: { organizationId: 'tenant_a' },
    importType: 'customers',
    responsibleUserId: 'operator_a',
    rows: [{
      company: '杭州甲企业管理有限公司',
      contactName: '张经理',
      username: 'customer_alpha'
    }],
    confirmationText: '确认导入',
    idempotencyKey: 'import-request-001',
    fileName: '../../客户导入.csv'
  };
}

test('structured-store import commits all rows and stores no password in job summary', () => {
  const store = baseStore();
  const input = baseInput();
  const preflight = preflightCustomerImportForStore(store, input);
  const result = commitCustomerImportForStore(
    store,
    { ...input, preflightHash: preflight.preflightHash },
    fakeCreateCustomer
  );

  assert.equal(result.ok, true);
  assert.equal(result.accounts.length, 1);
  assert.equal(store.platformImportJobs.length, 1);
  assert.equal(store.platformImportJobs[0].source, '客户导入.csv');
  assert.equal(JSON.stringify(store.platformImportJobs[0]).includes('Temporary@2026'), false);
});

test('structured-store import rolls back every mutation when any row fails', () => {
  const store = baseStore();
  const input = {
    ...baseInput(),
    rows: [
      baseInput().rows[0],
      {
        company: '杭州乙科技有限公司',
        contactName: '李经理',
        username: 'customer_beta'
      }
    ]
  };
  const preflight = preflightCustomerImportForStore(store, input);
  let call = 0;
  const result = commitCustomerImportForStore(
    store,
    { ...input, preflightHash: preflight.preflightHash },
    (targetStore, payload) => {
      call += 1;
      if (call === 2) return { ok: false, error: '登录账号已存在' };
      return fakeCreateCustomer(targetStore, payload);
    }
  );

  assert.equal(result.ok, false);
  assert.equal(store.enterprises.length, 0);
  assert.equal(store.users.length, 2);
  assert.equal(store.platformImportJobs.length, 0);
});

test('structured-store import replays the same request without duplicate accounts', () => {
  const store = baseStore();
  const input = baseInput();
  const preflight = preflightCustomerImportForStore(store, input);
  const committed = commitCustomerImportForStore(
    store,
    { ...input, preflightHash: preflight.preflightHash },
    fakeCreateCustomer
  );
  const replayed = commitCustomerImportForStore(
    store,
    { ...input, preflightHash: preflight.preflightHash },
    fakeCreateCustomer
  );

  assert.equal(committed.ok, true);
  assert.equal(replayed.ok, true);
  assert.equal(replayed.replayed, true);
  assert.equal(replayed.accounts.length, 0);
  assert.equal(store.enterprises.length, 1);
});

function fakeCreateCustomer(store, payload) {
  const id = `customer_${store.enterprises.length + 1}`;
  const enterprise = {
    id: `enterprise_${store.enterprises.length + 1}`,
    organizationId: payload.accessContext.organizationId,
    name: payload.company
  };
  const customer = {
    id,
    enterpriseId: enterprise.id,
    organizationId: payload.accessContext.organizationId,
    username: payload.username,
    name: payload.name,
    company: payload.company
  };
  store.enterprises.push(enterprise);
  store.users.push(customer);
  return {
    ok: true,
    customer,
    enterprise,
    initialPassword: payload.initialPassword || 'Temporary@2026'
  };
}
