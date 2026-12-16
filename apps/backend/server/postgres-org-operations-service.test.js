import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { PostgresOrgOperationsService } from './org-operations/postgres-service.js';

test('postgres org service assigns a concrete owner and persists only mutation scope', async () => {
  const store = mutationStore();
  const repository = fakeRepository(store);
  const service = new PostgresOrgOperationsService(repository, fakeAuth(store.users[0]));

  const result = await service.assignOwner('token', {
    enterpriseId: 'enterprise_a', responsibleUserId: 'operator_a', collaboratorUserIds: [],
    effectiveAt: '2026-07-11T08:00:00.000Z', reason: '客户重新分配', version: 1
  });

  assert.equal(result.ok, true);
  assert.equal(result.enterprise.responsibleUserId, 'operator_a');
  assert.equal(repository.persisted.length, 1);
  assert.equal(repository.persisted[0].expectedVersion, 1);
  assert.equal(repository.persisted[0].accessRows.some((row) => row.userId === 'operator_a'), true);
  assert.equal(repository.persisted[0].auditRows[0].action, 'org:enterprise_owner_assigned');
});

test('postgres org service rejects non-admin before loading enterprise data', async () => {
  const store = mutationStore();
  const operator = store.users[1];
  const repository = fakeRepository(store);
  const service = new PostgresOrgOperationsService(repository, fakeAuth(operator));

  await assert.rejects(() => service.updateService('token', {
    enterpriseId: 'enterprise_a', version: 1,
    servicePeriod: { period: '2026-07', startAt: '2026-07-01', endAt: '2026-07-31' },
    materialChecklist: []
  }), (error) => error.code === 'PERMISSION_DENIED');
  assert.equal(repository.loaded.length, 0);
});

test('postgres org service blocks temporary-password administrators', async () => {
  const store = mutationStore();
  const actor = { ...store.users[0], mustChangePassword: true };
  const repository = fakeRepository(store);
  const service = new PostgresOrgOperationsService(repository, fakeAuth(actor));

  await assert.rejects(() => service.assignOwner('token', { enterpriseId: 'enterprise_a' }),
    (error) => error.code === 'PASSWORD_CHANGE_REQUIRED' && error.httpStatus === 403);
  assert.equal(repository.loaded.length, 0);
});

test('postgres org service maps stale business version to stable 409 conflict', async () => {
  const store = mutationStore();
  store.enterprises[0].operationVersion = 2;
  const service = new PostgresOrgOperationsService(fakeRepository(store), fakeAuth(store.users[0]));

  await assert.rejects(() => service.assignOwner('token', {
    enterpriseId: 'enterprise_a', responsibleUserId: 'operator_a', collaboratorUserIds: [],
    effectiveAt: '2026-07-11T08:00:00.000Z', reason: '过期版本', version: 1
  }), (error) => error.code === 'STORE_VERSION_CONFLICT' && error.httpStatus === 409);
});

test('postgres single-person administrator and operator can progress and confirm an assigned exception', async () => {
  const store = mutationStore();
  store.enterprises[0].serviceExceptions = [{
    id: 'service_exception_a',
    sourceType: 'material',
    sourceId: 'material_a',
    title: '资料金额不一致',
    severity: 'high',
    status: 'assigned',
    responsibleUserId: 'operator_a',
    evidenceRefs: [],
    reviewRequired: true,
    history: []
  }];
  const repository = fakeRepository(store);
  const singlePerson = {
    ...store.users[1],
    roles: ['finance_operator', 'organization_admin'],
    permissions: ['execution.manage', 'user.manage']
  };
  const service = new PostgresOrgOperationsService(repository, fakeAuth(singlePerson));

  const resolved = await service.actOnException('token', {
    enterpriseId: 'enterprise_a',
    version: 1,
    action: 'resolve',
    exceptionId: 'service_exception_a',
    evidenceRefs: ['evidence_a'],
    reason: '完成资料勾稽并补充说明'
  });
  assert.equal(resolved.exception.status, 'resolved');
  assert.equal(repository.persisted.length, 1);

  store.enterprises[0] = structuredClone(resolved.enterprise);
  const reviewed = await service.actOnException('token', {
    enterpriseId: 'enterprise_a',
    version: 2,
    action: 'review',
    exceptionId: 'service_exception_a',
    reason: '当前负责人已核对处理证据并确认结果'
  });
  assert.equal(reviewed.exception.status, 'reviewed');
});

