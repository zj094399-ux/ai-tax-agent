export class PostgresOrgOperationsRepository {
  constructor(pool) {
    this.pool = pool;
  }

  async loadAgentEvaluations(organizationId) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN READ ONLY');
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [organizationId]);
      const result = await client.query(`
        SELECT payload_json FROM formal_service_records
        WHERE organization_id=$1 AND collection_key='agentRunEvaluations'
        ORDER BY created_at DESC LIMIT 5000
      `, [organizationId]);
      await client.query('COMMIT');
      return result.rows.map((row) => parseObject(row.payload_json));
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async loadEnterpriseMutationStore(organizationId, enterpriseId) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [organizationId]);
      const enterpriseResult = await client.query(`
        SELECT e.*, p.metadata
        FROM enterprises e
        LEFT JOIN enterprise_profiles p
          ON p.enterprise_id = e.id AND p.organization_id = e.organization_id
        WHERE e.organization_id = $1 AND e.id = $2 AND e.deleted_at IS NULL
        FOR UPDATE OF e
      `, [organizationId, enterpriseId]);
      const usersResult = await client.query(`
        SELECT u.*, p.legacy_role, p.role_label, p.company, p.enterprise_id, p.metadata,
          ARRAY(
            SELECT DISTINCT r.name FROM rbac_user_roles ur
            JOIN rbac_roles r ON r.id = ur.role_id
            WHERE ur.organization_id = u.organization_id AND ur.user_id = u.id
            ORDER BY r.name
          ) AS roles,
          ARRAY(
            SELECT DISTINCT permission.code FROM rbac_user_roles ur
            JOIN role_permissions grant_row ON grant_row.role_id = ur.role_id
            JOIN permissions permission ON permission.id = grant_row.permission_id
            WHERE ur.organization_id = u.organization_id AND ur.user_id = u.id
            ORDER BY permission.code
          ) AS permissions
        FROM users u
        LEFT JOIN user_profiles p ON p.user_id = u.id
        WHERE u.organization_id = $1 AND u.deleted_at IS NULL
        ORDER BY u.created_at ASC
      `, [organizationId]);
      const accessResult = await client.query(`
        SELECT * FROM user_enterprise_access
        WHERE organization_id = $1 AND enterprise_id = $2
        ORDER BY created_at ASC
      `, [organizationId, enterpriseId]);
      const organizationResult = await client.query(`
        SELECT * FROM organizations WHERE id = $1 AND deleted_at IS NULL
      `, [organizationId]);
      await client.query('COMMIT');
      return {
        organizations: organizationResult.rows.map(mapOrganization),
        enterprises: enterpriseResult.rows.map(mapEnterprise),
        users: usersResult.rows.map(mapUser),
        userEnterpriseAccess: accessResult.rows.map(mapAccess),
        auditLogs: []
      };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async loadOverview(organizationId, options = {}) {
    const page = positiveInteger(options.page, 1);
    const pageSize = Math.min(200, positiveInteger(options.pageSize, 100));
    const offset = (page - 1) * pageSize;
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN READ ONLY');
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [organizationId]);
      const customers = await client.query(`
        WITH customer_page AS (
          SELECT e.*, p.metadata
          FROM enterprises e
          LEFT JOIN enterprise_profiles p
            ON p.enterprise_id = e.id AND p.organization_id = e.organization_id
          WHERE e.organization_id = $1 AND e.deleted_at IS NULL
          ORDER BY e.updated_at DESC, e.id ASC
          LIMIT $2 OFFSET $3
        )
        SELECT page.*,
          owner.display_name AS responsible_user_name,
          COALESCE(task_counts.open_task_count, 0)::integer AS open_task_count,
          COALESCE(alert_counts.risk_count, 0)::integer AS risk_count,
          current_case.status AS current_stage,
          current_case.payload_json AS current_case_payload
        FROM customer_page page
        LEFT JOIN users owner
          ON owner.id = NULLIF(page.metadata::jsonb ->> 'responsibleUserId', '')
          AND owner.organization_id = $1 AND owner.deleted_at IS NULL
        LEFT JOIN LATERAL (
          SELECT COUNT(*) AS open_task_count
          FROM tax_tasks task
          WHERE task.organization_id = $1 AND task.enterprise_id = page.id
            AND task.status NOT IN ('done', 'completed_with_evidence', 'cancelled')
        ) task_counts ON TRUE
        LEFT JOIN LATERAL (
          SELECT COUNT(*) AS risk_count
          FROM alerts alert
          WHERE alert.organization_id = $1 AND alert.enterprise_id = page.id
            AND alert.status NOT IN ('resolved', 'closed')
        ) alert_counts ON TRUE
        LEFT JOIN LATERAL (
          SELECT business_case.status, business_case.payload_json
          FROM business_cases business_case
          WHERE business_case.organization_id = $1 AND business_case.enterprise_id = page.id
          ORDER BY business_case.updated_at DESC, business_case.id DESC
          LIMIT 1
        ) current_case ON TRUE
        ORDER BY page.updated_at DESC, page.id ASC
      `, [organizationId, pageSize, offset]);
      const metrics = await client.query(`
        SELECT
          COUNT(*)::integer AS total_customers,
          COUNT(*) FILTER (WHERE e.status = 'active')::integer AS service_customer_count,
          COUNT(*) FILTER (WHERE NULLIF(p.metadata::jsonb ->> 'responsibleUserId', '') IS NULL)::integer AS unassigned_customer_count,
          COUNT(*) FILTER (WHERE EXISTS (
            SELECT 1 FROM alerts a WHERE a.organization_id = $1 AND a.enterprise_id = e.id AND a.status != 'closed'
          ))::integer AS risk_customer_count,
          COUNT(*) FILTER (WHERE
            NULLIF(p.metadata::jsonb ->> 'dueAt', '')::timestamptz < CURRENT_TIMESTAMP
            AND EXISTS (SELECT 1 FROM tax_tasks overdue_task
              WHERE overdue_task.organization_id = $1 AND overdue_task.enterprise_id = e.id
                AND overdue_task.status NOT IN ('done', 'completed_with_evidence', 'cancelled'))
          )::integer AS overdue_customer_count,
          COALESCE((SELECT COUNT(*) FROM tax_tasks t
            WHERE t.organization_id = $1 AND t.status NOT IN ('done', 'completed_with_evidence', 'cancelled')), 0)::integer AS pending_task_count,
          (
            COALESCE((SELECT COUNT(*) FROM approval_instances approval
              WHERE approval.organization_id = $1 AND approval.current_state = 'pending_review'), 0)
            +
            COALESCE((SELECT COUNT(*) FROM formal_service_records record
              WHERE record.organization_id = $1
                AND record.collection_key = 'approvalRequests'
                AND COALESCE(record.payload_json::jsonb ->> 'status', record.status) = 'pending'), 0)
          )::integer AS pending_approval_count
        FROM enterprises e
        LEFT JOIN enterprise_profiles p
          ON p.enterprise_id = e.id AND p.organization_id = e.organization_id
        WHERE e.organization_id = $1 AND e.deleted_at IS NULL
      `, [organizationId]);
      const team = await client.query(`
        SELECT u.id AS user_id, u.display_name, p.role_label, p.metadata,
          COALESCE(load.assigned_customer_count, 0)::integer AS assigned_customer_count,
          COALESCE(load.open_task_count, 0)::integer AS open_task_count,
          COALESCE(load.risk_count, 0)::integer AS risk_count,
          COALESCE(load.assigned_enterprise_ids, ARRAY[]::text[]) AS assigned_enterprise_ids
        FROM users u
        LEFT JOIN user_profiles p ON p.user_id = u.id
        LEFT JOIN LATERAL (
          SELECT COUNT(*)::integer AS assigned_customer_count,
            COALESCE(SUM((SELECT COUNT(*) FROM tax_tasks t
              WHERE t.organization_id = $1 AND t.enterprise_id = e.id
                AND t.status NOT IN ('done', 'completed_with_evidence', 'cancelled'))), 0)::integer AS open_task_count,
            COALESCE(SUM((SELECT COUNT(*) FROM alerts a
              WHERE a.organization_id = $1 AND a.enterprise_id = e.id AND a.status != 'closed')), 0)::integer AS risk_count,
            COALESCE(SUM(CASE
              WHEN NULLIF(profile.metadata::jsonb ->> 'dueAt', '')::timestamptz < CURRENT_TIMESTAMP
              THEN (SELECT COUNT(*) FROM tax_tasks overdue_task
                WHERE overdue_task.organization_id = $1 AND overdue_task.enterprise_id = e.id
                  AND overdue_task.status NOT IN ('done', 'completed_with_evidence', 'cancelled'))
              ELSE 0 END), 0)::integer AS overdue_task_count,
            ARRAY_AGG(e.id ORDER BY e.id) AS assigned_enterprise_ids
          FROM enterprises e
          JOIN enterprise_profiles profile ON profile.enterprise_id = e.id AND profile.organization_id = e.organization_id
          WHERE e.organization_id = $1 AND e.deleted_at IS NULL
            AND profile.metadata::jsonb ->> 'responsibleUserId' = u.id
        ) load ON TRUE
        WHERE u.organization_id = $1 AND u.deleted_at IS NULL AND u.status != 'disabled'
          AND NOT EXISTS (
            SELECT 1 FROM rbac_user_roles ur JOIN rbac_roles r ON r.id = ur.role_id
            WHERE ur.organization_id = $1 AND ur.user_id = u.id
              AND r.name IN ('system_admin', 'enterprise_user')
          )
        ORDER BY u.display_name ASC, u.id ASC
      `, [organizationId]);
      const approvals = await client.query(`
        SELECT approval.id, approval.enterprise_id, approval.current_state AS status,
          approval.business_type, approval.business_id, approval.submitted_by,
          approval.reviewed_by, approval.review_comment, approval.version, approval.created_at,
          'business_approval' AS approval_source
        FROM approval_instances approval
        WHERE approval.organization_id = $1
        ORDER BY approval.created_at DESC, approval.id DESC
        LIMIT 100
      `, [organizationId]);
      await client.query('COMMIT');
      const metricRow = metrics.rows[0] || {};
      const total = Number(metricRow.total_customers || 0);
      return {
        customerRows: customers.rows,
        teamRows: team.rows,
        approvalRows: approvals.rows,
        metricRow,
        pagination: { page, pageSize, total, totalPages: total ? Math.ceil(total / pageSize) : 0 }
      };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async persistEnterpriseMutation({
    organizationId,
    enterprise,
    expectedVersion,
    accessRows = [],
    previousAccessUserIds = [],
    auditRows = []
  }) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [organizationId]);
      const profileResult = await client.query(`
        UPDATE enterprise_profiles
        SET metadata = $4
        WHERE enterprise_id = $1
          AND organization_id = $2
          AND COALESCE(NULLIF(metadata::jsonb ->> 'operationVersion', '')::integer, 1) = $3
      `, [enterprise.id, organizationId, expectedVersion, JSON.stringify(enterpriseMetadata(enterprise))]);
      if (profileResult.rowCount !== 1) throw codedError('STORE_VERSION_CONFLICT', 409);
      await client.query(`
        UPDATE enterprises SET updated_at = $3
        WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL
      `, [enterprise.id, organizationId, enterprise.updatedAt]);

      const nextUserIds = new Set(accessRows.map((row) => row.userId));
      const removedUserIds = previousAccessUserIds.filter((userId) => !nextUserIds.has(userId));
      if (removedUserIds.length) {
        await client.query(`
          DELETE FROM user_enterprise_access
          WHERE organization_id = $1 AND enterprise_id = $2 AND user_id = ANY($3::text[])
        `, [organizationId, enterprise.id, removedUserIds]);
      }
      for (const row of accessRows) {
        await client.query(`
          INSERT INTO user_enterprise_access (
            id, organization_id, user_id, enterprise_id, access_level, created_at, created_by
          ) VALUES ($1, $2, $3, $4, $5, $6, $7)
          ON CONFLICT (organization_id, user_id, enterprise_id) DO UPDATE
          SET access_level = EXCLUDED.access_level
        `, [row.id, organizationId, row.userId, enterprise.id, row.accessLevel, row.createdAt, row.createdBy]);
      }
      for (const audit of auditRows) await insertAudit(client, audit);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
}

