import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { PostgresAccountManagementService } from './account-management/postgres-service.js';

test('native account management allows only a fully authenticated organization administrator', async () => {
  const repository = accountRepository();
  for (const authenticated of [
    null,
    { actor: actor(['organization_admin']), session: { id: 'session_a', authenticationLevel: 'mfa_pending' } },
    { actor: actor(['finance_operator']), session: { id: 'session_a', authenticationLevel: 'full' } },
    { actor: actor(['system_admin']), session: { id: 'session_a', authenticationLevel: 'full' } }
  ]) {
    const service = new PostgresAccountManagementService(repository, auth(authenticated));
    await assert.rejects(() => service.createCustomer('token', customerInput()), (error) => (
      ['UNAUTHORIZED', 'PERMISSION_DENIED'].includes(error.code)
    ));
  }
});

test('native customer creation hashes credentials and returns no password hash', async () => {
  const repository = accountRepository();
  const service = serviceFor(repository);

  const result = await service.createCustomer('token', customerInput({
    initialPassword: 'Client2026!'
  }));

  assert.equal(result.ok, true);
  assert.equal(result.customer.username, 'customer_new');
  assert.equal(result.customer.roles.includes('enterprise_user'), true);
  assert.equal(result.enterprise.responsibleUserId, 'finance_owner');
  assert.equal(result.initialPassword, 'Client2026!');
  assert.deepEqual(result.credentialDelivery, {
    username: 'customer_new',
    initialPassword: 'Client2026!',
    subjectName: '客户联系人',
    enterpriseName: '新客户公司',
    displayOnce: true
  });
  assert.equal(result.tempPassword, '');
  assert.equal('passwordHash' in result.customer, false);
  assert.match(repository.customerWrites[0].customer.passwordHash, /^pbkdf2\$/);
  assert.equal(JSON.stringify(result).includes(repository.customerWrites[0].customer.passwordHash), false);
});

test('native finance member creation assigns fixed roles and administrator password policy', async () => {
  const repository = accountRepository();
  const service = serviceFor(repository);

  const finance = await service.createOperator('token', {
    requestId: 'create-finance', username: 'finance_new', name: '新会计', position: 'accountant', initialPassword: 'Finance2026'
  });
  assert.deepEqual(finance.operator.roles, ['finance_operator', 'reviewer']);
  assert.equal(finance.operator.role, 'service');
  assert.deepEqual(finance.credentialDelivery, {
    username: 'finance_new',
    initialPassword: 'Finance2026',
    subjectName: '新会计',
    displayOnce: true
  });

  await assert.rejects(() => service.createOperator('token', {
    requestId: 'create-admin-invalid', username: 'admin_new', name: '新管理员', position: 'admin', initialPassword: 'Admin1'
  }), (error) => error.code === 'PASSWORD_POLICY_INVALID');

  const admin = await service.createOperator('token', {
    requestId: 'create-admin', username: 'admin_new', name: '新管理员', position: 'admin', initialPassword: 'AdminSecure2026'
  });
  assert.deepEqual(admin.operator.roles, ['organization_admin', 'reviewer']);
  assert.equal(admin.operator.role, 'admin');
});

test('generated credentials never force a first-login password change', async () => {
  const repository = accountRepository();
  const service = serviceFor(repository);

  const customer = await service.createCustomer('token', customerInput());
  const operator = await service.createOperator('token', {
    requestId: 'create-finance-generated', username: 'finance_generated', name: '新会计', position: 'accountant'
  });

  assert.equal(customer.customer.mustChangePassword, false);
  assert.equal(repository.customerWrites[0].customer.mustChangePassword, false);
  assert.equal(operator.operator.mustChangePassword, false);
  assert.equal(repository.operatorWrites[0].operator.mustChangePassword, false);
});