test('postgres org mutation routes run before aggregate store loading', () => {
  const source = fs.readFileSync(new URL('./index.js', import.meta.url), 'utf8');
  const nativeOperations = source.indexOf('await handlePostgresOrgOperationsApi(req, res, url, body)');
  const aggregateRead = source.indexOf('const store = await readStore();', source.indexOf('const body = await readBody(req)'));
  assert.notEqual(nativeOperations, -1);
  assert.equal(nativeOperations < aggregateRead, true);
});

test('postgres org overview maps paged database facts without aggregate store', async () => {
  const store = mutationStore();
  const repository = fakeRepository(store);
  repository.loadOverview = async () => ({
    customerRows: [{
      id: 'enterprise_a', name: '测试企业', status: 'active', responsible_user_name: '张会计',
      open_task_count: 2, risk_count: 1, current_stage: 'reviewing',
      current_case_payload: JSON.stringify({ nextAction: '复核凭证' }),
      metadata: JSON.stringify({
        responsibleUserId: 'operator_a', collaboratorUserIds: [], operationVersion: 3,
        materialChecklist: [{ code: 'bank', label: '银行流水', status: 'missing' }], payments: []
      })
    }],
    teamRows: [{ user_id: 'operator_a', display_name: '张会计', role_label: '财税人员', assigned_customer_count: 1, open_task_count: 2, overdue_task_count: 0, risk_count: 1, assigned_enterprise_ids: ['enterprise_a'] }],
    approvalRows: [],
    metricRow: { service_customer_count: 1, pending_task_count: 2, risk_customer_count: 1, overdue_customer_count: 0, unassigned_customer_count: 0, pending_approval_count: 0 },
    pagination: { page: 1, pageSize: 100, total: 1, totalPages: 1 }
  });
  const service = new PostgresOrgOperationsService(repository, fakeAuth(store.users[0]));

  const result = await service.overview('token', { page: 1, pageSize: 100 });

  assert.equal(result.customers[0].nextAction, '复核凭证');
  assert.deepEqual(result.customers[0].materialSummary, { total: 1, received: 0, missing: 1, rejected: 0 });
  assert.equal(result.team[0].assignedCustomerCount, 1);
  assert.deepEqual(result.pagination, { page: 1, pageSize: 100, total: 1, totalPages: 1 });
});

test('postgres org agent metrics reads only the authenticated organization scope', async () => {
  const store = mutationStore();
  const repository = fakeRepository(store);
  repository.evaluationOrganizations = [];
  repository.loadAgentEvaluations = async function loadAgentEvaluations(organizationId) {
    this.evaluationOrganizations.push(organizationId);
    return [];
  };
  const service = new PostgresOrgOperationsService(repository, fakeAuth(store.users[0]));

  const result = await service.agentMetrics('token');

  assert.deepEqual(repository.evaluationOrganizations, ['org_a']);
  assert.equal(result.tenantId, 'org_a');
  assert.equal(result.totals.totalRuns, 0);
});

function mutationStore() {
  return {
    organizations: [{ id: 'org_a', name: '测试机构', status: 'active' }],
    enterprises: [{
      id: 'enterprise_a', organizationId: 'org_a', name: '测试企业', status: 'active',
      operationVersion: 1, responsibleUserId: null, collaboratorUserIds: [], assignmentHistory: [],
      materialChecklist: [], serviceExceptions: [], payments: []
    }],
    users: [
      { id: 'admin_a', organizationId: 'org_a', status: 'active', roles: ['organization_admin'], permissions: ['user.manage'] },
      { id: 'operator_a', organizationId: 'org_a', status: 'active', roles: ['finance_operator'], permissions: ['execution.manage'] }
    ],
    userEnterpriseAccess: [{
      id: 'access_operator_a',
      organizationId: 'org_a',
      enterpriseId: 'enterprise_a',
      userId: 'operator_a',
      accessLevel: 'write',
      createdAt: '2026-07-01T00:00:00.000Z',
      createdBy: 'admin_a'
    }],
    auditLogs: []
  };
}

function fakeRepository(store) {
  return {
    loaded: [], persisted: [],
    async loadEnterpriseMutationStore(organizationId, enterpriseId) {
      this.loaded.push({ organizationId, enterpriseId });
      return structuredClone(store);
    },
    async persistEnterpriseMutation(value) { this.persisted.push(value); }
  };
}

function fakeAuth(actor) {
  return { async authenticate() { return { actor, session: { id: 'session_a', authenticationLevel: 'full' } }; } };
}
