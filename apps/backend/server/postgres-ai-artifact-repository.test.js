import test from 'node:test';
import assert from 'node:assert/strict';
import { PostgresAiArtifactRepository } from './repositories/postgres-ai-artifact-repository.js';

test('ai artifact repository lists trusted scope with pagination and bound filters', async () => {
  const queries = [];
  const repository = new PostgresAiArtifactRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    return { rows: /COUNT\(\*\)/.test(text) ? [{ total: 0 }] : [] };
  }));

  const result = await repository.list({
    actorId: 'operator_a', organizationId: 'org_a', roles: ['finance_operator']
  }, { status: 'pending_review', page: 2, pageSize: 20 });

  const query = queries.find((item) => /FROM formal_service_records record/.test(item.text) && /LIMIT/.test(item.text));
  assert.match(query.text, /record\.collection_key = 'aiArtifacts'/);
  assert.match(query.text, /access\.user_id = \$2/);
  assert.match(query.text, /record\.status = \$3/);
  assert.deepEqual(query.values, ['org_a', 'operator_a', 'pending_review', 20, 20]);
  assert.deepEqual(result, { items: [], total: 0, page: 2, pageSize: 20 });
});

test('ai artifact repository updates one artifact and appends event and audit atomically', async () => {
  const queries = [];
  const repository = new PostgresAiArtifactRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    return { rowCount: /UPDATE formal_service_records/.test(text) ? 1 : 1, rows: [] };
  }));

  await repository.persistReview({
    organizationId: 'org_a', expectedUpdatedAt: 'before',
    artifact: artifact({ status: 'approved', reviewStatus: 'approved', updatedAt: 'after' }),
    events: [{ eventId: 'event_a', organizationId: 'org_a', enterpriseId: 'enterprise_a', artifactId: 'artifact_a', action: 'ai_artifact:approved', createdAt: 'after' }],
    auditRows: [{ id: 'audit_a', organizationId: 'org_a', enterpriseId: 'enterprise_a', actorUserId: 'reviewer_a', action: 'ai_artifact:approved', resourceId: 'artifact_a', createdAt: 'after' }]
  });

  const update = queries.find((item) => /UPDATE formal_service_records/.test(item.text));
  assert.match(update.text, /updated_at = \$5/);
  assert.match(update.text, /updated_at = \$6/);
  assert.equal(queries.some((item) => item.values?.includes('aiArtifactEvents')), true);
  assert.equal(queries.some((item) => /INSERT INTO audit_logs/.test(item.text)), true);
});

function artifact(overrides = {}) {
  return {
    artifactId: 'artifact_a', organizationId: 'org_a', enterpriseId: 'enterprise_a',
    accountBookId: '', agentType: 'bookkeeping', outputType: 'voucher_draft',
    status: 'pending_review', reviewStatus: 'pending_review', createdBy: 'operator_a',
    createdAt: 'before', updatedAt: 'before', ...overrides
  };
}

function fakePool(handler) { return { async connect() { return { query: handler, release() {} }; } }; }
