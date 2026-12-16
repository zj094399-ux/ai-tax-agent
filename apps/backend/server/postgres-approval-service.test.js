import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { PostgresApprovalService } from './approvals/postgres-service.js';

test('postgres approval service derives list scope from authenticated actor', async () => {
  const repository = {
    calls: [],
    async list(context, options) {
      this.calls.push({ context, options });
      return { items: [], total: 0, page: 2, pageSize: 20 };
    }
  };
  const actor = {
    id: 'reviewer_a', organizationId: 'org_a', roles: ['reviewer'], permissions: []
  };
  const service = new PostgresApprovalService(repository, {
    async authenticate() { return { actor, session: { authenticationLevel: 'full' } }; }
  });

  const result = await service.list('token', { organizationId: 'forged_org', page: 2, pageSize: 20 });

  assert.equal(result.ok, true);
  assert.equal(repository.calls[0].context.organizationId, 'org_a');
  assert.equal(repository.calls[0].context.actorId, 'reviewer_a');
  assert.equal(repository.calls[0].options.organizationId, 'forged_org');
  assert.deepEqual(result.approvals, []);
  assert.equal(result.page, 2);
});

test('postgres approval service rejects incomplete authentication before querying', async () => {
  const repository = { calls: 0, async list() { this.calls += 1; } };
  const service = new PostgresApprovalService(repository, {
    async authenticate() {
      return {
        actor: { id: 'admin_a', organizationId: 'org_a', roles: ['organization_admin'] },
        session: { authenticationLevel: 'mfa_pending' }
      };
    }
  });

  await assert.rejects(() => service.list('token'), (error) => error.code === 'UNAUTHORIZED');
  assert.equal(repository.calls, 0);
});

test('postgres approval list route runs before aggregate store loading', () => {
  const source = fs.readFileSync(new URL('./index.js', import.meta.url), 'utf8');
  const nativeApprovals = source.indexOf('await handlePostgresApprovalApi(req, res, url, body)');
  const aggregateRead = source.indexOf('const store = await readStore();', source.indexOf('const body = await readBody(req)'));
  assert.notEqual(nativeApprovals, -1);
  assert.equal(nativeApprovals < aggregateRead, true);
});

test('postgres approval submit persists state event and audit as one transition', async () => {
  const store = approvalMutationStore();
  const repository = {
    persisted: [],
    async loadMutationStore() { return structuredClone(store); },
    async persistTransition(value) { this.persisted.push(value); }
  };
  const actor = store.users[0];
  const service = new PostgresApprovalService(repository, {
    async authenticate() { return { actor, session: { id: 'session_a', authenticationLevel: 'full' } }; }
  });

  const result = await service.submit('token', { approvalId: 'approval_a', version: 1 });

  assert.equal(result.ok, true);
  assert.equal(result.approval.currentState, 'pending_review');
  assert.equal(repository.persisted[0].expectedState, 'draft');
  assert.equal(repository.persisted[0].approvalEvents[0].toState, 'pending_review');
  assert.equal(repository.persisted[0].auditRows[0].action, 'approval:pending_review');
});

function approvalMutationStore() {
  return {
    organizations: [{ id: 'org_a', status: 'active' }],
    enterprises: [{ id: 'enterprise_a', organizationId: 'org_a', status: 'active' }],
    users: [{
      id: 'operator_a', organizationId: 'org_a', status: 'active', roles: ['finance_operator'],
      permissions: [], mustChangePassword: false
    }],
    userEnterpriseAccess: [{
      id: 'access_a', organizationId: 'org_a', enterpriseId: 'enterprise_a',
      userId: 'operator_a', accessLevel: 'write'
    }],
    approvals: [{
      id: 'approval_a', organizationId: 'org_a', enterpriseId: 'enterprise_a',
      businessType: 'invoice_issue', businessId: 'invoice_a', currentState: 'draft',
      submittedBy: 'operator_a', reviewedBy: null, submittedAt: null, reviewedAt: null,
      reviewComment: '', executionResult: null, failureReason: null, idempotencyKey: 'idem_a',
      version: 1, createdAt: '2026-07-12T00:00:00.000Z', updatedAt: '2026-07-12T00:00:00.000Z'
    }],
    approvalEvents: [], auditLogs: []
  };
}
