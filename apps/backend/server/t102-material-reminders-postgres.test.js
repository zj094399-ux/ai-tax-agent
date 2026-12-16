import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import { createPostgresPool, getPostgresConfig, hasPostgresConnectionConfig } from './db/postgres.js';
import { applyPostgresMigrations } from './db/postgres-schema.js';
import { PostgresTaskOsRepository } from './repositories/postgres-task-os-repository.js';
import { sendMaterialReminder } from './task-os/material-reminders.js';

test('T102 PostgreSQL atomically persists material reminder metadata, audit and task CAS', async (t) => {
  if (!hasPostgresConnectionConfig(getPostgresConfig())) return t.skip('postgres connection is not configured');
  const pool = await createPostgresPool(process.env);
  const suffix = crypto.randomUUID().replaceAll('-', '');
  const ids = {
    organization: `org_t102_reminder_${suffix}`,
    enterprise: `ent_t102_reminder_${suffix}`,
    operator: `operator_t102_reminder_${suffix}`,
    customer: `customer_t102_reminder_${suffix}`,
    access: `access_t102_reminder_${suffix}`,
    conversation: `conversation_t102_reminder_${suffix}`,
    task: `task_t102_reminder_${suffix}`
  };
  const timestamp = new Date().toISOString();
  try {
    await applyPostgresMigrations(pool);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.system_scope', 'migration', true)");
      await client.query('INSERT INTO organizations (id,name,status,created_at,updated_at) VALUES ($1,$2,$3,$4,$4)', [ids.organization, 'T102 synthetic reminder agency', 'active', timestamp]);
      await client.query('INSERT INTO enterprises (id,organization_id,name,taxpayer_identifier,status,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$6)', [ids.enterprise, ids.organization, 'T102 synthetic reminder customer', suffix, 'active', timestamp]);
      for (const [id, label] of [[ids.operator, 'operator'], [ids.customer, 'customer']]) {
        await client.query('INSERT INTO users (id,organization_id,username,password_hash,display_name,status,created_at,updated_at) VALUES ($1,$2,$1,$3,$4,$5,$6,$6)', [id, ids.organization, 'not-a-login-secret', `T102 synthetic ${label}`, 'active', timestamp]);
      }
      await client.query('INSERT INTO user_enterprise_access (id,organization_id,user_id,enterprise_id,access_level,created_at,created_by) VALUES ($1,$2,$3,$4,$5,$6,$3)', [ids.access, ids.organization, ids.operator, ids.enterprise, 'write', timestamp]);
      await client.query("INSERT INTO conversations (id,organization_id,enterprise_id,created_by,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'active',$5,$5)", [ids.conversation, ids.organization, ids.enterprise, ids.customer, timestamp]);
      await client.query("INSERT INTO conversation_profiles (conversation_id,organization_id,enterprise_id,customer_user_id,customer_snapshot,current_intent,workflow_state,metadata) VALUES ($1,$2,$3,$4,'{}','idle','','{}')", [ids.conversation, ids.organization, ids.enterprise, ids.customer]);
      await client.query(`
        INSERT INTO tax_tasks (
          id,organization_id,enterprise_id,type,title,summary,status,status_label,
          source,source_message,created_by,reviewed_by,reviewed_at,idempotency_key,
          version,created_at,updated_at,state_model_version,task_state_json,
          state_projection_status,configuration_snapshot_json,t80_workflow_state_json
        ) VALUES ($1,$2,$3,'tax','资料收集','合成资料收集','processing','处理中',
          't102_test','',$4,NULL,NULL,$5,4,$6,$6,'v2',$7,'v2_active','{}','{}')
      `, [ids.task, ids.organization, ids.enterprise, ids.operator, `t102:reminder:${suffix}`, timestamp, JSON.stringify({ mainStatus: 'processing', businessStage: 'material_collection', isFormalResult: false })]);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }

    const repository = new PostgresTaskOsRepository(pool);
    const repositoryContext = { actorId: ids.operator, organizationId: ids.organization, roles: ['organization_admin'], permissions: ['ticket.update', 'conversation.write'] };
    const before = await repository.loadMutationStore(repositoryContext, ids.task);
    const after = structuredClone(before);
    const result = sendMaterialReminder(after, {
      actorUserId: ids.operator,
      organizationId: ids.organization,
      roles: ['organization_admin'],
      permissions: ['ticket.update', 'conversation.write'],
      allowedEnterpriseIds: [ids.enterprise],
      sessionId: `auth_${suffix}`,
      requestId: `request_${suffix}`
    }, {
      taskId: ids.task,
      idempotencyKey: `material-reminder:${suffix}:task`
    });
    await repository.persistMutation(before, after);
    await assert.rejects(
      () => repository.persistMutation(before, after),
      (error) => error.code === 'STORE_VERSION_CONFLICT'
    );

    assert.equal(result.delivery.status, 'delivered');
    const task = await pool.query('SELECT version,task_state_json FROM tax_tasks WHERE id=$1', [ids.task]);
    assert.equal(task.rows[0].version, 5);
    assert.match(JSON.stringify(task.rows[0].task_state_json), /material_collection/);
    const message = await pool.query('SELECT message.content,metadata.metadata FROM messages message JOIN message_metadata metadata ON metadata.message_id=message.id WHERE message.conversation_id=$1', [ids.conversation]);
    assert.equal(message.rows.length, 1);
    assert.match(JSON.stringify(message.rows[0].metadata), /material_reminder/);
    assert.match(JSON.stringify(message.rows[0].metadata), /delivered/);
    const audit = await pool.query("SELECT action,details FROM audit_logs WHERE organization_id=$1 AND resource_id=$2 AND action='material_reminder:sent'", [ids.organization, ids.task]);
    assert.equal(audit.rows.length, 1);
    assert.equal(JSON.stringify(audit.rows[0].details).includes(ids.customer), false);
  } finally {
    await cleanup(pool, ids);
    await pool.end();
  }
});

async function cleanup(pool, ids) {
  await pool.query("SELECT set_config('app.system_scope', 'migration', false)").catch(() => {});
  for (const [table, column, values] of [
    ['audit_logs', 'organization_id', [ids.organization]],
    ['message_metadata', 'organization_id', [ids.organization]],
    ['messages', 'organization_id', [ids.organization]],
    ['conversation_profiles', 'organization_id', [ids.organization]],
    ['conversations', 'organization_id', [ids.organization]],
    ['tax_tasks', 'organization_id', [ids.organization]],
    ['user_enterprise_access', 'organization_id', [ids.organization]],
    ['users', 'organization_id', [ids.organization]],
    ['enterprises', 'organization_id', [ids.organization]],
    ['organizations', 'id', [ids.organization]]
  ]) {
    await pool.query(`DELETE FROM ${table} WHERE ${column}=ANY($1::text[])`, [values]).catch(() => {});
  }
}
