import { DatabaseSync } from 'node:sqlite';
import pg from 'pg';
import { createTaskStateV2 } from '../../../../packages/api-contract/src/task-state-v2.js';

export async function seedT102QueueFixture({ databasePath, databaseUrl, organizationId, operatorId, count = 50, sampleLabel = '合成' }) {
  if (!databasePath && !databaseUrl) throw new Error('T102_ISOLATED_DATABASE_REQUIRED');
  if (![1, 50, 200].includes(count)) throw new Error('T102_SAMPLE_SIZE_INVALID');
  const sqlite = databasePath ? new DatabaseSync(databasePath) : null;
  const client = sqlite ? null : new pg.Client({ connectionString: databaseUrl });
  if (client) await client.connect();
  const query = async (sql, values = []) => {
    if (sqlite) return sqlite.prepare(sql).run(...values);
    let index = 0;
    return client.query(sql.replaceAll('?', () => `$${++index}`), values);
  };
  const prefix = `t102_batch_${Date.now()}`;
  const timestamp = new Date().toISOString();
  const ticketIds = [];
  try {
    if (sqlite) sqlite.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000');
    await query('BEGIN');
    for (let index = 0; index < count; index += 1) {
      const enterpriseId = `${prefix}_enterprise_${index}`;
      const ticketId = `${prefix}_ticket_${index}`;
      await query('INSERT INTO enterprises (id,organization_id,name,taxpayer_identifier,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?)', [enterpriseId, organizationId, `T102 ${sampleLabel}客户 ${String(index).padStart(3, '0')}`, enterpriseId, 'active', timestamp, timestamp]);
      await query('INSERT INTO user_enterprise_access (id,organization_id,user_id,enterprise_id,access_level,created_at,created_by) VALUES (?,?,?,?,?,?,?)', [`${prefix}_access_${index}`, organizationId, operatorId, enterpriseId, 'write', timestamp, operatorId]);
      await query('INSERT INTO tickets (id,organization_id,enterprise_id,created_by,type,status,reason,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)', [ticketId, organizationId, enterpriseId, operatorId, 'human_handoff', 'open', 'T102 合成普通咨询', timestamp, timestamp]);
      await query('INSERT INTO ticket_profiles (ticket_id,organization_id,enterprise_id,status_label,version,metadata) VALUES (?,?,?,?,?,?)', [ticketId, organizationId, enterpriseId, '待处理', 1, JSON.stringify({ priority: 'normal', typeLabel: '客户咨询' })]);
      ticketIds.push(ticketId);
    }
    await query('COMMIT');
    return ticketIds;
  } catch (cause) {
    await query('ROLLBACK');
    throw cause;
  } finally {
    if (sqlite) sqlite.close();
    if (client) await client.end();
  }
}

export async function seedT102PreparationFixture({ databasePath, databaseUrl, organizationId, operatorId, customerId, count = 50 }) {
  if (!databasePath && !databaseUrl) throw new Error('T102_ISOLATED_DATABASE_REQUIRED');
  if (!customerId) throw new Error('T102_CUSTOMER_REQUIRED');
  if (![1, 50, 200].includes(count)) throw new Error('T102_SAMPLE_SIZE_INVALID');
  const sqlite = databasePath ? new DatabaseSync(databasePath) : null;
  const client = sqlite ? null : new pg.Client({ connectionString: databaseUrl });
  if (client) await client.connect();
  const query = async (sql, values = []) => {
    if (sqlite) return sqlite.prepare(sql).run(...values);
    let index = 0;
    return client.query(sql.replaceAll('?', () => `$${++index}`), values);
  };
  const prefix = `t102_prepare_${Date.now()}`;
  const timestamp = new Date().toISOString();
  const taskIds = [];
  const credentialRow = sqlite
    ? sqlite.prepare('SELECT password_hash FROM users WHERE id=?').get(customerId)
    : (await client.query('SELECT password_hash FROM users WHERE id=$1', [customerId])).rows[0];
  if (!credentialRow?.password_hash) throw new Error('T102_CUSTOMER_CREDENTIAL_SOURCE_REQUIRED');
  const taskState = createTaskStateV2({
    lifecycleType: 'periodic_service',
    businessStage: 'period_plan',
    mainStatus: 'created'
  });
  try {
    if (sqlite) sqlite.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000');
    await query('BEGIN');
    for (let index = 0; index < count; index += 1) {
      const enterpriseId = `${prefix}_enterprise_${index}`;
      const taskId = `${prefix}_task_${index}`;
      const conversationId = `${prefix}_conversation_${index}`;
      const syntheticCustomerId = `${prefix}_customer_${index}`;
      await query('INSERT INTO enterprises (id,organization_id,name,taxpayer_identifier,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?)', [enterpriseId, organizationId, `T102 批量准备客户 ${String(index).padStart(3, '0')}`, enterpriseId, 'active', timestamp, timestamp]);
      await query('INSERT INTO user_enterprise_access (id,organization_id,user_id,enterprise_id,access_level,created_at,created_by) VALUES (?,?,?,?,?,?,?)', [`${prefix}_access_${index}`, organizationId, operatorId, enterpriseId, 'write', timestamp, operatorId]);
      await query('INSERT INTO users (id,organization_id,username,password_hash,display_name,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)', [syntheticCustomerId, organizationId, syntheticCustomerId, credentialRow.password_hash, `T102 合成客户账号 ${String(index).padStart(3, '0')}`, 'active', timestamp, timestamp]);
      await query('INSERT INTO user_profiles (user_id,organization_id,legacy_role,role_label,company,enterprise_id,password_changed_at,metadata) VALUES (?,?,?,?,?,?,?,?)', [syntheticCustomerId, organizationId, 'customer', '企业客户', `T102 批量准备客户 ${String(index).padStart(3, '0')}`, enterpriseId, timestamp, '{}']);
      await query('INSERT INTO user_enterprise_access (id,organization_id,user_id,enterprise_id,access_level,created_at,created_by) VALUES (?,?,?,?,?,?,?)', [`${prefix}_customer_access_${index}`, organizationId, syntheticCustomerId, enterpriseId, 'write', timestamp, operatorId]);
      await query("INSERT INTO conversations (id,organization_id,enterprise_id,created_by,status,created_at,updated_at) VALUES (?,?,?,?,'active',?,?)", [conversationId, organizationId, enterpriseId, syntheticCustomerId, timestamp, timestamp]);
      await query("INSERT INTO conversation_profiles (conversation_id,organization_id,enterprise_id,customer_user_id,customer_snapshot,current_intent,workflow_state,metadata) VALUES (?,?,?,?,?,'idle','',?)", [conversationId, organizationId, enterpriseId, syntheticCustomerId, '{}', '{}']);
      await query('INSERT INTO tax_tasks (id,organization_id,enterprise_id,type,title,summary,status,status_label,source,source_message,created_by,idempotency_key,version,state_model_version,task_state_json,state_projection_status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)', [taskId, organizationId, enterpriseId, 'tax', `T102 申报资料准备 ${String(index).padStart(3, '0')}`, '隔离合成资料准备任务', 'created', '待处理', 't102_synthetic', '', operatorId, `${prefix}_idempotency_${index}`, 1, 'v2', JSON.stringify(taskState), 'v2_active', timestamp, timestamp]);
      taskIds.push(taskId);
    }
    await query('COMMIT');
    return taskIds;
  } catch (cause) {
    await query('ROLLBACK');
    throw cause;
  } finally {
    if (sqlite) sqlite.close();
    if (client) await client.end();
  }
}
