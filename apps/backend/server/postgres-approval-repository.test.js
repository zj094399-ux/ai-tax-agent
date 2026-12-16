import test from 'node:test';
import assert from 'node:assert/strict';
import { PostgresApprovalRepository } from './repositories/postgres-approval-repository.js';

test('approval repository lists trusted enterprise scope with server pagination', async () => {
  const queries = [];
  const repository = new PostgresApprovalRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    return { rows: /COUNT\(\*\)/.test(text) ? [{ total: 0 }] : [] };
  }));

  const result = await repository.list({
    actorId: 'reviewer_a', organizationId: 'org_a', roles: ['reviewer']
  }, { state: 'pending_review', page: 2, pageSize: 20 });

  const query = queries.find((item) => /FROM approval_instances approval/.test(item.text) && /LIMIT/.test(item.text));
  assert.match(query.text, /approval\.organization_id = \$1/);
  assert.match(query.text, /access\.user_id = \$2/);
  assert.match(query.text, /LIMIT \$4 OFFSET \$5/);
  assert.deepEqual(query.values, ['org_a', 'reviewer_a', 'pending_review', 20, 20]);
  assert.deepEqual(result, { items: [], unifiedItems: [], total: 0, page: 2, pageSize: 20 });
});

test('approval repository rejects invalid state and pagination before querying', async () => {
  let calls = 0;
  const repository = new PostgresApprovalRepository(fakePool(async () => { calls += 1; return { rows: [] }; }));

  await assert.rejects(() => repository.list(
    { actorId: 'admin_a', organizationId: 'org_a', roles: ['organization_admin'] },
    { state: "pending_review' OR 1=1 --" }
  ), (error) => error.code === 'INVALID_APPROVAL_STATE');
  assert.equal(calls, 0);
});

test('approval repository counts and paginates formal execution approvals in unified queue', async () => {
  const queries = [];
  const repository = new PostgresApprovalRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    if (/FROM approval_instances approval/.test(text) && /COUNT\(\*\)/.test(text)) {
      return { rows: [{ total: 0 }] };
    }
    if (/FROM formal_service_records record/.test(text) && /COUNT\(\*\)/.test(text)) {
      return { rows: [{ total: 1 }] };
    }
    if (/FROM formal_service_records record/.test(text) && /record\.record_id/.test(text)) {
      return {
        rows: [{
          record_id: 'execution_approval_a',
          enterprise_id: 'enterprise_a',
          status: 'pending',
          payload_json: JSON.stringify({
            id: 'execution_approval_a',
            taskId: 'task_a',
            status: 'pending',
            requestedAt: '2026-07-27T10:00:00.000Z',
            requestedBy: 'operator_a'
          }),
          created_at: '2026-07-27T10:00:00.000Z',
          updated_at: '2026-07-27T10:00:00.000Z'
        }]
      };
    }
    return { rows: [] };
  }));

  const result = await repository.list({
    actorId: 'admin_a', organizationId: 'org_a', roles: ['organization_admin']
  }, { page: 1, pageSize: 20 });

  assert.equal(result.total, 1);
  assert.equal(result.unifiedItems.length, 1);
  assert.equal(result.unifiedItems[0].sourceType, 'accounting_execution');
  const executionPageQuery = queries.find((item) =>
    /FROM formal_service_records record/.test(item.text) && /record\.record_id/.test(item.text));
  assert.deepEqual(executionPageQuery.values, ['org_a', 20]);
});

test('approval repository persists one transition with optimistic lock and immutable records', async () => {
  const queries = [];
  const repository = new PostgresApprovalRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    if (/UPDATE approval_instances/.test(text)) return { rowCount: 1, rows: [] };
    return { rowCount: 1, rows: [] };
  }));

  await repository.persistTransition({
    organizationId: 'org_a',
    expectedVersion: 1,
    expectedState: 'draft',
    approval: {
      id: 'approval_a', organizationId: 'org_a', enterpriseId: 'enterprise_a',
      currentState: 'pending_review', submittedAt: '2026-07-12T00:00:00.000Z',
      reviewedBy: null, reviewedAt: null, reviewComment: '', executionResult: null,
      failureReason: null, version: 2, updatedAt: '2026-07-12T00:00:00.000Z'
    },
    approvalEvents: [{
      id: 'event_a', approvalId: 'approval_a', organizationId: 'org_a', enterpriseId: 'enterprise_a',
      fromState: 'draft', toState: 'pending_review', actorUserId: 'operator_a', actorRole: 'finance_operator',
      comment: '', createdAt: '2026-07-12T00:00:00.000Z', details: { version: 2 }
    }],
    auditRows: [{
      id: 'audit_a', organizationId: 'org_a', enterpriseId: 'enterprise_a', actorUserId: 'operator_a',
      action: 'approval:pending_review', resourceType: 'approval', resourceId: 'approval_a',
      result: 'success', detail: '{}', createdAt: '2026-07-12T00:00:00.000Z'
    }]
  });

  const update = queries.find((item) => /UPDATE approval_instances/.test(item.text));
  assert.match(update.text, /version = version \+ 1/);
  assert.match(update.text, /current_state = \$11 AND version = \$12/);
  assert.equal(queries.some((item) => /INSERT INTO approval_events/.test(item.text)), true);
  assert.equal(queries.some((item) => /INSERT INTO audit_logs/.test(item.text)), true);
});

test('approval repository maps a stale transition to stable conflict', async () => {
  const repository = new PostgresApprovalRepository(fakePool(async (text) => {
    if (/UPDATE approval_instances/.test(text)) return { rowCount: 0, rows: [] };
    return { rows: [] };
  }));

  await assert.rejects(() => repository.persistTransition({
    organizationId: 'org_a', expectedVersion: 1, expectedState: 'draft',
    approval: { id: 'approval_a' }, approvalEvents: [], auditRows: []
  }), (error) => error.code === 'STORE_VERSION_CONFLICT' && error.httpStatus === 409);
});

function fakePool(handler) { return { async connect() { return { query: handler, release() {} }; } }; }
