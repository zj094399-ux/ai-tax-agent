import crypto from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createPostgresPool,
  getPostgresConfig,
  hasPostgresConnectionConfig
} from '../db/postgres.js';
import { applyPostgresMigrations } from '../db/postgres-schema.js';
import { PostgresIdentityRepository } from '../repositories/postgres-identity-repository.js';

test('customer batch import is atomic, idempotent and tenant scoped in real PostgreSQL', async (t) => {
  if (!hasPostgresConnectionConfig(getPostgresConfig())) {
    t.skip('postgres connection is not configured');
    return;
  }
  const suffix = crypto.randomUUID().replaceAll('-', '').slice(0, 12);
  const ids = {
    organizationId: `org_import_${suffix}`,
    otherOrganizationId: `org_import_other_${suffix}`,
    adminId: `admin_import_${suffix}`,
    operatorId: `operator_import_${suffix}`
  };
  const timestamp = new Date().toISOString();
  const pool = await createPostgresPool(process.env);
  try {
    await applyPostgresMigrations(pool);
    for (const [organizationId, name] of [
      [ids.organizationId, '批量导入合成机构'],
      [ids.otherOrganizationId, '批量导入隔离机构']
    ]) {
      await pool.query(
        'INSERT INTO organizations (id,name,status,created_at,updated_at) VALUES ($1,$2,$3,$4,$4)',
        [organizationId, name, 'active', timestamp]
      );
    }
    for (const [id, username, displayName] of [
      [ids.adminId, `admin_${suffix}`, '批量导入管理员'],
      [ids.operatorId, `operator_${suffix}`, '批量导入负责人']
    ]) {
      await pool.query(`
        INSERT INTO users (
          id, organization_id, username, password_hash, display_name, status, created_at, updated_at
        ) VALUES ($1,$2,$3,$4,$5,'active',$6,$6)
      `, [id, ids.organizationId, username, 'synthetic-hash', displayName, timestamp]);
      await pool.query(`
        INSERT INTO user_profiles (
          user_id, organization_id, legacy_role, role_label, company, metadata
        ) VALUES ($1,$2,'service',$3,'批量导入合成机构','{}')
      `, [id, ids.organizationId, displayName]);
    }
    for (const [userId, roleName] of [
      [ids.adminId, 'organization_admin'],
      [ids.operatorId, 'finance_operator']
    ]) {
      await pool.query(`
        INSERT INTO rbac_user_roles (
          organization_id, user_id, role_id, created_at, created_by
        )
        SELECT $1,$2,id,$3,$4 FROM rbac_roles WHERE name=$5
      `, [ids.organizationId, userId, timestamp, ids.adminId, roleName]);
    }

    const repository = new PostgresIdentityRepository(pool);
    const customers = [1, 2].map((number) => ({
      id: `customer_import_${number}_${suffix}`,
      enterpriseId: `enterprise_import_${number}_${suffix}`,
      username: `customer_import_${number}_${suffix}`,
      name: `联系人${number}`,
      company: `批量导入企业${number}-${suffix}`,
      initialPassword: `Synthetic-${number}-Password`,
      passwordHash: `synthetic-hash-${number}`
    }));
    const context = await repository.getCustomerImportContext({
      organizationId: ids.organizationId,
      responsibleUserId: ids.operatorId,
      usernames: customers.map((item) => item.username),
      companyNames: customers.map((item) => item.company)
    });
    assert.equal(context.responsibleUserValid, true);
    assert.deepEqual(context.existingUsernames, []);

    const input = {
      actor: {
        id: ids.adminId,
        organizationId: ids.organizationId,
        roles: ['organization_admin']
      },
      sessionId: null,
      organizationId: ids.organizationId,
      responsibleUserId: ids.operatorId,
      customers,
      connectorId: 'manual_file',
      source: '合成客户导入.csv',
      idempotencyKey: `import-${suffix}`,
      preflightHash: 'a'.repeat(64),
      traceId: `trace-${suffix}`
    };
    const committed = await repository.commitCustomerBatchImport(input);
    assert.equal(committed.replayed, false);
    assert.equal(committed.accounts.length, 2);
    assert.equal((await repository.findCustomerImportJobByIdempotency({
      organizationId: ids.organizationId,
      idempotencyKey: input.idempotencyKey
    })).id, committed.job.id);

    const replayed = await repository.commitCustomerBatchImport(input);
    assert.equal(replayed.replayed, true);
    assert.equal(replayed.accounts.length, 0);
    assert.equal((await repository.listCustomerImportJobs({
      organizationId: ids.organizationId
    })).length, 1);
    assert.equal((await repository.listCustomerImportJobs({
      organizationId: ids.otherOrganizationId
    })).length, 0);

    const facts = await pool.query(`
      SELECT
        (SELECT COUNT(*)::integer FROM enterprises WHERE organization_id=$1) AS enterprises,
        (SELECT COUNT(*)::integer FROM users WHERE organization_id=$1 AND username LIKE $2) AS users,
        (SELECT COUNT(*)::integer FROM platform_import_jobs WHERE organization_id=$1) AS jobs,
        (SELECT COUNT(*)::integer FROM audit_logs
          WHERE organization_id=$1 AND action='customer_import:completed') AS audits,
        (SELECT BOOL_OR(payload_summary LIKE '%Synthetic-%')
          FROM platform_import_jobs WHERE organization_id=$1) AS leaked_password
    `, [ids.organizationId, `customer_import_%_${suffix}`]);
    assert.deepEqual(facts.rows[0], {
      enterprises: 2,
      users: 2,
      jobs: 1,
      audits: 1,
      leaked_password: false
    });
  } finally {
    await pool.end();
  }
});
