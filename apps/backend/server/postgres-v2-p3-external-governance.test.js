import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createPostgresPool, getPostgresConfig, hasPostgresConnectionConfig } from './db/postgres.js';
import { applyPostgresMigrations } from './db/postgres-schema.js';
import { PostgresPlatformRepository } from './repositories/postgres-platform-repository.js';

test('V2 P3 external governance persists, isolates settings and rejects stale PostgreSQL writes', async (t) => {
  if (!hasPostgresConnectionConfig(getPostgresConfig())) {
    t.skip('postgres connection is not configured');
    return;
  }
  const suffix = crypto.randomUUID().replaceAll('-', '').slice(0, 12);
  const platformId = `platform_v2_p3_${suffix}`;
  const otherId = `other_v2_p3_${suffix}`;
  const userId = `admin_v2_p3_${suffix}`;
  const timestamp = new Date().toISOString();
  const pool = await createPostgresPool(process.env);
  const repository = new PostgresPlatformRepository(pool);
  try {
    await applyPostgresMigrations(pool);
    await pool.query(
      'INSERT INTO organizations (id,name,status,created_at,updated_at) VALUES ($1,$2,$3,$4,$4),($5,$6,$3,$4,$4)',
      [platformId, 'V2 P3 合成平台机构', 'active', timestamp, otherId, 'V2 P3 隔离机构']
    );
    await pool.query(
      'INSERT INTO users (id,organization_id,username,password_hash,display_name,status,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$7)',
      [userId, platformId, `admin_${suffix}`, 'synthetic-not-a-login-secret', 'V2 P3 合成管理员', 'active', timestamp]
    );

    const first = await repository.loadControlPlane(platformId);
    const stale = structuredClone(first);
    const after = structuredClone(first);
    after.settings.platformOps = {
      suppliers: [{ id: `supplier_${suffix}`, capabilityId: 'ocr', name: '合成候选服务方', stage: 'production_validation' }],
      admissions: [{ id: `admission_${suffix}`, capabilityId: 'ocr', status: 'paused', credentialsStored: false, externalCallsExecuted: false, accountingWriteAllowed: false }],
      pilots: [{ id: `pilot_${suffix}`, status: 'rolled_back', changesAccountingFacts: false }],
      policyPackages: [{ id: `policy_${suffix}`, region: '浙江', status: 'published', institutionSopOverwriteAllowed: false }],
      distributions: [{ id: `distribution_${suffix}`, status: 'partial_failure', externalCallsExecuted: false, institutionSopOverwriteAllowed: false }]
    };
    after.settingsOwnerOrganizationId = platformId;
    after.settingsUpdatedBy = userId;
    await repository.persistControlPlane(first, after);

    const reloaded = await repository.loadControlPlane(platformId);
    assert.equal(reloaded.settings.platformOps.admissions[0].credentialsStored, false);
    assert.equal(reloaded.settings.platformOps.admissions[0].accountingWriteAllowed, false);
    assert.equal(reloaded.settings.platformOps.distributions[0].institutionSopOverwriteAllowed, false);
    assert.equal(reloaded.settings.platformOps.distributions[0].externalCallsExecuted, false);

    const isolated = await repository.loadControlPlane(otherId);
    assert.equal(isolated.settings.platformOps, undefined);

    stale.settings.platformOps = { admissions: [{ id: 'stale_external_write' }] };
    stale.settingsOwnerOrganizationId = platformId;
    stale.settingsUpdatedBy = userId;
    await assert.rejects(
      () => repository.persistControlPlane(first, stale),
      (error) => error?.code === 'STORE_VERSION_CONFLICT'
    );
  } finally {
    for (const organizationId of [platformId, otherId]) {
      await pool.query('DELETE FROM audit_logs WHERE organization_id=$1', [organizationId]).catch(() => {});
      await pool.query('DELETE FROM application_settings WHERE organization_id=$1', [organizationId]).catch(() => {});
      await pool.query('DELETE FROM users WHERE organization_id=$1', [organizationId]).catch(() => {});
      await pool.query('DELETE FROM organizations WHERE id=$1', [organizationId]).catch(() => {});
    }
    await pool.end();
  }
});
