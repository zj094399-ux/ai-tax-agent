import { pathToFileURL } from 'node:url';

import { createPostgresPool } from '../server/db/postgres.js';
import { evaluateApprovalRace, evaluateWriteIntegrity } from './capacity-integrity.mjs';

export async function verifyCapacityIntegrity(environment = process.env) {
  assertLocalCapacityEnvironment(environment);
  const kind = requiredChoice(environment.CAPACITY_VERIFY_KIND, ['consultation', 'upload', 'approval']);
  const pool = await createPostgresPool(environment);
  try {
    if (kind === 'approval') return verifyApproval(pool, environment);
    return verifyWrite(pool, environment, kind);
  } finally {
    await pool.end();
  }
}

async function verifyWrite(pool, environment, kind) {
  const expected = positiveInteger(environment.CAPACITY_EXPECTED_WRITES, 'CAPACITY_EXPECTED_WRITES');
  const runId = safeRunId(environment.CAPACITY_RUN_ID);
  const organizationId = environment.CAPACITY_ORGANIZATION_ID || 'tenant_capacity';
  const enterpriseId = environment.CAPACITY_ENTERPRISE_ID || 'enterprise_capacity';
  const client = await pool.connect();
  try {
    await client.query('BEGIN READ ONLY');
    await client.query("SELECT set_config('app.system_scope', 'migration', true)");
    const result = kind === 'consultation'
      ? await consultationFacts(client, { expected, runId, organizationId, enterpriseId })
      : await uploadFacts(client, { expected, runId, organizationId, enterpriseId });
    await client.query('COMMIT');
    const evaluation = evaluateWriteIntegrity(result);
    return { kind, runId, ...result, evaluation };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function consultationFacts(client, scope) {
  const result = await client.query(`
    WITH matched AS (
      SELECT message.*, profile.customer_user_id
      FROM messages message
      LEFT JOIN conversation_profiles profile
        ON profile.conversation_id = message.conversation_id
      WHERE message.content LIKE $1
    )
    SELECT
      $2::integer AS expected,
      COUNT(*)::integer AS matched,
      COUNT(DISTINCT created_by)::integer AS distinct_users,
      COUNT(DISTINCT conversation_id)::integer AS distinct_conversations,
      COUNT(*) FILTER (WHERE
        organization_id <> $3 OR enterprise_id <> $4 OR role <> 'user'
        OR created_by <> 'capacity_customer_' || split_part(content, ':', 3)
        OR conversation_id <> 'capacity_session_' || split_part(content, ':', 3)
        OR customer_user_id IS DISTINCT FROM created_by
      )::integer AS scope_violations,
      (COUNT(*) - COUNT(DISTINCT content))::integer AS duplicates
    FROM matched
  `, [`${scope.runId}:consultation:%`, scope.expected, scope.organizationId, scope.enterpriseId]);
  return mapWriteRow(result.rows[0]);
}

async function uploadFacts(client, scope) {
  const pattern = `^${scope.runId}-upload-([0-9]+)-[0-9]+\\.png$`;
  const result = await client.query(`
    WITH matched AS (
      SELECT attachment.*, profile.customer_user_id,
        substring(attachment.file_name from $2) AS user_index
      FROM chat_attachments attachment
      LEFT JOIN conversation_profiles profile
        ON profile.conversation_id = attachment.conversation_id
      WHERE attachment.file_name LIKE $1
    )
    SELECT
      $3::integer AS expected,
      COUNT(*)::integer AS matched,
      COUNT(DISTINCT uploaded_by)::integer AS distinct_users,
      COUNT(DISTINCT conversation_id)::integer AS distinct_conversations,
      COUNT(*) FILTER (WHERE
        organization_id <> $4 OR enterprise_id <> $5 OR user_index IS NULL
        OR uploaded_by <> 'capacity_customer_' || user_index
        OR conversation_id <> 'capacity_session_' || user_index
        OR customer_user_id IS DISTINCT FROM uploaded_by
      )::integer AS scope_violations,
      (COUNT(*) - COUNT(DISTINCT file_name))::integer AS duplicates
    FROM matched
  `, [`${scope.runId}-upload-%`, pattern, scope.expected, scope.organizationId, scope.enterpriseId]);
  return mapWriteRow(result.rows[0]);
}

async function verifyApproval(pool, environment) {
  const concurrency = positiveInteger(environment.CAPACITY_APPROVAL_CONCURRENCY, 'CAPACITY_APPROVAL_CONCURRENCY');
  const approvalId = safeIdentifier(environment.CAPACITY_APPROVAL_ID || 'capacity_approval_race');
  const organizationId = environment.CAPACITY_ORGANIZATION_ID || 'tenant_capacity';
  const client = await pool.connect();
  try {
    await client.query('BEGIN READ ONLY');
    await client.query("SELECT set_config('app.system_scope', 'migration', true)");
    const facts = await client.query(`
      SELECT approval.current_state, approval.version,
        (SELECT COUNT(*)::integer FROM approval_events event
          WHERE event.organization_id = approval.organization_id
            AND event.approval_id = approval.id AND event.to_state = 'approved') AS approved_events,
        (SELECT COUNT(*)::integer FROM audit_logs audit
          WHERE audit.organization_id = approval.organization_id
            AND audit.resource_type = 'approval' AND audit.resource_id = approval.id
            AND audit.action = 'approval:approved' AND audit.result = 'success') AS approved_audits
      FROM approval_instances approval
      WHERE approval.organization_id = $1 AND approval.id = $2
    `, [organizationId, approvalId]);
    await client.query('COMMIT');
    if (facts.rows.length !== 1) throw new Error('CAPACITY_APPROVAL_NOT_FOUND');
    const row = facts.rows[0];
    const result = {
      concurrency,
      successes: nonNegativeInteger(environment.CAPACITY_APPROVAL_SUCCESSES),
      conflicts: nonNegativeInteger(environment.CAPACITY_APPROVAL_CONFLICTS),
      unexpected: nonNegativeInteger(environment.CAPACITY_APPROVAL_UNEXPECTED),
      approvalState: row.current_state,
      approvalVersion: Number(row.version),
      approvedEvents: Number(row.approved_events),
      approvedAudits: Number(row.approved_audits)
    };
    return { kind: 'approval', approvalId, ...result, evaluation: evaluateApprovalRace(result) };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

function mapWriteRow(row = {}) {
  return {
    expected: Number(row.expected || 0),
    matched: Number(row.matched || 0),
    distinctUsers: Number(row.distinct_users || 0),
    distinctConversations: Number(row.distinct_conversations || 0),
    scopeViolations: Number(row.scope_violations || 0),
    duplicates: Number(row.duplicates || 0)
  };
}

function assertLocalCapacityEnvironment(environment) {
  if (environment.NODE_ENV !== 'test' || environment.ZHANGLING_DEPLOYMENT_TARGET !== 'local-capacity') {
    throw new Error('CAPACITY_VERIFY_ENVIRONMENT_BLOCKED');
  }
}

function requiredChoice(value, choices) {
  const normalized = String(value || '');
  if (!choices.includes(normalized)) throw new Error('CAPACITY_VERIFY_KIND_INVALID');
  return normalized;
}

function safeRunId(value) {
  const normalized = String(value || '').trim();
  if (!/^[a-z0-9-]{1,80}$/i.test(normalized)) throw new Error('CAPACITY_RUN_ID_INVALID');
  return normalized;
}

function safeIdentifier(value) {
  const normalized = String(value || '').trim();
  if (!/^[a-z0-9_-]{1,120}$/i.test(normalized)) throw new Error('CAPACITY_IDENTIFIER_INVALID');
  return normalized;
}

function positiveInteger(value, name) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) throw new Error(`${name}_INVALID`);
  return parsed;
}

function nonNegativeInteger(value) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) throw new Error('CAPACITY_RACE_COUNT_INVALID');
  return parsed;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = await verifyCapacityIntegrity();
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    if (!result.evaluation.passed) process.exitCode = 1;
  } catch (error) {
    process.stderr.write(`${error.code || error.message || 'CAPACITY_VERIFY_FAILED'}\n`);
    process.exitCode = 1;
  }
}
