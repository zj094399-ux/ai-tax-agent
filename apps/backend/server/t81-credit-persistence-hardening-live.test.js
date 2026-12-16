import test from 'node:test';
import assert from 'node:assert/strict';
import { reverseConsumedRootTaskCredit } from './billing/credits.js';
import { applyPostgresMigrations } from './db/postgres-schema.js';
import {
  createPostgresPool,
  getPostgresConfig,
  hasPostgresConnectionConfig
} from './db/postgres.js';
import { PostgresPlatformRepository } from './repositories/postgres-platform-repository.js';

test('T81 real postgres accepts a platform-admin reversal for a consumed root in another tenant', async (t) => {
  if (!hasPostgresConnectionConfig(getPostgresConfig())) {
    t.skip('postgres connection is not configured');
    return;
  }

  const pool = await createPostgresPool(process.env);
  const ids = liveIds();
  try {
    await applyPostgresMigrations(pool);
    await seedCrossTenantReversal(pool, ids);
    const repository = new PostgresPlatformRepository(pool);
    const before = await repository.loadControlPlane(ids.platformOrganizationId);
    const after = structuredClone(before);

    const result = reverseConsumedRootTaskCredit(after, {
      organizationId: ids.platformOrganizationId,
      actorUserId: ids.platformAdminId,
      roles: ['system_admin']
    }, {
      organizationId: ids.targetOrganizationId,
      rootTaskId: ids.rootTaskId,
      reason: 'local cross-tenant correction',
      now: ids.reversedAt
    });
    await repository.persistControlPlane(before, after);

    assert.equal(result.reservation.reversedBy, ids.platformAdminId);
    const facts = await pool.query(`
      SELECT reservation.status,reservation.reversed_by,actor.organization_id AS actor_organization_id,
             reversal.source AS reversal_source,reversal.remaining_credits
      FROM tenant_credit_reservations reservation
      JOIN users actor ON actor.id=reservation.reversed_by
      JOIN tenant_credit_batches reversal
        ON reversal.organization_id=reservation.organization_id
       AND reversal.idempotency_key='reversal:' || reservation.id
      WHERE reservation.organization_id=$1 AND reservation.root_task_id=$2
    `, [ids.targetOrganizationId, ids.rootTaskId]);
    assert.deepEqual(facts.rows, [{
      status: 'reversed',
      reversed_by: ids.platformAdminId,
      actor_organization_id: ids.platformOrganizationId,
      reversal_source: 'reversal',
      remaining_credits: 1
    }]);
  } finally {
    await cleanup(pool, ids);
    await pool.end();
  }
});

function liveIds() {
  const prefix = `t81_credit_hardening_${process.pid}_${Date.now()}`;
  return {
    prefix,
    platformOrganizationId: `${prefix}_platform_org`,
    platformAdminId: `${prefix}_platform_admin`,
    targetOrganizationId: `${prefix}_target_org`,
    targetUserId: `${prefix}_target_user`,
    enterpriseId: `${prefix}_enterprise`,
    planId: `${prefix}_plan`,
    periodId: `${prefix}_period`,
    batchId: `${prefix}_batch`,
    taskId: `${prefix}_task`,
    rootTaskId: `${prefix}_root`,
    reservationId: `${prefix}_reservation`,
    startsAt: '2026-08-01T00:00:00.000Z',
    endsAt: '2026-09-01T00:00:00.000Z',
    reversedAt: '2026-08-02T00:00:00.000Z'
  };
}

