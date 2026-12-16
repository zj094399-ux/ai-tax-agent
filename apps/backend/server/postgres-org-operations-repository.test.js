import test from 'node:test';
import assert from 'node:assert/strict';
import { PostgresOrgOperationsRepository } from './repositories/postgres-org-operations-repository.js';

test('org operations repository loads one tenant enterprise mutation scope', async () => {
  const queries = [];
  const repository = new PostgresOrgOperationsRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    if (/FROM enterprises/.test(text)) return { rows: [enterpriseRow()] };
    return { rows: [] };
  }));

  const store = await repository.loadEnterpriseMutationStore('org_a', 'enterprise_a');

  assert.equal(store.enterprises[0].id, 'enterprise_a');
  assert.equal(queries.every((query) => !/FROM (enterprises|users|user_enterprise_access)\b/.test(query.text)
    || query.values.includes('org_a')), true);
  assert.equal(queries.some((query) => /FOR UPDATE/.test(query.text)), true);
});

test('org operations repository persists one enterprise profile without replacing tables', async () => {
  const queries = [];
  const repository = new PostgresOrgOperationsRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    return { rowCount: /UPDATE enterprise_profiles/.test(text) ? 1 : 0, rows: [] };
  }));

  await repository.persistEnterpriseMutation({
    organizationId: 'org_a',
    enterprise: enterprise(),
    expectedVersion: 1,
    accessRows: [],
    previousAccessUserIds: [],
    auditRows: []
  });

  const sql = queries.map((query) => query.text).join('\n');
  assert.match(sql, /UPDATE enterprise_profiles/);
  assert.doesNotMatch(sql, /DELETE FROM (enterprises|enterprise_profiles|users|audit_logs)/);
  assert.doesNotMatch(sql, /pg_advisory/);
  const profileUpdate = queries.find((query) => /UPDATE enterprise_profiles/.test(query.text));
  const metadata = JSON.parse(profileUpdate.values[3]);
  assert.equal(metadata.customerLifecycle.stage, 'service_ready');
  assert.equal(metadata.serviceCadence, 'monthly');
  assert.equal(metadata.serviceExceptions[0].status, 'assigned');
});

test('org operations repository returns stable conflict for stale operation version', async () => {
  const repository = new PostgresOrgOperationsRepository(fakePool(async () => ({ rowCount: 0, rows: [] })));

  await assert.rejects(() => repository.persistEnterpriseMutation({
    organizationId: 'org_a', enterprise: enterprise(), expectedVersion: 1,
    accessRows: [], previousAccessUserIds: [], auditRows: []
  }), (error) => error.code === 'STORE_VERSION_CONFLICT' && error.httpStatus === 409);
});

test('org operations overview uses tenant-scoped server pagination', async () => {
  const queries = [];
  const repository = new PostgresOrgOperationsRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    return { rows: [], rowCount: 0 };
  }));

  const result = await repository.loadOverview('org_a', { page: 2, pageSize: 25 });

  const customerQuery = queries.find((query) => /WITH customer_page AS/.test(query.text));
  assert.ok(customerQuery);
  assert.match(customerQuery.text, /e\.organization_id = \$1/);
  assert.match(customerQuery.text, /LIMIT \$2 OFFSET \$3/);
  assert.deepEqual(customerQuery.values, ['org_a', 25, 25]);
  const metricsQuery = queries.find((query) => /AS pending_approval_count/.test(query.text));
  assert.ok(metricsQuery);
  assert.match(metricsQuery.text, /approval_instances/);
  assert.match(metricsQuery.text, /collection_key = 'approvalRequests'/);
  assert.match(metricsQuery.text, /payload_json::jsonb ->> 'status'/);
  assert.deepEqual(result.pagination, { page: 2, pageSize: 25, total: 0, totalPages: 0 });
  assert.equal(queries.every((query) => !/FROM (enterprises|users|tax_tasks|business_cases|alerts)\b/.test(query.text)
    || query.values.includes('org_a')), true);
});

function enterpriseRow() {
  return {
    id: 'enterprise_a', organization_id: 'org_a', name: '测试企业', taxpayer_identifier: 'TEST-A',
    credit_code: 'TEST-A', enterprise_type: '', industry: '', has_agent: 0,
    onboarding_status: 'INIT', tax_config: '{}', profile_generated_at: null,
    status: 'active', created_at: '2026-07-11T00:00:00.000Z',
    updated_at: '2026-07-11T00:00:00.000Z', deleted_at: null,
    metadata: JSON.stringify({ operationVersion: 1 })
  };
}

function enterprise() {
  return {
    id: 'enterprise_a', organizationId: 'org_a', name: '测试企业', taxpayerIdentifier: 'TEST-A',
    status: 'active', operationVersion: 2, responsibleUserId: 'user_a', collaboratorUserIds: [],
    assignmentHistory: [], materialChecklist: [], serviceCadence: 'monthly', planStatus: 'ready',
    filingRequired: true,
    customerLifecycle: { stage: 'service_ready', confirmations: {}, handoverChecklist: [], history: [] },
    serviceExceptions: [{ id: 'exception_a', status: 'assigned', history: [] }],
    payments: [], updatedAt: '2026-07-11T01:00:00.000Z'
  };
}

function fakePool(handler) {
  return {
    async connect() {
      return { query: handler, release() {} };
    }
  };
}
