import { APPROVAL_STATES } from '../db/statuses.js';

export class PostgresApprovalRepository {
  constructor(pool) {
    this.pool = pool;
  }

  async list(context, options = {}) {
    const page = boundedInteger(options.page, 1, 100000, 'PAGE');
    const pageSize = boundedInteger(options.pageSize, 1, 100, 'PAGE_SIZE');
    const state = options.state ? String(options.state) : '';
    if (state && !APPROVAL_STATES.includes(state)) throw codedError('INVALID_APPROVAL_STATE');

    const roles = Array.isArray(context.roles) ? context.roles : [];
    const elevated = roles.some((role) => ['system_admin', 'organization_admin'].includes(role));
    const values = elevated
      ? [context.organizationId]
      : [context.organizationId, context.actorId];
    const scopeClause = elevated
      ? 'TRUE'
      : `EXISTS (
          SELECT 1 FROM user_enterprise_access access
          WHERE access.organization_id = approval.organization_id
            AND access.enterprise_id = approval.enterprise_id
            AND access.user_id = $2
        )`;
    const stateClause = state
      ? `AND approval.current_state = $${values.push(state)}`
      : '';
    const whereClause = `
      approval.organization_id = $1
      AND ${scopeClause}
      ${stateClause}
    `;
    const offset = (page - 1) * pageSize;
    const unifiedFetchLimit = offset + pageSize;
    const executionValues = elevated
      ? [context.organizationId]
      : [context.organizationId, context.actorId];
    const executionScopeClause = elevated
      ? 'TRUE'
      : `EXISTS (
          SELECT 1 FROM user_enterprise_access access
          WHERE access.organization_id = record.organization_id
            AND access.enterprise_id = record.enterprise_id
            AND access.user_id = $2
        )`;
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN READ ONLY');
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [context.organizationId]);
      const count = await client.query(`
        SELECT COUNT(*)::integer AS total
        FROM approval_instances approval
        WHERE ${whereClause}
      `, values);
      const limitIndex = values.length + 1;
      const offsetIndex = values.length + 2;
      const rows = await client.query(`
        SELECT approval.*
        FROM approval_instances approval
        WHERE ${whereClause}
        ORDER BY approval.created_at DESC, approval.id DESC
        LIMIT $${limitIndex} OFFSET $${offsetIndex}
      `, [...values, pageSize, offset]);
      const unifiedBusinessRows = await client.query(`
        SELECT approval.*
        FROM approval_instances approval
        WHERE ${whereClause}
        ORDER BY approval.created_at DESC, approval.id DESC
        LIMIT $${values.length + 1}
      `, [...values, unifiedFetchLimit]);
      const executionCount = state ? { rows: [{ total: 0 }] } : await client.query(`
        SELECT COUNT(*)::integer AS total
        FROM formal_service_records record
        WHERE record.organization_id = $1
          AND record.collection_key = 'approvalRequests'
          AND (${executionScopeClause})
      `, executionValues);
      const executionRows = state ? { rows: [] } : await client.query(`
        SELECT record.record_id, record.enterprise_id, record.status, record.payload_json,
          record.created_at, record.updated_at
        FROM formal_service_records record
        WHERE record.organization_id = $1
          AND record.collection_key = 'approvalRequests'
          AND (${executionScopeClause})
        ORDER BY record.created_at DESC, record.record_id DESC
        LIMIT $${executionValues.length + 1}
      `, [...executionValues, unifiedFetchLimit]);
      await client.query('COMMIT');
      const approvals = rows.rows.map(mapApproval);
      const unifiedItems = [
        ...unifiedBusinessRows.rows.map(mapApproval).map((approval) => mapUnifiedBusinessApproval(approval, context)),
        ...executionRows.rows.map((row) => mapUnifiedExecutionApproval(row, context))
      ].sort((left, right) => String(right.createdAt || '').localeCompare(String(left.createdAt || '')));
      return {
        items: approvals,
        unifiedItems: unifiedItems.slice(offset, offset + pageSize),
        total: Number(count.rows[0]?.total || 0) + Number(executionCount.rows[0]?.total || 0),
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

  async loadMutationStore(organizationId, approvalId, actorId) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [organizationId]);
      const approvalResult = await client.query(`
        SELECT approval.*
        FROM approval_instances approval
        WHERE approval.organization_id = $1 AND approval.id = $2
        FOR UPDATE OF approval
      `, [organizationId, approvalId]);
      const approval = approvalResult.rows[0] ? mapApproval(approvalResult.rows[0]) : null;
      if (!approval) {
        await client.query('COMMIT');
        return emptyMutationStore();
      }
      const organizationResult = await client.query(
        'SELECT id, status, deleted_at FROM organizations WHERE id = $1',
        [organizationId]
      );
      const enterpriseResult = await client.query(`
        SELECT id, organization_id, status, deleted_at
        FROM enterprises
        WHERE organization_id = $1 AND id = $2
      `, [organizationId, approval.enterpriseId]);
      const userResult = await client.query(`
        SELECT user_row.*, profile.legacy_role, profile.role_label, profile.enterprise_id, profile.metadata,
          ARRAY(SELECT DISTINCT role.name FROM rbac_user_roles user_role
            JOIN rbac_roles role ON role.id = user_role.role_id
            WHERE user_role.organization_id = user_row.organization_id AND user_role.user_id = user_row.id
            ORDER BY role.name) AS roles,
          ARRAY(SELECT DISTINCT permission.code FROM rbac_user_roles user_role
            JOIN role_permissions grant_row ON grant_row.role_id = user_role.role_id
            JOIN permissions permission ON permission.id = grant_row.permission_id
            WHERE user_role.organization_id = user_row.organization_id AND user_role.user_id = user_row.id
            ORDER BY permission.code) AS permissions
        FROM users user_row
        LEFT JOIN user_profiles profile ON profile.user_id = user_row.id
        WHERE user_row.organization_id = $1 AND user_row.id = $2 AND user_row.deleted_at IS NULL
      `, [organizationId, actorId]);
      const accessResult = await client.query(`
        SELECT * FROM user_enterprise_access
        WHERE organization_id = $1 AND enterprise_id = $2 AND user_id = $3
      `, [organizationId, approval.enterpriseId, actorId]);
      await client.query('COMMIT');
      return {
        organizations: organizationResult.rows.map(mapOrganization),
        enterprises: enterpriseResult.rows.map(mapEnterprise),
        users: userResult.rows.map(mapUser),
        userEnterpriseAccess: accessResult.rows.map(mapAccess),
        approvals: [approval],
        approvalEvents: [],
        auditLogs: []
      };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async persistTransition(input) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [input.organizationId]);
      const approval = input.approval;
      const updated = await client.query(`
        UPDATE approval_instances
        SET current_state = $1, submitted_at = $2, reviewed_by = $3, reviewed_at = $4,
          review_comment = $5, execution_result = $6, failure_reason = $7,
          updated_at = $8, version = version + 1
        WHERE id = $9 AND organization_id = $10
          AND current_state = $11 AND version = $12
      `, [
        approval.currentState, approval.submittedAt || null, approval.reviewedBy || null,
        approval.reviewedAt || null, approval.reviewComment || '',
        approval.executionResult === null ? null : JSON.stringify(approval.executionResult),
        approval.failureReason || null, approval.updatedAt, approval.id, input.organizationId,
        input.expectedState, input.expectedVersion
      ]);
      if (updated.rowCount !== 1) throw conflict();
      for (const event of input.approvalEvents || []) await insertApprovalEvent(client, event);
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

