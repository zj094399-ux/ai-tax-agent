export class PostgresBusinessCaseRepository {
  constructor(pool) {
    this.pool = pool;
  }

  async loadCustomerControlStore(organizationId, businessObjectId, customerUserId) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [organizationId]);
      const objectResult = await client.query(`
        SELECT object.*
        FROM business_objects object
        WHERE object.organization_id = $1 AND object.id = $2
          AND EXISTS (
            SELECT 1 FROM user_enterprise_access access
            WHERE access.organization_id = object.organization_id
              AND access.enterprise_id = object.enterprise_id
              AND access.user_id = $3
          )
        FOR UPDATE OF object
      `, [organizationId, businessObjectId, customerUserId]);
      const businessObject = objectResult.rows[0] ? mapBusinessObject(objectResult.rows[0]) : null;
      if (!businessObject) {
        await client.query('COMMIT');
        return emptyStore();
      }
      const caseResult = await client.query(`
        SELECT * FROM business_cases
        WHERE organization_id = $1 AND enterprise_id = $2
          AND (business_object_id = $3 OR source_task_id = $4)
        ORDER BY updated_at DESC LIMIT 1
      `, [organizationId, businessObject.enterpriseId, businessObject.id, businessObject.sourceTaskId]);
      const taskResult = await client.query(`
        SELECT * FROM tax_tasks
        WHERE organization_id = $1 AND enterprise_id = $2 AND id = $3
      `, [organizationId, businessObject.enterpriseId, businessObject.sourceTaskId]);
      const evidenceResult = await client.query(`
        SELECT * FROM execution_evidence_records
        WHERE organization_id = $1 AND enterprise_id = $2 AND task_id = $3
        ORDER BY created_at DESC
      `, [organizationId, businessObject.enterpriseId, businessObject.sourceTaskId]);
      const organizationResult = await client.query('SELECT * FROM organizations WHERE id = $1 AND deleted_at IS NULL', [organizationId]);
      const enterpriseResult = await client.query('SELECT * FROM enterprises WHERE organization_id = $1 AND id = $2 AND deleted_at IS NULL', [organizationId, businessObject.enterpriseId]);
      const userResult = await client.query(`
        SELECT u.*, p.legacy_role, p.role_label, p.enterprise_id, p.metadata,
          ARRAY(SELECT r.name FROM rbac_user_roles ur JOIN rbac_roles r ON r.id = ur.role_id
            WHERE ur.organization_id = u.organization_id AND ur.user_id = u.id ORDER BY r.name) AS roles,
          ARRAY(SELECT permission.code FROM rbac_user_roles ur
            JOIN role_permissions grant_row ON grant_row.role_id = ur.role_id
            JOIN permissions permission ON permission.id = grant_row.permission_id
            WHERE ur.organization_id = u.organization_id AND ur.user_id = u.id ORDER BY permission.code) AS permissions
        FROM users u LEFT JOIN user_profiles p ON p.user_id = u.id
        WHERE u.organization_id = $1 AND u.id = $2 AND u.deleted_at IS NULL
      `, [organizationId, customerUserId]);
      const accessResult = await client.query(`
        SELECT * FROM user_enterprise_access
        WHERE organization_id = $1 AND enterprise_id = $2 AND user_id = $3
      `, [organizationId, businessObject.enterpriseId, customerUserId]);
      const conversationResult = await client.query(`
        SELECT conversation.*, profile.customer_user_id, profile.workflow_state, profile.metadata
        FROM conversations conversation LEFT JOIN conversation_profiles profile ON profile.conversation_id = conversation.id
        WHERE conversation.organization_id = $1 AND conversation.enterprise_id = $2
          AND profile.customer_user_id = $3
        ORDER BY conversation.updated_at DESC LIMIT 1
      `, [organizationId, businessObject.enterpriseId, customerUserId]);
      await client.query('COMMIT');
      return {
        organizations: organizationResult.rows.map((row) => ({ id: row.id, status: row.status, deletedAt: row.deleted_at })),
        enterprises: enterpriseResult.rows.map((row) => ({ id: row.id, organizationId: row.organization_id, status: row.status, deletedAt: row.deleted_at })),
        users: userResult.rows.map(mapUser),
        userEnterpriseAccess: accessResult.rows.map(mapAccess),
        sessions: conversationResult.rows.map(mapConversation),
        taxTasks: taskResult.rows.map(mapTask),
        businessObjects: [businessObject],
        businessObjectEvents: [],
        businessCases: caseResult.rows.map(mapBusinessCase),
        businessCaseEvents: [],
        executionEvidenceRecords: evidenceResult.rows.map(mapExecutionEvidence),
        tickets: [], ticketEvents: [], auditLogs: []
      };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async persistCustomerControl(input) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [input.organizationId]);
      const objectResult = await client.query(`
        UPDATE business_objects SET status = $4, payload_json = $5, updated_at = $6
        WHERE id = $1 AND organization_id = $2 AND updated_at = $3
      `, [input.businessObject.id, input.organizationId, input.expectedObjectUpdatedAt, input.businessObject.status, JSON.stringify(input.businessObject.payload || {}), input.businessObject.updatedAt]);
      if (objectResult.rowCount !== 1) throw conflict();
      const caseResult = await client.query(`
        UPDATE business_cases SET status = $4, draft_status = $5, review_status = $6,
          execution_status = $7, customer_confirmation_status = $8,
          current_owner_user_id = $9, payload_json = $10, updated_at = $11
        WHERE id = $1 AND organization_id = $2 AND updated_at = $3
      `, [input.businessCase.id, input.organizationId, input.expectedCaseUpdatedAt, input.businessCase.status,
        input.businessCase.draftStatus, input.businessCase.reviewStatus, input.businessCase.executionStatus,
        input.businessCase.customerConfirmationStatus, input.businessCase.currentOwnerUserId || null,
        JSON.stringify(input.businessCase.payload || {}), input.businessCase.updatedAt]);
      if (caseResult.rowCount !== 1) throw conflict();
      for (const event of input.businessObjectEvents || []) await insertObjectEvent(client, event);
      for (const event of input.businessCaseEvents || []) await insertCaseEvent(client, event);
      for (const ticket of input.tickets || []) await insertTicket(client, ticket);
      for (const event of input.ticketEvents || []) await insertTicketEvent(client, event);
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

