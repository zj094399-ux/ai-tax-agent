import assert from 'node:assert/strict';
import test from 'node:test';
import {
  controlledTestDataTargetOrganizationNames,
  runControlledTestDataFinalization
} from '../scripts/controlled-test-data-finalization.mjs';
import {
  createPostgresPool,
  getPostgresConfig,
  hasPostgresConnectionConfig
} from './db/postgres.js';
import { applyPostgresMigrations } from './db/postgres-schema.js';
import { hashPassword } from './security/credentials.js';

test('controlled test data preview requires the exact pending-deletion allowlist', async () => {
  const fixture = createFixture();
  const result = await runControlledTestDataFinalization({
    pool: fixture.pool,
    mode: 'preview',
    now: new Date('2026-07-28T00:00:00.000Z'),
    repositoryFactory: fixture.repositoryFactory
  });
  assert.equal(result.ok, true);
  assert.equal(result.expectedOrganizations, 11);
  assert.equal(result.matchedOrganizations, 11);
  assert.equal(result.formalHistory.willBePreserved, true);
  assert.equal(fixture.cleanedIds.length, 0);
});

test('controlled test data finalization refuses an unexpected inventory size', async () => {
  const fixture = createFixture({ targets: defaultTargets().slice(0, 10) });
  await assert.rejects(
    () => runControlledTestDataFinalization({
      pool: fixture.pool,
      mode: 'preview',
      repositoryFactory: fixture.repositoryFactory
    }),
    /CONTROLLED_TEST_DATA_ORGANIZATION_COUNT_MISMATCH/
  );
});

test('controlled test data finalization refuses a non-pending target', async () => {
  const fixture = createFixture({
    targets: defaultTargets().map((item, index) => (
      index === 0 ? { ...item, lifecycle_state: 'frozen' } : item
    ))
  });
  await assert.rejects(
    () => runControlledTestDataFinalization({
      pool: fixture.pool,
      mode: 'preview',
      repositoryFactory: fixture.repositoryFactory
    }),
    /CONTROLLED_TEST_DATA_LIFECYCLE_STATE_MISMATCH/
  );
});

test('controlled test data finalization protects a system administrator tenant', async () => {
  const fixture = createFixture({
    targets: defaultTargets().map((item, index) => (
      index === 0 ? { ...item, has_system_admin: true } : item
    ))
  });
  await assert.rejects(
    () => runControlledTestDataFinalization({
      pool: fixture.pool,
      mode: 'preview',
      repositoryFactory: fixture.repositoryFactory
    }),
    /CONTROLLED_TEST_DATA_SYSTEM_ADMIN_TARGET_BLOCKED/
  );
});

test('controlled test data finalization requires explicit execution and approval', async () => {
  const fixture = createFixture();
  await assert.rejects(
    () => runControlledTestDataFinalization({
      pool: fixture.pool,
      mode: 'finalize-now',
      repositoryFactory: fixture.repositoryFactory
    }),
    /CONTROLLED_TEST_DATA_EXECUTE_REQUIRED/
  );
  await assert.rejects(
    () => runControlledTestDataFinalization({
      pool: fixture.pool,
      mode: 'finalize-now',
      execute: true,
      repositoryFactory: fixture.repositoryFactory
    }),
    /CONTROLLED_TEST_DATA_APPROVAL_REQUIRED/
  );
});

test('controlled test data finalization clears identities and preserves formal history', async () => {
  const fixture = createFixture();
  const result = await runControlledTestDataFinalization({
    pool: fixture.pool,
    mode: 'finalize-now',
    execute: true,
    approvalRecord: 'user-approved-2026-07-28',
    now: new Date('2026-07-28T00:00:00.000Z'),
    repositoryFactory: fixture.repositoryFactory
  });
  assert.equal(result.ok, true);
  assert.equal(result.completedJobs, 11);
  assert.equal(result.verification.organizations, 11);
  assert.equal(result.verification.formalHistoryPreserved, true);
  assert.deepEqual(fixture.cleanedIds.sort(), defaultTargets().map((item) => item.id).sort());
  assert.equal(
    fixture.statements.filter((item) => item.sql.includes('INSERT INTO audit_logs')).length,
    2
  );
});

