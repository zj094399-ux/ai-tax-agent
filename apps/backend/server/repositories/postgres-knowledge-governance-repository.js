export class PostgresKnowledgeGovernanceRepository {
  constructor(pool) {
    this.pool = pool;
  }

  async loadStore(context) {
    const client = await this.pool.connect();
    try {
      await beginTenantRead(client, context.organizationId);
      const enterpriseScope = enterpriseScopeFor(context);
      const organizations = await client.query(
        'SELECT id,status,deleted_at FROM organizations WHERE id=$1',
        [context.organizationId]
      );
      const enterprises = await client.query(`
        SELECT id,organization_id,status,deleted_at
        FROM enterprises
        WHERE organization_id=$1 AND deleted_at IS NULL AND ${enterpriseScope.clause}
      `, enterpriseScope.values);
      const access = await client.query(
        'SELECT id,organization_id,user_id,enterprise_id,access_level,created_at,created_by FROM user_enterprise_access WHERE organization_id=$1 AND user_id=$2',
        [context.organizationId, context.actorId]
      );
      const records = await client.query(`
        SELECT collection_key,payload_json
        FROM formal_service_records
        WHERE organization_id=$1
          AND collection_key = ANY($2::text[])
          AND (${enterpriseScope.recordClause})
        ORDER BY updated_at DESC, record_id ASC
      `, [context.organizationId, ['knowledgeSources', 'knowledgeSourceVersions', 'knowledgeReferences'], ...enterpriseScope.recordValues]);
      await client.query('COMMIT');
      const state = { knowledgeSources: [], knowledgeSourceVersions: [], knowledgeReferences: [] };
      for (const row of records.rows) state[row.collection_key].push(parseObject(row.payload_json));
      return {
        organizations: organizations.rows.map((row) => ({ id: row.id, status: row.status, deletedAt: row.deleted_at })),
        enterprises: enterprises.rows.map((row) => ({ id: row.id, organizationId: row.organization_id, status: row.status, deletedAt: row.deleted_at })),
        userEnterpriseAccess: access.rows.map((row) => ({
          id: row.id,
          organizationId: row.organization_id,
          userId: row.user_id,
          enterpriseId: row.enterprise_id,
          accessLevel: row.access_level,
          createdAt: row.created_at,
          createdBy: row.created_by
        })),
        auditLogs: [],
        ...state
      };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async persist(before, after, context) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [context.organizationId]);
      for (const collection of ['knowledgeSources', 'knowledgeSourceVersions', 'knowledgeReferences']) {
        const previous = new Map((before[collection] || []).map((record) => [recordId(collection, record), record]));
        for (const record of after[collection] || []) {
          if ((record.organizationId || record.tenantId) !== context.organizationId) throw codedError('KNOWLEDGE_SCOPE_DENIED');
          const prior = previous.get(recordId(collection, record));
          if (prior && JSON.stringify(prior) === JSON.stringify(record)) continue;
          await upsertRecord(client, collection, record, prior?.updatedAt || prior?.createdAt || null);
        }
      }
      for (const audit of after.auditLogs || []) {
        if (!(before.auditLogs || []).some((item) => item.id === audit.id)) await insertAudit(client, audit);
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
}

function enterpriseScopeFor(context) {
  const elevated = (context.roles || []).some((role) => ['system_admin', 'organization_admin'].includes(role));
  if (elevated) return { clause: 'TRUE', values: [context.organizationId], recordClause: 'TRUE', recordValues: [] };
  return {
    clause: `EXISTS (
      SELECT 1 FROM user_enterprise_access access
      WHERE access.organization_id=enterprises.organization_id
        AND access.enterprise_id=enterprises.id AND access.user_id=$2
    )`,
    values: [context.organizationId, context.actorId],
    recordClause: `(
      enterprise_id IS NULL OR EXISTS (
        SELECT 1 FROM user_enterprise_access access
        WHERE access.organization_id=formal_service_records.organization_id
          AND access.enterprise_id=formal_service_records.enterprise_id AND access.user_id=$3
      )
    )`,
    recordValues: [context.actorId]
  };
}

async function beginTenantRead(client, organizationId) {
  await client.query('BEGIN READ ONLY');
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [organizationId]);
}

async function upsertRecord(client, collection, record, expectedUpdatedAt) {
  const id = recordId(collection, record);
  const values = [
    record.organizationId || record.tenantId,
    collection,
    id,
    record.enterpriseId || null,
    record.accountBookId || null,
    record.status || '',
    JSON.stringify(record),
    record.createdAt,
    record.updatedAt || record.createdAt,
    expectedUpdatedAt
  ];
  const result = await client.query(`
    INSERT INTO formal_service_records (
      organization_id, collection_key, record_id, enterprise_id, account_book_id,
      status, payload_json, created_at, updated_at
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
    ON CONFLICT (organization_id, collection_key, record_id) DO UPDATE SET
      enterprise_id=EXCLUDED.enterprise_id,
      account_book_id=EXCLUDED.account_book_id,
      status=EXCLUDED.status,
      payload_json=EXCLUDED.payload_json,
      updated_at=EXCLUDED.updated_at
    WHERE formal_service_records.updated_at=$10
  `, values);
  if (result.rowCount !== 1) throw codedError('KNOWLEDGE_SOURCE_VERSION_CONFLICT');
}

async function insertAudit(client, audit) {
  await client.query(`
    INSERT INTO audit_logs (
      id, organization_id, enterprise_id, actor_user_id, session_id, action,
      resource_type, resource_id, result, ip_address, user_agent, request_id, details, created_at
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
    ON CONFLICT (id) DO NOTHING
  `, [
    audit.id, audit.organizationId || audit.tenantId, audit.enterpriseId || null,
    audit.actorUserId || audit.actorId, audit.sessionId || null, audit.action,
    audit.resourceType || 'knowledge_source', audit.resourceId || null, audit.result || 'success',
    audit.ipAddress || '', audit.userAgent || '', audit.requestId || '',
    typeof audit.detail === 'string' ? audit.detail : JSON.stringify(audit.detail || {}), audit.createdAt
  ]);
}

function recordId(collection, record) {
  const field = {
    knowledgeSources: 'knowledgeSourceId',
    knowledgeSourceVersions: 'knowledgeVersionId',
    knowledgeReferences: 'referenceId'
  }[collection];
  const value = record[field] || record.id;
  if (!value) throw codedError('KNOWLEDGE_RECORD_ID_REQUIRED');
  return String(value);
}

function parseObject(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  try { return JSON.parse(value || '{}'); } catch { return {}; }
}

function codedError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}
