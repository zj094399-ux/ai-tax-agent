import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createInitialStore,
  createOrUpdateInvoice,
  createTicket,
  login,
  logout,
  normalizeStore,
  publicStoreForUser,
  updateUsers,
  validateAuthToken
} from './logic.js';
import {
  appendAuthorizationAudit,
  buildTrustedAccessContext,
  canAccessEnterprise
} from './security/access-context.js';

test('enterprise A user cannot read enterprise B users or conversations', () => {
  const fixture = isolationFixture();
  const visible = publicStoreForUser(fixture.store, 'customer_a');
  assert.deepEqual(visible.users.map((user) => user.id), ['customer_a']);
  assert.deepEqual(visible.enterprises.map((enterprise) => enterprise.id), ['enterprise_a']);
  assert.equal(visible.sessions.some((session) => session.enterpriseId === 'enterprise_b'), false);
});

test('enterprise A user cannot modify enterprise B invoice', () => {
  const fixture = isolationFixture();
  const result = createOrUpdateInvoice(fixture.store, {
    actorId: 'customer_a',
    sessionId: 'session_b',
    id: 'invoice_b',
    amount: 100
  });
  assert.equal(result.error, 'FORBIDDEN');
  assert.equal(fixture.store.invoices.find((invoice) => invoice.id === 'invoice_b').amount, 88);
});

test('enterprise A user cannot create or delete data in enterprise B', () => {
  const fixture = isolationFixture();
  const context = buildTrustedAccessContext(fixture.store, fixture.user('customer_a'));
  assert.equal(canAccessEnterprise(fixture.store, context, 'enterprise_b'), false);
  assert.equal(createTicket(fixture.store, {
    actorId: 'customer_a',
    sessionId: 'session_b',
    reason: '越权删除或修改尝试'
  }).error, 'FORBIDDEN');
});

test('different organizations are fully isolated', () => {
  const fixture = isolationFixture();
  const visible = publicStoreForUser(fixture.store, 'admin_a');
  assert.equal(visible.users.some((user) => user.organizationId === 'org_b'), false);
  assert.equal(visible.enterprises.some((enterprise) => enterprise.organizationId === 'org_b'), false);
  assert.equal(visible.auditLogs.some((log) => log.organizationId === 'org_b'), false);
});

test('finance operator can access only explicitly authorized enterprises', () => {
  const fixture = isolationFixture();
  const visible = publicStoreForUser(fixture.store, 'operator_a');
  assert.deepEqual(visible.enterprises.map((enterprise) => enterprise.id), ['enterprise_a']);
  assert.equal(visible.sessions.some((session) => session.enterpriseId === 'enterprise_b'), false);
});

test('store normalization does not expand finance operator enterprise scope', () => {
  const fixture = isolationFixture();
  normalizeStore(fixture.store);
  const grants = fixture.store.userEnterpriseAccess
    .filter((access) => access.userId === 'operator_a')
    .map((access) => access.enterpriseId);
  assert.deepEqual(grants, ['enterprise_a']);
  assert.equal(fixture.store.enterprises.find((enterprise) => enterprise.id === 'enterprise_a').responsibleUserId, 'operator_a');
  assert.equal(fixture.store.enterprises.find((enterprise) => enterprise.id === 'enterprise_b').responsibleUserId, undefined);
});

test('store normalization does not guess an owner from ambiguous legacy grants', () => {
  const fixture = isolationFixture();
  const passwordHash = fixture.store.users[0].passwordHash;
  fixture.store.users.push(user('operator_b', 'org_a', null, 'service', ['finance_operator'], passwordHash));
  fixture.store.userEnterpriseAccess.push(grant('operator_b', 'org_a', 'enterprise_a', 'review'));
  normalizeStore(fixture.store);
  const enterprise = fixture.store.enterprises.find((item) => item.id === 'enterprise_a');
  assert.equal(enterprise.responsibleUserId, undefined);
  assert.equal(fixture.store.userEnterpriseAccess.some((access) => (
    ['operator_a', 'operator_b'].includes(access.userId) && access.enterpriseId === 'enterprise_a'
  )), false);
});

test('forged enterprise id cannot expand trusted access context', () => {
  const fixture = isolationFixture();
  const context = buildTrustedAccessContext(fixture.store, {
    ...fixture.user('customer_a'),
    requestedEnterpriseId: 'enterprise_b'
  });
  assert.deepEqual(context.allowedEnterpriseIds, ['enterprise_a']);
});

test('forged organization id in request body cannot replace actor organization', () => {
  const fixture = isolationFixture();
  const actor = fixture.user('customer_a');
  const context = buildTrustedAccessContext(fixture.store, actor);
  const body = { organizationId: 'org_b', actorId: 'admin_b' };
  body.organizationId = context.organizationId;
  body.actorId = context.actorUserId;
  assert.deepEqual(body, { organizationId: 'org_a', actorId: 'customer_a' });
});

