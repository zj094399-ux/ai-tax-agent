import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createPostgresPool } from '../server/db/postgres.js';

export async function repairT83CustomerScope({ pool, execute = false } = {}) {
  const ownPool = pool || await createPostgresPool(process.env);
  const client = await ownPool.connect();
  try {
    await client.query(execute ? 'BEGIN' : 'BEGIN READ ONLY');
    await client.query("SELECT set_config('app.system_scope','migration',true)");
    const candidates = (await client.query(`
      SELECT u.organization_id,u.id AS user_id,p.enterprise_id AS profile_enterprise_id,
        COUNT(DISTINCT c.enterprise_id)::integer AS conversation_enterprise_count,
        MIN(c.enterprise_id) AS conversation_enterprise_id,
        COUNT(DISTINCT a.enterprise_id)::integer AS access_count
      FROM users u
      JOIN user_profiles p ON p.organization_id=u.organization_id AND p.user_id=u.id
      LEFT JOIN conversations c
        ON c.organization_id=u.organization_id
        AND COALESCE((SELECT cp.customer_user_id FROM conversation_profiles cp WHERE cp.conversation_id=c.id),c.created_by)=u.id
      LEFT JOIN user_enterprise_access a
        ON a.organization_id=u.organization_id AND a.user_id=u.id
      WHERE p.legacy_role='customer' AND u.deleted_at IS NULL
      GROUP BY u.organization_id,u.id,p.enterprise_id
      HAVING COUNT(DISTINCT a.enterprise_id)=0
    `)).rows;
    let safe = 0;
    let conflicts = 0;
    for (const row of candidates) {
      const proposedEnterpriseId = row.profile_enterprise_id
        || (Number(row.conversation_enterprise_count) === 1 ? row.conversation_enterprise_id : '');
      if (!proposedEnterpriseId || Number(row.conversation_enterprise_count) > 1) {
        conflicts += 1;
        continue;
      }
      const exists = Boolean((await client.query(`
        SELECT 1 FROM enterprises
        WHERE organization_id=$1 AND id=$2 AND deleted_at IS NULL AND status <> 'deleted'
      `, [row.organization_id, proposedEnterpriseId])).rows[0]);
      if (!exists) {
        conflicts += 1;
        continue;
      }
      safe += 1;
      if (execute) {
        await client.query(`
          INSERT INTO user_enterprise_access
            (id,organization_id,user_id,enterprise_id,access_level,created_at,created_by)
          VALUES ($1,$2,$3,$4,'write',$5,$3)
          ON CONFLICT (organization_id,user_id,enterprise_id) DO NOTHING
        `, [`access_t83_${crypto.randomUUID()}`, row.organization_id, row.user_id,
          proposedEnterpriseId, new Date().toISOString()]);
      }
    }
    const legacyPlatformMappingCount = Number((await client.query(`
      SELECT COALESCE(SUM(jsonb_array_length(
        CASE WHEN jsonb_typeof(settings::jsonb->'platformOps'->'entryMappings')='array'
          THEN settings::jsonb->'platformOps'->'entryMappings' ELSE '[]'::jsonb END
      )),0)::integer AS count
      FROM application_settings
    `)).rows[0]?.count || 0);
    if (execute) await client.query('COMMIT'); else await client.query('ROLLBACK');
    return {
      mode: execute ? 'execute' : 'dry-run',
      modified: execute && safe > 0,
      candidateCustomerCount: candidates.length,
      safeRelationshipCount: safe,
      conflictCustomerCount: conflicts,
      legacyPlatformMappingCount,
      legacyMappingsImported: 0,
      note: legacyPlatformMappingCount
        ? '旧平台映射仅报告；必须由机构确认并通过显式导入后保持暂停。'
        : '未发现旧平台映射。'
    };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
    if (!pool) await ownPool.end();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  console.log(JSON.stringify(await repairT83CustomerScope({
    execute: process.argv.includes('--execute')
  }), null, 2));
}
