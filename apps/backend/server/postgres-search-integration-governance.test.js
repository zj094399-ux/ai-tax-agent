import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createPostgresPool, getPostgresConfig, hasPostgresConnectionConfig } from './db/postgres.js';
import { applyPostgresMigrations } from './db/postgres-schema.js';
import { PostgresConfigurationService } from './configuration/postgres-service.js';
import { PostgresPlatformRepository } from './repositories/postgres-platform-repository.js';

test('search governance persists safe test state and audit in PostgreSQL with tenant isolation', async (t) => {
  if (!hasPostgresConnectionConfig(getPostgresConfig())) {
    t.skip('postgres connection is not configured');
    return;
  }

  const previousExecution = process.env.SEARCH_EXECUTION_ENABLED;
  process.env.SEARCH_EXECUTION_ENABLED = 'false';
  const suffix = crypto.randomUUID().replaceAll('-', '').slice(0, 12);
  const organizationId = `org_search_${suffix}`;
  const otherOrganizationId = `org_search_other_${suffix}`;
  const userId = `admin_search_${suffix}`;
  const timestamp = new Date().toISOString();
  const pool = await createPostgresPool(process.env);
  const repository = new PostgresPlatformRepository(pool);

  try {
    await applyPostgresMigrations(pool);
    await pool.query(
      `INSERT INTO organizations (id,name,status,created_at,updated_at)
       VALUES ($1,$2,'active',$3,$3),($4,$5,'active',$3,$3)`,
      [
        organizationId,
        '联网检索合成机构',
        timestamp,
        otherOrganizationId,
        '联网检索隔离机构'
      ]
    );
    await pool.query(
      `INSERT INTO users
        (id,organization_id,username,password_hash,display_name,status,created_at,updated_at)
       VALUES ($1,$2,$3,$4,$5,'active',$6,$6)`,
      [
        userId,
        organizationId,
        `admin_search_${suffix}`,
        'synthetic-not-a-login-secret',
        '联网检索合成管理员',
        timestamp
      ]
    );

    const actor = {
      id: userId,
      organizationId,
      roles: ['organization_admin'],
      permissions: [],
      mustChangePassword: false
    };
    const service = new PostgresConfigurationService(repository, {
      async authenticate() {
        return {
          actor,
          session: { id: `session_${suffix}`, authenticationLevel: 'full' }
        };
      }
    });

    const status = await service.execute('token', 'getSearchIntegrationStatus');
    assert.equal(status.state, 'disabled');

    const tested = await service.execute('token', 'testSearchIntegration', {
      query: '小微企业增值税公开政策'
    });
    assert.equal(tested.ok, false);
    assert.equal(tested.error, 'SEARCH_EXECUTION_DISABLED');
    assert.equal(JSON.stringify(tested).includes('synthetic-not-a-login-secret'), false);

    const reloaded = await repository.loadControlPlane(organizationId);
    assert.equal(reloaded.settings.integrations.searchApi.lastTest.ok, false);
    assert.equal(
      reloaded.settings.integrations.searchApi.lastTest.error,
      '真实外部调用当前处于安全停用状态。'
    );

    const isolated = await repository.loadControlPlane(otherOrganizationId);
    assert.equal(isolated.settings.integrations?.searchApi?.lastTest, undefined);

    const audits = await pool.query(
      `SELECT action,organization_id
         FROM audit_logs
        WHERE organization_id=$1 AND action='integration:search_test'`,
      [organizationId]
    );
    assert.equal(audits.rows.length, 1);
  } finally {
    await pool.query(
      'DELETE FROM audit_logs WHERE organization_id = ANY($1::text[])',
      [[organizationId, otherOrganizationId]]
    ).catch(() => {});
    await pool.query(
      'DELETE FROM application_settings WHERE organization_id = ANY($1::text[])',
      [[organizationId, otherOrganizationId]]
    ).catch(() => {});
    await pool.query('DELETE FROM users WHERE organization_id=$1', [organizationId]).catch(() => {});
    await pool.query(
      'DELETE FROM organizations WHERE id = ANY($1::text[])',
      [[organizationId, otherOrganizationId]]
    ).catch(() => {});
    await pool.end();
    restoreEnv('SEARCH_EXECUTION_ENABLED', previousExecution);
  }
});

function restoreEnv(name, value) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
