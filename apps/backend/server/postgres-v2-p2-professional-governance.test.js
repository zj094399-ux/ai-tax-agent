import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createPostgresPool, getPostgresConfig, hasPostgresConnectionConfig } from './db/postgres.js';
import { applyPostgresMigrations } from './db/postgres-schema.js';
import { PostgresPlatformRepository } from './repositories/postgres-platform-repository.js';

test('V2 P2 professional governance persists, reloads and detects concurrent PostgreSQL updates', async (t) => {
  if (!hasPostgresConnectionConfig(getPostgresConfig())) {
    t.skip('postgres connection is not configured');
    return;
  }
  const suffix = crypto.randomUUID().replaceAll('-', '').slice(0, 12);
  const organizationId = `org_v2_p2_${suffix}`;
  const userId = `admin_v2_p2_${suffix}`;
  const timestamp = new Date().toISOString();
  const pool = await createPostgresPool(process.env);
  const repository = new PostgresPlatformRepository(pool);
  try {
    await applyPostgresMigrations(pool);
    await pool.query(
      'INSERT INTO organizations (id,name,status,created_at,updated_at) VALUES ($1,$2,$3,$4,$4)',
      [organizationId, 'V2 P2 合成机构', 'active', timestamp]
    );
    await pool.query(
      'INSERT INTO users (id,organization_id,username,password_hash,display_name,status,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$7)',
      [userId, organizationId, `admin_${suffix}`, 'synthetic-not-a-login-secret', 'V2 P2 合成管理员', 'active', timestamp]
    );

    const first = await repository.loadControlPlane(organizationId);
    const concurrent = structuredClone(first);
    const after = structuredClone(first);
    after.settings.professionalGovernance = {
      industryKnowledgePacks: [],
      annualTaskTemplates: [{
        id: `annual_${suffix}`,
        organizationId,
        taskType: 'annual_business_report',
        name: '工商年报资料准备',
        status: 'draft',
        version: 1,
        externalExecutionAllowed: false,
        accountingWriteAllowed: false
      }],
      institutionSops: [],
      riskCases: [],
      feedback: [{ id: `feedback_${suffix}`, outcome: 'adopted' }]
    };
    after.settingsOwnerOrganizationId = organizationId;
    after.settingsUpdatedBy = userId;
    await repository.persistControlPlane(first, after);

    const reloaded = await repository.loadControlPlane(organizationId);
    assert.equal(reloaded.settings.professionalGovernance.annualTaskTemplates[0].id, `annual_${suffix}`);
    assert.equal(reloaded.settings.professionalGovernance.annualTaskTemplates[0].externalExecutionAllowed, false);
    assert.equal(reloaded.settings.professionalGovernance.annualTaskTemplates[0].accountingWriteAllowed, false);

    await pool.query(
      `INSERT INTO formal_service_records
        (organization_id,collection_key,record_id,status,payload_json,created_at,updated_at)
       VALUES
        ($1,'knowledgeSources',$2,'published',$3,$4,$4),
        ($1,'knowledgeSourceVersions',$5,'published',$6,$4,$4)`,
      [
        organizationId,
        `knowledge_source_${suffix}`,
        JSON.stringify({ knowledgeSourceId: `knowledge_source_${suffix}`, status: 'published' }),
        timestamp,
        `knowledge_version_${suffix}`,
        JSON.stringify({ knowledgeVersionId: `knowledge_version_${suffix}`, status: 'published', expiresAt: null })
      ]
    );
    const aggregate = await repository.professionalQuality({ organizationId });
    assert.deepEqual(aggregate, [{
      organizationId,
      organizationName: 'V2 P2 合成机构',
      dataAvailable: true,
      totalKnowledgeSources: 1,
      publishedKnowledgeSources: 1,
      publishedKnowledgeVersions: 1,
      expiredKnowledgeVersions: 0,
      feedbackCount: 1,
      sourceCoverageBasisPoints: 10000
    }]);

    concurrent.settings.professionalGovernance = { annualTaskTemplates: [{ id: 'stale_write' }] };
    concurrent.settingsOwnerOrganizationId = organizationId;
    concurrent.settingsUpdatedBy = userId;
    await assert.rejects(
      () => repository.persistControlPlane(first, concurrent),
      (error) => error?.code === 'STORE_VERSION_CONFLICT'
    );
  } finally {
    await pool.query('DELETE FROM audit_logs WHERE organization_id=$1', [organizationId]).catch(() => {});
    await pool.query('DELETE FROM formal_service_records WHERE organization_id=$1', [organizationId]).catch(() => {});
    await pool.query('DELETE FROM application_settings WHERE organization_id=$1', [organizationId]).catch(() => {});
    await pool.query('DELETE FROM users WHERE organization_id=$1', [organizationId]).catch(() => {});
    await pool.query('DELETE FROM organizations WHERE id=$1', [organizationId]).catch(() => {});
    await pool.end();
  }
});
