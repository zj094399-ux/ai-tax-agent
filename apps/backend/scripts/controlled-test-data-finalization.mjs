import crypto from 'node:crypto';
import pg from 'pg';
import { PostgresLifecycleRepository } from '../server/repositories/postgres-lifecycle-repository.js';
import { hashPassword } from '../server/security/credentials.js';

const CLEANUP_ID = 'manual-test-data-finalization-2026-07-28';
const TARGET_ORGANIZATION_NAMES = Object.freeze([
  '慧信代理记账有限公司',
  '景程财税服务有限公司',
  '测试',
  'T37 Post 验收代账机构 20260703072852',
  'T37 Post 隔离检查机构 20260703072852',
  'T37 Post 验收代账机构 20260703073758',
  'T37 Post 隔离检查机构 20260703073758',
  'T37 Post 验收代账机构 20260703074029',
  'T37 Post 隔离检查机构 20260703074029',
  'T37 Post 验收代账机构 20260703074141',
  'T37 Post 隔离检查机构 20260703074141'
]);
const MODES = new Set(['preview', 'finalize-now']);

export async function runControlledTestDataFinalization({
  pool,
  mode = 'preview',
  execute = false,
  approvalRecord = '',
  now = new Date(),
  repositoryFactory = (databasePool) => new PostgresLifecycleRepository(databasePool)
}) {
  if (!pool) throw codedError('POSTGRES_POOL_REQUIRED');
  if (!MODES.has(mode)) throw codedError('CONTROLLED_TEST_DATA_MODE_INVALID');
  if (mode === 'finalize-now' && !execute) {
    throw codedError('CONTROLLED_TEST_DATA_EXECUTE_REQUIRED');
  }
  if (execute && !String(approvalRecord).trim()) {
    throw codedError('CONTROLLED_TEST_DATA_APPROVAL_REQUIRED');
  }

  const timestamp = new Date(now).toISOString();
  const inventory = await loadInventory(pool, TARGET_ORGANIZATION_NAMES);
  assertExactInventory(inventory);
  if (mode === 'preview') {
    return summarize(inventory, { mode, timestamp });
  }

  await appendAudit(pool, inventory, 'requested', timestamp, approvalRecord);
  const repository = repositoryFactory(pool);
  const passwordHash = hashPassword(crypto.randomBytes(36).toString('base64url'));
  const jobs = [];
  for (const target of inventory.targets) {
    const job = await repository.cleanupOrganization({
      request: {
        id: target.request_id,
        organization_id: target.id
      },
      timestamp,
      passwordHash
    });
    if (job?.status !== 'completed') {
      throw codedError('CONTROLLED_TEST_DATA_CLEANUP_INCOMPLETE');
    }
    jobs.push(job);
  }

  const verification = await verifyFinalization(
    pool,
    inventory.targets.map((item) => item.id),
    inventory.formalTotals
  );
  await appendAudit(pool, inventory, 'completed', timestamp, approvalRecord);
  return {
    ...summarize(inventory, { mode, timestamp }),
    completedJobs: jobs.length,
    verification
  };
}

async function loadInventory(pool, targetNames) {
  return withSystemRead(pool, async (client) => {
    const targets = (await client.query(`
      /* controlled-test-data:inventory */
      SELECT
        organization.id,
        organization.name,
        organization.status,
        organization.deleted_at,
        lifecycle.id AS request_id,
        lifecycle.lifecycle_state,
        lifecycle.delete_after,
        lifecycle.completed_at,
        EXISTS (
          SELECT 1
          FROM users member
          JOIN rbac_user_roles assignment
            ON assignment.organization_id=member.organization_id
              AND assignment.user_id=member.id
          JOIN rbac_roles role ON role.id=assignment.role_id
          WHERE member.organization_id=organization.id
            AND role.name='system_admin'
        ) AS has_system_admin,
        (SELECT COUNT(*)::integer FROM formal_service_records formal_record
          WHERE formal_record.organization_id=organization.id) AS formal_count,
        (SELECT COUNT(*)::integer FROM approval_instances approval
          WHERE approval.organization_id=organization.id) AS approval_count,
        (SELECT COUNT(*)::integer FROM audit_logs audit
          WHERE audit.organization_id=organization.id) AS audit_count
      FROM organizations organization
      JOIN organization_lifecycle_requests lifecycle
        ON lifecycle.organization_id=organization.id
      WHERE organization.name=ANY($1::text[])
      ORDER BY organization.name,organization.id
    `, [targetNames])).rows;
    const platformActors = (await client.query(`
      /* controlled-test-data:platform-actor */
      SELECT member.id,member.organization_id
      FROM users member
      JOIN rbac_user_roles assignment
        ON assignment.organization_id=member.organization_id
          AND assignment.user_id=member.id
      JOIN rbac_roles role ON role.id=assignment.role_id
      JOIN organizations organization ON organization.id=member.organization_id
      WHERE role.name='system_admin'
        AND member.status='active'
        AND member.deleted_at IS NULL
        AND organization.status='active'
        AND organization.deleted_at IS NULL
      ORDER BY member.id
    `)).rows;
    return {
      targets,
      platformActors,
      formalTotals: formalTotals(targets)
    };
  });
}

