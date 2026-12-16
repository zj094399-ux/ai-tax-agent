import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { PostgresAiArtifactService } from './ai-artifacts/postgres-service.js';

test('ai artifact service derives list scope from authenticated actor', async () => {
  const repository = {
    calls: [],
    async list(context, options) {
      this.calls.push({ context, options });
      return { items: [], total: 0, page: 1, pageSize: 50 };
    }
  };
  const actor = { id: 'operator_a', organizationId: 'org_a', roles: ['finance_operator'] };
  const service = new PostgresAiArtifactService(repository, auth(actor));

  const result = await service.list('token', { organizationId: 'forged_org' });

  assert.equal(result.ok, true);
  assert.equal(repository.calls[0].context.organizationId, 'org_a');
  assert.deepEqual(result.artifacts, []);
});

test('ai artifact review persists trusted reviewer event and audit', async () => {
  const store = artifactMutationStore();
  const repository = {
    persisted: [],
    async loadMutationStore() { return structuredClone(store); },
    async persistReview(input) { this.persisted.push(input); }
  };
  const reviewer = store.users[0];
  const service = new PostgresAiArtifactService(repository, auth(reviewer));

  const result = await service.review('token', {
    artifactId: 'artifact_a', decision: 'approve', reviewerId: 'forged_user'
  });

  assert.equal(result.ok, true);
  assert.equal(result.artifact.reviewerId, 'reviewer_a');
  assert.equal(repository.persisted[0].expectedUpdatedAt, 'before');
  assert.equal(repository.persisted[0].events[0].action, 'ai_artifact:approved');
  assert.equal(repository.persisted[0].auditRows[0].resourceId, 'artifact_a');
});

test('ai artifact native routes run before aggregate store loading', () => {
  const source = fs.readFileSync(new URL('./index.js', import.meta.url), 'utf8');
  const nativeArtifacts = source.indexOf('await handlePostgresAiArtifactApi(req, res, url, body)');
  const aggregateRead = source.indexOf('const store = await readStore();', source.indexOf('const body = await readBody(req)'));
  assert.notEqual(nativeArtifacts, -1);
  assert.equal(nativeArtifacts < aggregateRead, true);
});

function auth(actor) {
  return { async authenticate() { return { actor, session: { id: 'session_a', authenticationLevel: 'full' } }; } };
}

function artifactMutationStore() {
  return {
    organizations: [{ id: 'org_a', status: 'active' }],
    enterprises: [{ id: 'enterprise_a', organizationId: 'org_a', status: 'active' }],
    users: [{ id: 'reviewer_a', organizationId: 'org_a', status: 'active', roles: ['reviewer'], permissions: [] }],
    userEnterpriseAccess: [{ id: 'access_a', organizationId: 'org_a', enterpriseId: 'enterprise_a', userId: 'reviewer_a', accessLevel: 'write' }],
    aiArtifacts: [{
      artifactId: 'artifact_a', organizationId: 'org_a', enterpriseId: 'enterprise_a',
      agentType: 'bookkeeping', outputType: 'voucher_draft', status: 'pending_review',
      reviewStatus: 'pending_review', createdBy: 'operator_a', createdAt: 'before', updatedAt: 'before'
    }],
    aiArtifactEvents: [], auditLogs: []
  };
}