test('managed account permissions follow the platform owner and administrator hierarchy', async () => {
  const repository = accountRepository();
  repository.managedAccounts = [
    managedAccount('owner_a', 'org_a', ['organization_owner', 'organization_admin']),
    managedAccount('admin_a', 'org_a', ['organization_admin']),
    managedAccount('member_a', 'org_a', ['finance_operator']),
    managedAccount('owner_b', 'org_b', ['organization_owner', 'organization_admin'])
  ];

  const systemService = new PostgresAccountManagementService(repository, auth({
    actor: actor(['system_admin'], { id: 'system_a', organizationId: 'platform_org' }),
    session: { id: 'system_session', authenticationLevel: 'full' }
  }));
  assert.deepEqual(
    (await systemService.listManagedAccounts('token', { organizationId: 'org_b' })).accounts.map((item) => item.id),
    ['owner_b']
  );

  const ownerService = new PostgresAccountManagementService(repository, auth({
    actor: actor(['organization_owner', 'organization_admin']),
    session: { id: 'owner_session', authenticationLevel: 'full' }
  }));
  assert.deepEqual(
    (await ownerService.listManagedAccounts('token')).accounts.map((item) => item.id),
    ['admin_a', 'member_a']
  );

  const adminService = serviceFor(repository);
  assert.deepEqual(
    (await adminService.listManagedAccounts('token')).accounts.map((item) => item.id),
    ['member_a']
  );
});

test('password reset revokes sessions returns the password once and never audits plaintext', async () => {
  const repository = accountRepository();
  repository.managedAccounts = [managedAccount('member_a', 'org_a', ['finance_operator'])];
  const service = serviceFor(repository);

  const result = await service.resetManagedPassword('token', {
    userId: 'member_a',
    newPassword: 'ResetSecure2026',
    traceId: 'trace-reset'
  });

  assert.equal(result.ok, true);
  assert.equal(result.initialPassword, 'ResetSecure2026');
  assert.equal(repository.passwordResets.length, 1);
  assert.match(repository.passwordResets[0].passwordHash, /^pbkdf2\$/);
  assert.equal(repository.passwordResets[0].targetUserId, 'member_a');
  assert.equal(JSON.stringify(repository.passwordResets[0]).includes('ResetSecure2026'), false);
});

test('idempotent customer creation replay never returns the initial password again', async () => {
  const repository = accountRepository();
  repository.createCustomerAccount = async (input) => {
    repository.customerWrites.push(input);
    return repository.customerWrites.length === 1
      ? { responsibleUserId: input.responsibleUserId }
      : { replayed: true, responsibleUserId: input.responsibleUserId };
  };
  const service = serviceFor(repository);
  const input = customerInput({ requestId: 'create-customer-001' });

  const first = await service.createCustomer('token', input);
  const replay = await service.createCustomer('token', input);

  assert.equal(Boolean(first.credentialDelivery?.initialPassword), true);
  assert.equal(replay.ok, true);
  assert.equal(replay.alreadyCreated, true);
  assert.equal(replay.credentialDelivery, undefined);
  assert.equal(replay.initialPassword, undefined);
  assert.equal(replay.tempPassword, undefined);
});

test('organization administrator cannot reset a peer administrator or owner password', async () => {
  const repository = accountRepository();
  repository.managedAccounts = [
    managedAccount('peer_admin', 'org_a', ['organization_admin']),
    managedAccount('owner_a', 'org_a', ['organization_owner', 'organization_admin'])
  ];
  const service = serviceFor(repository);

  await assert.rejects(
    () => service.resetManagedPassword('token', { userId: 'peer_admin', newPassword: 'ResetSecure2026' }),
    (error) => error.code === 'PERMISSION_DENIED'
  );
  await assert.rejects(
    () => service.resetManagedPassword('token', { userId: 'owner_a', newPassword: 'ResetSecure2026' }),
    (error) => error.code === 'PERMISSION_DENIED'
  );
  assert.equal(repository.passwordResets.length, 0);
});

test('native quota denial appends one PII-free audit after repository rollback', async () => {
  const repository = accountRepository();
  repository.createCustomerAccount = async () => {
    throw Object.assign(new Error('LAUNCH_CUSTOMER_LIMIT_REACHED'), {
      code: 'LAUNCH_CUSTOMER_LIMIT_REACHED',
      httpStatus: 409,
      quota: { resource: 'customer_account', current: 100, requested: 1, limit: 100 }
    });
  };
  const service = serviceFor(repository);

  await assert.rejects(() => service.createCustomer('token', customerInput({
    company: '不应审计公司',
    username: 'secret_customer',
    initialPassword: 'Secret2026',
    traceId: 'trace-customer-quota'
  })), { code: 'LAUNCH_CUSTOMER_LIMIT_REACHED' });

  assert.equal(repository.audits.length, 1);
  const audit = repository.audits[0];
  assert.equal(audit.action, 'launch_quota:customer_account_denied');
  assert.equal(audit.result, 'denied');
  assert.deepEqual(Object.keys(audit.details).sort(), [
    'current', 'limit', 'requested', 'resource', 'time', 'traceId'
  ]);
  const serialized = JSON.stringify(audit);
  for (const secret of ['不应审计公司', 'secret_customer', 'Secret2026']) {
    assert.equal(serialized.includes(secret), false, secret);
  }
});

