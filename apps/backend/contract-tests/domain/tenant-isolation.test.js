import test from 'node:test';
import assert from 'node:assert/strict';
import { createInitialStore } from '../../server/logic.js';
import { transitionBusinessCase } from '../../server/business-cases/service.js';
import { listAuditLogsForContext } from '../../server/audit/query.js';
import { buildTrustedAccessContext } from '../../server/security/access-context.js';

test('domain contract: tenant scoped business cases cannot be transitioned across organizations', () => {
  const { store, adminA, adminB } = isolationFixture();

  assert.throws(
    () => transitionBusinessCase(store, adminA, {
      businessCaseId: 'case_b',
      toStatus: 'drafting'
    }),
    /BUSINESS_CASE_NOT_FOUND/
  );

  const result = transitionBusinessCase(store, adminB, {
    businessCaseId: 'case_b',
    toStatus: 'drafting'
  });

  assert.equal(result.businessCase.organizationId, 'org_b');
  assert.equal(result.businessCase.status, 'drafting');
  assert.equal(store.businessCases.find((item) => item.id === 'case_a').status, 'created');
});

test('domain contract: audit query is isolated by tenant and allowed enterprises', () => {
  const { store, adminA } = isolationFixture();

  const page = listAuditLogsForContext(store, adminA, { page: 1, pageSize: 10 });

  assert.deepEqual(page.items.map((item) => item.id), ['audit_a']);
  assert.equal(page.total, 1);
  assert.throws(
    () => listAuditLogsForContext(store, adminA, { enterpriseId: 'enterprise_c' }),
    /AUDIT_SCOPE_DENIED/
  );
});

function isolationFixture() {
  const store = createInitialStore();
  store.organizations = [
    { id: 'org_a', name: '虚构组织A', status: 'active' },
    { id: 'org_b', name: '虚构组织B', status: 'active' }
  ];
  store.enterprises = [
    { id: 'enterprise_a', organizationId: 'org_a', name: '虚构企业A', status: 'active' },
    { id: 'enterprise_c', organizationId: 'org_b', name: '虚构企业C', status: 'active' }
  ];
  store.users = [
    user('admin_a', 'org_a'),
    user('admin_b', 'org_b')
  ];
  store.userEnterpriseAccess = [
    grant('admin_a', 'org_a', 'enterprise_a'),
    grant('admin_b', 'org_b', 'enterprise_c')
  ];
  store.businessCases = [
    businessCase('case_a', 'org_a', 'enterprise_a'),
    businessCase('case_b', 'org_b', 'enterprise_c')
  ];
  store.businessCaseEvents = [];
  store.auditLogs = [
    audit('audit_a', 'org_a', 'enterprise_a'),
    audit('audit_b', 'org_b', 'enterprise_c')
  ];

  return {
    store,
    adminA: buildTrustedAccessContext(store, store.users[0]),
    adminB: buildTrustedAccessContext(store, store.users[1])
  };
}

function user(id, organizationId) {
  return {
    id,
    organizationId,
    tenantId: organizationId,
    username: id,
    name: id,
    role: 'admin',
    roles: ['organization_admin', 'reviewer'],
    status: 'active'
  };
}

function grant(userId, organizationId, enterpriseId) {
  return {
    id: `grant_${userId}_${enterpriseId}`,
    organizationId,
    userId,
    enterpriseId,
    accessLevel: 'admin',
    createdBy: userId,
    createdAt: '2026-07-02T00:00:00.000Z'
  };
}

function businessCase(id, organizationId, enterpriseId) {
  return {
    id,
    organizationId,
    enterpriseId,
    source: 'contract_test',
    businessType: 'invoice',
    status: 'created',
    payload: {},
    createdAt: '2026-07-02T00:00:00.000Z',
    updatedAt: '2026-07-02T00:00:00.000Z'
  };
}

function audit(id, organizationId, enterpriseId) {
  return {
    id,
    tenantId: organizationId,
    organizationId,
    enterpriseId,
    actorId: `admin_${organizationId}`,
    actorUserId: `admin_${organizationId}`,
    action: 'contract:test',
    resourceType: 'business_case',
    resourceId: `case_${organizationId}`,
    result: 'success',
    detail: '{"ok":true}',
    createdAt: '2026-07-02T00:00:00.000Z'
  };
}
