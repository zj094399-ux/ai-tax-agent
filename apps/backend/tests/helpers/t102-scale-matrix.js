import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const STAFF_COUNTS = Object.freeze([1, 5]);
const CUSTOMER_COUNTS = Object.freeze([1, 50, 200]);
const QUEUE_STATES = Object.freeze(['empty', 'full']);

export function buildT102ScaleMatrix() {
  return STAFF_COUNTS.flatMap((staffCount) => CUSTOMER_COUNTS.flatMap((customerCount) => (
    QUEUE_STATES.map((queueState) => buildT102ScaleCase({ staffCount, customerCount, queueState }))
  )));
}

export function buildT102ScaleCase({ staffCount, customerCount, queueState }) {
  if (!STAFF_COUNTS.includes(staffCount)) throw new Error('T102_STAFF_COUNT_INVALID');
  if (!CUSTOMER_COUNTS.includes(customerCount)) throw new Error('T102_CUSTOMER_COUNT_INVALID');
  if (!QUEUE_STATES.includes(queueState)) throw new Error('T102_QUEUE_STATE_INVALID');
  const denominator = queueState === 'full' ? customerCount : 0;
  const baselineClicks = denominator * 2;
  const baselineManualInputs = denominator;
  const efficientClicks = denominator === 0 ? 0 : denominator === 1 ? 2 : 3;
  const efficientManualInputs = denominator === 0 ? 0 : denominator === 1 ? 1 : 1;
  const operationStages = denominator === 0 ? 0 : denominator === 1 ? 2 : 3;
  return {
    id: `staff-${staffCount}_customers-${customerCount}_${queueState}`,
    staffCount,
    customerCount,
    queueState,
    viewport: '1440x1000',
    syntheticDataOnly: true,
    searchLabel: `staff-${staffCount}_customers-${customerCount}_${queueState}`,
    longCustomerName: `T102_${staffCount}人_${customerCount}客户_${queueState}_${`staff-${staffCount}_customers-${customerCount}_${queueState}`}_超长客户名称_${'杭州代理记账业务验证'.repeat(6)}`,
    operation: {
      denominator,
      baselineClicks,
      baselineManualInputs,
      efficientClicks,
      efficientManualInputs,
      operationStages,
      expectedClickReductionRate: baselineClicks
        ? Number((1 - (efficientClicks / baselineClicks)).toFixed(4))
        : 0
    }
  };
}