function mapOrganization(row) {
  return { id: row.id, name: row.name, status: row.status, createdAt: row.created_at, updatedAt: row.updated_at, deletedAt: row.deleted_at };
}

function mapEnterprise(row) {
  return {
    id: row.id,
    organizationId: row.organization_id,
    name: row.name,
    taxpayerIdentifier: row.taxpayer_identifier,
    creditCode: row.credit_code,
    enterpriseType: row.enterprise_type,
    industry: row.industry,
    hasAgent: Boolean(row.has_agent),
    onboardingStatus: row.onboarding_status,
    taxConfig: parseObject(row.tax_config),
    profileGeneratedAt: row.profile_generated_at,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at,
    ...parseObject(row.metadata)
  };
}

function mapUser(row) {
  return {
    id: row.id,
    organizationId: row.organization_id,
    tenantId: row.organization_id,
    username: row.username,
    passwordHash: row.password_hash,
    name: row.display_name,
    displayName: row.display_name,
    status: row.status,
    role: row.legacy_role,
    roleLabel: row.role_label,
    company: row.company || '',
    enterpriseId: row.enterprise_id || undefined,
    roles: Array.isArray(row.roles) ? row.roles : [],
    permissions: Array.isArray(row.permissions) ? row.permissions : [],
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...parseObject(row.metadata)
  };
}

