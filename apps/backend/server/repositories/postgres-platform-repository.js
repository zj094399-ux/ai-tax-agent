import { assertQuotaAvailable } from '../launch/quotas.js';
import { listPublishedPlatformGlobalKnowledge } from '../platform/global-knowledge.js';
import { buildSecurityMetadata } from '../security/password-policy.js';

const TASK_STATE_V2_PILOT_CAPABILITIES = new Set([
  'customer_service',
  'material_management',
  'bookkeeping_preparation',
  'invoice_processing',
  'filing_preparation',
  'review_center',
  'risk_monitoring',
  'service_coordination',
  'fee_management'
]);

export class PostgresPlatformRepository {
  constructor(pool) {
    this.pool = pool;
  }
  async loadControlPlane(settingsOrganizationId = "") {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN READ ONLY");
      await client.query("SELECT set_config('app.system_scope', 'platform', true)");
      const organizations = await client.query(
        `SELECT organization.*,lifecycle.lifecycle_state
           FROM organizations organization
           LEFT JOIN organization_lifecycle_requests lifecycle
             ON lifecycle.organization_id=organization.id
          WHERE organization.deleted_at IS NULL
          ORDER BY organization.created_at ASC`,
      );
      const enterprises = await client.query(
        "SELECT id,organization_id,name,status,created_at,updated_at,deleted_at FROM enterprises WHERE deleted_at IS NULL",
      );
      const users = await client.query(
        `SELECT u.id,u.organization_id,u.username,u.display_name,u.status,u.created_at,u.updated_at,u.deleted_at,p.legacy_role,p.role_label,p.company,p.enterprise_id,p.password_changed_at,p.metadata,ARRAY(SELECT role.name FROM rbac_user_roles ur JOIN rbac_roles role ON role.id=ur.role_id WHERE ur.organization_id=u.organization_id AND ur.user_id=u.id) AS roles FROM users u LEFT JOIN user_profiles p ON p.user_id=u.id WHERE u.deleted_at IS NULL`,
      );
      const sessions = await client.query(
        "SELECT id,organization_id,enterprise_id,created_by,status,created_at,updated_at FROM conversations",
      );
      const plans = await client.query(
        "SELECT * FROM platform_plans ORDER BY created_at ASC",
      );
      const bindings = await client.query(
        "SELECT * FROM tenant_plan_bindings ORDER BY created_at ASC",
      );
      const creditPeriods = await client.query(
        "SELECT * FROM tenant_credit_periods ORDER BY starts_at ASC,id ASC",
      );
      const creditBatches = await client.query(
        "SELECT * FROM tenant_credit_batches ORDER BY effective_at ASC,id ASC",
      );
      const creditUserLimits = await client.query(
        "SELECT * FROM tenant_credit_user_limits ORDER BY organization_id ASC,user_id ASC",
      );
      const creditReservations = await client.query(
        "SELECT * FROM tenant_credit_reservations ORDER BY created_at ASC,id ASC",
      );
      const creditLedger = await client.query(
        "SELECT * FROM tenant_credit_ledger ORDER BY created_at ASC,id ASC",
      );
      const providerCosts = await client.query(
        "SELECT * FROM external_provider_cost_records ORDER BY created_at ASC,id ASC",
      );
      const branding = await client.query(
        "SELECT * FROM tenant_branding ORDER BY created_at ASC",
      );
      const configs = await client.query(
        "SELECT * FROM tenant_agent_configs ORDER BY created_at ASC",
      );
      const billing = await client.query(
        "SELECT * FROM platform_billing_records ORDER BY period_month DESC,created_at DESC",
      );
      const imports = await client.query(
        "SELECT * FROM platform_import_jobs ORDER BY created_at DESC",
      );
      const efficiency = await client.query(
        "SELECT * FROM efficiency_events ORDER BY occurred_at DESC",
      );
      const settingsResult = settingsOrganizationId
        ? await client.query(
            "SELECT settings,version FROM application_settings WHERE organization_id=$1 LIMIT 1",
            [settingsOrganizationId],
          )
        : { rows: [] };
      const professionalKnowledge = settingsOrganizationId
        ? await client.query(
            `SELECT collection_key,payload_json
               FROM formal_service_records
              WHERE organization_id=$1
                AND collection_key=ANY($2::text[])
              ORDER BY updated_at DESC,record_id ASC
              LIMIT 2000`,
            [settingsOrganizationId, ["knowledgeSources", "knowledgeSourceVersions"]],
          )
        : { rows: [] };
      const knowledgeState = { knowledgeSources: [], knowledgeSourceVersions: [] };
      for (const row of professionalKnowledge.rows) {
        if (Array.isArray(knowledgeState[row.collection_key])) {
          knowledgeState[row.collection_key].push(parse(row.payload_json, {}));
        }
      }
      await client.query("COMMIT");
      return {
        organizations: organizations.rows.map(org),
        enterprises: enterprises.rows.map(ent),
        users: users.rows.map(user),
        sessions: sessions.rows.map(session),
        platformPlans: plans.rows.map(plan),
        tenantPlanBindings: bindings.rows.map(binding),
        tenantCreditPeriods: creditPeriods.rows.map(creditPeriod),
        tenantCreditBatches: creditBatches.rows.map(creditBatch),
        tenantCreditUserLimits: creditUserLimits.rows.map(creditUserLimit),
        tenantCreditReservations: creditReservations.rows.map(creditReservation),
        tenantCreditLedger: creditLedger.rows.map(creditLedgerEntry),
        externalProviderCostRecords: providerCosts.rows.map(providerCost),
        tenantBranding: branding.rows.map(brand),
        tenantAgentConfigs: configs.rows.map(config),
        platformBillingRecords: billing.rows.map(bill),
        platformImportJobs: imports.rows.map(job),
        efficiencyEvents: efficiency.rows.map(eff),
        auditLogs: [],
        settings: parse(settingsResult.rows[0]?.settings, {}),
        settingsVersion: settingsResult.rows[0]?.version
          ? Number(settingsResult.rows[0].version)
          : null,
        settingsOwnerOrganizationId: settingsOrganizationId,
        ...knowledgeState,
      };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
  async loadTenantCredits(organizationIdValue) {
    const organizationId = limited(organizationIdValue, 160, "ORGANIZATION_ID");
    if (!organizationId) throw coded("ORGANIZATION_ID_REQUIRED", 400);
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN READ ONLY");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [organizationId]);
      await client.query("SELECT set_config('app.current_organization_id', $1, true)", [organizationId]);
      const organizations = await client.query(
        "SELECT id,name,status,created_at,updated_at,deleted_at FROM organizations WHERE id=$1 AND deleted_at IS NULL",
        [organizationId],
      );
      const enterprises = await client.query(
        "SELECT id,organization_id,name,status,created_at,updated_at,deleted_at FROM enterprises WHERE organization_id=$1 AND deleted_at IS NULL ORDER BY created_at ASC",
        [organizationId],
      );
      const users = await client.query(
        `SELECT u.id,u.organization_id,u.username,u.display_name,u.status,
                u.created_at,u.updated_at,u.deleted_at,p.legacy_role,p.role_label,
                p.company,p.enterprise_id,p.password_changed_at,p.metadata,
                ARRAY(SELECT role.name FROM rbac_user_roles assignment
                      JOIN rbac_roles role ON role.id=assignment.role_id
                      WHERE assignment.organization_id=u.organization_id
                        AND assignment.user_id=u.id) AS roles
           FROM users u
           LEFT JOIN user_profiles p ON p.user_id=u.id
          WHERE u.organization_id=$1 AND u.deleted_at IS NULL
          ORDER BY u.created_at ASC`,
        [organizationId],
      );
      const bindings = await client.query(
        "SELECT * FROM tenant_plan_bindings WHERE organization_id=$1 LIMIT 1",
        [organizationId],
      );
      const plans = bindings.rows[0]
        ? await client.query("SELECT * FROM platform_plans WHERE id=$1 LIMIT 1", [bindings.rows[0].plan_id])
        : { rows: [] };
      const creditRows = await loadTenantCreditRows(client, organizationId);
      await client.query("COMMIT");
      return {
        organizations: organizations.rows.map(org),
        enterprises: enterprises.rows.map(ent),
        users: users.rows.map(user),
        platformPlans: plans.rows.map(plan),
        tenantPlanBindings: bindings.rows.map(binding),
        ...creditRows,
        auditLogs: [],
      };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
  async persistTenantCredits(before = {}, after = {}) {
    const organizationId = tenantCreditOrganizationId(before, after);
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [organizationId]);
      await client.query("SELECT set_config('app.current_organization_id', $1, true)", [organizationId]);
      await changed(before.platformPlans, after.platformPlans, (x) =>
        client.query(
          "INSERT INTO platform_plans (id,name,target,enabled_agent_ids,workflow_ids,knowledge_collection_ids,customer_limit,monthly_price_cents,ai_call_quota_monthly,cycle_credits,cycle_rollover,staff_limit,enterprise_limit,currency,billing_cycle,status,created_by,updated_by,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20) ON CONFLICT(id) DO UPDATE SET workflow_ids=EXCLUDED.workflow_ids,knowledge_collection_ids=EXCLUDED.knowledge_collection_ids,cycle_credits=EXCLUDED.cycle_credits,cycle_rollover=EXCLUDED.cycle_rollover,staff_limit=EXCLUDED.staff_limit,enterprise_limit=EXCLUDED.enterprise_limit,status=EXCLUDED.status,updated_by=EXCLUDED.updated_by,updated_at=EXCLUDED.updated_at",
          [x.id,x.name,x.target||"",JSON.stringify(x.enabledAgentIds||[]),JSON.stringify(x.workflowIds||[]),JSON.stringify(x.knowledgeCollectionIds||[]),x.customerLimit||0,x.monthlyPriceCents||0,x.aiCallQuotaMonthly||0,x.cycleCredits??1000,x.cycleRollover?1:0,x.staffLimit||0,x.enterpriseLimit||0,x.currency||"CNY",x.billingCycle||"monthly",x.status||"active",x.createdBy||"",x.updatedBy||"",x.createdAt,x.updatedAt],
        ),
      );
      await changed(before.tenantPlanBindings, after.tenantPlanBindings, (x) =>
        client.query(
          "INSERT INTO tenant_plan_bindings (id,organization_id,plan_id,status,started_at,renewal_at,billing_status,billing_effective_at,billing_anchor_at,billing_time_zone,created_at,updated_at,updated_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) ON CONFLICT(organization_id) DO UPDATE SET plan_id=EXCLUDED.plan_id,status=EXCLUDED.status,renewal_at=EXCLUDED.renewal_at,billing_status=EXCLUDED.billing_status,billing_effective_at=EXCLUDED.billing_effective_at,billing_anchor_at=EXCLUDED.billing_anchor_at,billing_time_zone=EXCLUDED.billing_time_zone,updated_at=EXCLUDED.updated_at,updated_by=EXCLUDED.updated_by",
          [x.id,x.organizationId,x.planId,x.status||"active",x.startedAt||x.billingEffectiveAt||x.createdAt,x.renewalAt||null,x.billingStatus||"disabled",x.billingEffectiveAt||null,x.billingAnchorAt||null,x.billingTimeZone||"Asia/Shanghai",x.createdAt,x.updatedAt,x.updatedBy||""],
        ),
      );
      await persistTenantCredits(client, before, after);
      await thisInsertAudits(client, after.auditLogs || []);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
  async loadPlatformGlobalKnowledge() {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN READ ONLY");
      await client.query("SELECT set_config('app.system_scope', 'platform', true)");
      const result = await client.query(
        `SELECT app.settings
           FROM application_settings app
          WHERE COALESCE(app.settings::jsonb->'platformOps'->'globalKnowledge','[]'::jsonb) <> '[]'::jsonb
            AND EXISTS (
              SELECT 1
                FROM users usr
                JOIN rbac_user_roles assignment
                  ON assignment.organization_id=usr.organization_id
                 AND assignment.user_id=usr.id
                JOIN rbac_roles role ON role.id=assignment.role_id
               WHERE usr.organization_id=app.organization_id
                 AND usr.deleted_at IS NULL
                 AND usr.status='active'
                 AND role.name='system_admin'
            )
          ORDER BY app.updated_at DESC
          LIMIT 1`,
      );
      await client.query("COMMIT");
      const settings = parse(result.rows[0]?.settings, {});
      return listPublishedPlatformGlobalKnowledge({ settings });
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
  async loadInspectionFacts(store, organizationId, enterpriseId = "", targetProjection = "") {
    const client = await this.pool.connect();
    const values = enterpriseId ? [organizationId, enterpriseId] : [organizationId];
    const enterpriseFilter = enterpriseId ? "AND enterprise_id=$2" : "";
    try {
      await client.query("BEGIN READ ONLY");
      await client.query("SELECT set_config('app.system_scope', 'platform', true)");
      const tasks = await client.query(`SELECT * FROM tax_tasks WHERE organization_id=$1 ${enterpriseFilter} ORDER BY updated_at DESC LIMIT 500`, values);
      const tickets = await client.query(`SELECT * FROM tickets WHERE organization_id=$1 ${enterpriseFilter} AND deleted_at IS NULL ORDER BY updated_at DESC LIMIT 500`, values);
      const objects = await client.query(`SELECT * FROM business_objects WHERE organization_id=$1 ${enterpriseFilter} ORDER BY updated_at DESC LIMIT 500`, values);
      const alerts = await client.query(`SELECT * FROM alerts WHERE organization_id=$1 ${enterpriseFilter} ORDER BY updated_at DESC LIMIT 500`, values);
      const invoices = await client.query(`SELECT * FROM invoice_workflows WHERE organization_id=$1 ${enterpriseFilter} AND deleted_at IS NULL ORDER BY updated_at DESC LIMIT 500`, values);
      const audits = await client.query(`SELECT id,organization_id,enterprise_id,actor_user_id,action,resource_type,resource_id,result,created_at FROM audit_logs WHERE organization_id=$1 ${enterpriseFilter} ORDER BY created_at DESC LIMIT 100`, values);
      const knowledgeState = { knowledgeSources: [], knowledgeSourceVersions: [] };
      if (targetProjection === "knowledge") {
        const knowledgeValues = enterpriseId
          ? [organizationId, ["knowledgeSources", "knowledgeSourceVersions"], enterpriseId]
          : [organizationId, ["knowledgeSources", "knowledgeSourceVersions"]];
        const knowledgeEnterpriseFilter = enterpriseId
          ? "AND (enterprise_id IS NULL OR enterprise_id=$3)"
          : "";
        const knowledge = await client.query(
          `SELECT collection_key,payload_json
             FROM formal_service_records
            WHERE organization_id=$1
              AND collection_key=ANY($2::text[])
              ${knowledgeEnterpriseFilter}
            ORDER BY updated_at DESC,record_id ASC
            LIMIT 1000`,
          knowledgeValues,
        );
        for (const row of knowledge.rows) {
          const collection = row.collection_key;
          if (Array.isArray(knowledgeState[collection])) {
            knowledgeState[collection].push(parse(row.payload_json, {}));
          }
        }
      }
      await client.query("COMMIT");
      return { ...store, taxTasks:tasks.rows.map(generic), tickets:tickets.rows.map(generic), businessObjects:objects.rows.map(generic), businessAlerts:alerts.rows.map(generic), invoices:invoices.rows.map(generic), auditLogs:audits.rows.map(generic), ...knowledgeState };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
  async appendAudits(rows = []) {
    if (!rows.length) return;
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.system_scope', 'platform', true)");
      for (const a of rows)
        await client.query(
          "INSERT INTO audit_logs (id,organization_id,enterprise_id,actor_user_id,session_id,action,resource_type,resource_id,result,ip_address,user_agent,request_id,details,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) ON CONFLICT(id) DO NOTHING",
          [
            a.id,
            a.organizationId,
            a.enterpriseId || null,
            a.actorUserId || a.actorId,
            a.sessionId || null,
            a.action,
            a.resourceType,
            a.resourceId || null,
            a.result || "success",
            a.ipAddress || "",
            a.userAgent || "",
            a.requestId || "",
            typeof a.detail === "string"
              ? a.detail
              : JSON.stringify(a.details || a.detail || {}),
            a.createdAt,
          ],
        );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
  async listAudits(options = {}) {
    const page = bounded(options.page, 1, 100000, "PAGE");
    const pageSize = bounded(options.pageSize, 1, 500, "PAGE_SIZE");
    const values = [];
    const filters = ["action LIKE 'platform:%'"];
    const action = limited(options.action, 160, "ACTION");
    const result = limited(options.result, 20, "RESULT");
    if (action) filters.push(`action=$${values.push(action)}`);
    if (result) {
      if (!["success", "denied", "failed"].includes(result))
        throw coded("INVALID_RESULT", 400);
      filters.push(`result=$${values.push(result)}`);
    }
    const where = filters.join(" AND ");
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN READ ONLY");
      await client.query("SELECT set_config('app.system_scope', 'platform', true)");
      const count = await client.query(
        `SELECT COUNT(*)::integer AS total FROM audit_logs WHERE ${where}`,
        values,
      );
      const rows = await client.query(
        `SELECT * FROM audit_logs WHERE ${where} ORDER BY created_at DESC,id DESC LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
        [...values, pageSize, (page - 1) * pageSize],
      );
      const detailId = limited(
        options.auditId || options.detailId,
        160,
        "AUDIT_ID",
      );
      let detail = null;
      if (detailId) {
        const detailResult = await client.query(
          "SELECT * FROM audit_logs WHERE id=$1 AND action LIKE 'platform:%' LIMIT 1",
          [detailId],
        );
        detail = detailResult.rows[0] ? audit(detailResult.rows[0]) : null;
      }
      await client.query("COMMIT");
      return {
        items: rows.rows.map(audit),
        total: Number(count.rows[0]?.total || 0),
        page,
        pageSize,
        detail,
      };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
  async agentQuality(options = {}) {
    const organizationId = limited(
      options.organizationId,
      160,
      "ORGANIZATION_ID",
    );
    const values = [];
    const scope = organizationId
      ? `AND record.organization_id=$${values.push(organizationId)}`
      : "";
    const normalized = `CASE record.payload_json::jsonb->>'agentType' WHEN 'collection' THEN 'finance_management' WHEN 'customer_success' THEN 'customer_maintenance' WHEN 'supervisor' THEN 'review_assistant' ELSE record.payload_json::jsonb->>'agentType' END`;
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN READ ONLY");
      await client.query("SELECT set_config('app.system_scope', 'platform', true)");
      const agents = await client.query(
        `SELECT ${normalized} AS agent_type,COUNT(*)::integer AS total_runs,COUNT(*) FILTER(WHERE record.payload_json::jsonb->>'outcome'='adopted')::integer AS adopted,COUNT(*) FILTER(WHERE record.payload_json::jsonb->>'outcome'='modified')::integer AS modified,COUNT(*) FILTER(WHERE record.payload_json::jsonb->>'outcome'='rejected')::integer AS rejected,COUNT(*) FILTER(WHERE record.payload_json::jsonb->>'outcome'='handoff')::integer AS handoff,COUNT(*) FILTER(WHERE record.payload_json::jsonb->>'outcome'='failed')::integer AS failed,ROUND(AVG(COALESCE((record.payload_json::jsonb->'metrics'->>'durationMs')::numeric,0)))::integer AS average_duration_ms,COALESCE(percentile_disc(0.95) WITHIN GROUP(ORDER BY COALESCE((record.payload_json::jsonb->'metrics'->>'durationMs')::bigint,0)),0)::integer AS p95_duration_ms FROM formal_service_records record WHERE record.collection_key = 'agentRunEvaluations' ${scope} GROUP BY ${normalized}`,
        values,
      );
      const organizations = await client.query(
        `SELECT organization.id AS organization_id,organization.name AS organization_name,COUNT(record.record_id)::integer AS total_runs,COUNT(record.record_id) FILTER(WHERE record.payload_json::jsonb->>'outcome'='failed')::integer AS failed FROM organizations organization LEFT JOIN formal_service_records record ON record.organization_id=organization.id AND record.collection_key='agentRunEvaluations' WHERE organization.deleted_at IS NULL ${organizationId ? "AND organization.id=$1" : ""} GROUP BY organization.id,organization.name ORDER BY organization.name`,
        organizationId ? [organizationId] : [],
      );
      await client.query("COMMIT");
      return {
        agents: agents.rows.map(qualityAgent),
        organizations: organizations.rows.map(qualityOrganization),
        totalRuns: agents.rows.reduce(
          (sum, row) => sum + Number(row.total_runs || 0),
          0,
        ),
      };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
  async professionalQuality(options = {}) {
    const organizationId = limited(options.organizationId, 160, "ORGANIZATION_ID");
    const values = organizationId ? [organizationId] : [];
    const scope = organizationId ? "AND organization.id=$1" : "";
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN READ ONLY");
      await client.query("SELECT set_config('app.system_scope', 'platform', true)");
      const result = await client.query(
        `SELECT organization.id AS organization_id,
                organization.name AS organization_name,
                COUNT(record.record_id) FILTER(WHERE record.collection_key='knowledgeSources')::integer AS total_knowledge_sources,
                COUNT(record.record_id) FILTER(WHERE record.collection_key='knowledgeSources' AND record.payload_json::jsonb->>'status'='published')::integer AS published_knowledge_sources,
                COUNT(record.record_id) FILTER(WHERE record.collection_key='knowledgeSourceVersions' AND record.payload_json::jsonb->>'status'='published')::integer AS published_knowledge_versions,
                COUNT(record.record_id) FILTER(WHERE record.collection_key='knowledgeSourceVersions' AND record.payload_json::jsonb->>'status'='published' AND NULLIF(record.payload_json::jsonb->>'expiresAt','')::timestamptz < CURRENT_TIMESTAMP)::integer AS expired_knowledge_versions,
                COALESCE(jsonb_array_length(COALESCE(settings.settings::jsonb->'professionalGovernance'->'feedback','[]'::jsonb)),0)::integer AS feedback_count
           FROM organizations organization
           LEFT JOIN formal_service_records record
             ON record.organization_id=organization.id
            AND record.collection_key=ANY($${values.length + 1}::text[])
           LEFT JOIN application_settings settings ON settings.organization_id=organization.id
          WHERE organization.deleted_at IS NULL ${scope}
          GROUP BY organization.id,organization.name,settings.settings
          ORDER BY organization.name`,
        [...values, ["knowledgeSources", "knowledgeSourceVersions"]],
      );
      await client.query("COMMIT");
      return result.rows.map((row) => {
        const totalKnowledgeSources = Number(row.total_knowledge_sources || 0);
        const publishedKnowledgeSources = Number(row.published_knowledge_sources || 0);
        const feedbackCount = Number(row.feedback_count || 0);
        return {
          organizationId: row.organization_id,
          organizationName: row.organization_name,
          dataAvailable: totalKnowledgeSources > 0 || feedbackCount > 0,
          totalKnowledgeSources,
          publishedKnowledgeSources,
          publishedKnowledgeVersions: Number(row.published_knowledge_versions || 0),
          expiredKnowledgeVersions: Number(row.expired_knowledge_versions || 0),
          feedbackCount,
          sourceCoverageBasisPoints: totalKnowledgeSources
            ? Math.round((publishedKnowledgeSources / totalKnowledgeSources) * 10_000)
            : 0,
        };
      });
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
  async taskStatePilotFacts(options = {}) {
    const settingsOrganizationId = limited(
      options.settingsOrganizationId,
      160,
      "SETTINGS_ORGANIZATION_ID",
    );
    const organizationId = limited(
      options.organizationId,
      160,
      "ORGANIZATION_ID",
    );
    const capabilityId = limited(
      options.capabilityId,
      160,
      "CAPABILITY_ID",
    );
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN READ ONLY");
      await client.query("SELECT set_config('app.system_scope', 'platform', true)");
      const organizations = await client.query(
        "SELECT id,name,status FROM organizations WHERE deleted_at IS NULL ORDER BY name,id",
      );
      const settingsResult = settingsOrganizationId
        ? await client.query(
            "SELECT settings FROM application_settings WHERE organization_id=$1 LIMIT 1",
            [settingsOrganizationId],
          )
        : { rows: [] };
      const rows = await client.query(`
        WITH pilot_scope AS (
          SELECT
            organization_id,
            CASE
              WHEN type='consultation' THEN 'customer_service'
              WHEN type='material' THEN 'material_management'
              WHEN type='bookkeeping' THEN 'bookkeeping_preparation'
              WHEN type='invoice' THEN 'invoice_processing'
              WHEN type IN ('tax_filing','declaration','filing') THEN 'filing_preparation'
              WHEN type='invoice_verification' THEN 'review_center'
              WHEN type='risk' THEN 'risk_monitoring'
              WHEN type='customer_success' THEN 'service_coordination'
              WHEN type='collection' THEN 'fee_management'
              WHEN type='tax'
                AND (COALESCE(title,'') || ' ' || COALESCE(summary,'')) ~ '(做账|记账|凭证|流水)'
                THEN 'bookkeeping_preparation'
              WHEN type='tax' THEN 'filing_preparation'
              ELSE 'service_coordination'
            END AS capability_id,
            COALESCE(state_model_version,'legacy') AS state_model_version,
            COALESCE(state_projection_status,'legacy_unverified') AS state_projection_status,
            COALESCE(task_state_json->>'mainStatus','') AS main_status,
            COALESCE(task_state_json->>'exceptionStatus','') AS exception_status,
            CASE WHEN task_state_json->>'isFormalResult'='true' THEN TRUE ELSE FALSE END AS is_formal_result
          FROM tax_tasks
          WHERE organization_id=$1
        )
        SELECT
          organization_id,
          capability_id,
          state_model_version,
          state_projection_status,
          main_status,
          exception_status,
          is_formal_result,
          COUNT(*)::integer AS count
        FROM pilot_scope
        WHERE capability_id=$2
        GROUP BY
          organization_id,
          capability_id,
          state_model_version,
          state_projection_status,
          main_status,
          exception_status,
          is_formal_result
        ORDER BY organization_id,capability_id,state_projection_status
      `, [organizationId, capabilityId]);
      await client.query("COMMIT");
      return {
        organizations: organizations.rows.map((row) => ({
          id: row.id,
          name: row.name,
          status: row.status,
        })),
        settings: parse(settingsResult.rows[0]?.settings, {}),
        rows: rows.rows.map((row) => ({
          organizationId: row.organization_id,
          capabilityId: row.capability_id,
          stateModelVersion: row.state_model_version,
          stateProjectionStatus: row.state_projection_status,
          mainStatus: row.main_status,
          exceptionStatus: row.exception_status,
          isFormalResult: row.is_formal_result === true,
          count: Number(row.count || 0),
        })),
      };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
  async persistControlPlane(before, after) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.system_scope', 'platform', true)");
      const organizationActivations = activatedOrganizations(
        before.organizations,
        after.organizations,
      );
      if (organizationActivations.length) {
        await client.query(
          "SELECT pg_advisory_xact_lock(hashtext('launch:organizations'))",
        );
        const count = await client.query(
          "SELECT COUNT(*)::integer AS current FROM organizations WHERE deleted_at IS NULL AND status = 'active'",
        );
        assertQuotaAvailable({
          resource: 'organization',
          current: Number(count.rows[0]?.current || 0),
          requested: organizationActivations.length,
          limit: 5,
        });
      }
      await changed(
        before.organizations,
        after.organizations,
        async (x, prior) =>
          prior
            ? client.query(
                "UPDATE organizations SET name=$1,status=$2,updated_at=$3,deleted_at=$4 WHERE id=$5",
                [x.name, x.status, x.updatedAt, x.deletedAt || null, x.id],
              )
            : client.query(
                "INSERT INTO organizations (id,name,status,created_at,updated_at,deleted_at) VALUES ($1,$2,$3,$4,$5,$6)",
                [
                  x.id,
                  x.name,
                  x.status || "active",
                  x.createdAt,
                  x.updatedAt,
                  x.deletedAt || null,
                ],
              ),
      );
      await changed(before.users, after.users, (x, prior) =>
        prior ? undefined : insertTenantAdmin(client, x),
      );
      await changed(before.platformPlans, after.platformPlans, (x) =>
        client.query(
          "INSERT INTO platform_plans (id,name,target,enabled_agent_ids,workflow_ids,knowledge_collection_ids,customer_limit,monthly_price_cents,ai_call_quota_monthly,cycle_credits,cycle_rollover,staff_limit,enterprise_limit,currency,billing_cycle,status,created_by,updated_by,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20) ON CONFLICT(id) DO UPDATE SET name=EXCLUDED.name,target=EXCLUDED.target,enabled_agent_ids=EXCLUDED.enabled_agent_ids,workflow_ids=EXCLUDED.workflow_ids,knowledge_collection_ids=EXCLUDED.knowledge_collection_ids,customer_limit=EXCLUDED.customer_limit,monthly_price_cents=EXCLUDED.monthly_price_cents,ai_call_quota_monthly=EXCLUDED.ai_call_quota_monthly,cycle_credits=EXCLUDED.cycle_credits,cycle_rollover=EXCLUDED.cycle_rollover,staff_limit=EXCLUDED.staff_limit,enterprise_limit=EXCLUDED.enterprise_limit,currency=EXCLUDED.currency,billing_cycle=EXCLUDED.billing_cycle,status=EXCLUDED.status,updated_by=EXCLUDED.updated_by,updated_at=EXCLUDED.updated_at",
          [
            x.id,
            x.name,
            x.target || "",
            JSON.stringify(x.enabledAgentIds || []),
            JSON.stringify(x.workflowIds || []),
            JSON.stringify(x.knowledgeCollectionIds || []),
            x.customerLimit || 0,
            x.monthlyPriceCents || 0,
            x.aiCallQuotaMonthly || 0,
            x.cycleCredits ?? 1000,
            x.cycleRollover ? 1 : 0,
            x.staffLimit || 0,
            x.enterpriseLimit || 0,
            x.currency || "CNY",
            x.billingCycle || "monthly",
            x.status || "active",
            x.createdBy || "",
            x.updatedBy || "",
            x.createdAt,
            x.updatedAt,
          ],
        ),
      );
      await changed(before.tenantPlanBindings, after.tenantPlanBindings, (x) =>
        client.query(
          "INSERT INTO tenant_plan_bindings (id,organization_id,plan_id,status,started_at,renewal_at,billing_status,billing_effective_at,billing_anchor_at,billing_time_zone,created_at,updated_at,updated_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) ON CONFLICT(organization_id) DO UPDATE SET plan_id=EXCLUDED.plan_id,status=EXCLUDED.status,renewal_at=EXCLUDED.renewal_at,billing_status=EXCLUDED.billing_status,billing_effective_at=EXCLUDED.billing_effective_at,billing_anchor_at=EXCLUDED.billing_anchor_at,billing_time_zone=EXCLUDED.billing_time_zone,updated_at=EXCLUDED.updated_at,updated_by=EXCLUDED.updated_by",
          [
            x.id,
            x.organizationId,
            x.planId,
            x.status,
            x.startedAt,
            x.renewalAt || null,
            x.billingStatus || "disabled",
            x.billingEffectiveAt || null,
            x.billingAnchorAt || null,
            x.billingTimeZone || "Asia/Shanghai",
            x.createdAt,
            x.updatedAt,
            x.updatedBy || "",
          ],
        ),
      );
      await persistTenantCredits(client, before, after);
      await changed(before.tenantBranding, after.tenantBranding, (x) =>
        client.query(
          "INSERT INTO tenant_branding (id,organization_id,bot_name,logo_asset_ref,theme_color,welcome_message,created_at,updated_at,updated_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT(organization_id) DO UPDATE SET bot_name=EXCLUDED.bot_name,logo_asset_ref=EXCLUDED.logo_asset_ref,theme_color=EXCLUDED.theme_color,welcome_message=EXCLUDED.welcome_message,updated_at=EXCLUDED.updated_at,updated_by=EXCLUDED.updated_by",
          [
            x.id,
            x.organizationId,
            x.botName,
            x.logoAssetRef || "",
            x.themeColor || "#2563EB",
            x.welcomeMessage || "",
            x.createdAt,
            x.updatedAt,
            x.updatedBy || "",
          ],
        ),
      );
      await changed(before.tenantAgentConfigs, after.tenantAgentConfigs, (x) =>
        client.query(
          "INSERT INTO tenant_agent_configs (id,organization_id,agent_id,enabled,model,workflow,knowledge_base_ids,created_at,updated_at,updated_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT(organization_id,agent_id) DO UPDATE SET enabled=EXCLUDED.enabled,model=EXCLUDED.model,workflow=EXCLUDED.workflow,knowledge_base_ids=EXCLUDED.knowledge_base_ids,updated_at=EXCLUDED.updated_at,updated_by=EXCLUDED.updated_by",
          [
            x.id,
            x.organizationId,
            x.agentId,
            x.enabled ? 1 : 0,
            x.model || "",
            x.workflow || "",
            JSON.stringify(x.knowledgeBaseIds || []),
            x.createdAt,
            x.updatedAt,
            x.updatedBy || "",
          ],
        ),
      );
      await changed(
        before.platformBillingRecords,
        after.platformBillingRecords,
        (x) =>
          client.query(
            "INSERT INTO platform_billing_records (id,organization_id,plan_id,period_month,amount_cents,currency,status,due_date,paid_at,created_at,updated_at,updated_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT(organization_id,period_month) DO UPDATE SET plan_id=EXCLUDED.plan_id,amount_cents=EXCLUDED.amount_cents,currency=EXCLUDED.currency,status=EXCLUDED.status,due_date=EXCLUDED.due_date,paid_at=EXCLUDED.paid_at,updated_at=EXCLUDED.updated_at,updated_by=EXCLUDED.updated_by",
            [
              x.id,
              x.organizationId,
              x.planId || "",
              x.periodMonth,
              x.amountCents || 0,
              x.currency || "CNY",
              x.status,
              x.dueDate || null,
              x.paidAt || null,
              x.createdAt,
              x.updatedAt,
              x.updatedBy || "",
            ],
          ),
      );
      await changed(before.platformImportJobs, after.platformImportJobs, (x) =>
        client.query(
          "INSERT INTO platform_import_jobs (id,organization_id,enterprise_id,connector_id,import_type,status,source,payload_summary,created_by,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT(id) DO UPDATE SET status=EXCLUDED.status,payload_summary=EXCLUDED.payload_summary,updated_at=EXCLUDED.updated_at",
          [
            x.id,
            x.organizationId,
            x.enterpriseId || null,
            x.connectorId,
            x.importType,
            x.status,
            x.source || "",
            JSON.stringify(x.payloadSummary || {}),
            x.createdBy,
            x.createdAt,
            x.updatedAt,
          ],
        ),
      );
      if (JSON.stringify(before.settings || {}) !== JSON.stringify(after.settings || {})) {
        if (before.settingsVersion == null) {
          const inserted = await client.query(
            "INSERT INTO application_settings (organization_id,settings,version,updated_by,updated_at) VALUES ($1,$2,1,$3,$4) ON CONFLICT(organization_id) DO NOTHING",
            [after.settingsOwnerOrganizationId, JSON.stringify(after.settings || {}), after.settingsUpdatedBy, new Date().toISOString()],
          );
          if (inserted.rowCount !== 1) throw coded("STORE_VERSION_CONFLICT", 409);
        } else {
          const updated = await client.query(
            "UPDATE application_settings SET settings=$1,version=version+1,updated_by=$2,updated_at=$3 WHERE organization_id=$4 AND version=$5",
            [JSON.stringify(after.settings || {}), after.settingsUpdatedBy, new Date().toISOString(), after.settingsOwnerOrganizationId, before.settingsVersion],
          );
          if (updated.rowCount !== 1) throw coded("STORE_VERSION_CONFLICT", 409);
        }
      }
      for (const initialization of after.t80TenantSettingsInitializations || []) {
        await persistT80TenantSettingsInitialization(client, initialization, after);
      }
      for (const mutation of after.taskStateV2PilotSettingsMutations || []) {
        await persistTaskStateV2PilotSettings(client, mutation, after);
      }
      await thisInsertAudits(client, after.auditLogs || []);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
}

async function loadTenantCreditRows(client, organizationId) {
  const periods = await client.query(
    "SELECT * FROM tenant_credit_periods WHERE organization_id=$1 ORDER BY starts_at ASC,id ASC",
    [organizationId],
  );
  const batches = await client.query(
    "SELECT * FROM tenant_credit_batches WHERE organization_id=$1 ORDER BY effective_at ASC,id ASC",
    [organizationId],
  );
  const userLimits = await client.query(
    "SELECT * FROM tenant_credit_user_limits WHERE organization_id=$1 ORDER BY user_id ASC",
    [organizationId],
  );
  const reservations = await client.query(
    "SELECT * FROM tenant_credit_reservations WHERE organization_id=$1 ORDER BY created_at ASC,id ASC",
    [organizationId],
  );
  const ledger = await client.query(
    "SELECT * FROM tenant_credit_ledger WHERE organization_id=$1 ORDER BY created_at DESC,id DESC LIMIT 5000",
    [organizationId],
  );
  const providerCosts = await client.query(
    "SELECT * FROM external_provider_cost_records WHERE organization_id=$1 ORDER BY created_at DESC,id DESC LIMIT 5000",
    [organizationId],
  );
  const providerCostTotal = await client.query(
    "SELECT COALESCE(SUM(cost_micros),0)::text AS total_cost_micros FROM external_provider_cost_records WHERE organization_id=$1",
    [organizationId],
  );
  return {
    tenantCreditPeriods: periods.rows.map(creditPeriod),
    tenantCreditBatches: batches.rows.map(creditBatch),
    tenantCreditUserLimits: userLimits.rows.map(creditUserLimit),
    tenantCreditReservations: reservations.rows.map(creditReservation),
    tenantCreditLedger: ledger.rows.map(creditLedgerEntry),
    externalProviderCostRecords: providerCosts.rows.map(providerCost),
    providerCostMicrosTotal: safeMicrosTotal(providerCostTotal.rows[0]?.total_cost_micros),
  };
}

function tenantCreditOrganizationId(before, after) {
  const ids = creditOrganizationIds(before, after);
  if (ids.length !== 1) throw coded("T81_TENANT_CREDIT_SCOPE_REQUIRED", 400);
  return ids[0];
}

function creditOrganizationIds(before = {}, after = {}) {
  const collections = [
    "tenantPlanBindings", "tenantCreditPeriods", "tenantCreditBatches",
    "tenantCreditUserLimits", "tenantCreditReservations", "tenantCreditLedger",
    "externalProviderCostRecords", "auditLogs",
  ];
  return [...new Set(collections.flatMap((collection) => [
    ...(before[collection] || []), ...(after[collection] || []),
  ]).map((item) => item.organizationId).filter(Boolean))].sort();
}

async function persistTenantCredits(client, before, after) {
  const organizationIds = creditOrganizationIds(before, after);
  for (const organizationId of organizationIds) {
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
      `t81-credits:${organizationId}`,
    ]);
    const batchIds = (before.tenantCreditBatches || [])
      .filter((item) => item.organizationId === organizationId)
      .map((item) => item.id);
    if (batchIds.length) {
      await client.query(
        "SELECT id FROM tenant_credit_batches WHERE organization_id=$1 AND id=ANY($2::text[]) FOR UPDATE",
        [organizationId, batchIds],
      );
    }
  }
  await changed(before.tenantCreditPeriods, after.tenantCreditPeriods, async (x, prior) => {
    const result = prior
      ? await client.query(
          "UPDATE tenant_credit_periods SET ends_at=$1,status=$2,updated_at=$3 WHERE id=$4 AND organization_id=$5 AND updated_at=$6",
          [x.endsAt, x.status || "active", x.updatedAt, x.id, x.organizationId, prior.updatedAt],
        )
      : await client.query(
          "INSERT INTO tenant_credit_periods (id,organization_id,plan_id,period_index,anchor_day,starts_at,ends_at,status,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT(id) DO NOTHING",
          [x.id, x.organizationId, x.planId, x.periodIndex || 0, x.anchorDay, x.startsAt, x.endsAt, x.status || "active", x.createdAt, x.updatedAt],
        );
    assertCreditWrite(result);
  });
  await changed(before.tenantCreditBatches, after.tenantCreditBatches, async (x, prior) => {
    const result = prior
      ? await client.query(
          "UPDATE tenant_credit_batches SET remaining_credits=$1,reserved_credits=$2,status=$3,reversed_credits=$4,reversal_reserved_credits=$5,reversal_reason=$6,reversed_at=$7,reversed_by=$8,expires_at=$9,reason=$10,updated_at=$11 WHERE id=$12 AND organization_id=$13 AND remaining_credits=$14 AND reserved_credits=$15 AND updated_at=$16",
          [x.remainingCredits, x.reservedCredits || 0, x.status || "active", x.reversedCredits || 0, x.reversalReservedCredits || 0, x.reversalReason || "", x.reversedAt || null, x.reversedBy || null, x.expiresAt || null, x.reason || "", x.updatedAt, x.id, x.organizationId, prior.remainingCredits, prior.reservedCredits || 0, prior.updatedAt],
        )
      : await client.query(
          "INSERT INTO tenant_credit_batches (id,organization_id,period_id,source,idempotency_key,request_fingerprint,requested_expires_at,granted_credits,remaining_credits,reserved_credits,status,reversed_credits,reversal_reserved_credits,reversal_reason,reversed_at,reversed_by,effective_at,expires_at,reason,created_by,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22) ON CONFLICT(id) DO NOTHING",
          [x.id, x.organizationId, x.periodId || null, x.source, x.idempotencyKey, x.requestFingerprint || "", x.requestedExpiresAt || null, x.grantedCredits, x.remainingCredits, x.reservedCredits || 0, x.status || "active", x.reversedCredits || 0, x.reversalReservedCredits || 0, x.reversalReason || "", x.reversedAt || null, x.reversedBy || null, x.effectiveAt, x.expiresAt || null, x.reason || "", x.createdBy, x.createdAt, x.updatedAt],
        );
    assertCreditWrite(result);
  });
  await changed(before.tenantCreditUserLimits, after.tenantCreditUserLimits, async (x) => {
    const result = await client.query(
      "INSERT INTO tenant_credit_user_limits (id,organization_id,user_id,credit_limit,status,updated_by,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(organization_id,user_id) DO UPDATE SET credit_limit=EXCLUDED.credit_limit,status=EXCLUDED.status,updated_by=EXCLUDED.updated_by,updated_at=EXCLUDED.updated_at",
      [x.id, x.organizationId, x.userId, x.limit, x.status || "active", x.updatedBy, x.createdAt, x.updatedAt],
    );
    assertCreditWrite(result);
  });
  await changed(before.tenantCreditReservations, after.tenantCreditReservations, async (x, prior) => {
    const values = [
      x.linkedTaskId || null, x.status, JSON.stringify(x.allocations || []),
      x.reason || "", x.reversedAt || null, x.reversedBy || null, x.attemptCount || 1, x.updatedAt,
      x.id, x.organizationId,
    ];
    const result = prior
      ? await client.query(
          "UPDATE tenant_credit_reservations SET linked_task_id=$1,status=$2,allocations_json=$3,reason=$4,reversed_at=$5,reversed_by=$6,attempt_count=$7,updated_at=$8 WHERE id=$9 AND organization_id=$10 AND status=$11 AND updated_at=$12",
          [...values, prior.status, prior.updatedAt],
        )
      : await client.query(
          "INSERT INTO tenant_credit_reservations (id,organization_id,enterprise_id,period_id,root_task_id,linked_task_id,actor_user_id,idempotency_key,task_created_at,credits,status,attempt_count,allocations_json,reason,reversed_at,reversed_by,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) ON CONFLICT(id) DO NOTHING",
          [x.id, x.organizationId, x.enterpriseId, x.periodId || null, x.rootTaskId, x.linkedTaskId || null, x.actorUserId, x.idempotencyKey, x.taskCreatedAt || x.createdAt, x.credits || 1, x.status, x.attemptCount || 1, JSON.stringify(x.allocations || []), x.reason || "", x.reversedAt || null, x.reversedBy || null, x.createdAt, x.updatedAt],
        );
    assertCreditWrite(result);
  });
  await changed(before.tenantCreditLedger, after.tenantCreditLedger, async (x, prior) => {
    if (prior) throw coded("T81_CREDIT_LEDGER_IMMUTABLE", 409);
    const result = await client.query(
      "INSERT INTO tenant_credit_ledger (id,organization_id,enterprise_id,period_id,batch_id,reservation_id,root_task_id,action,credits,actor_user_id,resource_type,resource_id,reason,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) ON CONFLICT(id) DO NOTHING",
      [x.id, x.organizationId, x.enterpriseId || null, x.periodId || null, x.batchId || null, x.reservationId || null, x.rootTaskId || null, x.action, x.credits, x.actorUserId, x.resourceType, x.resourceId, x.reason || "", x.createdAt],
    );
    assertCreditWrite(result);
  });
  await changed(before.externalProviderCostRecords, after.externalProviderCostRecords, async (x, prior) => {
    if (prior) throw coded("T81_PROVIDER_COST_IMMUTABLE", 409);
    const result = await client.query(
      "INSERT INTO external_provider_cost_records (id,organization_id,enterprise_id,task_id,provider,capability,outcome,units,cost_micros,fallback_result,created_by,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT(id) DO NOTHING",
      [x.id, x.organizationId, x.enterpriseId, x.taskId, x.provider, x.capability, x.outcome, x.units || 0, x.costMicros || 0, x.fallbackResult || "", x.createdBy, x.createdAt],
    );
    assertCreditWrite(result);
  });
}

function assertCreditWrite(result) {
  if (Number(result?.rowCount) !== 1) throw coded("STORE_VERSION_CONFLICT", 409);
}

async function persistT80TenantSettingsInitialization(client, initialization, controlPlane) {
  const organizationId = limited(
    initialization?.organizationId,
    160,
    'ORGANIZATION_ID'
  );
  const tenantConfiguration = initialization?.tenantConfiguration;
  if (
    !tenantConfiguration
    || typeof tenantConfiguration !== 'object'
    || Array.isArray(tenantConfiguration)
    || tenantConfiguration.organizationId !== organizationId
  ) {
    throw coded('T80_TENANT_CONFIGURATION_INITIALIZATION_INVALID', 400);
  }
  if (!(controlPlane.organizations || []).some((item) => item.id === organizationId)) {
    throw coded('T80_TENANT_CONFIGURATION_ORGANIZATION_NOT_FOUND', 404);
  }
  const auditLogs = (initialization.auditLogs || []).filter((item) => (
    item.organizationId === organizationId
    && item.action === 't80:tenant_configuration:inherited'
    && item.resourceType === 't80_tenant_configuration'
    && item.resourceId === organizationId
  ));
  if (auditLogs.length !== 1) {
    throw coded('T80_TENANT_CONFIGURATION_INITIALIZATION_AUDIT_INVALID', 400);
  }
  await client.query(
    'SELECT pg_advisory_xact_lock(hashtext($1))',
    [`t80-tenant-configuration:${organizationId}`]
  );
  let locked = await lockTenantSettings(client, organizationId);
  if (hasT80TenantConfiguration(locked.rows[0]?.settings, organizationId)) return;
  if (
    locked.rows.length
    && hasConflictingT80TenantConfiguration(locked.rows[0]?.settings, organizationId)
  ) {
    throw coded('T80_TENANT_CONFIGURATION_INITIALIZATION_CONFLICT', 409);
  }
  let nextSettings = withT80TenantConfiguration(
    locked.rows[0]?.settings,
    organizationId,
    tenantConfiguration
  );
  const updatedAt = new Date().toISOString();
  if (!locked.rows.length) {
    const inserted = await client.query(
      'INSERT INTO application_settings (organization_id,settings,version,updated_by,updated_at) VALUES ($1,$2,1,$3,$4) ON CONFLICT(organization_id) DO NOTHING',
      [
        organizationId,
        JSON.stringify(nextSettings),
        controlPlane.settingsUpdatedBy,
        updatedAt
      ]
    );
    if (inserted.rowCount === 1) {
      await thisInsertAudits(client, auditLogs);
      return;
    }
    locked = await lockTenantSettings(client, organizationId);
    if (!locked.rows.length) throw coded('STORE_VERSION_CONFLICT', 409);
    if (hasT80TenantConfiguration(locked.rows[0]?.settings, organizationId)) return;
    if (
      locked.rows.length
      && hasConflictingT80TenantConfiguration(locked.rows[0]?.settings, organizationId)
    ) {
      throw coded('T80_TENANT_CONFIGURATION_INITIALIZATION_CONFLICT', 409);
    }
    nextSettings = withT80TenantConfiguration(
      locked.rows[0]?.settings,
      organizationId,
      tenantConfiguration
    );
  }
  const updated = await client.query(
    'UPDATE application_settings SET settings=$1,version=version+1,updated_by=$2,updated_at=$3 WHERE organization_id=$4 AND version=$5',
    [
      JSON.stringify(nextSettings),
      controlPlane.settingsUpdatedBy,
      updatedAt,
      organizationId,
      Number(locked.rows[0].version)
    ]
  );
  if (updated.rowCount !== 1) throw coded('STORE_VERSION_CONFLICT', 409);
  await thisInsertAudits(client, auditLogs);
}

async function lockTenantSettings(client, organizationId) {
  return client.query(
    'SELECT settings,version FROM application_settings WHERE organization_id=$1 FOR UPDATE',
    [organizationId]
  );
}

function hasT80TenantConfiguration(settings, organizationId) {
  const configuration = parse(settings, {})?.t80?.tenants?.[organizationId];
  return Boolean(
    configuration
    && typeof configuration === 'object'
    && !Array.isArray(configuration)
    && configuration.organizationId === organizationId
    && Number(configuration.version) >= 1
  );
}

function hasConflictingT80TenantConfiguration(settings, organizationId) {
  const configuration = parse(settings, {})?.t80?.tenants?.[organizationId];
  return configuration !== undefined
    && !hasT80TenantConfiguration(settings, organizationId);
}

function withT80TenantConfiguration(settings, organizationId, tenantConfiguration) {
  const current = parse(settings, {});
  const t80 = current.t80
    && typeof current.t80 === 'object'
    && !Array.isArray(current.t80)
    ? current.t80
    : {};
  const tenants = t80.tenants
    && typeof t80.tenants === 'object'
    && !Array.isArray(t80.tenants)
    ? t80.tenants
    : {};
  return {
    ...current,
    t80: {
      ...t80,
      tenants: {
        ...tenants,
        [organizationId]: structuredClone(tenantConfiguration)
      }
    }
  };
}

async function persistTaskStateV2PilotSettings(client, mutation, controlPlane) {
  const organizationId = limited(mutation?.organizationId, 160, 'ORGANIZATION_ID');
  const capabilityId = limited(mutation?.capabilityId, 160, 'CAPABILITY_ID');
  if (organizationId === controlPlane.settingsOwnerOrganizationId) {
    throw coded('TASK_STATE_PILOT_PLATFORM_ORGANIZATION_FORBIDDEN', 400);
  }
  if (!TASK_STATE_V2_PILOT_CAPABILITIES.has(capabilityId)) {
    throw coded('TASK_STATE_PILOT_CAPABILITY_NOT_ALLOWED', 400);
  }
  await client.query(
    "SELECT pg_advisory_xact_lock(hashtext($1))",
    [`task-state-v2-pilot:${organizationId}`]
  );
  const locked = await client.query(
    'SELECT settings,version FROM application_settings WHERE organization_id=$1 FOR UPDATE',
    [organizationId]
  );
  const current = parse(locked.rows[0]?.settings, {});
  const configured = Array.isArray(current.taskStateV2CapabilityWhitelist)
    ? current.taskStateV2CapabilityWhitelist
    : [];
  if (mutation.enabled === true) {
    if (configured.length && !(configured.length === 1 && configured[0] === capabilityId)) {
      throw coded('TASK_STATE_PILOT_TENANT_CAPABILITY_CONFLICT', 409);
    }
    current.taskStateV2CapabilityWhitelist = [capabilityId];
  } else if (configured.includes(capabilityId)) {
    current.taskStateV2CapabilityWhitelist = [];
  } else {
    return;
  }
  const updatedAt = new Date().toISOString();
  if (!locked.rows.length) {
    await client.query(
      'INSERT INTO application_settings (organization_id,settings,version,updated_by,updated_at) VALUES ($1,$2,1,$3,$4)',
      [organizationId, JSON.stringify(current), controlPlane.settingsUpdatedBy, updatedAt]
    );
    return;
  }
  const updated = await client.query(
    'UPDATE application_settings SET settings=$1,version=version+1,updated_by=$2,updated_at=$3 WHERE organization_id=$4 AND version=$5',
    [
      JSON.stringify(current),
      controlPlane.settingsUpdatedBy,
      updatedAt,
      organizationId,
      Number(locked.rows[0].version)
    ]
  );
  if (updated.rowCount !== 1) throw coded('STORE_VERSION_CONFLICT', 409);
}

const org = (r) => ({
  id: r.id,
  name: r.name,
  status: r.status,
  lifecycleState: r.lifecycle_state || 'active',
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  deletedAt: r.deleted_at,
});
const ent = (r) => ({
  id: r.id,
  organizationId: r.organization_id,
  name: r.name,
  status: r.status,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  deletedAt: r.deleted_at,
});
const user = (r) => ({
  id: r.id,
  organizationId: r.organization_id,
  tenantId: r.organization_id,
  username: r.username,
  name: r.display_name,
  status: r.status,
  role: r.legacy_role,
  roleLabel: r.role_label,
  company: r.company,
  enterpriseId: r.enterprise_id,
  roles: r.roles || [],
  passwordChangedAt: r.password_changed_at,
  ...parse(r.metadata, {}),
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  deletedAt: r.deleted_at,
});
const session = (r) => ({
  id: r.id,
  organizationId: r.organization_id,
  enterpriseId: r.enterprise_id,
  customerUserId: r.created_by,
  status: r.status,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});
const plan = (r) => ({
  id: r.id,
  name: r.name,
  target: r.target,
  enabledAgentIds: parse(r.enabled_agent_ids, []),
  workflowIds: parse(r.workflow_ids, []),
  knowledgeCollectionIds: parse(r.knowledge_collection_ids, []),
  customerLimit: Number(r.customer_limit || 0),
  monthlyPriceCents: Number(r.monthly_price_cents || 0),
  aiCallQuotaMonthly: Number(r.ai_call_quota_monthly || 0),
  cycleCredits: Number(r.cycle_credits || 1000),
  cycleRollover: Boolean(r.cycle_rollover),
  staffLimit: Number(r.staff_limit || 0),
  enterpriseLimit: Number(r.enterprise_limit || 0),
  currency: r.currency,
  billingCycle: r.billing_cycle,
  status: r.status,
  createdBy: r.created_by,
  updatedBy: r.updated_by,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});
const binding = (r) => ({
  id: r.id,
  organizationId: r.organization_id,
  planId: r.plan_id,
  status: r.status,
  billingStatus: r.billing_status,
  billingEffectiveAt: r.billing_effective_at,
  billingAnchorAt: r.billing_anchor_at,
  billingTimeZone: r.billing_time_zone,
  startedAt: r.started_at,
  renewalAt: r.renewal_at,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  updatedBy: r.updated_by,
});
const creditPeriod = (r) => ({
  id: r.id,
  organizationId: r.organization_id,
  planId: r.plan_id,
  periodIndex: Number(r.period_index || 0),
  anchorDay: Number(r.anchor_day),
  startsAt: r.starts_at,
  endsAt: r.ends_at,
  status: r.status,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});
const creditBatch = (r) => ({
  id: r.id,
  organizationId: r.organization_id,
  periodId: r.period_id,
  source: r.source,
  idempotencyKey: r.idempotency_key,
  requestFingerprint: r.request_fingerprint || '',
  requestedExpiresAt: r.requested_expires_at,
  grantedCredits: Number(r.granted_credits),
  remainingCredits: Number(r.remaining_credits),
  reservedCredits: Number(r.reserved_credits || 0),
  status: r.status || 'active',
  reversedCredits: Number(r.reversed_credits || 0),
  reversalReservedCredits: Number(r.reversal_reserved_credits || 0),
  reversalReason: r.reversal_reason || '',
  reversedAt: r.reversed_at || null,
  reversedBy: r.reversed_by || null,
  effectiveAt: r.effective_at,
  expiresAt: r.expires_at,
  reason: r.reason,
  createdBy: r.created_by,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});
const creditUserLimit = (r) => ({
  id: r.id,
  organizationId: r.organization_id,
  userId: r.user_id,
  limit: Number(r.credit_limit),
  status: r.status,
  updatedBy: r.updated_by,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});
const creditReservation = (r) => ({
  id: r.id,
  organizationId: r.organization_id,
  enterpriseId: r.enterprise_id,
  periodId: r.period_id,
  rootTaskId: r.root_task_id,
  linkedTaskId: r.linked_task_id,
  actorUserId: r.actor_user_id,
  idempotencyKey: r.idempotency_key,
  taskCreatedAt: r.task_created_at,
  credits: Number(r.credits),
  status: r.status,
  attemptCount: Number(r.attempt_count || 1),
  allocations: parse(r.allocations_json, []),
  reason: r.reason,
  ...(r.reversed_at ? { reversedAt: r.reversed_at } : {}),
  ...(r.reversed_by ? { reversedBy: r.reversed_by } : {}),
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});
const creditLedgerEntry = (r) => ({
  id: r.id,
  organizationId: r.organization_id,
  enterpriseId: r.enterprise_id,
  periodId: r.period_id,
  batchId: r.batch_id,
  reservationId: r.reservation_id,
  rootTaskId: r.root_task_id,
  action: r.action,
  credits: Number(r.credits),
  actorUserId: r.actor_user_id,
  resourceType: r.resource_type,
  resourceId: r.resource_id,
  reason: r.reason,
  createdAt: r.created_at,
});
const providerCost = (r) => ({
  id: r.id,
  organizationId: r.organization_id,
  enterpriseId: r.enterprise_id,
  taskId: r.task_id,
  provider: r.provider,
  capability: r.capability,
  outcome: r.outcome,
  units: Number(r.units || 0),
  costMicros: Number(r.cost_micros || 0),
  fallbackResult: r.fallback_result,
  createdBy: r.created_by,
  createdAt: r.created_at,
});
function safeMicrosTotal(value) {
  const total = Number(value || 0);
  if (!Number.isSafeInteger(total) || total < 0) throw coded('T81_PROVIDER_COST_TOTAL_INVALID', 500);
  return total;
}
const brand = (r) => ({
  id: r.id,
  organizationId: r.organization_id,
  botName: r.bot_name,
  logoAssetRef: r.logo_asset_ref,
  themeColor: r.theme_color,
  welcomeMessage: r.welcome_message,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  updatedBy: r.updated_by,
});
const config = (r) => ({
  id: r.id,
  organizationId: r.organization_id,
  agentId: r.agent_id,
  enabled: Boolean(r.enabled),
  model: r.model,
  workflow: r.workflow,
  knowledgeBaseIds: parse(r.knowledge_base_ids, []),
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  updatedBy: r.updated_by,
});
const bill = (r) => ({
  id: r.id,
  organizationId: r.organization_id,
  planId: r.plan_id,
  periodMonth: r.period_month,
  amountCents: Number(r.amount_cents || 0),
  currency: r.currency,
  status: r.status,
  dueDate: r.due_date,
  paidAt: r.paid_at,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  updatedBy: r.updated_by,
});
const job = (r) => ({
  id: r.id,
  organizationId: r.organization_id,
  enterpriseId: r.enterprise_id,
  connectorId: r.connector_id,
  importType: r.import_type,
  status: r.status,
  source: r.source,
  payloadSummary: parse(r.payload_summary, {}),
  createdBy: r.created_by,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});
const eff = (r) => ({
  id: r.id,
  organizationId: r.tenant_id,
  tenantId: r.tenant_id,
  enterpriseId: r.enterprise_id,
  eventType: r.event_type,
  estimatedCostCents: Number(r.estimated_cost_cents || 0),
  occurredAt: r.occurred_at,
});
function parse(v, f) {
  if (v && typeof v === "object") return v;
  try {
    return JSON.parse(v || JSON.stringify(f));
  } catch {
    return f;
  }
}
async function changed(before = [], after = [], write) {
  const old = new Map(before.map((x) => [x.id, x]));
  for (const x of after) {
    const prior = old.get(x.id);
    if (!prior || JSON.stringify(prior) !== JSON.stringify(x))
      await write(x, prior);
  }
}
function activatedOrganizations(before = [], after = []) {
  const previous = new Map(before.map((item) => [item.id, item]));
  return after.filter((item) => {
    if (!isOpenOrganization(item)) return false;
    return !isOpenOrganization(previous.get(item.id));
  });
}
function isOpenOrganization(item) {
  return Boolean(item && item.status === 'active' && !item.deletedAt);
}
async function insertTenantAdmin(client, x) {
  await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
    x.username,
  ]);
  const duplicate = await client.query(
    "SELECT id FROM users WHERE username=$1 AND deleted_at IS NULL LIMIT 1",
    [x.username],
  );
  if (duplicate.rows.length) throw coded("USERNAME_ALREADY_EXISTS", 409);
  const organizationId = x.organizationId || x.tenantId;
  await client.query(
    "INSERT INTO users (id,organization_id,username,password_hash,display_name,status,created_at,updated_at,deleted_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)",
    [
      x.id,
      organizationId,
      x.username,
      x.passwordHash,
      x.name || x.username,
      x.status || "active",
      x.createdAt,
      x.updatedAt || x.createdAt,
      x.deletedAt || null,
    ],
  );
  const metadata = buildSecurityMetadata({
    position: x.position || "admin",
    positionLabel: x.positionLabel || "管理员",
    security: x.security,
  }, {
    mustChangePassword: Boolean(x.mustChangePassword),
  });
  await client.query(
    "INSERT INTO user_profiles (user_id,organization_id,legacy_role,role_label,company,enterprise_id,password_changed_at,metadata) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)",
    [
      x.id,
      organizationId,
      x.role || "admin",
      x.roleLabel || "主管理员",
      x.company || "",
      x.enterpriseId || null,
      x.passwordChangedAt || null,
      JSON.stringify(metadata),
    ],
  );
  for (const role of x.roles || []) {
    const result = await client.query(
      "INSERT INTO rbac_user_roles (organization_id,user_id,role_id,created_at,created_by) SELECT $1,$2,id,$3,$2 FROM rbac_roles WHERE name=$4",
      [organizationId, x.id, x.createdAt, role],
    );
    if (result.rowCount !== 1) throw coded("RBAC_ROLE_NOT_CONFIGURED", 500);
  }
}
function coded(code, httpStatus) {
  const error = new Error(code);
  error.code = code;
  error.httpStatus = httpStatus;
  return error;
}
function audit(r) {
  return {
    id: r.id,
    organizationId: r.organization_id,
    enterpriseId: r.enterprise_id,
    actorUserId: r.actor_user_id,
    sessionId: r.session_id,
    action: r.action,
    resourceType: r.resource_type,
    resourceId: r.resource_id,
    result: r.result,
    requestId: r.request_id,
    details: parse(r.details, {}),
    createdAt: r.created_at,
  };
}
function bounded(value, min, max, field) {
  const number = Number(value ?? (field === "PAGE" ? 1 : 50));
  if (!Number.isInteger(number) || number < min || number > max)
    throw coded(`INVALID_${field}`, 400);
  return number;
}
function limited(value, max, field) {
  const result = String(value || "").trim();
  if (result.length > max) throw coded(`INVALID_${field}`, 400);
  return result;
}
function qualityAgent(r) {
  return {
    agentType: r.agent_type,
    totalRuns: Number(r.total_runs || 0),
    adopted: Number(r.adopted || 0),
    modified: Number(r.modified || 0),
    rejected: Number(r.rejected || 0),
    handoff: Number(r.handoff || 0),
    failed: Number(r.failed || 0),
    averageDurationMs: Number(r.average_duration_ms || 0),
    p95DurationMs: Number(r.p95_duration_ms || 0),
  };
}
function qualityOrganization(r) {
  const totalRuns = Number(r.total_runs || 0),
    failed = Number(r.failed || 0);
  return {
    organizationId: r.organization_id,
    organizationName: r.organization_name,
    totalRuns,
    failed,
    successRateBasisPoints: ratio(totalRuns - failed, totalRuns),
  };
}
function ratio(value, total) {
  return total ? Math.round((value / total) * 10000) : 0;
}
function generic(row){const result={};for(const[key,value]of Object.entries(row||{}))result[key.replace(/_([a-z])/g,(_,letter)=>letter.toUpperCase())]=value;return result;}
async function thisInsertAudits(client, rows) {
  for (const a of rows)
    await client.query(
      "INSERT INTO audit_logs (id,organization_id,enterprise_id,actor_user_id,session_id,action,resource_type,resource_id,result,ip_address,user_agent,request_id,details,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) ON CONFLICT(id) DO NOTHING",
      [
        a.id,
        a.organizationId,
        a.enterpriseId || null,
        a.actorUserId || a.actorId,
        a.sessionId || null,
        a.action,
        a.resourceType,
        a.resourceId || null,
        a.result || "success",
        a.ipAddress || "",
        a.userAgent || "",
        a.requestId || "",
        typeof a.detail === "string"
          ? a.detail
          : JSON.stringify(a.details || a.detail || {}),
        a.createdAt,
      ],
    );
}