function mapUnifiedBusinessApproval(approval, context) {
  return {
    id: approval.id,
    sourceType: 'business_approval',
    enterpriseId: approval.enterpriseId,
    businessType: approval.businessType,
    businessId: approval.businessId,
    title: approvalTitle(approval.businessType),
    status: approval.currentState,
    submittedBy: approval.submittedBy,
    reviewedBy: approval.reviewedBy,
    version: approval.version,
    createdAt: approval.createdAt,
    canReview: approval.currentState === 'pending_review',
    destination: {
      workspace: approval.businessType === 'data_export' ? 'data' : 'customers',
      enterpriseId: approval.enterpriseId,
      section: approval.businessType,
      resourceId: approval.businessId
    }
  };
}

function mapUnifiedExecutionApproval(row, context) {
  const payload = parseJson(row.payload_json, {});
  const submittedBy = payload.requestedBy || '';
  return {
    id: payload.approvalRequestId || row.record_id,
    sourceType: 'accounting_execution',
    enterpriseId: row.enterprise_id,
    businessType: 'accounting.voucher_entry.post',
    businessId: payload.businessCommandId || '',
    title: '正式入账审批',
    status: payload.status || row.status,
    submittedBy,
    reviewedBy: payload.reviewedBy || '',
    version: Number(payload.version || 1),
    createdAt: payload.createdAt || row.created_at,
    canReview: (payload.status || row.status) === 'pending',
    destination: {
      workspace: 'customers',
      enterpriseId: row.enterprise_id,
      section: 'accounting-posting',
      resourceId: payload.businessCommandId || ''
    }
  };
}