function mapAccess(row) {
  return {
    id: row.id,
    organizationId: row.organization_id,
    userId: row.user_id,
    enterpriseId: row.enterprise_id,
    accessLevel: row.access_level,
    createdAt: row.created_at,
    createdBy: row.created_by
  };
}

function enterpriseMetadata(enterprise) {
  const excluded = new Set([
    'id', 'organizationId', 'name', 'taxpayerIdentifier', 'creditCode', 'enterpriseType',
    'industry', 'hasAgent', 'onboardingStatus', 'taxConfig', 'profileGeneratedAt', 'status',
    'createdAt', 'updatedAt', 'deletedAt'
  ]);
  return Object.fromEntries(Object.entries(enterprise).filter(([key]) => !excluded.has(key)));
}

async function insertAudit(client, audit) {
  await client.query(`
    INSERT INTO audit_logs (
      id, organization_id, enterprise_id, actor_user_id, session_id, action,
      resource_type, resource_id, result, ip_address, user_agent, request_id, details, created_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
    ON CONFLICT (id) DO NOTHING
  `, [
    audit.id, audit.organizationId, audit.enterpriseId || null, audit.actorUserId || audit.actorId,
    audit.sessionId || null, audit.action, audit.resourceType || 'organization', audit.resourceId || null,
    audit.result || 'success', audit.ipAddress || '', audit.userAgent || '', audit.requestId || '',
    typeof audit.detail === 'string' ? audit.detail : JSON.stringify(audit.detail || {}), audit.createdAt
  ]);
}

function parseObject(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(value || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function codedError(code, httpStatus) {
  const error = new Error(code);
  error.code = code;
  error.httpStatus = httpStatus;
  return error;
}

function positiveInteger(value, fallback) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}
