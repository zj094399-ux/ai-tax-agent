import { pathToFileURL } from 'node:url';

import { createPostgresPool } from '../server/db/postgres.js';

async function main(environment = process.env) {
  if (environment.NODE_ENV !== 'test' || environment.ZHANGLING_DEPLOYMENT_TARGET !== 'local-capacity') {
    throw new Error('CAPACITY_APPROVAL_SEED_ENVIRONMENT_BLOCKED');
  }
  const approvalId = environment.CAPACITY_APPROVAL_ID || 'capacity_approval_race';
  const organizationId = environment.CAPACITY_ORGANIZATION_ID || 'tenant_capacity';
  const enterpriseId = environment.CAPACITY_ENTERPRISE_ID || 'enterprise_capacity';
  const submittedBy = environment.CAPACITY_APPROVAL_SUBMITTED_BY || 'user_tenant_capacity_customer';
  const timestamp = new Date().toISOString();
  const pool = await createPostgresPool(environment);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.system_scope', 'migration', true)");
    const inserted = await client.query(`
      INSERT INTO approval_instances (
        id, organization_id, enterprise_id, business_type, business_id, current_state,
        submitted_by, submitted_at, review_comment, idempotency_key, version, created_at, updated_at
      ) VALUES ($1,$2,$3,'vat_declaration',$4,'pending_review',$5,$6,'',$7,1,$6,$6)
      ON CONFLICT (id) DO NOTHING
    `, [approvalId, organizationId, enterpriseId, `capacity-business-${approvalId}`, submittedBy,
      timestamp, `capacity-idempotency-${approvalId}`]);
    if (inserted.rowCount !== 1) throw new Error('CAPACITY_APPROVAL_ALREADY_EXISTS');
    await client.query('COMMIT');
    process.stdout.write(`${JSON.stringify({ approvalId, version: 1, state: 'pending_review' })}\n`);
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
    await pool.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    process.stderr.write(`${error.code || error.message || 'CAPACITY_APPROVAL_SEED_FAILED'}\n`);
    process.exitCode = 1;
  });
}
