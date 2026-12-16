import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createPostgresPool, getPostgresConfig, hasPostgresConnectionConfig } from '../server/db/postgres.js';
import { PostgresKnowledgeGovernanceRepository } from '../server/repositories/postgres-knowledge-governance-repository.js';
import { PostgresPlatformRepository } from '../server/repositories/postgres-platform-repository.js';

const REQUIRED_ACK = 'I_ACKNOWLEDGE_SYNTHETIC_PRODUCTION_POSTGRES_VALIDATION';
const evidencePath = path.resolve(value('--evidence') || process.env.T54_VALIDATION_EVIDENCE_PATH || 't54-production-postgres-validation.json');

if (process.env.T54_PRODUCTION_POSTGRES_VALIDATION_ACK !== REQUIRED_ACK) {
  throw new Error('T54_PRODUCTION_POSTGRES_VALIDATION_ACK_REQUIRED');
}
if (process.env.NODE_ENV !== 'production' || process.env.STORAGE_DRIVER !== 'postgres') {
  throw new Error('T54_PRODUCTION_POSTGRES_ENVIRONMENT_REQUIRED');
}
if (!hasPostgresConnectionConfig(getPostgresConfig())) {
  throw new Error('POSTGRES_CONNECTION_NOT_CONFIGURED');
}

const pool = await createPostgresPool(process.env);
const governance = new PostgresKnowledgeGovernanceRepository(pool);
const platform = new PostgresPlatformRepository(pool);
const suffix = `${Date.now()}_${crypto.randomBytes(5).toString('hex')}`;
const organizationId = `t54_prod_validation_org_${suffix}`;
const otherOrganizationId = `t54_prod_validation_other_${suffix}`;
const enterpriseId = `t54_prod_validation_ent_${suffix}`;
const actorId = `t54_prod_validation_actor_${suffix}`;
const otherActorId = `t54_prod_validation_other_actor_${suffix}`;
const sourceId = `t54_prod_validation_source_${suffix}`;
const versionId = `t54_prod_validation_version_${suffix}`;
const referenceId = `t54_prod_validation_reference_${suffix}`;
const auditId = `t54_prod_validation_audit_${suffix}`;
const timestamp = new Date().toISOString();
const context = {
  organizationId,
  actorId,
  roles: ['organization_admin'],
  allowedEnterpriseIds: [enterpriseId]
};
const checks = [];
let cleanupVerified = false;

