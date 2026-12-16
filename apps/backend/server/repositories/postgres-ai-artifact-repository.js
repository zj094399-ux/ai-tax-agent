import {
  AI_ARTIFACT_AGENT_TYPES,
  AI_ARTIFACT_OUTPUT_TYPES,
  AI_ARTIFACT_STATUSES
} from '../ai-artifacts/store.js';

const reviewStatuses = Object.freeze(['not_required', 'pending_review', 'approved', 'rejected', 'manual_handoff']);

export class PostgresAiArtifactRepository {
  constructor(pool) {
    this.pool = pool;
  }

  async list(context, options = {}) {
    const page = boundedInteger(options.page, 1, 100000, 'PAGE');
    const pageSize = boundedInteger(options.pageSize, 1, 100, 'PAGE_SIZE');
    const scope = buildScope(context);
    const values = [...scope.values];
    const filters = [];
    appendFilter(filters, values, options.enterpriseId, 'record.enterprise_id', 'ENTERPRISE_ID');
    appendFilter(filters, values, options.accountBookId, 'record.account_book_id', 'ACCOUNT_BOOK_ID');
    appendEnumFilter(filters, values, options.status, 'record.status', Object.values(AI_ARTIFACT_STATUSES), 'AI_ARTIFACT_STATUS');
    appendJsonEnumFilter(filters, values, options.agentType, 'agentType', AI_ARTIFACT_AGENT_TYPES, 'AI_ARTIFACT_AGENT_TYPE');
    appendJsonEnumFilter(filters, values, options.outputType, 'outputType', AI_ARTIFACT_OUTPUT_TYPES, 'AI_ARTIFACT_OUTPUT_TYPE');
    appendJsonEnumFilter(filters, values, options.reviewStatus, 'reviewStatus', reviewStatuses, 'AI_ARTIFACT_REVIEW_STATUS');
    const whereClause = `
      record.organization_id = $1
      AND record.collection_key = 'aiArtifacts'
      AND ${scope.clause}
      ${filters.join('\n')}
    `;
    const client = await this.pool.connect();
    try {
      await beginTenantRead(client, context.organizationId);
      const count = await client.query(`
        SELECT COUNT(*)::integer AS total
        FROM formal_service_records record
        WHERE ${whereClause}
      `, values);
      const rows = await client.query(`
        SELECT record.payload_json
        FROM formal_service_records record
        WHERE ${whereClause}
        ORDER BY record.updated_at DESC, record.record_id DESC
        LIMIT $${values.length + 1} OFFSET $${values.length + 2}
      `, [...values, pageSize, (page - 1) * pageSize]);
      await client.query('COMMIT');
      return {
        items: rows.rows.map((row) => parseObject(row.payload_json)),
        total: Number(count.rows[0]?.total || 0),
        page,
        pageSize
      };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async loadMutationStore(context, artifactId) {
    const scope = buildScope(context);
    const client = await this.pool.connect();
    try {
      await beginTenantRead(client, context.organizationId);
      const artifactResult = await client.query(`
        SELECT record.payload_json
        FROM formal_service_records record
        WHERE record.organization_id = $1
          AND record.collection_key = 'aiArtifacts'
          AND record.record_id = $${scope.values.length + 1}
          AND ${scope.clause}
      `, [...scope.values, artifactId]);
      const artifact = artifactResult.rows[0] ? parseObject(artifactResult.rows[0].payload_json) : null;
      if (!artifact) {
        await client.query('COMMIT');
        return emptyStore();
      }
      const organization = await client.query(
        'SELECT id, status, deleted_at FROM organizations WHERE id = $1',
        [context.organizationId]
      );
      const enterprise = await client.query(
        'SELECT id, organization_id, status, deleted_at FROM enterprises WHERE organization_id = $1 AND id = $2',
        [context.organizationId, artifact.enterpriseId]
      );
      const user = await client.query(`
          SELECT user_row.*, profile.legacy_role, profile.enterprise_id, profile.metadata,
            ARRAY(SELECT DISTINCT role.name FROM rbac_user_roles user_role
              JOIN rbac_roles role ON role.id = user_role.role_id
              WHERE user_role.organization_id = user_row.organization_id AND user_role.user_id = user_row.id) AS roles,
            ARRAY(SELECT DISTINCT permission.code FROM rbac_user_roles user_role
              JOIN role_permissions grant_row ON grant_row.role_id = user_role.role_id
              JOIN permissions permission ON permission.id = grant_row.permission_id
              WHERE user_role.organization_id = user_row.organization_id AND user_role.user_id = user_row.id) AS permissions
          FROM users user_row LEFT JOIN user_profiles profile ON profile.user_id = user_row.id
          WHERE user_row.organization_id = $1 AND user_row.id = $2 AND user_row.deleted_at IS NULL
        `, [context.organizationId, context.actorId]);
      const access = await client.query(
        'SELECT * FROM user_enterprise_access WHERE organization_id = $1 AND enterprise_id = $2 AND user_id = $3',
        [context.organizationId, artifact.enterpriseId, context.actorId]
      );
      await client.query('COMMIT');
      return {
        organizations: organization.rows.map((row) => ({ id: row.id, status: row.status, deletedAt: row.deleted_at })),
        enterprises: enterprise.rows.map((row) => ({ id: row.id, organizationId: row.organization_id, status: row.status, deletedAt: row.deleted_at })),
        users: user.rows.map(mapUser),
        userEnterpriseAccess: access.rows.map(mapAccess),
        aiArtifacts: [artifact], aiArtifactEvents: [], auditLogs: []
      };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async persistReview(input) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [input.organizationId]);
      const artifact = input.artifact;
      const updated = await client.query(`
        UPDATE formal_service_records
        SET payload_json = $1, status = $2, account_book_id = $3,
          created_at = $4, updated_at = $5
        WHERE updated_at = $6 AND organization_id = $7
          AND record_id = $8 AND collection_key = 'aiArtifacts'
      `, [
        JSON.stringify(artifact), artifact.status, artifact.accountBookId || null,
        artifact.createdAt, artifact.updatedAt, input.expectedUpdatedAt,
        input.organizationId, artifact.artifactId
      ]);
      if (updated.rowCount !== 1) throw conflict();
      for (const event of input.events || []) await upsertFormalRecord(client, 'aiArtifactEvents', event.eventId, event);
      for (const audit of input.auditRows || []) await insertAudit(client, audit);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
}

function buildScope(context) {
  const roles = Array.isArray(context.roles) ? context.roles : [];
  if (roles.some((role) => ['system_admin', 'organization_admin'].includes(role))) {
    return { clause: 'TRUE', values: [context.organizationId] };
  }
  return {
    clause: `EXISTS (
      SELECT 1 FROM user_enterprise_access access
      WHERE access.organization_id = record.organization_id
        AND access.enterprise_id = record.enterprise_id
        AND access.user_id = $2
    )`,
    values: [context.organizationId, context.actorId]
  };
}

function appendFilter(filters, values, value, column, field) {
  const text = boundedText(value, 120, field);
  if (text) filters.push(`AND ${column} = $${values.push(text)}`);
}

function appendEnumFilter(filters, values, value, column, allowed, field) {
  const text = enumText(value, allowed, field);
  if (text) filters.push(`AND ${column} = $${values.push(text)}`);
}

function appendJsonEnumFilter(filters, values, value, key, allowed, field) {
  const text = enumText(value, allowed, field);
  if (text) filters.push(`AND record.payload_json::jsonb ->> '${key}' = $${values.push(text)}`);
}

async function beginTenantRead(client, organizationId) {
  await client.query('BEGIN READ ONLY');
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [organizationId]);
}

async function upsertFormalRecord(client, collectionKey, recordId, record) {
  await client.query(`
    INSERT INTO formal_service_records (
      organization_id, collection_key, record_id, enterprise_id, account_book_id,
      status, payload_json, created_at, updated_at
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
    ON CONFLICT (organization_id, collection_key, record_id) DO NOTHING
  `, [
    record.organizationId || record.tenantId, collectionKey, recordId,
    record.enterpriseId || null, record.accountBookId || null, record.status || '',
    JSON.stringify(record), record.createdAt, record.updatedAt || record.createdAt
  ]);
}

async function insertAudit(client, audit) {
  await client.query(`
    INSERT INTO audit_logs (
      id, organization_id, enterprise_id, actor_user_id, session_id, action,
      resource_type, resource_id, result, ip_address, user_agent, request_id, details, created_at
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
    ON CONFLICT (id) DO NOTHING
  `, [
    audit.id, audit.organizationId, audit.enterpriseId || null,
    audit.actorUserId || audit.actorId, audit.sessionId || null, audit.action,
    audit.resourceType || 'ai_artifact', audit.resourceId || null, audit.result || 'success',
    audit.ipAddress || '', audit.userAgent || '', audit.requestId || '',
    typeof audit.detail === 'string' ? audit.detail : JSON.stringify(audit.detail || {}),
    audit.createdAt
  ]);
}

function boundedInteger(value, minimum, maximum, field) {
  const number = Number(value ?? (field === 'PAGE' ? 1 : 50));
  if (!Number.isInteger(number) || number < minimum || number > maximum) throw codedError(`INVALID_${field}`);
  return number;
}

function boundedText(value, maximum, field) {
  const text = String(value || '').trim();
  if (text.length > maximum) throw codedError(`INVALID_${field}`);
  return text;
}

function enumText(value, allowed, field) {
  const text = String(value || '').trim();
  if (text && !allowed.includes(text)) throw codedError(`INVALID_${field}`);
  return text;
}

function parseObject(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  try { return JSON.parse(value || '{}'); } catch { return {}; }
}

function mapUser(row) {
  return {
    id: row.id, organizationId: row.organization_id, tenantId: row.organization_id,
    status: row.status, role: row.legacy_role, enterpriseId: row.enterprise_id || undefined,
    roles: Array.isArray(row.roles) ? row.roles : [],
    permissions: Array.isArray(row.permissions) ? row.permissions : [],
    ...parseObject(row.metadata)
  };
}

function mapAccess(row) {
  return {
    id: row.id, organizationId: row.organization_id, enterpriseId: row.enterprise_id,
    userId: row.user_id, accessLevel: row.access_level
  };
}

function emptyStore() {
  return {
    organizations: [], enterprises: [], users: [], userEnterpriseAccess: [],
    aiArtifacts: [], aiArtifactEvents: [], auditLogs: []
  };
}

function conflict() {
  const error = codedError('STORE_VERSION_CONFLICT');
  error.httpStatus = 409;
  return error;
}

function codedError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}