test('postgres account routes dispatch before aggregate store loading and leave legacy routes fail closed', () => {
  const source = fs.readFileSync(new URL('./index.js', import.meta.url), 'utf8');
  const dispatch = source.indexOf('handlePostgresAccountManagementApi(req, res, url, body)');
  const aggregateRead = source.indexOf('const store = await readStore();', source.indexOf('const body = await readBody(req)'));
  const boundary = source.indexOf('POSTGRES_ROUTE_NOT_MIGRATED', dispatch);
  assert.notEqual(dispatch, -1);
  assert.equal(dispatch < boundary && boundary < aggregateRead, true);

  const handler = source.slice(
    source.indexOf('async function handlePostgresAccountManagementApi'),
    source.indexOf('async function getPostgresAccountManagementService')
  );
  assert.match(handler, /"\/api\/customers": "createCustomer"/);
  assert.match(handler, /"\/api\/operators": "createOperator"/);
  assert.match(handler, /"\/api\/managed-accounts\/list": "listManagedAccounts"/);
  assert.match(handler, /"\/api\/managed-accounts\/reset-password": "resetManagedPassword"/);
  for (const path of ['/api/customers/import', '/api/customers/import/review', '/api/operators/remove', '/api/users']) {
    assert.equal(handler.includes(path), false, path);
  }
  assert.match(handler, /req\.headers\["x-trace-id"\]/);
  assert.match(handler, /launchQuotaMessage/);
});

test('postgres storage exposes account management without a second repository instance', () => {
  const source = fs.readFileSync(new URL('./storage.js', import.meta.url), 'utf8');
  assert.match(source, /async accountManagement\(\)\s*{[\s\S]*?return identityRepository;/);
});

test('postgres HTTP uses connection-specific WeCom callbacks instead of global environment maps', () => {
  const source = fs.readFileSync(new URL('./index.js', import.meta.url), 'utf8');
  assert.match(source, /url\.pathname\.startsWith\("\/api\/wecom\/callback\/"\)/);
  const callbackBlock = source.slice(source.indexOf('async function handlePostgresWecomCallback'), source.indexOf('async function handlePostgresWecomControlApi'));
  assert.doesNotMatch(callbackBlock, /WECOM_CORP_TENANT_MAP|WECOM_GROUP_COMPANY_MAP/);
  assert.doesNotMatch(callbackBlock, /CHANNEL_NOT_ENABLED/);
});

function serviceFor(repository) {
  return new PostgresAccountManagementService(repository, auth({
    actor: actor(['organization_admin']),
    session: { id: 'session_a', authenticationLevel: 'full' }
  }));
}

function actor(roles, overrides = {}) {
  return {
    id: 'org_admin_a',
    organizationId: 'org_a',
    roles,
    permissions: ['user.manage'],
    mustChangePassword: false,
    status: 'active',
    ...overrides
  };
}

function auth(authenticated) {
  return { async authenticate() { return authenticated; } };
}

function customerInput(overrides = {}) {
  return {
    requestId: 'create-customer-default',
    username: 'customer_new',
    name: '客户联系人',
    company: '新客户公司',
    responsibleUserId: 'finance_owner',
    approvalMode: 'active',
    ...overrides
  };
}

function accountRepository() {
  return {
    customerWrites: [],
    operatorWrites: [],
    managedAccounts: [],
    passwordResets: [],
    audits: [],
    async createCustomerAccount(input) {
      this.customerWrites.push(input);
      return { responsibleUserId: input.responsibleUserId || 'finance_owner' };
    },
    async createFinanceUser(input) {
      this.operatorWrites.push(input);
    },
    async listManagedAccounts({ organizationId }) {
      return this.managedAccounts.filter((item) => item.organizationId === organizationId);
    },
    async resetManagedPassword(input) {
      this.passwordResets.push(input);
      return { revokedSessionCount: 2 };
    },
    async appendAudit(row) {
      this.audits.push(row);
    }
  };
}

function managedAccount(id, organizationId, roles) {
  return {
    id,
    organizationId,
    username: id,
    name: id,
    status: 'active',
    roles,
    updatedAt: '2026-07-11T00:00:00.000Z'
  };
}