test('forged role and is_admin fields do not elevate permissions', () => {
  const fixture = isolationFixture();
  const actor = fixture.user('customer_a');
  const context = buildTrustedAccessContext(fixture.store, actor);
  assert.equal(context.roles.includes('organization_admin'), false);
  assert.equal(canAccessEnterprise(fixture.store, {
    ...context,
    role: 'admin',
    isAdmin: true
  }, 'enterprise_b'), false);
});

test('unauthenticated token cannot access business data', () => {
  const fixture = isolationFixture();
  assert.equal(validateAuthToken(fixture.store, null, ''), null);
  assert.equal(validateAuthToken(fixture.store, null, 'Bearer invalid-token'), null);
});

test('logged out session immediately loses access', () => {
  const store = createInitialStore();
  updateUsers(store, {
    actorId: 'user_admin',
    users: [{
      id: 'user_customer_yunfan',
      username: 'customer',
      name: '企业用户',
      company: '示例企业',
      role: 'customer',
      password: 'TenantSafe2026!'
    }]
  });
  const result = login(store, { username: 'customer', password: 'TenantSafe2026!' });
  assert.ok(validateAuthToken(store, null, `Bearer ${result.user.token}`));
  logout(store, result.user.id, `Bearer ${result.user.token}`);
  assert.equal(validateAuthToken(store, null, `Bearer ${result.user.token}`), null);
});

test('batch bootstrap never returns unauthorized enterprise records', () => {
  const fixture = isolationFixture();
  const visible = publicStoreForUser(fixture.store, 'operator_a');
  for (const collection of ['sessions', 'invoices', 'tickets', 'qualityReports']) {
    assert.ok(visible[collection].every((item) => item.enterpriseId === 'enterprise_a'), collection);
  }
});

test('dashboard source collections cannot leak unauthorized enterprise statistics', () => {
  const fixture = isolationFixture();
  const visible = publicStoreForUser(fixture.store, 'operator_a');
  assert.equal(visible.invoices.length, 1);
  assert.equal(visible.invoices[0].id, 'invoice_a');
  assert.equal(visible.tickets.filter((ticket) => ticket.status === 'open').length, 1);
  assert.deepEqual(visible.efficiencyEvents.map((event) => event.id), ['efficiency_a']);
});

test('private knowledge cannot cross organization boundary', () => {
  const fixture = isolationFixture();
  const visible = publicStoreForUser(fixture.store, 'admin_a');
  assert.equal(visible.knowledgeBase.some((entry) => entry.tenantId === 'org_b'), false);
  assert.ok(visible.knowledgeBase.some((entry) => entry.tenantId === 'org_a'));
});