function assertExactInventory(inventory) {
  if (inventory.platformActors.length !== 1) {
    throw codedError('CONTROLLED_TEST_DATA_SYSTEM_ADMIN_COUNT_MISMATCH');
  }
  if (inventory.targets.length !== TARGET_ORGANIZATION_NAMES.length) {
    throw codedError('CONTROLLED_TEST_DATA_ORGANIZATION_COUNT_MISMATCH');
  }
  const actualNames = inventory.targets.map((item) => item.name).sort();
  const expectedNames = [...TARGET_ORGANIZATION_NAMES].sort();
  if (actualNames.some((name, index) => name !== expectedNames[index])) {
    throw codedError('CONTROLLED_TEST_DATA_ORGANIZATION_NAME_MISMATCH');
  }
  for (const target of inventory.targets) {
    if (target.lifecycle_state !== 'pending_deletion') {
      throw codedError('CONTROLLED_TEST_DATA_LIFECYCLE_STATE_MISMATCH');
    }
    if (!target.request_id || !target.delete_after || target.completed_at) {
      throw codedError('CONTROLLED_TEST_DATA_LIFECYCLE_REQUEST_INVALID');
    }
    if (target.has_system_admin) {
      throw codedError('CONTROLLED_TEST_DATA_SYSTEM_ADMIN_TARGET_BLOCKED');
    }
  }
}

async function verifyFinalization(pool, organizationIds, expectedFormalTotals) {
  const result = await withSystemRead(pool, async (client) => (
    await client.query(`
      /* controlled-test-data:verification */
      SELECT
        organization.id,
        organization.name,
        organization.deleted_at,
        lifecycle.lifecycle_state,
        lifecycle.completed_at,
        (SELECT COUNT(*)::integer FROM users member
          WHERE member.organization_id=organization.id
            AND (
              member.username NOT LIKE 'deleted_%'
              OR member.display_name <> '已删除成员'
              OR member.status <> 'disabled'
              OR member.deleted_at IS NULL
            )
            AND NOT EXISTS (
              SELECT 1
              FROM rbac_user_roles assignment
              JOIN rbac_roles role ON role.id=assignment.role_id
              WHERE assignment.organization_id=member.organization_id
                AND assignment.user_id=member.id
                AND role.name='system_admin'
            )) AS remaining_member_identities,
        (SELECT COUNT(*)::integer FROM sessions session
          WHERE session.organization_id=organization.id
            AND session.status='active') AS active_sessions,
        (SELECT COUNT(*)::integer FROM user_memories memory
          WHERE memory.organization_id=organization.id) AS user_memories,
        (SELECT COUNT(*)::integer FROM enterprises enterprise
          WHERE enterprise.organization_id=organization.id
            AND (
              enterprise.name NOT LIKE '已归档企业-%'
              OR enterprise.taxpayer_identifier NOT LIKE 'deleted-%'
              OR enterprise.status <> 'disabled'
              OR enterprise.deleted_at IS NULL
            )) AS remaining_enterprise_identities,
        (SELECT COUNT(*)::integer FROM data_cleanup_jobs cleanup_job
          WHERE cleanup_job.organization_id=organization.id
            AND cleanup_job.target_type='organization'
            AND cleanup_job.status='completed') AS completed_cleanup_jobs,
        (SELECT COUNT(*)::integer FROM formal_service_records formal_record
          WHERE formal_record.organization_id=organization.id) AS formal_count,
        (SELECT COUNT(*)::integer FROM approval_instances approval
          WHERE approval.organization_id=organization.id) AS approval_count,
        (SELECT COUNT(*)::integer FROM audit_logs audit
          WHERE audit.organization_id=organization.id) AS audit_count
      FROM organizations organization
      JOIN organization_lifecycle_requests lifecycle
        ON lifecycle.organization_id=organization.id
      WHERE organization.id=ANY($1::text[])
      ORDER BY organization.id
    `, [organizationIds])
  ));
  const rows = result.rows;

  if (rows.length !== TARGET_ORGANIZATION_NAMES.length) {
    throw codedError('CONTROLLED_TEST_DATA_VERIFICATION_COUNT_MISMATCH');
  }
  for (const row of rows) {
    if (!String(row.name || '').startsWith('已删除机构-')
      || !row.deleted_at
      || row.lifecycle_state !== 'deleted'
      || !row.completed_at
      || Number(row.remaining_member_identities || 0) !== 0
      || Number(row.active_sessions || 0) !== 0
      || Number(row.user_memories || 0) !== 0
      || Number(row.remaining_enterprise_identities || 0) !== 0
      || Number(row.completed_cleanup_jobs || 0) < 1) {
      throw codedError('CONTROLLED_TEST_DATA_VERIFICATION_FAILED');
    }
  }
  const actualFormalTotals = formalTotals(rows);
  if (actualFormalTotals.formal !== expectedFormalTotals.formal
    || actualFormalTotals.approvals !== expectedFormalTotals.approvals
    || actualFormalTotals.audits < expectedFormalTotals.audits) {
    throw codedError('CONTROLLED_TEST_DATA_FORMAL_HISTORY_CHANGED');
  }
  return {
    organizations: rows.length,
    identitiesCleared: true,
    sessionsRevoked: true,
    preferencesCleared: true,
    formalHistoryPreserved: true,
    completedCleanupJobs: rows.reduce(
      (sum, row) => sum + Number(row.completed_cleanup_jobs || 0),
      0
    )
  };
}