async function seedCrossTenantReversal(pool, ids) {
  for (const [organizationId, name] of [
    [ids.platformOrganizationId, 'T81 本地平台机构'],
    [ids.targetOrganizationId, 'T81 本地目标机构']
  ]) {
    await pool.query(
      'INSERT INTO organizations (id,name,status,created_at,updated_at) VALUES ($1,$2,$3,$4,$4)',
      [organizationId, name, 'active', ids.startsAt]
    );
  }
  await pool.query(
    'INSERT INTO enterprises (id,organization_id,name,taxpayer_identifier,status,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$6)',
    [ids.enterpriseId, ids.targetOrganizationId, 'T81 本地目标企业', `${ids.prefix}_tax`, 'active', ids.startsAt]
  );
  for (const [userId, organizationId, username] of [
    [ids.platformAdminId, ids.platformOrganizationId, `${ids.prefix}_platform`],
    [ids.targetUserId, ids.targetOrganizationId, `${ids.prefix}_target`]
  ]) {
    await pool.query(
      'INSERT INTO users (id,organization_id,username,password_hash,display_name,status,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$7)',
      [userId, organizationId, username, 'local-test-hash', username, 'active', ids.startsAt]
    );
  }
  await pool.query(`
    INSERT INTO platform_plans (
      id,name,target,enabled_agent_ids,workflow_ids,knowledge_collection_ids,
      customer_limit,monthly_price_cents,ai_call_quota_monthly,cycle_credits,
      cycle_rollover,staff_limit,enterprise_limit,currency,billing_cycle,status,
      created_by,updated_by,created_at,updated_at
    ) VALUES ($1,'T81 本地冲正套餐','organization','[]','[]','[]',0,0,0,100,0,5,100,
      'CNY','monthly','active',$2,$2,$3,$3)
  `, [ids.planId, ids.platformAdminId, ids.startsAt]);
  await pool.query(`
    INSERT INTO tenant_credit_periods (
      id,organization_id,plan_id,period_index,anchor_day,starts_at,ends_at,status,created_at,updated_at
    ) VALUES ($1,$2,$3,0,1,$4,$5,'active',$4,$4)
  `, [ids.periodId, ids.targetOrganizationId, ids.planId, ids.startsAt, ids.endsAt]);
  await pool.query(`
    INSERT INTO tenant_credit_batches (
      id,organization_id,period_id,source,idempotency_key,granted_credits,
      remaining_credits,reserved_credits,effective_at,expires_at,reason,
      created_by,created_at,updated_at
    ) VALUES ($1,$2,$3,'cycle',$4,100,99,0,$5,$6,'local_seed','system',$5,$5)
  `, [ids.batchId, ids.targetOrganizationId, ids.periodId, `${ids.prefix}:cycle`, ids.startsAt, ids.endsAt]);
  await pool.query(`
    INSERT INTO tax_tasks (
      id,organization_id,enterprise_id,type,title,summary,status,status_label,
      source,source_message,created_by,reviewed_by,reviewed_at,idempotency_key,
      version,created_at,updated_at,state_model_version,task_state_json,
      state_projection_status,configuration_snapshot_json,t80_workflow_state_json
    ) VALUES ($1,$2,$3,'risk','本地冲正任务','','created','已登记','local_test','',
      $4,NULL,NULL,$5,1,$6,$6,'legacy','{}','legacy_unverified','{}','{}')
  `, [ids.taskId, ids.targetOrganizationId, ids.enterpriseId, ids.targetUserId, `${ids.prefix}:task`, ids.startsAt]);
  await pool.query(`
    INSERT INTO tenant_credit_reservations (
      id,organization_id,enterprise_id,period_id,root_task_id,linked_task_id,
      actor_user_id,idempotency_key,task_created_at,credits,status,attempt_count,
      allocations_json,reason,created_at,updated_at
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,1,'consumed',1,$10,'completed',$9,$9)
  `, [
    ids.reservationId, ids.targetOrganizationId, ids.enterpriseId, ids.periodId,
    ids.rootTaskId, ids.taskId, ids.targetUserId, `${ids.prefix}:reservation`,
    ids.startsAt, JSON.stringify([{ batchId: ids.batchId, credits: 1 }])
  ]);
}

async function cleanup(pool, ids) {
  for (const organizationId of [ids.targetOrganizationId, ids.platformOrganizationId]) {
    await pool.query('DELETE FROM tenant_credit_ledger WHERE organization_id=$1', [organizationId]);
    await pool.query('DELETE FROM tenant_credit_reservations WHERE organization_id=$1', [organizationId]);
    await pool.query('DELETE FROM tax_tasks WHERE organization_id=$1', [organizationId]);
    await pool.query('DELETE FROM tenant_credit_batches WHERE organization_id=$1', [organizationId]);
    await pool.query('DELETE FROM tenant_credit_periods WHERE organization_id=$1', [organizationId]);
    await pool.query('DELETE FROM tenant_plan_bindings WHERE organization_id=$1', [organizationId]);
    await pool.query('DELETE FROM audit_logs WHERE organization_id=$1', [organizationId]);
    await pool.query('DELETE FROM users WHERE organization_id=$1', [organizationId]);
    await pool.query('DELETE FROM enterprises WHERE organization_id=$1', [organizationId]);
    await pool.query('DELETE FROM organizations WHERE id=$1', [organizationId]);
  }
  await pool.query('DELETE FROM platform_plans WHERE id=$1', [ids.planId]);
}