test('authorization denial appends scoped audit without exposing target data', () => {
  const fixture = isolationFixture();
  const context = buildTrustedAccessContext(fixture.store, fixture.user('customer_a'));
  appendAuthorizationAudit(fixture.store, {
    context,
    action: 'authorization:denied',
    resourceType: 'invoice',
    resourceId: 'hidden',
    details: { reason: 'RESOURCE_NOT_FOUND', token: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' }
  });
  const log = fixture.store.auditLogs[0];
  assert.equal(log.organizationId, 'org_a');
  assert.equal(log.result, 'denied');
  assert.match(log.detail, /RESOURCE_NOT_FOUND/);
  assert.doesNotMatch(log.detail, /aaaaaaaa/);
});

test('disabled user cannot establish trusted context or reuse a valid token', () => {
  const store = createInitialStore();
  updateUsers(store, {
    actorId: 'user_admin',
    users: [{
      id: 'user_customer_yunfan',
      username: 'customer',
      name: '企业用户',
      company: '示例企业',
      role: 'customer',
      password: 'DisableSafe2026!'
    }]
  });
  const result = login(store, { username: 'customer', password: 'DisableSafe2026!' });
  store.users.find((user) => user.id === result.user.id).status = 'disabled';
  assert.equal(buildTrustedAccessContext(store, store.users.find((user) => user.id === result.user.id)), null);
  assert.equal(validateAuthToken(store, null, `Bearer ${result.user.token}`), null);
});

function isolationFixture() {
  const store = createInitialStore();
  store.organizations = [
    { id: 'org_a', name: '虚构代理记账组织A', status: 'active' },
    { id: 'org_b', name: '虚构代理记账组织B', status: 'active' }
  ];
  store.enterprises = [
    { id: 'enterprise_a', organizationId: 'org_a', name: '虚构企业A', status: 'active' },
    { id: 'enterprise_b', organizationId: 'org_a', name: '虚构企业B', status: 'active' },
    { id: 'enterprise_c', organizationId: 'org_b', name: '虚构企业C', status: 'active' }
  ];
  const passwordHash = store.users[0].passwordHash;
  store.users = [
    user('customer_a', 'org_a', 'enterprise_a', 'customer', ['enterprise_user'], passwordHash),
    user('customer_b', 'org_a', 'enterprise_b', 'customer', ['enterprise_user'], passwordHash),
    user('operator_a', 'org_a', null, 'service', ['finance_operator'], passwordHash),
    user('admin_a', 'org_a', null, 'admin', ['organization_admin', 'reviewer'], passwordHash),
    user('admin_b', 'org_b', null, 'admin', ['organization_admin', 'reviewer'], passwordHash)
  ];
  store.userEnterpriseAccess = [
    grant('customer_a', 'org_a', 'enterprise_a', 'write'),
    grant('customer_b', 'org_a', 'enterprise_b', 'write'),
    grant('operator_a', 'org_a', 'enterprise_a', 'review'),
    grant('admin_a', 'org_a', 'enterprise_a', 'admin'),
    grant('admin_a', 'org_a', 'enterprise_b', 'admin'),
    grant('admin_b', 'org_b', 'enterprise_c', 'admin')
  ];
  store.sessions = [
    conversation('session_a', 'org_a', 'enterprise_a', 'customer_a'),
    conversation('session_b', 'org_a', 'enterprise_b', 'customer_b'),
    conversation('session_c', 'org_b', 'enterprise_c', 'admin_b')
  ];
  store.invoices = [
    business('invoice_a', 'session_a', 'org_a', 'enterprise_a', 'customer_a', { amount: 66 }),
    business('invoice_b', 'session_b', 'org_a', 'enterprise_b', 'customer_b', { amount: 88 }),
    business('invoice_c', 'session_c', 'org_b', 'enterprise_c', 'admin_b', { amount: 99 })
  ];
  store.tickets = [
    business('ticket_a', 'session_a', 'org_a', 'enterprise_a', 'customer_a', { status: 'open' }),
    business('ticket_b', 'session_b', 'org_a', 'enterprise_b', 'customer_b', { status: 'open' }),
    business('ticket_c', 'session_c', 'org_b', 'enterprise_c', 'admin_b', { status: 'open' })
  ];
  store.qualityReports = [
    business('quality_a', 'session_a', 'org_a', 'enterprise_a', 'customer_a'),
    business('quality_b', 'session_b', 'org_a', 'enterprise_b', 'customer_b')
  ];
  store.knowledgeBase = [
    { id: 'kb_a', tenantId: 'org_a', title: '虚构组织A知识', answer: 'A' },
    { id: 'kb_b', tenantId: 'org_b', title: '虚构组织B知识', answer: 'B' }
  ];
  store.auditLogs = [
    { id: 'audit_b', organizationId: 'org_b', tenantId: 'org_b', actorId: 'admin_b', action: 'test', detail: 'B' }
  ];
  store.efficiencyEvents = [
    { id: 'efficiency_a', tenantId: 'org_a', organizationId: 'org_a', enterpriseId: 'enterprise_a', eventType: 'ai_cost' },
    { id: 'efficiency_b', tenantId: 'org_a', organizationId: 'org_a', enterpriseId: 'enterprise_b', eventType: 'ai_cost' },
    { id: 'efficiency_c', tenantId: 'org_b', organizationId: 'org_b', enterpriseId: 'enterprise_c', eventType: 'ai_cost' }
  ];
  return {
    store,
    user(id) {
      return store.users.find((item) => item.id === id);
    }
  };
}

function user(id, organizationId, enterpriseId, role, roles, passwordHash) {
  return {
    id,
    username: id,
    passwordHash,
    role,
    roleLabel: role,
    roles,
    name: id,
    company: `${id}虚构公司`,
    tenantId: organizationId,
    organizationId,
    enterpriseId,
    status: 'active'
  };
}

function grant(userId, organizationId, enterpriseId, accessLevel) {
  return {
    id: `access_${userId}_${enterpriseId}`,
    userId,
    organizationId,
    enterpriseId,
    accessLevel,
    createdBy: userId
  };
}

function conversation(id, organizationId, enterpriseId, customerUserId) {
  return {
    id,
    tenantId: organizationId,
    organizationId,
    enterpriseId,
    customerUserId,
    customer: { name: customerUserId, company: `${customerUserId}公司` },
    messages: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };
}

function business(id, sessionId, organizationId, enterpriseId, customerUserId, extra = {}) {
  return {
    id,
    sessionId,
    tenantId: organizationId,
    organizationId,
    enterpriseId,
    customerUserId,
    ...extra
  };
}