function approvalTitle(businessType) {
  return {
    invoice_issue: '开票审批',
    tax_declaration: '申报审批',
    account_posting: '入账审批',
    payment: '付款审批',
    data_export: '数据导出审批'
  }[businessType] || '业务审批';
}

function mapApproval(row) {
  return {
    id: row.id,
    organizationId: row.organization_id,
    enterpriseId: row.enterprise_id,
    businessType: row.business_type,
    businessId: row.business_id,
    currentState: row.current_state,
    submittedBy: row.submitted_by,
    reviewedBy: row.reviewed_by,
    submittedAt: row.submitted_at,
    reviewedAt: row.reviewed_at,
    reviewComment: row.review_comment,
    executionResult: parseJson(row.execution_result, null),
    failureReason: row.failure_reason,
    idempotencyKey: row.idempotency_key,
    version: Number(row.version),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function boundedInteger(value, minimum, maximum, field) {
  const number = Number(value ?? (field === 'PAGE' ? 1 : 50));
  if (!Number.isInteger(number) || number < minimum || number > maximum) {
    throw codedError(`INVALID_${field}`);
  }
  return number;
}

function parseJson(value, fallback) {
  if (value === null || value === undefined || value === '') return fallback;
  if (typeof value === 'object') return value;
  try { return JSON.parse(value); } catch { return fallback; }
}

function codedError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

function emptyMutationStore() {
  return {
    organizations: [], enterprises: [], users: [], userEnterpriseAccess: [],
    approvals: [], approvalEvents: [], auditLogs: []
  };
}

function mapOrganization(row) {
  return { id: row.id, status: row.status, deletedAt: row.deleted_at };
}

function mapEnterprise(row) {
  return {
    id: row.id, organizationId: row.organization_id, status: row.status, deletedAt: row.deleted_at
  };
}

function mapUser(row) {
  return {
    id: row.id,
    organizationId: row.organization_id,
    tenantId: row.organization_id,
    status: row.status,
    role: row.legacy_role,
    roles: Array.isArray(row.roles) ? row.roles : [],
    permissions: Array.isArray(row.permissions) ? row.permissions : [],
    enterpriseId: row.enterprise_id || undefined,
    ...parseObject(row.metadata)
  };
}

function mapAccess(row) {
  return {
    id: row.id, organizationId: row.organization_id, userId: row.user_id,
    enterpriseId: row.enterprise_id, accessLevel: row.access_level
  };
}

async function insertApprovalEvent(client, event) {
  await client.query(`
    INSERT INTO approval_events (
      id, approval_id, organization_id, enterprise_id, from_state, to_state,
      actor_user_id, actor_role, comment, details, created_at
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
    ON CONFLICT (id) DO NOTHING
  `, [
    event.id, event.approvalId, event.organizationId, event.enterpriseId,
    event.fromState || null, event.toState, event.actorUserId, event.actorRole,
    event.comment || '', JSON.stringify(event.details || {}), event.createdAt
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
    audit.resourceType || 'approval', audit.resourceId || null, audit.result || 'success',
    audit.ipAddress || '', audit.userAgent || '', audit.requestId || '',
    typeof audit.detail === 'string' ? audit.detail : JSON.stringify(audit.detail || {}),
    audit.createdAt
  ]);
}

function parseObject(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  try { return JSON.parse(value || '{}'); } catch { return {}; }
}

function conflict() {
  const error = codedError('STORE_VERSION_CONFLICT');
  error.httpStatus = 409;
  return error;
}