async function appendAudit(pool, inventory, action, timestamp, approvalRecord) {
  const actor = inventory.platformActors[0];
  const approvalDigest = digest(String(approvalRecord).trim());
  const targetDigest = digest(
    inventory.targets.map((item) => item.id).sort().join(':')
  );
  await withSystemTransaction(pool, async (client) => {
    await client.query(`
      INSERT INTO audit_logs (
        id,organization_id,enterprise_id,actor_user_id,session_id,action,
        resource_type,resource_id,result,ip_address,user_agent,details,created_at
      ) VALUES ($1,$2,NULL,$3,NULL,$4,'controlled_test_data_finalization',$5,
        'success','','',$6,$7)
      ON CONFLICT (id) DO NOTHING
    `, [
      `audit_${digest(`${CLEANUP_ID}:${action}:${approvalDigest}`).slice(0, 24)}`,
      actor.organization_id,
      actor.id,
      `operations:controlled_test_data_finalization:${action}`,
      CLEANUP_ID,
      JSON.stringify({
        cleanupId: CLEANUP_ID,
        approvalDigest,
        targetDigest,
        organizationCount: inventory.targets.length
      }),
      timestamp
    ]);
  });
}

async function withSystemRead(pool, operation) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN READ ONLY');
    await client.query("SELECT set_config('app.system_scope','platform',true)");
    const result = await operation(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function withSystemTransaction(pool, operation) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.system_scope','platform',true)");
    const result = await operation(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

function formalTotals(rows) {
  return {
    formal: rows.reduce((sum, item) => sum + Number(item.formal_count || 0), 0),
    approvals: rows.reduce((sum, item) => sum + Number(item.approval_count || 0), 0),
    audits: rows.reduce((sum, item) => sum + Number(item.audit_count || 0), 0)
  };
}

function summarize(inventory, { mode, timestamp }) {
  return {
    ok: true,
    cleanupId: CLEANUP_ID,
    mode,
    timestamp,
    expectedOrganizations: TARGET_ORGANIZATION_NAMES.length,
    matchedOrganizations: inventory.targets.length,
    targetDigest: digest(inventory.targets.map((item) => item.id).sort().join(':')),
    lifecycleState: 'pending_deletion',
    formalHistory: {
      formalServiceRecords: inventory.formalTotals.formal,
      approvals: inventory.formalTotals.approvals,
      audits: inventory.formalTotals.audits,
      willBePreserved: true
    }
  };
}

function digest(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function codedError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

export const controlledTestDataTargetOrganizationNames = TARGET_ORGANIZATION_NAMES;

async function main() {
  if (String(process.env.STORAGE_DRIVER || '').toLowerCase() !== 'postgres') {
    throw codedError('POSTGRES_STORAGE_REQUIRED');
  }
  const mode = valueAfter('--mode') || 'preview';
  const execute = process.argv.includes('--execute');
  const approvalRecord = valueAfter('--approval-record')
    || process.env.CONTROLLED_TEST_DATA_APPROVAL_RECORD
    || '';
  const pool = new pg.Pool({
    host: process.env.POSTGRES_HOST,
    port: Number(process.env.POSTGRES_PORT || 5432),
    database: process.env.POSTGRES_DB,
    user: process.env.POSTGRES_USER,
    password: process.env.POSTGRES_PASSWORD,
    ssl: String(process.env.POSTGRES_SSL || '').toLowerCase() === 'true'
      ? { rejectUnauthorized: true }
      : false,
    max: 2
  });
  try {
    const result = await runControlledTestDataFinalization({
      pool,
      mode,
      execute,
      approvalRecord
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } finally {
    await pool.end();
  }
}

function valueAfter(name) {
  const inline = process.argv.find((value) => value.startsWith(`${name}=`));
  if (inline) return inline.slice(name.length + 1);
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : '';
}

const invokedAsScript = process.argv[1] === '-'
  || process.argv[1]?.endsWith('/controlled-test-data-finalization.mjs');
if (invokedAsScript) {
  main().catch((error) => {
    process.stderr.write(`${error.code || error.message || 'CONTROLLED_TEST_DATA_FINALIZATION_FAILED'}\n`);
    process.exitCode = 2;
  });
}
