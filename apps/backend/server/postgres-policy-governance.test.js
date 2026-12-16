import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createPostgresPool, getPostgresConfig, hasPostgresConnectionConfig } from './db/postgres.js';
import { applyPostgresMigrations } from './db/postgres-schema.js';
import { PostgresConfigurationService } from './configuration/postgres-service.js';
import { PostgresPlatformRepository } from './repositories/postgres-platform-repository.js';

test('policy governance persists failed-safe collection, audit and tenant isolation in PostgreSQL', async (t) => {
  if (!hasPostgresConnectionConfig(getPostgresConfig())) {
    t.skip('postgres connection is not configured');
    return;
  }
  const previous = process.env.SEARCH_EXECUTION_ENABLED;
  process.env.SEARCH_EXECUTION_ENABLED = 'false';
  const suffix = crypto.randomUUID().replaceAll('-', '').slice(0, 12);
  const organizationId = `org_policy_${suffix}`;
  const otherOrganizationId = `org_policy_other_${suffix}`;
  const userId = `admin_policy_${suffix}`;
  const timestamp = new Date().toISOString();
  const pool = await createPostgresPool(process.env);
  const repository = new PostgresPlatformRepository(pool);
  try {
    await applyPostgresMigrations(pool);
    await pool.query(
      `INSERT INTO organizations (id,name,status,created_at,updated_at)
       VALUES ($1,$2,'active',$3,$3),($4,$5,'active',$3,$3)`,
      [organizationId, '政策治理合成机构', timestamp, otherOrganizationId, '政策治理隔离机构']
    );
    await pool.query(
      `INSERT INTO users (id,organization_id,username,password_hash,display_name,status,created_at,updated_at)
       VALUES ($1,$2,$3,$4,$5,'active',$6,$6)`,
      [userId, organizationId, `policy_${suffix}`, 'synthetic-not-a-login-secret', '政策治理合成管理员', timestamp]
    );
    const service = new PostgresConfigurationService(repository, {
      async authenticate() {
        return {
          actor: { id: userId, organizationId, roles: ['organization_admin'], mustChangePassword: false },
          session: { id: `session_${suffix}`, authenticationLevel: 'full' }
        };
      }
    });
    const listed = await service.execute('token', 'listPolicyUpdates', {});
    assert.equal(listed.tasks.length, 3);
    const collected = await service.execute('token', 'runPolicyUpdate', {
      taskId: listed.tasks[0].id,
      version: listed.tasks[0].version
    });
    assert.equal(collected.ok, false);
    assert.equal(collected.task.status, 'collection_failed');

    const reloaded = await repository.loadControlPlane(organizationId);
    assert.equal(reloaded.settings.policyGovernance.tasks.length, 3);
    assert.equal(reloaded.settings.policyGovernance.tasks[0].organizationId, organizationId);
    const unchangedState = structuredClone(reloaded);
    unchangedState.settings.policyGovernance.tasks[0].status = 'no_new_evidence';
    unchangedState.settings.policyGovernance.tasks[0].comparedWithTaskId = 'synthetic_prior_task';
    unchangedState.settings.policyGovernance.tasks[0].sourceDocuments = [{
      sourceUrl: 'https://www.chinatax.gov.cn/synthetic.html',
      finalUrl: 'https://www.chinatax.gov.cn/synthetic.html',
      status: 'fetched',
      errorCode: '',
      contentType: 'text/html',
      contentHash: 'a'.repeat(64),
      excerpt: '隔离合成政府原文摘录',
      extractedFacts: { dates: ['2026年9月1日'], amounts: [], deadlines: ['15日'], scopeTerms: ['浙江省'] },
      fetchedAt: timestamp
    }];
    unchangedState.settings.policyGovernance.tasks[0].sourceDifference = {
      classification: 'unchanged', changedSignals: [], comparedDocumentCount: 1
    };
    unchangedState.settingsUpdatedBy = userId;
    await repository.persistControlPlane(reloaded, unchangedState);
    const unchangedReload = await repository.loadControlPlane(organizationId);
    assert.equal(unchangedReload.settings.policyGovernance.tasks[0].status, 'no_new_evidence');
    assert.equal(unchangedReload.settings.policyGovernance.tasks[0].comparedWithTaskId, 'synthetic_prior_task');
    assert.equal(unchangedReload.settings.policyGovernance.tasks[0].sourceDocuments[0].contentHash, 'a'.repeat(64));
    assert.equal(unchangedReload.settings.policyGovernance.tasks[0].sourceDifference.classification, 'unchanged');
    const isolated = await repository.loadControlPlane(otherOrganizationId);
    assert.equal(isolated.settings.policyGovernance, undefined);
    const audits = await pool.query(
      `SELECT action,result FROM audit_logs
        WHERE organization_id=$1 AND action='policy_update:collected'`,
      [organizationId]
    );
    assert.deepEqual(audits.rows, [{ action: 'policy_update:collected', result: 'failed' }]);
  } finally {
    await pool.query('DELETE FROM audit_logs WHERE organization_id = ANY($1::text[])', [[organizationId, otherOrganizationId]]).catch(() => {});
    await pool.query('DELETE FROM application_settings WHERE organization_id = ANY($1::text[])', [[organizationId, otherOrganizationId]]).catch(() => {});
    await pool.query('DELETE FROM users WHERE organization_id=$1', [organizationId]).catch(() => {});
    await pool.query('DELETE FROM organizations WHERE id = ANY($1::text[])', [[organizationId, otherOrganizationId]]).catch(() => {});
    await pool.end();
    if (previous === undefined) delete process.env.SEARCH_EXECUTION_ENABLED;
    else process.env.SEARCH_EXECUTION_ENABLED = previous;
  }
});