export async function seedT102ScaleCase({
  databasePath,
  organizationId,
  operatorId,
  staffCount,
  customerCount,
  queueState
}) {
  if (!databasePath) throw new Error('T102_ISOLATED_DATABASE_REQUIRED');
  if (!organizationId || !operatorId) throw new Error('T102_SCALE_SCOPE_REQUIRED');
  const specification = buildT102ScaleCase({ staffCount, customerCount, queueState });
  const database = new DatabaseSync(databasePath);
  const prefix = `t102_scale_${crypto.randomUUID().replaceAll('-', '')}`;
  const timestamp = new Date().toISOString();
  const operator = database.prepare(
    'SELECT id,password_hash FROM users WHERE id=? AND organization_id=? AND status=?'
  ).get(operatorId, organizationId, 'active');
  if (!operator?.password_hash) {
    database.close();
    throw new Error('T102_SCALE_OPERATOR_NOT_FOUND');
  }
  const staffIds = [operatorId];
  const enterpriseIds = [];
  const ticketIds = [];
  try {
    database.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; BEGIN');
    for (let index = 1; index < staffCount; index += 1) {
      const staffId = `${prefix}_staff_${index}`;
      database.prepare(
        'INSERT INTO users (id,organization_id,username,password_hash,display_name,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)'
      ).run(staffId, organizationId, staffId, operator.password_hash, `T102 合成财税人员 ${index + 1}`, 'active', timestamp, timestamp);
      database.prepare(
        'INSERT INTO user_profiles (user_id,organization_id,legacy_role,role_label,company,enterprise_id,password_changed_at,metadata) VALUES (?,?,?,?,?,?,?,?)'
      ).run(staffId, organizationId, 'service', '财税人员', 'T102 隔离规模机构', null, timestamp, JSON.stringify({ syntheticFixture: true, scaleCaseId: specification.id }));
      database.prepare(
        'INSERT INTO rbac_user_roles (organization_id,user_id,role_id,created_at,created_by) VALUES (?,?,?,?,?)'
      ).run(organizationId, staffId, 'rbac_role_finance_operator', timestamp, operatorId);
      staffIds.push(staffId);
    }

    for (let index = 0; index < customerCount; index += 1) {
      const enterpriseId = `${prefix}_enterprise_${index}`;
      const customerName = index === customerCount - 1
        ? specification.longCustomerName
        : `T102 ${specification.searchLabel} 客户 ${String(index + 1).padStart(3, '0')}`;
      database.prepare(
        'INSERT INTO enterprises (id,organization_id,name,taxpayer_identifier,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?)'
      ).run(enterpriseId, organizationId, customerName, enterpriseId, 'active', timestamp, timestamp);
      database.prepare(
        'INSERT INTO enterprise_profiles (enterprise_id,organization_id,metadata) VALUES (?,?,?)'
      ).run(enterpriseId, organizationId, JSON.stringify({
        responsibleUserId: operatorId,
        collaboratorUserIds: staffIds.filter((staffId) => staffId !== operatorId),
        syntheticFixture: true,
        scaleCaseId: specification.id
      }));
      enterpriseIds.push(enterpriseId);
      for (const staffId of staffIds) {
        database.prepare(
          'INSERT INTO user_enterprise_access (id,organization_id,user_id,enterprise_id,access_level,created_at,created_by) VALUES (?,?,?,?,?,?,?)'
        ).run(`${prefix}_access_${index}_${staffId}`, organizationId, staffId, enterpriseId, 'write', timestamp, operatorId);
      }
      if (queueState === 'full') {
        const ticketId = `${prefix}_ticket_${index}`;
        database.prepare(
          'INSERT INTO tickets (id,organization_id,enterprise_id,created_by,type,status,reason,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)'
        ).run(ticketId, organizationId, enterpriseId, operatorId, 'human_handoff', 'open', 'T102 隔离规模矩阵普通咨询', timestamp, timestamp);
        database.prepare(
          'INSERT INTO ticket_profiles (ticket_id,organization_id,enterprise_id,status_label,version,metadata) VALUES (?,?,?,?,?,?)'
        ).run(ticketId, organizationId, enterpriseId, '待处理', 1, JSON.stringify({ priority: 'normal', typeLabel: specification.searchLabel, syntheticFixture: true, scaleCaseId: specification.id }));
        ticketIds.push(ticketId);
      }
    }
    database.exec('COMMIT');
    return { ...specification, organizationId, operatorId, staffIds, enterpriseIds, ticketIds, createdAt: timestamp };
  } catch (error) {
    try { database.exec('ROLLBACK'); } catch {}
    throw error;
  } finally {
    database.close();
  }
}

export async function cleanupT102ScaleCase({ databasePath, manifest }) {
  if (!databasePath || !manifest) throw new Error('T102_SCALE_CLEANUP_INPUT_REQUIRED');
  const database = new DatabaseSync(databasePath);
  const staffToDelete = manifest.staffIds.filter((id) => id !== manifest.operatorId);
  const removeByIds = (table, column, ids) => {
    if (!ids.length) return;
    const placeholders = ids.map(() => '?').join(',');
    database.prepare(`DELETE FROM ${table} WHERE ${column} IN (${placeholders})`).run(...ids);
  };
  try {
    database.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; BEGIN');
    removeByIds('ticket_events', 'ticket_id', manifest.ticketIds);
    removeByIds('audit_logs', 'resource_id', manifest.ticketIds);
    removeByIds('ticket_profiles', 'ticket_id', manifest.ticketIds);
    removeByIds('tickets', 'id', manifest.ticketIds);
    removeByIds('user_enterprise_access', 'enterprise_id', manifest.enterpriseIds);
    removeByIds('enterprise_profiles', 'enterprise_id', manifest.enterpriseIds);
    removeByIds('enterprises', 'id', manifest.enterpriseIds);
    removeByIds('rbac_user_roles', 'user_id', staffToDelete);
    removeByIds('user_profiles', 'user_id', staffToDelete);
    removeByIds('users', 'id', staffToDelete);
    database.exec('COMMIT');
  } catch (error) {
    try { database.exec('ROLLBACK'); } catch {}
    throw error;
  } finally {
    database.close();
  }
}