try {
  await assertProductionSchema(pool);
  checks.push('production_schema_ready');
  await seedSyntheticScope(pool);
  checks.push('synthetic_scope_created');

  const source = {
    knowledgeSourceId: sourceId,
    organizationId,
    enterpriseId,
    sourceType: 'organization_sop',
    scope: 'enterprise',
    knowledgeLayer: 'organization_policy',
    status: 'draft',
    latestVersionNo: 1,
    draftVersionId: versionId,
    publishedVersionId: null,
    currentVersionId: versionId,
    sensitivity: 'sensitive',
    allowedCapabilityIds: ['material_management'],
    createdAt: timestamp,
    updatedAt: timestamp
  };
  const version = {
    knowledgeVersionId: versionId,
    knowledgeSourceId: sourceId,
    organizationId,
    enterpriseId,
    versionNo: 1,
    status: 'draft',
    title: '受控生产 PostgreSQL 验证记录',
    summary: '仅用于受控验证，结束后删除。',
    sourceUri: 'internal://t54-production-validation',
    effectiveFrom: '2026-07-01',
    expiresAt: '2026-12-31',
    createdAt: timestamp,
    updatedAt: timestamp
  };
  const reference = {
    referenceId,
    knowledgeSourceId: sourceId,
    knowledgeVersionId: versionId,
    organizationId,
    enterpriseId,
    status: 'current',
    createdAt: timestamp
  };
  const audit = {
    id: auditId,
    organizationId,
    enterpriseId,
    actorUserId: actorId,
    action: 'knowledge_os:production_validation_created',
    resourceType: 'knowledge_source',
    resourceId: sourceId,
    result: 'success',
    detail: { synthetic: true, validation: 't54' },
    createdAt: timestamp
  };
  const empty = {
    knowledgeSources: [],
    knowledgeSourceVersions: [],
    knowledgeReferences: [],
    auditLogs: []
  };
  await governance.persist(empty, {
    knowledgeSources: [source],
    knowledgeSourceVersions: [version],
    knowledgeReferences: [reference],
    auditLogs: [audit]
  }, context);
  checks.push('governed_records_persisted');

  const loaded = await governance.loadStore(context);
  assert.equal(loaded.knowledgeSources.length, 1);
  assert.equal(loaded.knowledgeSourceVersions.length, 1);
  assert.equal(loaded.knowledgeReferences.length, 1);
  checks.push('governed_records_reloaded');

  const isolated = await governance.loadStore({
    organizationId: otherOrganizationId,
    actorId: otherActorId,
    roles: ['organization_admin'],
    allowedEnterpriseIds: []
  });
  assert.equal(isolated.knowledgeSources.length, 0);
  assert.equal(isolated.knowledgeSourceVersions.length, 0);
  checks.push('cross_tenant_isolation_verified');

  const inspected = await platform.loadInspectionFacts(
    { organizations: [], enterprises: [], users: [], authSessions: [] },
    organizationId,
    enterpriseId,
    'knowledge'
  );
  assert.equal(inspected.knowledgeSources.length, 1);
  assert.equal(inspected.knowledgeSourceVersions.length, 1);
  checks.push('platform_metadata_projection_loaded');

  const publishedAt = new Date(Date.now() + 1000).toISOString();
  const published = structuredClone(loaded);
  published.knowledgeSources[0].status = 'published';
  published.knowledgeSources[0].updatedAt = publishedAt;
  await governance.persist(loaded, published, context);
  checks.push('optimistic_update_succeeded');

  const stale = structuredClone(loaded);
  stale.knowledgeSources[0].status = 'deprecated';
  stale.knowledgeSources[0].updatedAt = new Date(Date.now() + 2000).toISOString();
  await assert.rejects(
    () => governance.persist(loaded, stale, context),
    /KNOWLEDGE_SOURCE_VERSION_CONFLICT/
  );
  checks.push('stale_concurrent_update_rejected');

  const publishedReload = await governance.loadStore(context);
  const rolledBackAt = new Date(Date.now() + 3000).toISOString();
  const rolledBack = structuredClone(publishedReload);
  rolledBack.knowledgeSources[0].status = 'draft';
  rolledBack.knowledgeSources[0].updatedAt = rolledBackAt;
  await governance.persist(publishedReload, rolledBack, context);
  const rollbackReload = await governance.loadStore(context);
  assert.equal(rollbackReload.knowledgeSources[0].status, 'draft');
  checks.push('versioned_rollback_path_verified');
} finally {
  await cleanup(pool);
  cleanupVerified = await verifyCleanup(pool);
  await pool.end();
}

assert.equal(cleanupVerified, true, 'synthetic production validation data must be fully removed');
checks.push('zero_residual_records_verified');

