import test from 'node:test';
import assert from 'node:assert/strict';
import { applyPostgresMigrations } from './db/postgres-schema.js';
import { createPostgresPool, getPostgresConfig, hasPostgresConnectionConfig } from './db/postgres.js';

test('postgres common list queries use tenant-scoped indexes under EXPLAIN ANALYZE', async (t) => {
  if (!hasPostgresConnectionConfig(getPostgresConfig())) {
    t.skip('postgres connection is not configured');
    return;
  }
  const pool = await createPostgresPool(process.env);
  try {
    await pool.query('DROP SCHEMA IF EXISTS public CASCADE');
    await pool.query('CREATE SCHEMA public');
    await applyPostgresMigrations(pool);
    await seedPlanFacts(pool);
    await pool.query('ANALYZE enterprises');
    await pool.query('ANALYZE tickets');
    await pool.query('ANALYZE approval_instances');
    await pool.query('ANALYZE formal_service_records');

    assert.equal(await usesIndex(pool, `
      SELECT id,name,status,updated_at FROM enterprises
      WHERE organization_id='org_plan' AND deleted_at IS NULL
      ORDER BY updated_at DESC,id LIMIT 50
    `, 'idx_enterprises_org_updated'), true);
    assert.equal(await usesIndex(pool, `
      SELECT id,status,updated_at FROM tickets
      WHERE organization_id='org_plan' AND enterprise_id='ent_plan_1' AND status='open' AND deleted_at IS NULL
      ORDER BY updated_at DESC LIMIT 50
    `, 'idx_tickets_scope_status'), true);
    assert.equal(await usesIndex(pool, `
      SELECT id,current_state,created_at FROM approval_instances
      WHERE organization_id='org_plan' AND current_state='pending_review'
      ORDER BY created_at DESC LIMIT 50
    `, 'idx_approvals_org_state_created'), true);
    assert.equal(await usesIndex(pool, `
      SELECT record_id,status,updated_at FROM formal_service_records
      WHERE organization_id='org_plan' AND account_book_id='book_plan' AND collection_key='accountingVoucherEntries'
      ORDER BY updated_at DESC LIMIT 50
    `, 'idx_formal_service_records_account_book'), true);
  } finally {
    await pool.end();
  }
});

async function usesIndex(pool, sql, expectedIndex) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN READ ONLY');
    await client.query("SELECT set_config('app.system_scope','migration',true)");
    await client.query('SET LOCAL enable_seqscan=off');
    const result = await client.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`);
    await client.query('COMMIT');
    const indexes = [];
    collectIndexes(result.rows[0]['QUERY PLAN'][0].Plan, indexes);
    return indexes.includes(expectedIndex);
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

function collectIndexes(plan, indexes) {
  if (plan['Index Name']) indexes.push(plan['Index Name']);
  for (const child of plan.Plans || []) collectIndexes(child, indexes);
}

async function seedPlanFacts(pool) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.system_scope','migration',true)");
    await client.query(`
      INSERT INTO organizations (id,name,status,created_at,updated_at)
      VALUES ('org_plan','索引计划测试机构','active',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
    `);
    await client.query(`
      INSERT INTO users (id,organization_id,username,password_hash,display_name,status,created_at,updated_at)
      VALUES ('user_plan','org_plan','user_plan','hash','计划测试用户','active',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
    `);
    await client.query(`
      INSERT INTO enterprises (id,organization_id,name,taxpayer_identifier,status,created_at,updated_at)
      SELECT 'ent_plan_'||number,'org_plan','企业'||number,'tax_plan_'||number,'active',
             CURRENT_TIMESTAMP,CURRENT_TIMESTAMP-(number||' seconds')::interval
      FROM generate_series(1,1000) AS number
    `);
    await client.query(`
      INSERT INTO tickets (id,organization_id,enterprise_id,created_by,type,status,reason,created_at,updated_at)
      SELECT 'ticket_plan_'||number,'org_plan','ent_plan_'||((number % 20)+1),'user_plan','service','open','plan',
             CURRENT_TIMESTAMP,CURRENT_TIMESTAMP-(number||' seconds')::interval
      FROM generate_series(1,1000) AS number
    `);
    await client.query(`
      INSERT INTO approval_instances (
        id,organization_id,enterprise_id,business_type,business_id,current_state,submitted_by,
        idempotency_key,version,created_at,updated_at
      ) SELECT 'approval_plan_'||number,'org_plan','ent_plan_'||((number % 20)+1),'voucher','business_'||number,
               'pending_review','user_plan','idempotency_'||number,1,
               CURRENT_TIMESTAMP-(number||' seconds')::interval,CURRENT_TIMESTAMP
        FROM generate_series(1,1000) AS number
    `);
    await client.query(`
      INSERT INTO formal_service_records (
        organization_id,collection_key,record_id,enterprise_id,account_book_id,status,payload_json,created_at,updated_at
      ) SELECT 'org_plan','accountingVoucherEntries','formal_plan_'||number,'ent_plan_'||((number % 20)+1),
               'book_plan','posted','{}',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP-(number||' seconds')::interval
        FROM generate_series(1,1000) AS number
    `);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
