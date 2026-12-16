import test from 'node:test';
import assert from 'node:assert/strict';
import { createPostgresPool, getPostgresConfig, hasPostgresConnectionConfig } from './db/postgres.js';
import { applyPostgresMigrations } from './db/postgres-schema.js';
import { PostgresKnowledgeGovernanceRepository } from './repositories/postgres-knowledge-governance-repository.js';

test('PostgreSQL knowledge governance repository persists only scoped versioned records with optimistic conflict protection', async () => {
  const queries = [];
  const repository = new PostgresKnowledgeGovernanceRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    return { rowCount: /INSERT INTO formal_service_records/.test(text) ? 1 : 1, rows: [] };
  }));
  const before = {
    knowledgeSources: [source({ updatedAt: '2026-07-20T00:00:00.000Z' })],
    knowledgeSourceVersions: [], knowledgeReferences: [], auditLogs: []
  };
  const after = {
    knowledgeSources: [source({ status: 'published', updatedAt: '2026-07-20T01:00:00.000Z' })],
    knowledgeSourceVersions: [version()], knowledgeReferences: [reference()],
    auditLogs: [audit()]
  };
  await repository.persist(before, after, {
    organizationId: 'tenant_a', actorId: 'publisher_a', roles: ['organization_admin']
  });
  const update = queries.find((item) => /INSERT INTO formal_service_records/.test(item.text) && item.values?.includes('knowledgeSources'));
  assert.match(update.text, /WHERE formal_service_records\.updated_at=\$10/);
  assert.equal(update.values.at(-1), '2026-07-20T00:00:00.000Z');
  assert.equal(queries.some((item) => item.values?.includes('knowledgeSourceVersions')), true);
  assert.equal(queries.some((item) => item.values?.includes('knowledgeReferences')), true);
  assert.equal(queries.some((item) => /INSERT INTO audit_logs/.test(item.text)), true);
});

test('PostgreSQL knowledge governance repository rejects a concurrent source update', async () => {
  const repository = new PostgresKnowledgeGovernanceRepository(fakePool(async (text) => ({
    rowCount: /INSERT INTO formal_service_records/.test(text) ? 0 : 1,
    rows: []
  })));
  await assert.rejects(() => repository.persist(
    { knowledgeSources: [source()], knowledgeSourceVersions: [], knowledgeReferences: [], auditLogs: [] },
    { knowledgeSources: [source({ status: 'published', updatedAt: 'after' })], knowledgeSourceVersions: [], knowledgeReferences: [], auditLogs: [] },
    { organizationId: 'tenant_a', actorId: 'publisher_a', roles: ['organization_admin'] }
  ), /KNOWLEDGE_SOURCE_VERSION_CONFLICT/);
});

