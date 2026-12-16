import crypto from 'node:crypto';
import pg from 'pg';

const CLEANUP_ID = 'platform-seed-cleanup-v2.0.18';
const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const EXPECTED_USER_COUNT = 3;
const TARGET = Object.freeze({
  organizationName: '帐灵平台',
  enterpriseNameCounts: Object.freeze({
    'T37 Post Bootstrap Validation': 2,
    'T37 P5 首聊测试 20260703081824': 1
  })
});
const MODES = new Set([
  'dry-run',
  'stage',
  'verify-staged',
  'restore',
  'finalize-due',
  'finalize-approved-now'
]);

export async function runControlledSeedCleanup({
  pool,
  mode = 'dry-run',
  execute = false,
  now = new Date(),
  approvalRecord = ''
}) {
  if (!pool) throw codedError('POSTGRES_POOL_REQUIRED');
  if (!MODES.has(mode)) throw codedError('CONTROLLED_SEED_CLEANUP_MODE_INVALID');
  if (mode !== 'dry-run' && mode !== 'verify-staged' && !execute) {
    throw codedError('CONTROLLED_SEED_CLEANUP_EXECUTE_REQUIRED');
  }
  if (execute && !String(approvalRecord).trim()) {
    throw codedError('CONTROLLED_SEED_CLEANUP_APPROVAL_REQUIRED');
  }

  const timestamp = new Date(now).toISOString();
  const client = await pool.connect();
  try {
    await client.query(mode === 'dry-run' || mode === 'verify-staged' ? 'BEGIN READ ONLY' : 'BEGIN');
    await client.query("SELECT set_config('app.system_scope','platform',true)");
    if (execute) {
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [CLEANUP_ID]);
    }
    const inventory = await loadInventory(client);
    assertInventory(inventory);
    let result;
    if (mode === 'dry-run') {
      result = summarize(inventory, { mode, timestamp });
    } else if (mode === 'stage') {
      result = await stageCleanup(client, inventory, timestamp, approvalRecord);
    } else if (mode === 'verify-staged') {
      assertStaged(inventory, timestamp);
      result = summarize(inventory, { mode, timestamp, ok: true });
    } else if (mode === 'restore') {
      result = await restoreCleanup(client, inventory, timestamp, approvalRecord);
    } else {
      result = await finalizeDueCleanup(client, inventory, timestamp, approvalRecord, {
        allowUnexpired: mode === 'finalize-approved-now',
        mode
      });
    }
    await client.query(mode === 'dry-run' || mode === 'verify-staged' ? 'ROLLBACK' : 'COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function loadInventory(client) {
  const organizations = (await client.query(`
    SELECT id,name,status,deleted_at
    FROM organizations
    WHERE name=$1 AND deleted_at IS NULL
    ORDER BY id
  `, [TARGET.organizationName])).rows;
  const organization = organizations.length === 1 ? organizations[0] : null;
  if (!organization) {
    return { organizations, organization, users: [], actors: [], actor: null, enterprises: [] };
  }
  const people = (await client.query(`
    SELECT
      u.id,u.username,u.display_name,u.status,u.deleted_at,
      COALESCE(lifecycle.lifecycle_state,'active') AS lifecycle_state,
      lifecycle.delete_after,
      ARRAY(
        SELECT role.name
        FROM rbac_user_roles assignment
        JOIN rbac_roles role ON role.id=assignment.role_id
        WHERE assignment.organization_id=u.organization_id
          AND assignment.user_id=u.id
        ORDER BY role.name
      ) AS roles
    FROM users u
    LEFT JOIN account_lifecycle_requests lifecycle
      ON lifecycle.organization_id=u.organization_id AND lifecycle.user_id=u.id
    WHERE u.organization_id=$1
      AND (u.deleted_at IS NULL OR lifecycle.reason=$2)
    ORDER BY u.id
  `, [organization.id, CLEANUP_ID])).rows;
  const actors = people.filter((item) => item.roles.includes('system_admin'));
  const actor = actors.length === 1 ? actors[0] : null;
  const users = people.filter((item) => !item.roles.includes('system_admin'));
  const targetNames = Object.keys(TARGET.enterpriseNameCounts);
  const enterprises = (await client.query(`
    SELECT
      enterprise.id,enterprise.name,enterprise.status,enterprise.deleted_at,
      COALESCE(profile.metadata,'{}') AS metadata,
      (
        SELECT COUNT(*)::integer
        FROM formal_service_records formal_record
        WHERE formal_record.organization_id=enterprise.organization_id
          AND formal_record.enterprise_id=enterprise.id
      ) AS formal_service_record_count
    FROM enterprises enterprise
    LEFT JOIN enterprise_profiles profile
      ON profile.organization_id=enterprise.organization_id
        AND profile.enterprise_id=enterprise.id
    WHERE enterprise.organization_id=$1
      AND (
        enterprise.name=ANY($2::text[])
        OR COALESCE(profile.metadata,'{}')::jsonb
          ->'controlledSeedCleanup'->>'cleanupId'=$3
      )
    ORDER BY enterprise.id
  `, [organization.id, targetNames, CLEANUP_ID])).rows;
  return { organizations, organization, users, actors, actor, enterprises };
}

function assertInventory(inventory) {
  if (inventory.organizations.length !== 1 || !inventory.organization) {
    throw codedError('CONTROLLED_SEED_ORGANIZATION_COUNT_MISMATCH');
  }
  if (inventory.organization.name !== TARGET.organizationName) {
    throw codedError('CONTROLLED_SEED_ORGANIZATION_NAME_MISMATCH');
  }
  if (inventory.organization.deleted_at) {
    throw codedError('CONTROLLED_SEED_ORGANIZATION_DELETED');
  }
  if (inventory.actors.length !== 1 || !inventory.actor
    || inventory.actor.status !== 'active' || inventory.actor.deleted_at) {
    throw codedError('CONTROLLED_SEED_SYSTEM_ADMIN_UNAVAILABLE');
  }
  if (!inventory.actor.roles.includes('system_admin')) {
    throw codedError('CONTROLLED_SEED_SYSTEM_ADMIN_ROLE_REQUIRED');
  }
  if (inventory.users.length !== EXPECTED_USER_COUNT) {
    throw codedError('CONTROLLED_SEED_USER_COUNT_MISMATCH');
  }
  for (const user of inventory.users) {
    if (user.roles.includes('system_admin')) {
      throw codedError('CONTROLLED_SEED_SYSTEM_ADMIN_TARGET_BLOCKED');
    }
  }
  if (inventory.enterprises.length !== expectedEnterpriseCount()) {
    throw codedError('CONTROLLED_SEED_ENTERPRISE_COUNT_MISMATCH');
  }
  const actualNameCounts = {};
  for (const enterprise of inventory.enterprises) {
    if (cleanupMarker(enterprise)?.cleanupId === CLEANUP_ID) continue;
    actualNameCounts[enterprise.name] = (actualNameCounts[enterprise.name] || 0) + 1;
  }
  for (const [name, expected] of Object.entries(TARGET.enterpriseNameCounts)) {
    const finalized = inventory.enterprises.filter((item) => (
      cleanupMarker(item)?.cleanupId === CLEANUP_ID && cleanupMarker(item)?.originalNameDigest === digest(name)
    )).length;
    if ((actualNameCounts[name] || 0) + finalized !== expected) {
      throw codedError('CONTROLLED_SEED_ENTERPRISE_NAME_MISMATCH');
    }
  }
  if (inventory.enterprises.some((item) => Number(item.formal_service_record_count || 0) > 0)) {
    throw codedError('CONTROLLED_SEED_FORMAL_FACTS_PRESENT');
  }
}

async function stageCleanup(client, inventory, timestamp, approvalRecord) {
  const organizationId = inventory.organization.id;
  const deleteAfter = new Date(new Date(timestamp).getTime() + RETENTION_MS).toISOString();
  for (const user of inventory.users) {
    if (user.lifecycle_state === 'anonymized') continue;
    const userDeleteAfter = user.lifecycle_state === 'pending_deletion' && user.delete_after
      ? user.delete_after
      : deleteAfter;
    await client.query(`
      UPDATE users
      SET status='disabled',updated_at=$3
      WHERE organization_id=$1 AND id=$2
    `, [organizationId, user.id, timestamp]);
    await client.query(`
      UPDATE sessions
      SET status='revoked',revoked_at=$3
      WHERE organization_id=$1 AND user_id=$2 AND status='active'
    `, [organizationId, user.id, timestamp]);
    await client.query(`
      INSERT INTO account_lifecycle_requests (
        id,organization_id,user_id,lifecycle_state,previous_state,reason,
        requested_by,requested_at,delete_after,cancelled_at,completed_at,
        version,created_at,updated_at
      ) VALUES ($1,$2,$3,'pending_deletion',$4,$5,$6,$7,$8,NULL,NULL,1,$7,$7)
      ON CONFLICT (organization_id,user_id) DO UPDATE SET
        lifecycle_state='pending_deletion',
        previous_state=account_lifecycle_requests.lifecycle_state,
        reason=EXCLUDED.reason,
        requested_by=EXCLUDED.requested_by,
        requested_at=EXCLUDED.requested_at,
        delete_after=EXCLUDED.delete_after,
        cancelled_at=NULL,
        completed_at=NULL,
        version=account_lifecycle_requests.version+1,
        updated_at=EXCLUDED.updated_at
      WHERE account_lifecycle_requests.lifecycle_state <> 'anonymized'
    `, [
      `account_lifecycle_${digest(`${CLEANUP_ID}:${user.id}`).slice(0, 24)}`,
      organizationId,
      user.id,
      user.lifecycle_state || 'active',
      CLEANUP_ID,
      inventory.actor.id,
      timestamp,
      userDeleteAfter
    ]);
    await appendLifecycleEvent(
      client,
      inventory,
      user,
      'request_deletion',
      user.lifecycle_state,
      'pending_deletion',
      timestamp
    );
  }
  for (const enterprise of inventory.enterprises) {
    const marker = cleanupMarker(enterprise);
    const originalNameDigest = marker?.originalNameDigest || digest(enterprise.name);
    await client.query(`
      UPDATE enterprises
      SET status='disabled',deleted_at=COALESCE(deleted_at,$3),updated_at=$3
      WHERE organization_id=$1 AND id=$2
    `, [organizationId, enterprise.id, timestamp]);
    await client.query(`
      INSERT INTO enterprise_profiles (enterprise_id,organization_id,metadata)
      VALUES ($1,$2,$3)
      ON CONFLICT (enterprise_id) DO UPDATE SET
        metadata=jsonb_set(
          COALESCE(NULLIF(enterprise_profiles.metadata,'')::jsonb,'{}'::jsonb),
          '{controlledSeedCleanup}',
          EXCLUDED.metadata::jsonb->'controlledSeedCleanup',
          true
        )::text
    `, [enterprise.id, organizationId, JSON.stringify({
      controlledSeedCleanup: {
        cleanupId: CLEANUP_ID,
        state: 'pending_deletion',
        requestedAt: marker?.requestedAt || timestamp,
        deleteAfter: marker?.deleteAfter || deleteAfter,
        originalNameDigest
      }
    })]);
  }
  await appendAudit(client, inventory, 'stage', timestamp, approvalRecord, {
    deleteAfter,
    userCount: inventory.users.length,
    enterpriseCount: inventory.enterprises.length
  });
  const refreshed = await loadInventory(client);
  assertStaged(refreshed, timestamp);
  return summarize(refreshed, { mode: 'stage', timestamp, ok: true, deleteAfter });
}

function assertStaged(inventory, timestamp) {
  if (inventory.users.some((item) => (
    item.lifecycle_state !== 'pending_deletion'
    || item.status !== 'disabled'
    || !item.delete_after
  ))) {
    throw codedError('CONTROLLED_SEED_USERS_NOT_STAGED');
  }
  if (inventory.enterprises.some((item) => {
    const marker = cleanupMarker(item);
    return item.status !== 'disabled'
      || !item.deleted_at
      || marker?.cleanupId !== CLEANUP_ID
      || marker?.state !== 'pending_deletion'
      || !marker?.deleteAfter;
  })) {
    throw codedError('CONTROLLED_SEED_ENTERPRISES_NOT_STAGED');
  }
  const earliestDeleteAfter = Math.min(
    ...inventory.users.map((item) => new Date(item.delete_after).getTime()),
    ...inventory.enterprises.map((item) => new Date(cleanupMarker(item).deleteAfter).getTime())
  );
  if (!Number.isFinite(earliestDeleteAfter) || earliestDeleteAfter <= new Date(timestamp).getTime()) {
    throw codedError('CONTROLLED_SEED_RETENTION_WINDOW_INVALID');
  }
}

async function restoreCleanup(client, inventory, timestamp, approvalRecord) {
  const organizationId = inventory.organization.id;
  if (inventory.users.some((item) => item.lifecycle_state === 'anonymized')) {
    throw codedError('CONTROLLED_SEED_RESTORE_AFTER_FINALIZATION_BLOCKED');
  }
  if (inventory.enterprises.some((item) => cleanupMarker(item)?.state === 'anonymized')) {
    throw codedError('CONTROLLED_SEED_RESTORE_AFTER_FINALIZATION_BLOCKED');
  }
  if (retentionExpired(inventory, timestamp)) {
    throw codedError('CONTROLLED_SEED_RESTORE_WINDOW_EXPIRED');
  }
  for (const user of inventory.users) {
    await client.query(`
      UPDATE users SET status='active',deleted_at=NULL,updated_at=$3
      WHERE organization_id=$1 AND id=$2
    `, [organizationId, user.id, timestamp]);
    await client.query(`
      UPDATE account_lifecycle_requests
      SET lifecycle_state='active',previous_state='pending_deletion',
        cancelled_at=$3,delete_after=NULL,version=version+1,updated_at=$3
      WHERE organization_id=$1 AND user_id=$2
    `, [organizationId, user.id, timestamp]);
    await appendLifecycleEvent(
      client,
      inventory,
      user,
      'cancel_deletion',
      'pending_deletion',
      'active',
      timestamp
    );
  }
  for (const enterprise of inventory.enterprises) {
    await client.query(`
      UPDATE enterprises
      SET status='active',deleted_at=NULL,updated_at=$3
      WHERE organization_id=$1 AND id=$2
    `, [organizationId, enterprise.id, timestamp]);
    await client.query(`
      UPDATE enterprise_profiles
      SET metadata=(COALESCE(NULLIF(metadata,'')::jsonb,'{}'::jsonb)
        - 'controlledSeedCleanup')::text
      WHERE organization_id=$1 AND enterprise_id=$2
    `, [organizationId, enterprise.id]);
  }
  await appendAudit(client, inventory, 'restore', timestamp, approvalRecord, {
    userCount: inventory.users.length,
    enterpriseCount: inventory.enterprises.length
  });
  return summarize(await loadInventory(client), { mode: 'restore', timestamp, ok: true });
}

async function finalizeDueCleanup(
  client,
  inventory,
  timestamp,
  approvalRecord,
  { allowUnexpired = false, mode = 'finalize-due' } = {}
) {
  const organizationId = inventory.organization.id;
  if (!allowUnexpired && !retentionExpired(inventory, timestamp)) {
    throw codedError('CONTROLLED_SEED_RETENTION_NOT_EXPIRED');
  }
  for (const user of inventory.users) {
    if (user.lifecycle_state === 'anonymized') continue;
    const anonymousUsername = `deleted_${digest(`${organizationId}:${user.id}`).slice(0, 20)}`;
    await client.query(`
      UPDATE users
      SET username=$3,password_hash=$4,display_name='已删除测试账号',
        status='disabled',deleted_at=COALESCE(deleted_at,$5),updated_at=$5
      WHERE organization_id=$1 AND id=$2
    `, [
      organizationId,
      user.id,
      anonymousUsername,
      `!${CLEANUP_ID}:${crypto.randomBytes(24).toString('base64url')}`,
      timestamp
    ]);
    await client.query(`
      UPDATE user_profiles
      SET company='',enterprise_id=NULL,password_changed_at=$3,
        metadata='{"identityState":"anonymized","cleanupReason":"controlled_seed_cleanup"}'
      WHERE organization_id=$1 AND user_id=$2
    `, [organizationId, user.id, timestamp]);
    await client.query(`
      DELETE FROM user_memories
      WHERE organization_id=$1 AND user_id=$2
    `, [organizationId, user.id]);
    await client.query(`
      UPDATE account_lifecycle_requests
      SET lifecycle_state='anonymized',completed_at=$3,
        version=version+1,updated_at=$3
      WHERE organization_id=$1 AND user_id=$2
    `, [organizationId, user.id, timestamp]);
    await appendLifecycleEvent(
      client,
      inventory,
      user,
      'finalize_deletion',
      'pending_deletion',
      'anonymized',
      timestamp
    );
  }
  const enterpriseIds = inventory.enterprises.map((item) => item.id);
  const userIds = inventory.users.map((item) => item.id);
  await client.query(`
    DELETE FROM user_enterprise_access
    WHERE organization_id=$1
      AND (user_id=ANY($2::text[]) OR enterprise_id=ANY($3::text[]))
  `, [organizationId, userIds, enterpriseIds]);
  for (const enterprise of inventory.enterprises) {
    const anonymousName = `已删除测试企业-${digest(enterprise.id).slice(0, 10)}`;
    await client.query(`
      UPDATE enterprises
      SET name=$3,taxpayer_identifier=$4,status='disabled',
        deleted_at=COALESCE(deleted_at,$5),updated_at=$5
      WHERE organization_id=$1 AND id=$2
    `, [
      organizationId,
      enterprise.id,
      anonymousName,
      `deleted-${digest(`${organizationId}:${enterprise.id}`).slice(0, 20)}`,
      timestamp
    ]);
    await client.query(`
      UPDATE enterprise_profiles
      SET metadata=$3
      WHERE organization_id=$1 AND enterprise_id=$2
    `, [organizationId, enterprise.id, JSON.stringify({
      identityState: 'anonymized',
      controlledSeedCleanup: {
        cleanupId: CLEANUP_ID,
        state: 'anonymized',
        completedAt: timestamp,
        originalNameDigest: cleanupMarker(enterprise)?.originalNameDigest || digest(enterprise.name)
      }
    })]);
  }
  await appendAudit(client, inventory, 'finalize', timestamp, approvalRecord, {
    userCount: inventory.users.length,
    enterpriseCount: inventory.enterprises.length
  });
  return summarize(await loadInventory(client), { mode, timestamp, ok: true });
}

async function appendLifecycleEvent(client, inventory, user, action, fromState, toState, timestamp) {
  await client.query(`
    INSERT INTO account_lifecycle_events (
      id,organization_id,user_id,actor_user_id,action,from_state,to_state,
      reason,details,created_at
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
    ON CONFLICT (id) DO NOTHING
  `, [
    `account_event_${digest(`${CLEANUP_ID}:${action}:${user.id}`).slice(0, 24)}`,
    inventory.organization.id,
    user.id,
    inventory.actor.id,
    action,
    fromState || 'active',
    toState,
    CLEANUP_ID,
    JSON.stringify({ cleanupId: CLEANUP_ID }),
    timestamp
  ]);
}

async function appendAudit(client, inventory, action, timestamp, approvalRecord, details) {
  await client.query(`
    INSERT INTO audit_logs (
      id,organization_id,enterprise_id,actor_user_id,session_id,action,
      resource_type,resource_id,result,ip_address,user_agent,details,created_at
    ) VALUES ($1,$2,NULL,$3,NULL,$4,'controlled_seed_cleanup',$5,'success','','',$6,$7)
    ON CONFLICT (id) DO NOTHING
  `, [
    `audit_${digest(`${CLEANUP_ID}:${action}`).slice(0, 24)}`,
    inventory.organization.id,
    inventory.actor.id,
    `operations:controlled_seed_cleanup:${action}`,
    CLEANUP_ID,
    JSON.stringify({
      cleanupId: CLEANUP_ID,
      approvalRecord: digest(String(approvalRecord).trim()),
      ...details
    }),
    timestamp
  ]);
}

function retentionExpired(inventory, timestamp) {
  const deadlines = [
    ...inventory.users.map((item) => item.delete_after).filter(Boolean),
    ...inventory.enterprises.map((item) => cleanupMarker(item)?.deleteAfter).filter(Boolean)
  ];
  return deadlines.length === EXPECTED_USER_COUNT + expectedEnterpriseCount()
    && deadlines.every((value) => new Date(value).getTime() <= new Date(timestamp).getTime());
}

function cleanupMarker(enterprise) {
  try {
    const metadata = typeof enterprise.metadata === 'string'
      ? JSON.parse(enterprise.metadata || '{}')
      : enterprise.metadata || {};
    return metadata.controlledSeedCleanup || null;
  } catch {
    throw codedError('CONTROLLED_SEED_ENTERPRISE_METADATA_INVALID');
  }
}

function summarize(inventory, extra = {}) {
  const states = {
    activeUsers: inventory.users.filter((item) => item.status === 'active' && !item.deleted_at).length,
    stagedUsers: inventory.users.filter((item) => item.lifecycle_state === 'pending_deletion').length,
    anonymizedUsers: inventory.users.filter((item) => item.lifecycle_state === 'anonymized').length,
    visibleEnterprises: inventory.enterprises.filter((item) => !item.deleted_at).length,
    stagedEnterprises: inventory.enterprises.filter((item) => cleanupMarker(item)?.state === 'pending_deletion').length,
    anonymizedEnterprises: inventory.enterprises.filter((item) => cleanupMarker(item)?.state === 'anonymized').length
  };
  return {
    ok: extra.ok ?? true,
    cleanupId: CLEANUP_ID,
    mode: extra.mode || 'dry-run',
    timestamp: extra.timestamp,
    organizationDigest: digest(inventory.organization.id),
    expectedUsers: EXPECTED_USER_COUNT,
    expectedEnterprises: expectedEnterpriseCount(),
    states,
    deleteAfter: extra.deleteAfter || earliestDeleteAfter(inventory),
    formalFactsPresent: inventory.enterprises.some((item) => Number(item.formal_service_record_count || 0) > 0)
  };
}

function earliestDeleteAfter(inventory) {
  return [
    ...inventory.users.map((item) => item.delete_after).filter(Boolean),
    ...inventory.enterprises.map((item) => cleanupMarker(item)?.deleteAfter).filter(Boolean)
  ].sort()[0] || null;
}

function expectedEnterpriseCount() {
  return Object.values(TARGET.enterpriseNameCounts).reduce((sum, count) => sum + count, 0);
}

function digest(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function codedError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

export const controlledSeedCleanupTarget = TARGET;

async function main() {
  if (String(process.env.STORAGE_DRIVER || '').toLowerCase() !== 'postgres') {
    throw codedError('POSTGRES_STORAGE_REQUIRED');
  }
  const mode = valueAfter('--mode') || 'dry-run';
  const execute = process.argv.includes('--execute');
  const approvalRecord = valueAfter('--approval-record') || process.env.CONTROLLED_SEED_CLEANUP_APPROVAL_RECORD || '';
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
    const result = await runControlledSeedCleanup({ pool, mode, execute, approvalRecord });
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
  || process.argv[1]?.endsWith('/controlled-seed-cleanup.mjs');
if (invokedAsScript) {
  main().catch((error) => {
    process.stderr.write(`${error.code || error.message || 'CONTROLLED_SEED_CLEANUP_FAILED'}\n`);
    process.exitCode = 2;
  });
}
