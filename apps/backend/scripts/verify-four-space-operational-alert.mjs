import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

import { createPostgresPool } from '../server/db/postgres.js';

const ALERT_ID = 'alert_t38_synthetic_runtime';
const EXPECTED_ACTIONS = new Set(['claimed', 'closed', 'reopened']);

export async function verifyFourSpaceOperationalAlert(environment = process.env) {
  if (
    environment.NODE_ENV !== 'test'
    || environment.ZHANGLING_DEPLOYMENT_TARGET !== 'four-space-validation'
  ) {
    throw new Error('FOUR_SPACE_ALERT_VERIFICATION_ENVIRONMENT_BLOCKED');
  }
  const organizationId = environment.SELF_HOSTED_TENANT_ID;
  const pool = await createPostgresPool(environment);
  const client = await pool.connect();
  try {
    await client.query('BEGIN READ ONLY');
    await client.query("SELECT set_config('app.system_scope', 'migration', true)");
    const alertResult = await client.query(
      `SELECT id,organization_id,status,acknowledged_by,closed_by
       FROM operational_alerts
       WHERE id=$1 AND organization_id=$2`,
      [ALERT_ID, organizationId]
    );
    assert.equal(alertResult.rowCount, 1);
    assert.equal(alertResult.rows[0].status, 'open');
    assert.equal(alertResult.rows[0].acknowledged_by, null);
    assert.equal(alertResult.rows[0].closed_by, null);

    const eventResult = await client.query(
      `SELECT organization_id,action,details
       FROM operational_alert_events
       WHERE alert_id=$1
       ORDER BY created_at ASC,id ASC`,
      [ALERT_ID]
    );
    assert.equal(eventResult.rowCount, 4);
    assert.equal(
      eventResult.rows.every((row) => row.organization_id === organizationId),
      true
    );
    assert.deepEqual(
      new Set(eventResult.rows.map((row) => parseDetails(row.details).workflowAction)),
      new Set(['created', ...EXPECTED_ACTIONS])
    );

    const auditResult = await client.query(
      `SELECT organization_id,action,result,request_id,ip_address,user_agent
       FROM audit_logs
       WHERE resource_type='operational_alert'
         AND resource_id=$1
         AND action=ANY($2::text[])`,
      [ALERT_ID, [...EXPECTED_ACTIONS].map((action) => `alert:${action}`)]
    );
    assert.equal(auditResult.rowCount, 3);
    for (const audit of auditResult.rows) {
      assert.equal(audit.organization_id, organizationId);
      assert.equal(audit.result, 'success');
      assert.ok(String(audit.request_id || '').length >= 8);
      assert.ok(String(audit.ip_address || '').length >= 2);
      assert.ok(String(audit.user_agent || '').length >= 2);
    }
    await client.query('COMMIT');
    return {
      ok: true,
      alertId: ALERT_ID,
      status: alertResult.rows[0].status,
      eventCount: eventResult.rowCount,
      auditCount: auditResult.rowCount,
      syntheticDataOnly: true
    };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
    await pool.end();
  }
}

function parseDetails(value) {
  if (value && typeof value === 'object') return value;
  return JSON.parse(value || '{}');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  verifyFourSpaceOperationalAlert().then((result) => {
    process.stdout.write(`${JSON.stringify(result)}\n`);
  }).catch((error) => {
    process.stderr.write(`${error.code || error.message || 'FOUR_SPACE_ALERT_VERIFICATION_FAILED'}\n`);
    process.exitCode = 1;
  });
}