test('controlled test data finalization closes the exact lifecycle on real PostgreSQL', async (t) => {
  if (!hasPostgresConnectionConfig(getPostgresConfig())) {
    t.skip('postgres connection is not configured');
    return;
  }
  const pool = await createPostgresPool(process.env);
  try {
    await pool.query('DROP SCHEMA IF EXISTS public CASCADE');
    await pool.query('CREATE SCHEMA public');
    await applyPostgresMigrations(pool);
    await seedPostgresFixture(pool);

    const result = await runControlledTestDataFinalization({
      pool,
      mode: 'finalize-now',
      execute: true,
      approvalRecord: 'real-postgres-controlled-test-data',
      now: new Date('2026-07-28T00:00:00.000Z')
    });
    assert.equal(result.completedJobs, 11);
    assert.equal(result.verification.identitiesCleared, true);
    assert.equal(result.verification.formalHistoryPreserved, true);

    const state = await systemQuery(pool, `
      SELECT
        (SELECT COUNT(*) FROM organizations
          WHERE name=ANY($1::text[]))::integer AS visible_test_names,
        (SELECT COUNT(*) FROM organization_lifecycle_requests
          WHERE lifecycle_state='deleted')::integer AS deleted_lifecycles,
        (SELECT COUNT(*) FROM sessions
          WHERE status='active')::integer AS active_sessions,
        (SELECT COUNT(*) FROM user_memories)::integer AS user_memories,
        (SELECT COUNT(*) FROM formal_service_records)::integer AS formal_records,
        (SELECT COUNT(*) FROM approval_instances)::integer AS approvals,
        (SELECT COUNT(*) FROM audit_logs
          WHERE resource_type='fixture_history')::integer AS fixture_audits
    `, [controlledTestDataTargetOrganizationNames]);
    assert.deepEqual(state.rows[0], {
      visible_test_names: 0,
      deleted_lifecycles: 11,
      active_sessions: 0,
      user_memories: 0,
      formal_records: 11,
      approvals: 11,
      fixture_audits: 11
    });
  } finally {
    await pool.end();
  }
});

function createFixture(overrides = {}) {
  const state = {
    targets: structuredClone(overrides.targets || defaultTargets()),
    platformActors: overrides.platformActors || [{
      id: 'user_platform_admin',
      organization_id: 'tenant_platform'
    }]
  };
  const statements = [];
  const cleanedIds = [];
  const client = {
    async query(sql, values = []) {
      const normalized = String(sql).trim();
      statements.push({ sql: normalized, values });
      if (normalized.includes('controlled-test-data:inventory')) {
        return { rows: structuredClone(state.targets) };
      }
      if (normalized.includes('controlled-test-data:platform-actor')) {
        return { rows: structuredClone(state.platformActors) };
      }
      if (normalized.includes('controlled-test-data:verification')) {
        return {
          rows: state.targets.map((item) => ({
            ...item,
            name: `已删除机构-${item.id.slice(-10)}`,
            deleted_at: '2026-07-28T00:00:00.000Z',
            lifecycle_state: 'deleted',
            completed_at: '2026-07-28T00:00:00.000Z',
            remaining_member_identities: 0,
            active_sessions: 0,
            user_memories: 0,
            remaining_enterprise_identities: 0,
            completed_cleanup_jobs: 1
          }))
        };
      }
      return { rows: [], rowCount: 1 };
    },
    release() {}
  };
  return {
    statements,
    cleanedIds,
    pool: { async connect() { return client; } },
    repositoryFactory: () => ({
      async cleanupOrganization({ request }) {
        cleanedIds.push(request.organization_id);
        return { status: 'completed' };
      }
    })
  };
}

function defaultTargets() {
  return controlledTestDataTargetOrganizationNames.map((name, index) => ({
    id: `test_org_${String(index + 1).padStart(2, '0')}`,
    name,
    status: 'disabled',
    deleted_at: null,
    request_id: `org_lifecycle_${String(index + 1).padStart(2, '0')}`,
    lifecycle_state: 'pending_deletion',
    delete_after: '2026-08-03T00:00:00.000Z',
    completed_at: null,
    has_system_admin: false,
    formal_count: index === 0 ? 2 : 0,
    approval_count: index === 1 ? 1 : 0,
    audit_count: 1
  }));
}