function emptyStore() { return { organizations: [], enterprises: [], users: [], userEnterpriseAccess: [], sessions: [], taxTasks: [], businessObjects: [], businessObjectEvents: [], businessCases: [], businessCaseEvents: [], executionEvidenceRecords: [], tickets: [], ticketEvents: [], auditLogs: [] }; }
function mapBusinessObject(row) { return { id: row.id, organizationId: row.organization_id, enterpriseId: row.enterprise_id, type: row.type, status: row.status, sourceTaskId: row.source_task_id, payload: parseObject(row.payload_json), createdAt: row.created_at, updatedAt: row.updated_at }; }
function mapBusinessCase(row) { return { id: row.id, organizationId: row.organization_id, enterpriseId: row.enterprise_id, source: row.source, businessType: row.business_type, status: row.status, materialStatus: row.material_status, draftStatus: row.draft_status, reviewStatus: row.review_status, executionMode: row.execution_mode, executionStatus: row.execution_status, customerConfirmationStatus: row.customer_confirmation_status, currentOwnerUserId: row.current_owner_user_id, sourceTaskId: row.source_task_id, businessObjectId: row.business_object_id, idempotencyKey: row.idempotency_key, payload: parseObject(row.payload_json), createdAt: row.created_at, updatedAt: row.updated_at }; }
function mapTask(row) {
  const configurationSnapshot = parseObject(row.configuration_snapshot_json);
  const task = {
    id: row.id,
    organizationId: row.organization_id,
    enterpriseId: row.enterprise_id,
    type: row.type,
    title: row.title,
    summary: row.summary,
    status: row.status,
    statusLabel: row.status_label,
    source: row.source,
    sourceMessage: row.source_message,
    createdBy: row.created_by,
    reviewedBy: row.reviewed_by,
    reviewedAt: row.reviewed_at,
    idempotencyKey: row.idempotency_key,
    version: Number(row.version || 1),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
  if (Object.keys(configurationSnapshot).length) {
    task.configurationSnapshot = configurationSnapshot;
  }
  if (row.t80_workflow_id) {
    task.t80Execution = {
      id: `t80_execution_${task.id}`,
      taxTaskId: task.id,
      organizationId: task.organizationId,
      enterpriseId: task.enterpriseId,
      workflowId: row.t80_workflow_id,
      agentId: row.t80_agent_id,
      businessPeriod: row.t80_business_period,
      idempotencyKey: task.idempotencyKey,
      idempotencyFingerprint: row.t80_idempotency_fingerprint,
      configurationSnapshot,
      state: parseObject(row.t80_workflow_state_json),
      createdAt: task.createdAt,
      updatedAt: task.updatedAt
    };
  }
  return task;
}
function mapExecutionEvidence(row) { return { id: row.id, organizationId: row.organization_id, enterpriseId: row.enterprise_id, taskId: row.task_id, businessType: row.business_type, businessId: row.business_id, executionMode: row.execution_mode, externalSystem: row.external_system, externalTaskId: row.external_task_id, businessResult: row.business_result, legalEffect: Boolean(row.legal_effect), receiptSummary: parseObject(row.receipt_summary), receiptFileRefs: parseArray(row.receipt_file_refs), operatorUserId: row.operator_user_id, executedAt: row.executed_at, reviewerUserId: row.reviewer_user_id, reviewedAt: row.reviewed_at, reviewStatus: row.review_status, failureReason: row.failure_reason, idempotencyKey: row.idempotency_key, version: Number(row.version || 1), createdAt: row.created_at, updatedAt: row.updated_at }; }
function mapUser(row) { return { id: row.id, organizationId: row.organization_id, tenantId: row.organization_id, status: row.status, role: row.legacy_role, enterpriseId: row.enterprise_id, roles: row.roles || [], permissions: row.permissions || [], ...parseObject(row.metadata) }; }
function mapAccess(row) { return { id: row.id, organizationId: row.organization_id, userId: row.user_id, enterpriseId: row.enterprise_id, accessLevel: row.access_level }; }
function mapConversation(row) { return { id: row.id, organizationId: row.organization_id, enterpriseId: row.enterprise_id, customerUserId: row.customer_user_id, workflowState: row.workflow_state || '', messages: [], ...parseObject(row.metadata) }; }
function parseObject(value) { if (value && typeof value === 'object') return value; try { return JSON.parse(value || '{}'); } catch { return {}; } }
function parseArray(value) { if (Array.isArray(value)) return value; try { const parsed = JSON.parse(value || '[]'); return Array.isArray(parsed) ? parsed : []; } catch { return []; } }
function conflict() { const error = new Error('STORE_VERSION_CONFLICT'); error.code = 'STORE_VERSION_CONFLICT'; error.httpStatus = 409; return error; }
async function insertObjectEvent(client, e) { await client.query('INSERT INTO business_object_events (id,business_object_id,organization_id,enterprise_id,actor_user_id,action,from_status,to_status,note,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (id) DO NOTHING', [e.id,e.businessObjectId,e.organizationId,e.enterpriseId,e.actorUserId,e.action,e.fromStatus||null,e.toStatus,e.note||'',e.createdAt]); }
async function insertCaseEvent(client, e) { await client.query('INSERT INTO business_case_events (id,business_case_id,organization_id,enterprise_id,actor_user_id,action,from_status,to_status,note,detail_json,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT (id) DO NOTHING', [e.id,e.businessCaseId,e.organizationId,e.enterpriseId,e.actorUserId,e.action,e.fromStatus||null,e.toStatus,e.note||'',JSON.stringify(e.detail||{}),e.createdAt]); }
async function insertTicket(client, t) { await client.query("INSERT INTO tickets (id,organization_id,enterprise_id,conversation_id,created_by,type,status,reason,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (id) DO NOTHING", [t.id,t.organizationId,t.enterpriseId,t.sessionId||null,t.createdBy,t.type,t.status,t.reason,t.createdAt,t.updatedAt]); await client.query('INSERT INTO ticket_profiles (ticket_id,organization_id,enterprise_id,customer_user_id,assigned_to,status_label,version,metadata) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (ticket_id) DO NOTHING', [t.id,t.organizationId,t.enterpriseId,t.customerUserId,t.assignedTo||null,t.statusLabel||'',t.version||1,JSON.stringify({ priority:t.priority,businessObjectId:t.businessObjectId,businessCaseId:t.businessCaseId })]); }
async function insertTicketEvent(client, e) { await client.query('INSERT INTO ticket_events (id,organization_id,enterprise_id,ticket_id,actor_user_id,event_type,details,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (id) DO NOTHING', [e.id,e.organizationId,e.enterpriseId,e.ticketId,e.actorUserId,e.eventType,JSON.stringify(e.details||{}),e.createdAt]); }
async function insertAudit(client, a) { await client.query('INSERT INTO audit_logs (id,organization_id,enterprise_id,actor_user_id,session_id,action,resource_type,resource_id,result,ip_address,user_agent,request_id,details,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) ON CONFLICT (id) DO NOTHING', [a.id,a.organizationId,a.enterpriseId||null,a.actorUserId||a.actorId,a.sessionId||null,a.action,a.resourceType,a.resourceId||null,a.result||'success',a.ipAddress||'',a.userAgent||'',a.requestId||'',typeof a.detail==='string'?a.detail:JSON.stringify(a.detail||{}),a.createdAt]); }