test('real PostgreSQL persists, reloads and isolates governed knowledge records', async (t) => {
  if (!hasPostgresConnectionConfig(getPostgresConfig())) {
    t.skip('postgres connection is not configured');
    return;
  }

  const pool = await createPostgresPool(process.env);
  const repository = new PostgresKnowledgeGovernanceRepository(pool);
  const suffix = `${process.pid}_${Date.now()}`;
  const organizationId = `knowledge_org_${suffix}`;
  const otherOrganizationId = `knowledge_other_org_${suffix}`;
  const enterpriseId = `knowledge_enterprise_${suffix}`;
  const actorId = `knowledge_actor_${suffix}`;
  const otherActorId = `knowledge_other_actor_${suffix}`;
  const context = {
    organizationId,
    actorId,
    roles: ['organization_admin'],
    allowedEnterpriseIds: [enterpriseId]
  };
  const timestamp = new Date().toISOString();

  try {
    await applyPostgresMigrations(pool);
    await withSystemScope(pool, async (client) => {
      await client.query(
        'INSERT INTO organizations (id,name,status,created_at,updated_at) VALUES ($1,$2,$3,$4,$4)',
        [organizationId, '知识治理真实数据库验收机构', 'active', timestamp]
      );
      await client.query(
        'INSERT INTO organizations (id,name,status,created_at,updated_at) VALUES ($1,$2,$3,$4,$4)',
        [otherOrganizationId, '知识治理隔离验证机构', 'active', timestamp]
      );
      await client.query(
        'INSERT INTO enterprises (id,organization_id,name,taxpayer_identifier,status,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$6)',
        [enterpriseId, organizationId, '知识治理真实数据库验收企业', `tax_${suffix}`, 'active', timestamp]
      );
      await client.query(
        'INSERT INTO users (id,organization_id,username,password_hash,display_name,status,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$7)',
        [actorId, organizationId, `knowledge_actor_${suffix}`, 'test-only-not-a-login-hash', '知识发布人', 'active', timestamp]
      );
      await client.query(
        'INSERT INTO users (id,organization_id,username,password_hash,display_name,status,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$7)',
        [otherActorId, otherOrganizationId, `knowledge_other_actor_${suffix}`, 'test-only-not-a-login-hash', '隔离验证人', 'active', timestamp]
      );
      await client.query(
        'INSERT INTO user_enterprise_access (id,organization_id,user_id,enterprise_id,access_level,created_at,created_by) VALUES ($1,$2,$3,$4,$5,$6,$3)',
        [`knowledge_access_${suffix}`, organizationId, actorId, enterpriseId, 'admin', timestamp]
      );
    });

    const createdSource = source({
      knowledgeSourceId: `source_${suffix}`,
      organizationId,
      enterpriseId,
      createdAt: timestamp,
      updatedAt: timestamp
    });
    const createdVersion = {
      ...version(),
      knowledgeVersionId: `version_${suffix}`,
      knowledgeSourceId: createdSource.knowledgeSourceId,
      organizationId,
      enterpriseId,
      createdAt: timestamp,
      updatedAt: timestamp
    };
    const createdReference = {
      ...reference(),
      referenceId: `reference_${suffix}`,
      knowledgeSourceId: createdSource.knowledgeSourceId,
      knowledgeVersionId: createdVersion.knowledgeVersionId,
      organizationId,
      enterpriseId,
      createdAt: timestamp
    };
    const createdAudit = {
      ...audit(),
      id: `audit_${suffix}`,
      organizationId,
      enterpriseId,
      actorUserId: actorId,
      createdAt: timestamp
    };
    const empty = {
      knowledgeSources: [],
      knowledgeSourceVersions: [],
      knowledgeReferences: [],
      auditLogs: []
    };
    await repository.persist(empty, {
      knowledgeSources: [createdSource],
      knowledgeSourceVersions: [createdVersion],
      knowledgeReferences: [createdReference],
      auditLogs: [createdAudit]
    }, context);

    const loaded = await repository.loadStore(context);
    assert.equal(loaded.knowledgeSources.length, 1);
    assert.equal(loaded.knowledgeSourceVersions.length, 1);
    assert.equal(loaded.knowledgeReferences.length, 1);
    assert.equal(loaded.knowledgeSources[0].enterpriseId, enterpriseId);
    const isolated = await repository.loadStore({
      organizationId: otherOrganizationId,
      actorId: otherActorId,
      roles: ['organization_admin'],
      allowedEnterpriseIds: []
    });
    assert.equal(isolated.knowledgeSources.length, 0);
    assert.equal(isolated.knowledgeSourceVersions.length, 0);
    assert.equal(isolated.knowledgeReferences.length, 0);

    const updatedAt = new Date(Date.now() + 1000).toISOString();
    const updated = structuredClone(loaded);
    updated.knowledgeSources[0].status = 'published';
    updated.knowledgeSources[0].updatedAt = updatedAt;
    await repository.persist(loaded, updated, context);
    const reloaded = await repository.loadStore(context);
    assert.equal(reloaded.knowledgeSources[0].status, 'published');
    assert.equal(reloaded.knowledgeSources[0].updatedAt, updatedAt);
    const staleUpdate = structuredClone(loaded);
    staleUpdate.knowledgeSources[0].status = 'deprecated';
    staleUpdate.knowledgeSources[0].updatedAt = new Date(Date.now() + 2000).toISOString();
    await assert.rejects(
      () => repository.persist(loaded, staleUpdate, context),
      /KNOWLEDGE_SOURCE_VERSION_CONFLICT/
    );
  } finally {
    await withSystemScope(pool, async (client) => {
      await client.query('DELETE FROM audit_logs WHERE organization_id=$1', [organizationId]);
      await client.query('DELETE FROM formal_service_records WHERE organization_id=$1', [organizationId]);
      await client.query('DELETE FROM user_enterprise_access WHERE organization_id=$1', [organizationId]);
      await client.query('DELETE FROM users WHERE organization_id=$1', [organizationId]);
      await client.query('DELETE FROM enterprises WHERE organization_id=$1', [organizationId]);
      await client.query('DELETE FROM organizations WHERE id=$1', [organizationId]);
      await client.query('DELETE FROM users WHERE organization_id=$1', [otherOrganizationId]);
      await client.query('DELETE FROM organizations WHERE id=$1', [otherOrganizationId]);
    }).catch(() => {});
    await pool.end();
  }
});

function source(overrides = {}) {
  return {
    knowledgeSourceId: 'source_a', organizationId: 'tenant_a', enterpriseId: '', accountBookId: '',
    status: 'draft', createdAt: '2026-07-20T00:00:00.000Z', updatedAt: '2026-07-20T00:00:00.000Z', ...overrides
  };
}

function version() {
  return {
    knowledgeVersionId: 'version_a', knowledgeSourceId: 'source_a', organizationId: 'tenant_a', enterpriseId: '',
    status: 'draft', createdAt: '2026-07-20T01:00:00.000Z', updatedAt: '2026-07-20T01:00:00.000Z'
  };
}

function reference() {
  return {
    referenceId: 'reference_a', knowledgeSourceId: 'source_a', knowledgeVersionId: 'version_a',
    organizationId: 'tenant_a', enterpriseId: '', status: 'current', createdAt: '2026-07-20T01:00:00.000Z'
  };
}

function audit() {
  return {
    id: 'audit_a', organizationId: 'tenant_a', actorUserId: 'publisher_a', action: 'knowledge_os:version_published',
    createdAt: '2026-07-20T01:00:00.000Z'
  };
}

function fakePool(handler) {
  return { async connect() { return { query: handler, release() {} }; } };
}

async function withSystemScope(pool, callback) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.system_scope', 'migration', true)");
    await callback(client);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