async function seedPostgresFixture(pool) {
  const timestamp = '2026-07-27T00:00:00.000Z';
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.system_scope','migration',true)");
    await client.query(`
      INSERT INTO organizations (id,name,status,created_at,updated_at)
      VALUES ('tenant_platform','帐灵平台','active',$1,$1)
    `, [timestamp]);
    await insertPostgresUser(client, {
      id: 'user_platform_admin',
      organizationId: 'tenant_platform',
      username: 'platform_admin',
      displayName: '平台管理员',
      roles: ['system_admin']
    }, timestamp);

    for (const [index, name] of controlledTestDataTargetOrganizationNames.entries()) {
      const suffix = String(index + 1).padStart(2, '0');
      const organizationId = `test_org_${suffix}`;
      const userId = `test_user_${suffix}`;
      const enterpriseId = `test_enterprise_${suffix}`;
      await client.query(`
        INSERT INTO organizations (id,name,status,created_at,updated_at)
        VALUES ($1,$2,'disabled',$3,$3)
      `, [organizationId, name, timestamp]);
      await client.query(`
        INSERT INTO enterprises (
          id,organization_id,name,taxpayer_identifier,status,created_at,updated_at
        ) VALUES ($1,$2,$3,$4,'disabled',$5,$5)
      `, [
        enterpriseId,
        organizationId,
        `测试企业${suffix}`,
        `test-taxpayer-${suffix}`,
        timestamp
      ]);
      await client.query(`
        INSERT INTO enterprise_profiles (enterprise_id,organization_id,metadata)
        VALUES ($1,$2,'{}')
      `, [enterpriseId, organizationId]);
      await insertPostgresUser(client, {
        id: userId,
        organizationId,
        username: `test_user_${suffix}`,
        displayName: `测试成员${suffix}`,
        roles: ['organization_admin'],
        enterpriseId
      }, timestamp);
      await client.query(`
        INSERT INTO sessions (
          id,organization_id,user_id,token_hash,status,expires_at,created_at
        ) VALUES ($1,$2,$3,$4,'active','2027-01-01T00:00:00.000Z',$5)
      `, [`test_session_${suffix}`, organizationId, userId, `token_${suffix}`, timestamp]);
      await client.query(`
        INSERT INTO user_memories (organization_id,user_id,profile,updated_at)
        VALUES ($1,$2,'{"test":true}',$3)
      `, [organizationId, userId, timestamp]);
      await client.query(`
        INSERT INTO organization_lifecycle_requests (
          id,organization_id,lifecycle_state,previous_state,reason,requested_by,
          requested_at,delete_after,version,created_at,updated_at
        ) VALUES (
          $1,$2,'pending_deletion','frozen','manual_test_cleanup',
          'user_platform_admin',$3,'2026-08-04T00:00:00.000Z',1,$3,$3
        )
      `, [`org_lifecycle_${suffix}`, organizationId, timestamp]);
      await client.query(`
        INSERT INTO formal_service_records (
          organization_id,collection_key,record_id,enterprise_id,account_book_id,
          status,payload_json,created_at,updated_at
        ) VALUES ($1,'test_history',$2,$3,NULL,'archived','{}',$4,$4)
      `, [organizationId, `formal_${suffix}`, enterpriseId, timestamp]);
      await client.query(`
        INSERT INTO approval_instances (
          id,organization_id,enterprise_id,business_type,business_id,current_state,
          submitted_by,review_comment,idempotency_key,version,created_at,updated_at
        ) VALUES (
          $1,$2,$3,'test_history',$4,'draft',$5,'',$6,1,$7,$7
        )
      `, [
        `approval_${suffix}`,
        organizationId,
        enterpriseId,
        `business_${suffix}`,
        userId,
        `approval-key-${suffix}`,
        timestamp
      ]);
      await client.query(`
        INSERT INTO audit_logs (
          id,organization_id,enterprise_id,actor_user_id,session_id,action,
          resource_type,resource_id,result,ip_address,user_agent,details,created_at
        ) VALUES (
          $1,$2,$3,$4,NULL,'fixture:created','fixture_history',$5,
          'success','','','{}',$6
        )
      `, [
        `audit_${suffix}`,
        organizationId,
        enterpriseId,
        userId,
        `fixture_${suffix}`,
        timestamp
      ]);
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function insertPostgresUser(client, user, timestamp) {
  await client.query(`
    INSERT INTO users (
      id,organization_id,username,password_hash,display_name,status,created_at,updated_at
    ) VALUES ($1,$2,$3,$4,$5,'active',$6,$6)
  `, [
    user.id,
    user.organizationId,
    user.username,
    hashPassword('ControlledTestData2026'),
    user.displayName,
    timestamp
  ]);
  await client.query(`
    INSERT INTO user_profiles (
      user_id,organization_id,legacy_role,role_label,company,enterprise_id,
      password_changed_at,metadata
    ) VALUES ($1,$2,'admin','管理员','测试机构',$3,$4,'{}')
  `, [user.id, user.organizationId, user.enterpriseId || null, timestamp]);
  for (const role of user.roles) {
    await client.query(`
      INSERT INTO rbac_user_roles (
        organization_id,user_id,role_id,created_at,created_by
      )
      SELECT $1,$2,id,$3,$2 FROM rbac_roles WHERE name=$4
    `, [user.organizationId, user.id, timestamp, role]);
  }
}

async function systemQuery(pool, sql, values = []) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN READ ONLY');
    await client.query("SELECT set_config('app.system_scope','platform',true)");
    const result = await client.query(sql, values);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
