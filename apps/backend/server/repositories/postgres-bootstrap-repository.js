export class PostgresBootstrapRepository {
  constructor(pool) {
    this.pool = pool;
  }
  async load(actor) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN READ ONLY");
      await client.query("SELECT set_config('app.tenant_id',$1,true)", [
        actor.organizationId,
      ]);
      const enterpriseIds = await allowedEnterprises(client, actor);
      const scope = [actor.organizationId, enterpriseIds];
      const organization = await client.query(
        "SELECT id,name,status,created_at,updated_at FROM organizations WHERE id=$1 AND deleted_at IS NULL",
        [actor.organizationId],
      );
      if (!enterpriseIds.length) {
        await client.query("COMMIT");
        return empty(organization.rows.map(camel), actor);
      }
      const enterprises = await client.query(
        "SELECT * FROM enterprises WHERE organization_id=$1 AND id=ANY($2::text[]) AND deleted_at IS NULL ORDER BY updated_at DESC",
        scope,
      );
      const users =
        actor.role === "customer"
          ? await client.query(
              "SELECT u.id,u.organization_id,u.username,u.display_name,u.status,u.created_at,u.updated_at,p.legacy_role,p.role_label,p.company,p.enterprise_id,p.metadata,ARRAY(SELECT role.name FROM rbac_user_roles ur JOIN rbac_roles role ON role.id=ur.role_id WHERE ur.organization_id=u.organization_id AND ur.user_id=u.id) AS roles FROM users u LEFT JOIN user_profiles p ON p.user_id=u.id WHERE u.organization_id=$1 AND u.id=$2 AND u.deleted_at IS NULL",
              [actor.organizationId, actor.id],
            )
          : await client.query(
              "SELECT u.id,u.organization_id,u.username,u.display_name,u.status,u.created_at,u.updated_at,p.legacy_role,p.role_label,p.company,p.enterprise_id,p.metadata,ARRAY(SELECT role.name FROM rbac_user_roles ur JOIN rbac_roles role ON role.id=ur.role_id WHERE ur.organization_id=u.organization_id AND ur.user_id=u.id) AS roles FROM users u LEFT JOIN user_profiles p ON p.user_id=u.id WHERE u.organization_id=$1 AND u.deleted_at IS NULL",
              [actor.organizationId],
            );
      const conversations = await client.query(
        `SELECT c.*,p.customer_user_id,p.customer_snapshot,p.current_intent,p.workflow_state,p.metadata FROM conversations c LEFT JOIN conversation_profiles p ON p.conversation_id=c.id WHERE c.organization_id=$1 AND c.enterprise_id=ANY($2::text[]) ${actor.role === "customer" ? "AND COALESCE(p.customer_user_id,c.created_by)=$3" : ""} ORDER BY c.updated_at DESC`,
        actor.role === "customer" ? [...scope, actor.id] : scope,
      );
      const conversationIds = conversations.rows.map((row) => row.id);
      const messages = conversationIds.length
        ? await client.query(
            "SELECT m.*,meta.metadata FROM messages m LEFT JOIN message_metadata meta ON meta.message_id=m.id WHERE m.organization_id=$1 AND m.conversation_id=ANY($2::text[]) ORDER BY m.created_at ASC,m.id ASC",
            [actor.organizationId, conversationIds],
          )
        : { rows: [] };
      const sessions = mapSessions(conversations.rows, messages.rows);
      const tickets = await client.query(
        "SELECT t.*,p.customer_user_id,p.assigned_to,p.status_label,p.version,p.metadata FROM tickets t LEFT JOIN ticket_profiles p ON p.ticket_id=t.id WHERE t.organization_id=$1 AND t.enterprise_id=ANY($2::text[]) AND t.deleted_at IS NULL ORDER BY t.updated_at DESC",
        scope,
      );
      const ticketEvents = await client.query(
        "SELECT * FROM ticket_events WHERE organization_id=$1 AND enterprise_id=ANY($2::text[]) ORDER BY created_at DESC LIMIT 500",
        scope,
      );
      const invoices = await safeQuery(
        client,
        "SELECT * FROM invoice_workflows WHERE organization_id=$1 AND enterprise_id=ANY($2::text[]) ORDER BY updated_at DESC",
        scope,
      );
      const tasks = await client.query(
        "SELECT * FROM tax_tasks WHERE organization_id=$1 AND enterprise_id=ANY($2::text[]) ORDER BY updated_at DESC",
        scope,
      );
      const taskEvents = await client.query(
        "SELECT * FROM tax_task_events WHERE organization_id=$1 AND enterprise_id=ANY($2::text[]) ORDER BY created_at DESC",
        scope,
      );
      const taskQueue = await client.query(
        "SELECT * FROM task_queue_jobs WHERE organization_id=$1 AND enterprise_id=ANY($2::text[]) ORDER BY created_at DESC LIMIT 500",
        scope,
      );
      const efficiency = await client.query(
        "SELECT * FROM efficiency_events WHERE tenant_id=$1 AND enterprise_id=ANY($2::text[]) ORDER BY occurred_at DESC LIMIT 500",
        scope,
      );
      const cases = await client.query(
        "SELECT * FROM business_cases WHERE organization_id=$1 AND enterprise_id=ANY($2::text[]) ORDER BY updated_at DESC",
        scope,
      );
      const caseEvents =
        actor.role === "customer"
          ? { rows: [] }
          : await client.query(
              "SELECT * FROM business_case_events WHERE organization_id=$1 AND enterprise_id=ANY($2::text[]) ORDER BY created_at DESC",
              scope,
            );
      const objects = await client.query(
        "SELECT * FROM business_objects WHERE organization_id=$1 AND enterprise_id=ANY($2::text[]) ORDER BY updated_at DESC",
        scope,
      );
      const objectEvents = await client.query(
        "SELECT * FROM business_object_events WHERE organization_id=$1 AND enterprise_id=ANY($2::text[]) ORDER BY created_at DESC",
        scope,
      );
      const evidence = await client.query(
        `SELECT * FROM execution_evidence_records WHERE organization_id=$1 AND enterprise_id=ANY($2::text[]) ${actor.role === "customer" ? "AND review_status='approved'" : ""} ORDER BY created_at DESC`,
        scope,
      );
      const approvals =
        actor.role === "customer"
          ? { rows: [] }
          : await client.query(
              "SELECT * FROM approval_instances WHERE organization_id=$1 AND enterprise_id=ANY($2::text[]) ORDER BY updated_at DESC",
              scope,
            );
      const approvalEvents =
        actor.role === "customer"
          ? { rows: [] }
          : await client.query(
              "SELECT * FROM approval_events WHERE organization_id=$1 AND enterprise_id=ANY($2::text[]) ORDER BY created_at DESC",
              scope,
            );
      const bookkeeping =
        actor.role === "customer" ? {} : await loadBookkeeping(client, scope);
      const insights =
        actor.role === "customer"
          ? { rows: [] }
          : await client.query(
              "SELECT * FROM business_insights WHERE organization_id=$1 AND enterprise_id=ANY($2::text[]) ORDER BY created_at DESC",
              scope,
            );
      const alerts =
        actor.role === "customer"
          ? { rows: [] }
          : await client.query(
              "SELECT * FROM alerts WHERE organization_id=$1 AND enterprise_id=ANY($2::text[]) ORDER BY updated_at DESC",
              scope,
            );
      const onboarding =
        actor.role === "customer"
          ? { rows: [] }
          : await client.query(
              "SELECT * FROM enterprise_onboarding_events WHERE organization_id=$1 AND enterprise_id=ANY($2::text[]) ORDER BY created_at DESC",
              scope,
            );
      const settings = await client.query(
        "SELECT settings FROM application_settings WHERE organization_id=$1 LIMIT 1",
        [actor.organizationId],
      );
      const memory = await client.query(
        "SELECT user_id,profile,updated_at FROM user_memories WHERE organization_id=$1 AND user_id=$2",
        [actor.organizationId, actor.id],
      );
      const knowledge = await client.query(
        "SELECT k.*,p.status,p.version,p.keywords,p.confidence_basis_points,p.metadata,p.published_by,p.published_at,p.category,p.scope FROM knowledge_entries k LEFT JOIN knowledge_entry_profiles p ON p.knowledge_entry_id=k.id WHERE (k.organization_id=$1 OR p.scope='global') AND (k.enterprise_id IS NULL OR k.enterprise_id=ANY($2::text[])) ORDER BY k.updated_at DESC LIMIT 500",
        scope,
      );
      const attempts =
        actor.role === "customer"
          ? { rows: [] }
          : await client.query(
              "SELECT * FROM business_execution_attempts WHERE organization_id=$1 AND enterprise_id=ANY($2::text[]) ORDER BY started_at DESC LIMIT 500",
              scope,
            );
      const audits =
        actor.role === "customer"
          ? { rows: [] }
          : await client.query(
              "SELECT id,organization_id,enterprise_id,actor_user_id,session_id,action,resource_type,resource_id,result,request_id,details,created_at FROM audit_logs WHERE organization_id=$1 AND (enterprise_id IS NULL OR enterprise_id=ANY($2::text[])) ORDER BY created_at DESC LIMIT 200",
              scope,
            );
      await client.query("COMMIT");
      return {
        organizations: organization.rows.map(camel),
        enterprises: enterprises.rows.map(camel),
        userEnterpriseAccess: enterpriseIds.map((enterpriseId) => ({
          organizationId: actor.organizationId,
          userId: actor.id,
          enterpriseId,
          accessLevel: actor.role === "customer" ? "write" : "read",
        })),
        users: users.rows.map(user),
        sessions,
        tickets: tickets.rows.map(ticket),
        ticketEvents: ticketEvents.rows.map(camelJson),
        invoices: invoices.rows
          .map(invoice)
          .map((item) => (
            actor.role === "customer" ? customerInvoiceProjection(item) : item
          )),
        taxTasks: tasks.rows.map(taxTask),
        taxTaskEvents: taskEvents.rows.map(camelJson),
        taskQueueJobs: taskQueue.rows.map(camelJson),
        efficiencyEvents: efficiency.rows.map(camelJson),
        businessCases: cases.rows.map(camelJson),
        businessCaseEvents: caseEvents.rows.map(camelJson),
        businessObjects: objects.rows.map(camelJson),
        businessObjectEvents: objectEvents.rows.map(camelJson),
        executionEvidenceRecords: evidence.rows.map(camelJson),
        approvals: approvals.rows.map(approval),
        approvalEvents: approvalEvents.rows.map(camelJson),
        bookkeepingDocuments: (bookkeeping.documents?.rows || []).map(
          camelJson,
        ),
        bookkeepingOcrResults: (bookkeeping.ocr?.rows || []).map(camelJson),
        voucherDrafts: (bookkeeping.drafts?.rows || []).map(camelJson),
        voucherDraftEvents: (bookkeeping.events?.rows || []).map(camelJson),
        bookkeepingPeriodClosings: (bookkeeping.closings?.rows || []).map(
          camelJson,
        ),
        businessInsights: insights.rows.map(camelJson),
        businessAlerts: alerts.rows.map(camelJson),
        onboardingEvents: onboarding.rows.map(camelJson),
        businessExecutionAttempts: attempts.rows.map(camelJson),
        knowledgeBase: knowledge.rows.map(knowledgeEntry),
        settings: parse(settings.rows[0]?.settings, {}),
        userMemories: Object.fromEntries(
          memory.rows.map((row) => [
            row.user_id,
            {
              ...parse(row.profile, {}),
              userId: row.user_id,
              updatedAt: row.updated_at,
            },
          ]),
        ),
        toolCalls: [],
        qualityReports: [],
        pendingKnowledge: [],
        calculationAttempts: [],
        memoryEvents: [],
        auditLogs: audits.rows.map(camelJson),
      };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
}
async function allowedEnterprises(client, actor) {
  if (
    (actor.roles || []).some((role) =>
      ["system_admin", "organization_admin"].includes(role),
    )
  ) {
    const result = await client.query(
      "SELECT id AS enterprise_id FROM enterprises WHERE organization_id=$1 AND deleted_at IS NULL",
      [actor.organizationId],
    );
    return result.rows.map((row) => row.enterprise_id);
  }
  const result = await client.query(
    "SELECT DISTINCT enterprise_id FROM user_enterprise_access WHERE organization_id=$1 AND user_id=$2",
    [actor.organizationId, actor.id],
  );
  return result.rows.map((row) => row.enterprise_id);
}
async function loadBookkeeping(client, scope) {
  const documents = await safeQuery(
    client,
    "SELECT * FROM bookkeeping_documents WHERE organization_id=$1 AND enterprise_id=ANY($2::text[]) ORDER BY updated_at DESC",
    scope,
  );
  const ocr = await safeQuery(
    client,
    "SELECT * FROM bookkeeping_ocr_results WHERE organization_id=$1 AND enterprise_id=ANY($2::text[]) ORDER BY created_at DESC",
    scope,
  );
  const drafts = await safeQuery(
    client,
    "SELECT * FROM voucher_drafts WHERE organization_id=$1 AND enterprise_id=ANY($2::text[]) ORDER BY updated_at DESC",
    scope,
  );
  const events = await safeQuery(
    client,
    "SELECT * FROM voucher_draft_events WHERE organization_id=$1 AND enterprise_id=ANY($2::text[]) ORDER BY created_at DESC",
    scope,
  );
  const closings = await safeQuery(
    client,
    "SELECT * FROM bookkeeping_period_closings WHERE organization_id=$1 AND enterprise_id=ANY($2::text[]) ORDER BY updated_at DESC",
    scope,
  );
  return { documents, ocr, drafts, events, closings };
}
async function safeQuery(client, sql, values) {
  return client.query(sql, values);
}
function mapSessions(rows, messages) {
  const by = new Map(
    rows.map((row) => [
      row.id,
      {
        ...camelJson(row),
        tenantId: row.organization_id,
        organizationId: row.organization_id,
        enterpriseId: row.enterprise_id,
        customerUserId: row.customer_user_id || row.created_by,
        customer: parse(row.customer_snapshot, {}),
        currentIntent: row.current_intent || "idle",
        workflowState: row.workflow_state || "",
        messages: [],
      },
    ]),
  );
  for (const row of messages) {
    const session = by.get(row.conversation_id);
    if (session)
      session.messages.push({
        id: row.id,
        role: row.role,
        content: row.content,
        createdBy: row.created_by,
        createdAt: row.created_at,
        ...parse(row.metadata, {}),
      });
  }
  return [...by.values()];
}
function user(row) {
  return {
    id: row.id,
    username: row.username,
    name: row.display_name,
    organizationId: row.organization_id,
    tenantId: row.organization_id,
    status: row.status,
    role: row.legacy_role,
    roleLabel: row.role_label,
    company: row.company,
    enterpriseId: row.enterprise_id,
    roles: row.roles || [],
    ...parse(row.metadata, {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
function ticket(row) {
  return {
    ...camelJson(row),
    id: row.id,
    sessionId: row.conversation_id,
    organizationId: row.organization_id,
    enterpriseId: row.enterprise_id,
    customerUserId: row.customer_user_id,
    assignedTo: row.assigned_to,
    statusLabel: row.status_label,
    version: Number(row.version || 1),
    ...parse(row.metadata, {}),
  };
}
function invoice(row) {
  const metadata = parse(row.metadata, {});
  return {
    ...camelJson(row),
    id: row.id,
    tenantId: row.organization_id,
    organizationId: row.organization_id,
    enterpriseId: row.enterprise_id,
    sessionId: row.conversation_id,
    customerUserId: row.customer_user_id,
    createdBy: row.created_by,
    status: row.business_status,
    statusLabel: metadata.statusLabel || row.business_status,
    title: row.title,
    taxId: row.taxpayer_identifier,
    buyerName: row.buyer_name,
    buyerTaxId: row.buyer_taxpayer_identifier,
    sellerName: row.seller_name,
    sellerTaxId: row.seller_taxpayer_identifier,
    email: row.email,
    amount: Number(row.total_amount_cents || 0) / 100,
    totalAmountCents: Number(row.total_amount_cents || 0),
    totalTaxCents: Number(row.total_tax_cents || 0),
    ...metadata,
  };
}
function taxTask(row) {
  const task = camelJson(row);
  const configurationSnapshot = parse(row.configuration_snapshot_json, {});
  for (const key of [
    "configurationSnapshot",
    "t80WorkflowId",
    "t80AgentId",
    "t80BusinessPeriod",
    "t80IdempotencyFingerprint",
    "t80WorkflowState",
  ]) {
    delete task[key];
  }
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
      state: parse(row.t80_workflow_state_json, {}),
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
    };
  }
  return task;
}
function customerInvoiceProjection(item) {
  const reviews = item?.supplementAttachmentReviews;
  if (!reviews || typeof reviews !== "object" || Array.isArray(reviews)) return item;
  return {
    ...item,
    supplementAttachmentReviews: Object.fromEntries(
      Object.entries(reviews).map(([attachmentId, review]) => {
        const { reviewedBy: _reviewedBy, ...customerReview } = review || {};
        return [attachmentId, customerReview];
      }),
    ),
  };
}
function approval(row) {
  return {
    ...camelJson(row),
    id: row.id,
    type: row.business_type,
    status: row.current_state,
    createdBy: row.submitted_by,
  };
}
function knowledgeEntry(row) {
  return {
    id: row.id,
    tenantId: row.organization_id,
    organizationId: row.organization_id,
    enterpriseId: row.enterprise_id,
    documentId: row.document_id,
    title: row.title,
    answer: row.answer,
    source: row.source,
    createdBy: row.created_by,
    status: row.status || "published",
    version: Number(row.version || 1),
    keywords: parse(row.keywords, []),
    confidence: Number(row.confidence_basis_points || 0) / 10000,
    publishedBy: row.published_by,
    publishedAt: row.published_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...parse(row.metadata, {}),
    category: row.category || "",
    scope: row.scope || "tenant",
  };
}
function camelJson(row) {
  const result = camel(row);
  for (const [key, value] of Object.entries(result)) {
    if (key.endsWith("Json")) {
      delete result[key];
      result[key.slice(0, -4)] = parse(value, {});
    } else if (
      [
        "details",
        "metadata",
        "payload",
        "beforeValue",
        "afterValue",
        "receiptSummary",
        "receiptFileRefs",
        "extractedFields",
        "lineItems",
        "checks",
      ].includes(key)
    )
      result[key] = parse(
        value,
        key.endsWith("Refs") || key === "lineItems" || key === "checks"
          ? []
          : {},
      );
  }
  return result;
}
function camel(row) {
  const out = {};
  for (const [key, value] of Object.entries(row || {}))
    out[key.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase())] = value;
  return out;
}
function parse(value, fallback) {
  if (value && typeof value === "object") return value;
  try {
    return JSON.parse(value || JSON.stringify(fallback));
  } catch {
    return fallback;
  }
}
function empty(organizations, actor) {
  return {
    organizations,
    enterprises: [],
    userEnterpriseAccess: [],
    users: [],
    sessions: [],
    tickets: [],
    invoices: [],
    taxTasks: [],
    taxTaskEvents: [],
    businessCases: [],
    businessCaseEvents: [],
    businessObjects: [],
    businessObjectEvents: [],
    executionEvidenceRecords: [],
    approvals: [],
    approvalEvents: [],
    bookkeepingDocuments: [],
    bookkeepingOcrResults: [],
    voucherDrafts: [],
    voucherDraftEvents: [],
    bookkeepingPeriodClosings: [],
    businessInsights: [],
    businessAlerts: [],
    onboardingEvents: [],
    toolCalls: [],
    qualityReports: [],
    pendingKnowledge: [],
    userMemories: {},
    calculationAttempts: [],
    memoryEvents: [],
    settings: {},
    auditLogs: [],
    currentUser: actor,
  };
}