const evidence = {
  ok: true,
  generatedAt: new Date().toISOString(),
  target: 'production_postgresql',
  dataPolicy: 'synthetic_only',
  existingCustomerDataRead: false,
  externalCapabilityEnabled: false,
  accountingFactsWritten: false,
  cleanupVerified,
  checks
};
await fs.mkdir(path.dirname(evidencePath), { recursive: true });
await fs.writeFile(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`, { mode: 0o600 });
console.log(`T54 production PostgreSQL validation passed: ${checks.length}/${checks.length}`);
console.log(`Sanitized evidence: ${evidencePath}`);

async function assertProductionSchema(databasePool) {
  const client = await databasePool.connect();
  try {
    await client.query('BEGIN READ ONLY');
    await client.query("SELECT set_config('app.system_scope', 'platform', true)");
    const result = await client.query(`
      SELECT
        to_regclass('public.organizations') IS NOT NULL AS organizations_ready,
        to_regclass('public.formal_service_records') IS NOT NULL AS records_ready,
        to_regclass('public.audit_logs') IS NOT NULL AS audits_ready,
        EXISTS (SELECT 1 FROM pg_extension WHERE extname='vector') AS vector_ready
    `);
    await client.query('COMMIT');
    assert.deepEqual(result.rows[0], {
      organizations_ready: true,
      records_ready: true,
      audits_ready: true,
      vector_ready: true
    });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function seedSyntheticScope(databasePool) {
  const client = await databasePool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.system_scope', 'platform', true)");
    await client.query(
      'INSERT INTO organizations (id,name,status,created_at,updated_at) VALUES ($1,$2,$3,$4,$4)',
      [organizationId, 'T54 生产数据库受控验证机构', 'active', timestamp]
    );
    await client.query(
      'INSERT INTO organizations (id,name,status,created_at,updated_at) VALUES ($1,$2,$3,$4,$4)',
      [otherOrganizationId, 'T54 生产数据库隔离验证机构', 'active', timestamp]
    );
    await client.query(
      'INSERT INTO enterprises (id,organization_id,name,taxpayer_identifier,status,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$6)',
      [enterpriseId, organizationId, 'T54 生产数据库受控验证企业', `synthetic_${suffix}`, 'active', timestamp]
    );
    await client.query(
      'INSERT INTO users (id,organization_id,username,password_hash,display_name,status,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$7)',
      [actorId, organizationId, `t54_validation_${suffix}`, 'not-a-login-hash', 'T54 验证经办人', 'active', timestamp]
    );
    await client.query(
      'INSERT INTO users (id,organization_id,username,password_hash,display_name,status,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$7)',
      [otherActorId, otherOrganizationId, `t54_other_${suffix}`, 'not-a-login-hash', 'T54 隔离验证人', 'active', timestamp]
    );
    await client.query(
      'INSERT INTO user_enterprise_access (id,organization_id,user_id,enterprise_id,access_level,created_at,created_by) VALUES ($1,$2,$3,$4,$5,$6,$3)',
      [`t54_validation_access_${suffix}`, organizationId, actorId, enterpriseId, 'admin', timestamp]
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function cleanup(databasePool) {
  const client = await databasePool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.system_scope', 'platform', true)");
    await client.query('DELETE FROM audit_logs WHERE organization_id=ANY($1::text[])', [[organizationId, otherOrganizationId]]);
    await client.query('DELETE FROM formal_service_records WHERE organization_id=ANY($1::text[])', [[organizationId, otherOrganizationId]]);
    await client.query('DELETE FROM user_enterprise_access WHERE organization_id=ANY($1::text[])', [[organizationId, otherOrganizationId]]);
    await client.query('DELETE FROM users WHERE organization_id=ANY($1::text[])', [[organizationId, otherOrganizationId]]);
    await client.query('DELETE FROM enterprises WHERE organization_id=ANY($1::text[])', [[organizationId, otherOrganizationId]]);
    await client.query('DELETE FROM organizations WHERE id=ANY($1::text[])', [[organizationId, otherOrganizationId]]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function verifyCleanup(databasePool) {
  const client = await databasePool.connect();
  try {
    await client.query('BEGIN READ ONLY');
    await client.query("SELECT set_config('app.system_scope', 'platform', true)");
    const result = await client.query(`
      SELECT
        (SELECT COUNT(*) FROM organizations WHERE id=ANY($1::text[]))::integer AS organizations,
        (SELECT COUNT(*) FROM formal_service_records WHERE organization_id=ANY($1::text[]))::integer AS records,
        (SELECT COUNT(*) FROM audit_logs WHERE organization_id=ANY($1::text[]))::integer AS audits
    `, [[organizationId, otherOrganizationId]]);
    await client.query('COMMIT');
    return result.rows[0]?.organizations === 0
      && result.rows[0]?.records === 0
      && result.rows[0]?.audits === 0;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

function value(flag) {
  const prefix = `${flag}=`;
  const item = process.argv.slice(2).find((argument) => argument.startsWith(prefix));
  return item ? item.slice(prefix.length) : '';
}
