import {
  projectLegacyTaskState,
  validateTaskStateV2
} from '../../../../packages/api-contract/src/task-state-v2.js';
import { listPublishedPlatformGlobalKnowledge } from '../platform/global-knowledge.js';

export class PostgresTaskOsRepository {
  constructor(pool) {
    this.pool = pool;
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
          LIMIT 1`
      );
      await client.query("COMMIT");
      return listPublishedPlatformGlobalKnowledge({
        settings: parseObject(result.rows[0]?.settings)
      });
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async listTasks(context, options = {}) {
    const page = boundedInteger(options.page, 1, 100000, "PAGE");
    const pageSize = boundedInteger(options.pageSize, 1, 100, "PAGE_SIZE");
    const status = taskStatus(options.status);
    const scope = buildScope(context, "task");
    const values = [...scope.values];
    const statusClause = status
      ? `AND task.status = $${values.push(status)}`
      : "";
    const whereClause = `
      task.organization_id = $1
      AND ${scope.clause}
      ${statusClause}
    `;
    const client = await this.pool.connect();
    try {
      await beginTenantRead(client, context.organizationId);
      const count = await client.query(
        `
        SELECT COUNT(*)::integer AS total
        FROM tax_tasks task
        WHERE ${whereClause}
      `,
        values,
      );
      const limitIndex = values.length + 1;
      const offsetIndex = values.length + 2;
      const rows = await client.query(
        `
        SELECT task.*
        FROM tax_tasks task
        WHERE ${whereClause}
        ORDER BY task.updated_at DESC, task.id DESC
        LIMIT $${limitIndex} OFFSET $${offsetIndex}
      `,
        [...values, pageSize, (page - 1) * pageSize],
      );
      await client.query("COMMIT");
      return {
        items: rows.rows.map(mapTask),
        total: Number(count.rows[0]?.total || 0),
        page,
        pageSize,
      };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async queueMetrics(context) {
    const scope = buildScope(context, "job");
    const client = await this.pool.connect();
    try {
      await beginTenantRead(client, context.organizationId);
      const result = await client.query(
        `
        SELECT
          COUNT(*) FILTER (WHERE job.status = 'queued')::integer AS queued,
          COUNT(*) FILTER (WHERE job.status = 'running')::integer AS running,
          COUNT(*) FILTER (WHERE job.status = 'succeeded')::integer AS succeeded,
          COUNT(*) FILTER (WHERE job.status = 'failed')::integer AS failed
        FROM task_queue_jobs job
        WHERE job.organization_id = $1 AND ${scope.clause}
      `,
        scope.values,
      );
      await client.query("COMMIT");
      const row = result.rows[0] || {};
      const metrics = {
        queued: Number(row.queued || 0),
        running: Number(row.running || 0),
        succeeded: Number(row.succeeded || 0),
        failed: Number(row.failed || 0),
      };
      return { depth: metrics.queued, ...metrics };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async loadMutationStore(context, taskId) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN READ ONLY");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [
        context.organizationId,
      ]);
      const taskResult = await client.query(
        `
        SELECT task.* FROM tax_tasks task
        WHERE task.organization_id = $1 AND task.id = $2
          AND (${
            elevated(context)
              ? "TRUE"
              : `EXISTS (
            SELECT 1 FROM user_enterprise_access access
            WHERE access.organization_id = task.organization_id
              AND access.enterprise_id = task.enterprise_id AND access.user_id = $3
          )`
          })
      `,
        elevated(context)
          ? [context.organizationId, taskId]
          : [context.organizationId, taskId, context.actorId],
      );
      const target = taskResult.rows[0];
      if (!target) {
        await client.query("COMMIT");
        return emptyMutationStore();
      }
      const organization = await client.query(
        "SELECT * FROM organizations WHERE id = $1 AND deleted_at IS NULL",
        [context.organizationId],
      );
      const enterprise = await client.query(
        "SELECT * FROM enterprises WHERE organization_id = $1 AND id = $2 AND deleted_at IS NULL",
        [context.organizationId, target.enterprise_id],
      );
      const user = await client.query(
        `
        SELECT user_row.*, profile.legacy_role, profile.enterprise_id, profile.metadata,
          ARRAY(SELECT DISTINCT role.name FROM rbac_user_roles user_role JOIN rbac_roles role ON role.id = user_role.role_id
            WHERE user_role.organization_id = user_row.organization_id AND user_role.user_id = user_row.id) AS roles,
          ARRAY(SELECT DISTINCT permission.code FROM rbac_user_roles user_role
            JOIN role_permissions grant_row ON grant_row.role_id = user_role.role_id
            JOIN permissions permission ON permission.id = grant_row.permission_id
            WHERE user_role.organization_id = user_row.organization_id AND user_role.user_id = user_row.id) AS permissions
        FROM users user_row LEFT JOIN user_profiles profile ON profile.user_id = user_row.id
        WHERE user_row.organization_id = $1 AND user_row.id = $2 AND user_row.deleted_at IS NULL
      `,
        [context.organizationId, context.actorId],
      );
      const access = await client.query(
        "SELECT * FROM user_enterprise_access WHERE organization_id = $1 AND enterprise_id = $2 AND user_id = $3",
        [context.organizationId, target.enterprise_id, context.actorId],
      );
      const tasks = await client.query(
        "SELECT * FROM tax_tasks WHERE organization_id = $1 AND enterprise_id = $2 ORDER BY created_at DESC",
        [context.organizationId, target.enterprise_id],
      );
      const taskEvents = await client.query(
        "SELECT * FROM tax_task_events WHERE organization_id = $1 AND enterprise_id = $2 ORDER BY created_at DESC",
        [context.organizationId, target.enterprise_id],
      );
      const objects = await client.query(
        "SELECT * FROM business_objects WHERE organization_id = $1 AND enterprise_id = $2 ORDER BY updated_at DESC",
        [context.organizationId, target.enterprise_id],
      );
      const objectEvents = await client.query(
        "SELECT * FROM business_object_events WHERE organization_id = $1 AND enterprise_id = $2 ORDER BY created_at DESC",
        [context.organizationId, target.enterprise_id],
      );
      const cases = await client.query(
        "SELECT * FROM business_cases WHERE organization_id = $1 AND enterprise_id = $2 ORDER BY updated_at DESC",
        [context.organizationId, target.enterprise_id],
      );
      const caseEvents = await client.query(
        "SELECT * FROM business_case_events WHERE organization_id = $1 AND enterprise_id = $2 ORDER BY created_at DESC",
        [context.organizationId, target.enterprise_id],
      );
      const insights = await client.query(
        "SELECT * FROM business_insights WHERE organization_id = $1 AND enterprise_id = $2 ORDER BY created_at DESC",
        [context.organizationId, target.enterprise_id],
      );
      const alerts = await client.query(
        "SELECT * FROM alerts WHERE organization_id = $1 AND enterprise_id = $2 ORDER BY updated_at DESC",
        [context.organizationId, target.enterprise_id],
      );
      const efficiency = await client.query(
        "SELECT * FROM efficiency_events WHERE tenant_id = $1 AND enterprise_id = $2 ORDER BY occurred_at DESC",
        [context.organizationId, target.enterprise_id],
      );
      const executionEvidence = await client.query(
        "SELECT * FROM execution_evidence_records WHERE organization_id = $1 AND enterprise_id = $2 AND task_id = $3 ORDER BY created_at DESC",
        [context.organizationId, target.enterprise_id, taskId],
      );
      const idempotency = await client.query(
        "SELECT * FROM idempotency_records WHERE organization_id = $1 AND enterprise_id = $2 AND business_id = $3 ORDER BY created_at DESC",
        [context.organizationId, target.enterprise_id, taskId],
      );
      const onboardingEvents = await client.query(
        "SELECT * FROM enterprise_onboarding_events WHERE organization_id = $1 AND enterprise_id = $2 ORDER BY created_at DESC",
        [context.organizationId, target.enterprise_id],
      );
      const creditState = await loadTaskCreditState(client, context.organizationId);
      const conversations = await client.query(
        `
        SELECT conversation.*, profile.customer_user_id, profile.customer_snapshot,
          profile.current_intent, profile.workflow_state, profile.metadata
        FROM conversations conversation
        LEFT JOIN conversation_profiles profile ON profile.conversation_id = conversation.id
        WHERE conversation.organization_id = $1 AND conversation.enterprise_id = $2
        ORDER BY conversation.updated_at DESC
      `,
        [context.organizationId, target.enterprise_id],
      );
      const chatAttachments = await client.query(
        `
        SELECT attachment.*, attachment_audit.details AS audit_details
        FROM chat_attachments attachment
        JOIN tax_tasks task_scope
          ON task_scope.organization_id = attachment.organization_id
          AND task_scope.enterprise_id = attachment.enterprise_id
          AND task_scope.id = $3
        LEFT JOIN LATERAL (
          SELECT audit.details
          FROM audit_logs audit
          WHERE audit.organization_id = attachment.organization_id
            AND audit.enterprise_id = attachment.enterprise_id
            AND audit.session_id = attachment.conversation_id
            AND audit.actor_user_id = attachment.uploaded_by
            AND audit.resource_type = 'attachment'
            AND audit.resource_id = attachment.id
            AND audit.action = 'attachment:uploaded'
            AND audit.result = 'success'
          ORDER BY audit.created_at DESC, audit.id DESC
          LIMIT 1
        ) attachment_audit ON TRUE
        WHERE attachment.organization_id = $1
          AND attachment.enterprise_id = $2
        ORDER BY attachment.created_at DESC, attachment.id DESC
      `,
        [context.organizationId, target.enterprise_id, taskId],
      );
      const scopedChatAttachments = chatAttachments.rows
        .map((row) => mapTaskScopedAttachment(row, taskId))
        .filter(Boolean);
      const scopedAttachmentIds = scopedChatAttachments.map((item) => item.id);
      const attachmentAccessAudits = scopedAttachmentIds.length
        ? await client.query(
          `
          SELECT audit.*
          FROM audit_logs audit
          WHERE audit.organization_id = $1
            AND audit.enterprise_id = $2
            AND audit.resource_type = 'attachment'
            AND audit.resource_id = ANY($3::text[])
            AND audit.action = 'attachment:content_downloaded'
            AND audit.result = 'success'
          ORDER BY audit.created_at DESC, audit.id DESC
        `,
          [context.organizationId, target.enterprise_id, scopedAttachmentIds],
        )
        : { rows: [] };
      const sessions = [];
      for (const row of conversations.rows) {
        const messages = await client.query(
          `
          SELECT message.*, metadata.metadata FROM messages message
          LEFT JOIN message_metadata metadata ON metadata.message_id = message.id
          WHERE message.organization_id = $1 AND message.conversation_id = $2
          ORDER BY message.created_at ASC, message.id ASC
        `,
          [context.organizationId, row.id],
        );
        sessions.push(mapConversation(row, messages.rows));
      }
      await client.query("COMMIT");
      return {
        targetTaskId: taskId,
        organizations: organization.rows.map(mapOrganization),
        enterprises: enterprise.rows.map(mapEnterprise),
        users: user.rows.map(mapUser),
        userEnterpriseAccess: access.rows.map(mapAccess),
        sessions,
        onboardingEvents: onboardingEvents.rows.map(mapOnboardingEvent),
        taxTasks: tasks.rows.map(mapTask),
        taxTaskEvents: taskEvents.rows.map(mapTaskEvent),
        businessObjects: objects.rows.map(mapBusinessObject),
        businessObjectEvents: objectEvents.rows.map(mapObjectEvent),
        businessCases: cases.rows.map(mapBusinessCase),
        businessCaseEvents: caseEvents.rows.map(mapCaseEvent),
        businessInsights: insights.rows.map(mapInsight),
        businessAlerts: alerts.rows.map(mapAlert),
        efficiencyEvents: efficiency.rows.map(mapEfficiency),
        executionEvidenceRecords: executionEvidence.rows.map(mapExecutionEvidence),
        idempotencyRecords: idempotency.rows.map(mapIdempotencyRecord),
        ...creditState,
        chatAttachments: scopedChatAttachments,
        auditLogs: attachmentAccessAudits.rows.map(mapTaskAttachmentAccessAudit),
      };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async loadOrchestrationStore(context, sessionId) {
    const client = await this.pool.connect();
    try {
      await beginTenantRead(client, context.organizationId);
      const sessionValues = [context.organizationId];
      const sessionFilter = sessionId
        ? `AND conversation.id = $${sessionValues.push(sessionId)}`
        : "";
      const accessFilter = elevated(context)
        ? "TRUE"
        : context.role === "customer"
          ? `COALESCE(profile.customer_user_id,conversation.created_by) = $${sessionValues.push(context.actorId)}`
          : `EXISTS (SELECT 1 FROM user_enterprise_access access WHERE access.organization_id=conversation.organization_id AND access.enterprise_id=conversation.enterprise_id AND access.user_id=$${sessionValues.push(context.actorId)})`;
      const conversation = await client.query(
        `SELECT conversation.*,profile.customer_user_id,profile.customer_snapshot,profile.current_intent,profile.workflow_state,profile.metadata FROM conversations conversation LEFT JOIN conversation_profiles profile ON profile.conversation_id=conversation.id WHERE conversation.organization_id=$1 ${sessionFilter} AND ${accessFilter} ORDER BY conversation.updated_at DESC LIMIT 1`,
        sessionValues,
      );
      const row = conversation.rows[0];
      if (!row) {
        await client.query("COMMIT");
        return emptyOrchestrationStore(context.actorId);
      }
      const organization = await client.query(
        "SELECT * FROM organizations WHERE id=$1 AND deleted_at IS NULL",
        [context.organizationId],
      );
      const enterprise = await client.query(
        "SELECT * FROM enterprises WHERE organization_id=$1 AND id=$2 AND deleted_at IS NULL",
        [context.organizationId, row.enterprise_id],
      );
      const users = await client.query(
        `SELECT u.id,u.organization_id,u.display_name,u.status,u.created_at,u.updated_at,u.deleted_at,p.legacy_role,p.role_label,p.company,p.enterprise_id,p.metadata,ARRAY(SELECT role.name FROM rbac_user_roles ur JOIN rbac_roles role ON role.id=ur.role_id WHERE ur.organization_id=u.organization_id AND ur.user_id=u.id) AS roles,ARRAY(SELECT permission.code FROM rbac_user_roles ur JOIN role_permissions grant_row ON grant_row.role_id=ur.role_id JOIN permissions permission ON permission.id=grant_row.permission_id WHERE ur.organization_id=u.organization_id AND ur.user_id=u.id) AS permissions FROM users u LEFT JOIN user_profiles p ON p.user_id=u.id WHERE u.organization_id=$1 AND u.deleted_at IS NULL`,
        [context.organizationId],
      );
      const access = await client.query(
        "SELECT * FROM user_enterprise_access WHERE organization_id=$1 AND enterprise_id=$2",
        [context.organizationId, row.enterprise_id],
      );
      const messages = await client.query(
        "SELECT message.*,metadata.metadata FROM messages message LEFT JOIN message_metadata metadata ON metadata.message_id=message.id WHERE message.organization_id=$1 AND message.conversation_id=$2 ORDER BY message.created_at ASC,message.id ASC",
        [context.organizationId, row.id],
      );
      const tasks = await client.query(
        "SELECT * FROM tax_tasks WHERE organization_id=$1 AND enterprise_id=$2 ORDER BY created_at DESC",
        [context.organizationId, row.enterprise_id],
      );
      const taskEvents = await client.query(
        "SELECT * FROM tax_task_events WHERE organization_id=$1 AND enterprise_id=$2 ORDER BY created_at DESC",
        [context.organizationId, row.enterprise_id],
      );
      const queue = await client.query(
        "SELECT * FROM task_queue_jobs WHERE organization_id=$1 AND enterprise_id=$2 ORDER BY created_at DESC",
        [context.organizationId, row.enterprise_id],
      );
      const objects = await client.query(
        "SELECT * FROM business_objects WHERE organization_id=$1 AND enterprise_id=$2 ORDER BY updated_at DESC",
        [context.organizationId, row.enterprise_id],
      );
      const objectEvents = await client.query(
        "SELECT * FROM business_object_events WHERE organization_id=$1 AND enterprise_id=$2 ORDER BY created_at DESC",
        [context.organizationId, row.enterprise_id],
      );
      const cases = await client.query(
        "SELECT * FROM business_cases WHERE organization_id=$1 AND enterprise_id=$2 ORDER BY updated_at DESC",
        [context.organizationId, row.enterprise_id],
      );
      const caseEvents = await client.query(
        "SELECT * FROM business_case_events WHERE organization_id=$1 AND enterprise_id=$2 ORDER BY created_at DESC",
        [context.organizationId, row.enterprise_id],
      );
      const insights = await client.query(
        "SELECT * FROM business_insights WHERE organization_id=$1 AND enterprise_id=$2 ORDER BY created_at DESC",
        [context.organizationId, row.enterprise_id],
      );
      const alerts = await client.query(
        "SELECT * FROM alerts WHERE organization_id=$1 AND enterprise_id=$2 ORDER BY updated_at DESC",
        [context.organizationId, row.enterprise_id],
      );
      const efficiency = await client.query(
        "SELECT * FROM efficiency_events WHERE tenant_id=$1 AND enterprise_id=$2 ORDER BY occurred_at DESC",
        [context.organizationId, row.enterprise_id],
      );
      const onboarding = await client.query(
        "SELECT * FROM enterprise_onboarding_events WHERE organization_id=$1 AND enterprise_id=$2 ORDER BY created_at DESC",
        [context.organizationId, row.enterprise_id],
      );
      const setting = await client.query(
        "SELECT settings FROM application_settings WHERE organization_id=$1 LIMIT 1",
        [context.organizationId],
      );
      const binding = await client.query(
        "SELECT * FROM tenant_plan_bindings WHERE organization_id=$1 AND status<>'cancelled' LIMIT 1",
        [context.organizationId],
      );
      const plan = binding.rows[0]
        ? await client.query(
            "SELECT * FROM platform_plans WHERE id=$1 AND status<>'disabled' LIMIT 1",
            [binding.rows[0].plan_id],
          )
        : { rows: [] };
      const creditState = await loadTenantCreditRows(client, context.organizationId);
      const configs = await client.query(
        "SELECT * FROM tenant_agent_configs WHERE organization_id=$1",
        [context.organizationId],
      );
      const knowledge = await client.query(
        "SELECT knowledge.*,profile.status,profile.version,profile.keywords,profile.confidence_basis_points,profile.metadata,profile.published_by,profile.published_at,profile.category,profile.scope FROM knowledge_entries knowledge LEFT JOIN knowledge_entry_profiles profile ON profile.knowledge_entry_id=knowledge.id WHERE knowledge.organization_id=$1 AND (knowledge.enterprise_id IS NULL OR knowledge.enterprise_id=$2) ORDER BY knowledge.updated_at DESC LIMIT 200",
        [context.organizationId, row.enterprise_id],
      );
      const governedKnowledge = await client.query(
        `SELECT collection_key,payload_json
           FROM formal_service_records
          WHERE organization_id=$1
            AND collection_key=ANY($2::text[])
            AND (enterprise_id IS NULL OR enterprise_id=$3)
          ORDER BY updated_at DESC,record_id ASC
          LIMIT 1000`,
        [
          context.organizationId,
          ["knowledgeSources", "knowledgeSourceVersions"],
          row.enterprise_id,
        ],
      );
      await client.query("COMMIT");
      const settings = parseObject(setting.rows[0]?.settings);
      settings.agentRuntime = settings.agentRuntime || {};
      settings.agentRuntime[context.organizationId] = {
        ...(settings.agentRuntime[context.organizationId] || {}),
      };
      for (const config of configs.rows)
        settings.agentRuntime[context.organizationId][config.agent_id] = {
          enabled: Boolean(config.enabled),
          permission: "manual_review",
          updatedAt: config.updated_at,
          updatedBy: config.updated_by,
        };
      const knowledgeState = {
        knowledgeSources: [],
        knowledgeSourceVersions: [],
      };
      for (const record of governedKnowledge.rows) {
        appendScopedKnowledgeRecord(
          knowledgeState,
          record,
          context.organizationId,
          row.enterprise_id,
        );
      }
      return {
        orchestrationActorId: context.actorId,
        organizations: organization.rows.map(mapOrganization),
        enterprises: enterprise.rows.map(mapEnterprise),
        users: users.rows.map(mapUser),
        userEnterpriseAccess: access.rows.map(mapAccess),
        sessions: [mapConversation(row, messages.rows)],
        onboardingEvents: onboarding.rows.map(mapOnboardingEvent),
        taxTasks: tasks.rows.map(mapTask),
        taxTaskEvents: taskEvents.rows.map(mapTaskEvent),
        taskQueueJobs: queue.rows.map(mapQueueJob),
        businessObjects: objects.rows.map(mapBusinessObject),
        businessObjectEvents: objectEvents.rows.map(mapObjectEvent),
        businessCases: cases.rows.map(mapBusinessCase),
        businessCaseEvents: caseEvents.rows.map(mapCaseEvent),
        businessInsights: insights.rows.map(mapInsight),
        businessAlerts: alerts.rows.map(mapAlert),
        efficiencyEvents: efficiency.rows.map(mapEfficiency),
        platformPlans: plan.rows.map(mapPlan),
        tenantPlanBindings: binding.rows.map(mapPlanBinding),
        ...creditState,
        settings,
        knowledgeBase: knowledge.rows.map(mapKnowledgeEntry),
        ...knowledgeState,
        auditLogs: [],
      };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async loadConsultationStore(context, sessionId) {
    const client = await this.pool.connect();
    try {
      await beginTenantRead(client, context.organizationId);
      const sessionValues = [context.organizationId];
      const sessionFilter = sessionId
        ? `AND conversation.id = $${sessionValues.push(sessionId)}`
        : "";
      const accessFilter = elevated(context)
        ? "TRUE"
        : context.role === "customer"
          ? `COALESCE(profile.customer_user_id,conversation.created_by) = $${sessionValues.push(context.actorId)}`
          : `EXISTS (SELECT 1 FROM user_enterprise_access access WHERE access.organization_id=conversation.organization_id AND access.enterprise_id=conversation.enterprise_id AND access.user_id=$${sessionValues.push(context.actorId)})`;
      const conversation = await client.query(
        `SELECT conversation.*,profile.customer_user_id,profile.customer_snapshot,profile.current_intent,profile.workflow_state,profile.metadata FROM conversations conversation LEFT JOIN conversation_profiles profile ON profile.conversation_id=conversation.id WHERE conversation.organization_id=$1 ${sessionFilter} AND ${accessFilter} ORDER BY conversation.updated_at DESC LIMIT 1`,
        sessionValues,
      );
      const row = conversation.rows[0];
      if (!row) {
        await client.query("COMMIT");
        return emptyConsultationStore(context.actorId);
      }

      const consultationScope = await client.query(
        `
        SELECT
          (SELECT to_jsonb(organization_row) FROM organizations organization_row WHERE organization_row.id=$1 AND organization_row.deleted_at IS NULL) AS organization,
          (SELECT to_jsonb(enterprise_row) FROM enterprises enterprise_row WHERE enterprise_row.organization_id=$1 AND enterprise_row.id=$2 AND enterprise_row.deleted_at IS NULL) AS enterprise,
          (SELECT to_jsonb(actor_row) FROM (
            SELECT u.id,u.organization_id,u.display_name,u.status,u.created_at,u.updated_at,u.deleted_at,
              p.legacy_role,p.role_label,p.company,p.enterprise_id,p.metadata,
              ARRAY(SELECT role.name FROM rbac_user_roles ur JOIN rbac_roles role ON role.id=ur.role_id WHERE ur.organization_id=u.organization_id AND ur.user_id=u.id) AS roles,
              ARRAY(SELECT permission.code FROM rbac_user_roles ur JOIN role_permissions grant_row ON grant_row.role_id=ur.role_id JOIN permissions permission ON permission.id=grant_row.permission_id WHERE ur.organization_id=u.organization_id AND ur.user_id=u.id) AS permissions
            FROM users u LEFT JOIN user_profiles p ON p.user_id=u.id
            WHERE u.organization_id=$1 AND u.id=$3 AND u.deleted_at IS NULL
          ) actor_row) AS actor,
          COALESCE((SELECT jsonb_agg(to_jsonb(access_row)) FROM user_enterprise_access access_row WHERE access_row.organization_id=$1 AND access_row.enterprise_id=$2 AND access_row.user_id=$3), '[]'::jsonb) AS access_rows,
          COALESCE((SELECT to_jsonb(settings) FROM application_settings WHERE organization_id=$1 LIMIT 1), '{}'::jsonb) AS application_settings,
          (SELECT to_jsonb(memory_row) FROM user_memories memory_row WHERE memory_row.organization_id=$1 AND memory_row.user_id=$3) AS memory_row,
          (SELECT to_jsonb(binding_row) FROM tenant_plan_bindings binding_row WHERE binding_row.organization_id=$1 AND binding_row.status<>'cancelled' LIMIT 1) AS plan_binding,
          (SELECT to_jsonb(plan_row) FROM platform_plans plan_row WHERE plan_row.id=(SELECT binding_row.plan_id FROM tenant_plan_bindings binding_row WHERE binding_row.organization_id=$1 AND binding_row.status<>'cancelled' LIMIT 1) AND plan_row.status<>'disabled' LIMIT 1) AS platform_plan,
          COALESCE((SELECT jsonb_agg(to_jsonb(config_row)) FROM tenant_agent_configs config_row WHERE config_row.organization_id=$1), '[]'::jsonb) AS agent_configs
        /* consultation_scope */
        `,
        [context.organizationId, row.enterprise_id, context.actorId],
      );
      const scope = consultationScope.rows[0] || {};
      const messages = await client.query(
        "SELECT message.*,metadata.metadata FROM messages message LEFT JOIN message_metadata metadata ON metadata.message_id=message.id WHERE message.organization_id=$1 AND message.conversation_id=$2 ORDER BY message.created_at ASC,message.id ASC",
        [context.organizationId, row.id],
      );
      const tickets = await client.query(
        "SELECT ticket.*,profile.customer_user_id,profile.assigned_to,profile.status_label,profile.version,profile.metadata FROM tickets ticket LEFT JOIN ticket_profiles profile ON profile.ticket_id=ticket.id WHERE ticket.organization_id=$1 AND ticket.conversation_id=$2 AND ticket.deleted_at IS NULL ORDER BY ticket.updated_at DESC",
        [context.organizationId, row.id],
      );
      const ticketEvents = await client.query(
        "SELECT event.* FROM ticket_events event JOIN tickets ticket ON ticket.id=event.ticket_id AND ticket.organization_id=event.organization_id WHERE event.organization_id=$1 AND ticket.conversation_id=$2 ORDER BY event.created_at DESC LIMIT 200",
        [context.organizationId, row.id],
      );
      const invoices = await client.query(
        "SELECT * FROM invoice_workflows WHERE organization_id=$1 AND conversation_id=$2 ORDER BY updated_at DESC",
        [context.organizationId, row.id],
      );
      const taskPrefix = `chat:${row.id}:`;
      const tasks = await client.query(
        "SELECT * FROM tax_tasks WHERE organization_id=$1 AND enterprise_id=$2 AND LEFT(idempotency_key,LENGTH($3))=$3 ORDER BY created_at DESC LIMIT 100",
        [context.organizationId, row.enterprise_id, taskPrefix],
      );
      const taskEvents = await client.query(
        "SELECT event.* FROM tax_task_events event JOIN tax_tasks task ON task.id=event.tax_task_id AND task.organization_id=event.organization_id WHERE event.organization_id=$1 AND task.enterprise_id=$2 AND LEFT(task.idempotency_key,LENGTH($3))=$3 ORDER BY event.created_at DESC LIMIT 300",
        [context.organizationId, row.enterprise_id, taskPrefix],
      );
      const queue = await client.query(
        "SELECT job.* FROM task_queue_jobs job JOIN tax_tasks task ON task.id=job.task_id AND task.organization_id=job.organization_id WHERE job.organization_id=$1 AND task.enterprise_id=$2 AND LEFT(task.idempotency_key,LENGTH($3))=$3 ORDER BY job.created_at DESC LIMIT 100",
        [context.organizationId, row.enterprise_id, taskPrefix],
      );
      const knowledge = await client.query(
        "SELECT knowledge.*,profile.status,profile.version,profile.keywords,profile.confidence_basis_points,profile.metadata,profile.published_by,profile.published_at,profile.category,profile.scope FROM knowledge_entries knowledge LEFT JOIN knowledge_entry_profiles profile ON profile.knowledge_entry_id=knowledge.id WHERE knowledge.organization_id=$1 AND (knowledge.enterprise_id IS NULL OR knowledge.enterprise_id=$2) ORDER BY knowledge.updated_at DESC LIMIT 100",
        [context.organizationId, row.enterprise_id],
      );
      const governedKnowledge = await client.query(
        `SELECT collection_key,payload_json
           FROM formal_service_records
          WHERE organization_id=$1
            AND collection_key=ANY($2::text[])
            AND (enterprise_id IS NULL OR enterprise_id=$3)
          ORDER BY updated_at DESC,record_id ASC
          LIMIT 1000`,
        [
          context.organizationId,
          ["knowledgeSources", "knowledgeSourceVersions"],
          row.enterprise_id,
        ],
      );
      const creditState = await loadTenantCreditRows(client, context.organizationId);
      await client.query("COMMIT");

      const settings = parseObject(scope.application_settings);
      settings.agentRuntime = settings.agentRuntime || {};
      settings.agentRuntime[context.organizationId] = {
        ...(settings.agentRuntime[context.organizationId] || {}),
      };
      for (const config of scope.agent_configs || []) {
        settings.agentRuntime[context.organizationId][config.agent_id] = {
          enabled: Boolean(config.enabled),
          permission: "manual_review",
          updatedAt: config.updated_at,
          updatedBy: config.updated_by,
        };
      }
      const knowledgeState = {
        knowledgeSources: [],
        knowledgeSourceVersions: [],
      };
      for (const record of governedKnowledge.rows) {
        appendScopedKnowledgeRecord(
          knowledgeState,
          record,
          context.organizationId,
          row.enterprise_id,
        );
      }

      return {
        ...emptyConsultationStore(context.actorId),
        organizations: scope.organization ? [mapOrganization(scope.organization)] : [],
        enterprises: scope.enterprise ? [mapEnterprise(scope.enterprise)] : [],
        users: scope.actor ? [mapUser(scope.actor)] : [],
        userEnterpriseAccess: (scope.access_rows || []).map(mapAccess),
        sessions: [mapConversation(row, messages.rows)],
        tickets: tickets.rows.map(mapTicket),
        ticketEvents: ticketEvents.rows.map(mapTicketEvent),
        invoices: invoices.rows.map(mapInvoice),
        taxTasks: tasks.rows.map(mapTask),
        taxTaskEvents: taskEvents.rows.map(mapTaskEvent),
        taskQueueJobs: queue.rows.map(mapQueueJob),
        platformPlans: scope.platform_plan ? [mapPlan(scope.platform_plan)] : [],
        tenantPlanBindings: scope.plan_binding ? [mapPlanBinding(scope.plan_binding)] : [],
        ...creditState,
        settings,
        knowledgeBase: knowledge.rows.map(mapKnowledgeEntry),
        ...knowledgeState,
        userMemories: Object.fromEntries(
          (scope.memory_row ? [scope.memory_row] : []).map((item) => [
            item.user_id,
            {
              ...parseObject(item.profile),
              userId: item.user_id,
              updatedAt: item.updated_at,
            },
          ]),
        ),
      };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async persistMutation(before, after) {
    const targetTaskId =
      before.targetTaskId ||
      after.taxTasks.find((item) =>
        before.taxTasks.some(
          (old) => old.id === item.id && old.version !== item.version,
        ),
      )?.id;
    const task = after.taxTasks.find((item) => item.id === targetTaskId);
    if (!task) throw codedError("TAX_TASK_NOT_FOUND");
    const previous = before.taxTasks.find((item) => item.id === task.id);
    assertT80ExecutionIdentityUnchanged(previous, task);
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [
        task.organizationId,
      ]);
      const updated = await client.query(
        `
        UPDATE tax_tasks SET title = $1, summary = $2, status = $3, status_label = $4,
          reviewed_by = $5, reviewed_at = $6, version = $7, updated_at = $8,
          state_model_version = $9, task_state_json = $10, state_projection_status = $11,
          t80_workflow_state_json = $12
        WHERE organization_id = $13 AND enterprise_id = $14 AND id = $15 AND version = $16
          AND t80_idempotency_fingerprint IS NOT DISTINCT FROM $17
      `,
        [
          task.title,
          task.summary,
          task.status,
          task.statusLabel || "",
          task.reviewedBy || null,
          task.reviewedAt || null,
          task.version,
          task.updatedAt,
          task.stateModelVersion || "legacy",
          JSON.stringify(task.stateModelVersion === "v2" ? (task.stateV2 || {}) : {}),
          task.stateProjectionStatus || (task.stateModelVersion === "v2" ? "v2_active" : "legacy_unverified"),
          JSON.stringify(task.t80Execution?.state || {}),
          task.organizationId,
          task.enterpriseId,
          task.id,
          previous.version,
          previous.t80Execution?.idempotencyFingerprint || null,
        ],
      );
      if (updated.rowCount !== 1) throw conflict();
      await persistTenantCreditChanges(client, before, after);
      await persistNewRows(
        client,
        before.taxTaskEvents,
        after.taxTaskEvents,
        insertTaskEvent,
      );
      await persistBusinessObjects(client, before, after);
      await persistBusinessCases(client, before, after);
      await persistInsights(client, after.businessInsights || []);
      await persistAlerts(client, after.businessAlerts || []);
      await persistNewRows(
        client,
        before.efficiencyEvents,
        after.efficiencyEvents,
        insertEfficiency,
      );
      await persistNewRows(
        client,
        before.auditLogs,
        after.auditLogs,
        insertAudit,
      );
      await persistExecutionEvidenceChanges(client, before.executionEvidenceRecords, after.executionEvidenceRecords);
      await persistNewRows(
        client,
        before.idempotencyRecords,
        after.idempotencyRecords,
        insertIdempotencyRecord,
      );
      await persistEnterpriseAndSessions(client, before, after, task);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async persistPreOrchestrationCreditReservation(before, after) {
    const organizationId = [
      ...(after.tenantCreditReservations || []),
      ...(after.tenantCreditBatches || []),
      ...(after.sessions || []),
    ].find((item) => item.organizationId)?.organizationId;
    if (!organizationId) throw codedError("T81_ORGANIZATION_REQUIRED");
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [
        organizationId,
      ]);
      await persistTenantCreditChanges(client, before, after);
      await persistNewRows(
        client,
        before.auditLogs || [],
        after.auditLogs || [],
        insertAudit,
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async persistOrchestration(before, after, options = {}) {
    const organizationId =
      after.sessions?.[0]?.organizationId ||
      after.organizations?.[0]?.id ||
      after.taxTasks?.[0]?.organizationId;
    if (!organizationId) throw codedError("SESSION_NOT_FOUND");
    const client = await this.pool.connect();
    const newTaskCount = (after.taxTasks || []).filter(
      (task) => !(before.taxTasks || []).some((item) => item.id === task.id)
    ).length;
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [
        organizationId,
      ]);
      const previousTaskIds = new Set(
        (before.taxTasks || []).map((item) => item.id),
      );
      const previousTasks = new Map(
        (before.taxTasks || []).map((item) => [item.id, item]),
      );
      for (const task of after.taxTasks || []) {
        if (previousTaskIds.has(task.id)) {
          const previous = previousTasks.get(task.id);
          const gainedT80Configuration = Boolean(
            task.configurationSnapshot
              && task.t80Execution
              && (!previous.configurationSnapshot || !previous.t80Execution)
          );
          if (!gainedT80Configuration) continue;
          if (Number(task.version) !== Number(previous.version) + 1) {
            throw conflict();
          }
          const upgraded = await client.query(
            `
            UPDATE tax_tasks SET
              configuration_snapshot_json=$1,
              t80_workflow_id=$2,
              t80_agent_id=$3,
              t80_business_period=$4,
              t80_idempotency_fingerprint=$5,
              t80_workflow_state_json=$6,
              version=$7,
              updated_at=$8
            WHERE organization_id=$9 AND enterprise_id=$10 AND id=$11 AND version=$12
              AND configuration_snapshot_json=$13
              AND t80_workflow_id IS NOT DISTINCT FROM $14
              AND t80_agent_id IS NOT DISTINCT FROM $15
              AND t80_business_period IS NOT DISTINCT FROM $16
              AND t80_idempotency_fingerprint IS NOT DISTINCT FROM $17
              AND t80_workflow_state_json=$18
          `,
            [
              JSON.stringify(task.configurationSnapshot),
              task.t80Execution.workflowId,
              task.t80Execution.agentId,
              task.t80Execution.businessPeriod,
              task.t80Execution.idempotencyFingerprint,
              JSON.stringify(task.t80Execution.state || {}),
              task.version,
              task.updatedAt,
              task.organizationId,
              task.enterpriseId,
              task.id,
              previous.version,
              JSON.stringify(previous.configurationSnapshot || {}),
              previous.t80Execution?.workflowId || null,
              previous.t80Execution?.agentId || null,
              previous.t80Execution?.businessPeriod || null,
              previous.t80Execution?.idempotencyFingerprint || null,
              JSON.stringify(previous.t80Execution?.state || {}),
            ],
          );
          if (upgraded.rowCount !== 1) throw conflict();
          continue;
        }
        const inserted = await client.query(
          `
          INSERT INTO tax_tasks (
            id,organization_id,enterprise_id,type,title,summary,status,status_label,source,
            source_message,created_by,reviewed_by,reviewed_at,idempotency_key,version,created_at,updated_at,
            state_model_version,task_state_json,state_projection_status,configuration_snapshot_json,
            t80_workflow_id,t80_agent_id,t80_business_period,t80_idempotency_fingerprint,
            t80_workflow_state_json
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26)
          ON CONFLICT (organization_id,enterprise_id,idempotency_key) DO NOTHING
        `,
          [
            task.id,
            task.organizationId,
            task.enterpriseId,
            task.type,
            task.title,
            task.summary,
            task.status,
            task.statusLabel || "",
            task.source,
            task.sourceMessage || "",
            task.createdBy,
            task.reviewedBy || null,
            task.reviewedAt || null,
            task.idempotencyKey,
            task.version || 1,
            task.createdAt,
            task.updatedAt,
            task.stateModelVersion || "legacy",
            JSON.stringify(task.stateModelVersion === "v2" ? (task.stateV2 || {}) : {}),
            task.stateProjectionStatus || (task.stateModelVersion === "v2" ? "v2_active" : "legacy_unverified"),
            JSON.stringify(task.configurationSnapshot || {}),
            task.t80Execution?.workflowId || null,
            task.t80Execution?.agentId || null,
            task.t80Execution?.businessPeriod || null,
            task.t80Execution?.idempotencyFingerprint || null,
            JSON.stringify(task.t80Execution?.state || {}),
          ],
        );
        if (inserted.rowCount !== 1) {
          if (!task.t80Execution) throw conflict();
          const replay = await client.query(
            `SELECT * FROM tax_tasks
              WHERE organization_id=$1 AND enterprise_id=$2 AND idempotency_key=$3
              FOR UPDATE`,
            [task.organizationId, task.enterpriseId, task.idempotencyKey],
          );
          const existing = replay.rows[0];
          if (!existing) throw conflict();
          if (existing.t80_idempotency_fingerprint
            !== task.t80Execution.idempotencyFingerprint) {
            throw codedError("T80_IDEMPOTENCY_KEY_REUSE_CONFLICT", 409);
          }
          if (newTaskCount !== 1) {
            throw codedError(
              "T80_IDEMPOTENT_ORCHESTRATION_RETRY_REQUIRED",
              409
            );
          }
          const replayError = codedError("T80_IDEMPOTENT_CREATE_REPLAY", 409);
          replayError.replayedTask = mapTask(existing);
          throw replayError;
        }
      }
      await persistTenantCreditChanges(client, before, after);
      await persistNewRows(
        client,
        before.taxTaskEvents,
        after.taxTaskEvents,
        insertTaskEvent,
      );
      await persistNewRows(
        client,
        before.taskQueueJobs,
        after.taskQueueJobs,
        insertQueueJob,
      );
      await persistBusinessObjects(client, before, after);
      await persistBusinessCases(client, before, after);
      await persistInsights(client, after.businessInsights || []);
      await persistAlerts(client, after.businessAlerts || []);
      await persistNewRows(
        client,
        before.efficiencyEvents,
        after.efficiencyEvents,
        insertEfficiency,
      );
      await persistNewRows(
        client,
        before.auditLogs,
        after.auditLogs,
        insertAudit,
      );
      // A handoff ticket may reference a conversation created by the same request.
      // Persist the conversation first so the whole transaction satisfies its foreign key.
      await persistOrchestrationState(client, before, after, organizationId);
      await persistNewRows(client,before.tickets,after.tickets,insertTicket);
      await persistNewRows(client,before.ticketEvents,after.ticketEvents,insertTicketEvent);
      if (options.attachment)
        await insertChatAttachment(client, options.attachment);
      await persistBookkeepingUpload(client, before, after);
      await persistConsultationFacts(client, before, after, organizationId);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
}

function buildScope(context, alias) {
  const roles = Array.isArray(context.roles) ? context.roles : [];
  const elevated = roles.some((role) =>
    ["system_admin", "organization_admin"].includes(role),
  );
  if (elevated) return { clause: "TRUE", values: [context.organizationId] };
  return {
    clause: `(${alias}.enterprise_id IS NULL OR EXISTS (
      SELECT 1 FROM user_enterprise_access access
      WHERE access.organization_id = ${alias}.organization_id
        AND access.enterprise_id = ${alias}.enterprise_id
        AND access.user_id = $2
    ))`,
    values: [context.organizationId, context.actorId],
  };
}

async function beginTenantRead(client, organizationId) {
  await client.query("BEGIN READ ONLY");
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [
    organizationId,
  ]);
}

async function loadTaskCreditState(client, organizationId) {
  const binding = await client.query(
    "SELECT * FROM tenant_plan_bindings WHERE organization_id=$1 AND status<>'cancelled' LIMIT 1",
    [organizationId],
  );
  const plan = binding.rows[0]
    ? await client.query(
        "SELECT * FROM platform_plans WHERE id=$1 AND status<>'disabled' LIMIT 1",
        [binding.rows[0].plan_id],
      )
    : { rows: [] };
  return {
    platformPlans: plan.rows.map(mapPlan),
    tenantPlanBindings: binding.rows.map(mapPlanBinding),
    ...await loadTenantCreditRows(client, organizationId),
  };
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
    tenantCreditPeriods: periods.rows.map(mapCreditPeriod),
    tenantCreditBatches: batches.rows.map(mapCreditBatch),
    tenantCreditUserLimits: userLimits.rows.map(mapCreditUserLimit),
    tenantCreditReservations: reservations.rows.map(mapCreditReservation),
    tenantCreditLedger: ledger.rows.map(mapCreditLedger),
    externalProviderCostRecords: providerCosts.rows.map(mapProviderCost),
    providerCostMicrosTotal: safeMicrosTotal(providerCostTotal.rows[0]?.total_cost_micros),
  };
}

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
    updatedAt: row.updated_at,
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
      updatedAt: task.updatedAt,
    };
  }
  return withTaskStateProjection(task, row);
}

function assertT80ExecutionIdentityUnchanged(previous, task) {
  const before = previous?.t80Execution;
  const after = task?.t80Execution;
  if (!before && !after) return;
  if (!before || !after) throw codedError("T80_WORKFLOW_EXECUTION_IDENTITY_IMMUTABLE", 409);
  for (const field of [
    "id",
    "taxTaskId",
    "organizationId",
    "enterpriseId",
    "workflowId",
    "agentId",
    "businessPeriod",
    "idempotencyKey",
    "idempotencyFingerprint",
  ]) {
    if ((before[field] || null) !== (after[field] || null)) {
      throw codedError("T80_WORKFLOW_EXECUTION_IDENTITY_IMMUTABLE", 409);
    }
  }
  if (JSON.stringify(before.configurationSnapshot || {})
    !== JSON.stringify(after.configurationSnapshot || {})) {
    throw codedError("T80_WORKFLOW_EXECUTION_IDENTITY_IMMUTABLE", 409);
  }
}

function withTaskStateProjection(task, row) {
  const stateModelVersion = row.state_model_version || "legacy";
  if (stateModelVersion === "v2") {
    const persisted = parseObject(row.task_state_json);
    const validation = validateTaskStateV2(persisted);
    if (validation.ok) {
      const legacy = projectLegacyTaskState(task, { sourceFamily: "tax_tasks" });
      return {
        ...task,
        stateModelVersion,
        stateV2: persisted,
        stateProjectionStatus: legacy.mainStatus === persisted.mainStatus
          ? (row.state_projection_status || "v2_active")
          : "comparison_mismatch",
      };
    }
    return {
      ...task,
      stateModelVersion,
      stateV2: persisted,
      stateV2FallbackProjection: projectLegacyTaskState(task, { sourceFamily: "tax_tasks" }),
      stateProjectionStatus: "manual_verification_required",
      stateProjectionErrors: validation.errors,
    };
  }
  return {
    ...task,
    stateModelVersion: "legacy",
    stateV2: projectLegacyTaskState(task, { sourceFamily: "tax_tasks" }),
    stateProjectionStatus: row.state_projection_status || "legacy_unverified",
  };
}

function elevated(context) {
  return (context.roles || []).some((role) =>
    ["system_admin", "organization_admin"].includes(role),
  );
}

function emptyMutationStore() {
  return {
    targetTaskId: null,
    organizations: [],
    enterprises: [],
    users: [],
    userEnterpriseAccess: [],
    sessions: [],
    onboardingEvents: [],
    taxTasks: [],
    taxTaskEvents: [],
    businessObjects: [],
    businessObjectEvents: [],
    businessCases: [],
    businessCaseEvents: [],
    businessInsights: [],
    businessAlerts: [],
    efficiencyEvents: [],
    executionEvidenceRecords: [],
    idempotencyRecords: [],
    platformPlans: [],
    tenantPlanBindings: [],
    tenantCreditPeriods: [],
    tenantCreditBatches: [],
    tenantCreditUserLimits: [],
    tenantCreditReservations: [],
    tenantCreditLedger: [],
    externalProviderCostRecords: [],
    chatAttachments: [],
    auditLogs: [],
  };
}

function mapOrganization(row) {
  return {
    id: row.id,
    name: row.name,
    status: row.status,
    deletedAt: row.deleted_at,
  };
}
function mapEnterprise(row) {
  return {
    id: row.id,
    organizationId: row.organization_id,
    name: row.name,
    creditCode: row.credit_code,
    enterpriseType: row.enterprise_type,
    industry: row.industry,
    hasAgent: Boolean(row.has_agent),
    taxConfig: parseObject(row.tax_config),
    profileGeneratedAt: row.profile_generated_at,
    status: row.status,
    onboardingStatus: row.onboarding_status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at,
  };
}
function mapUser(row) {
  return {
    id: row.id,
    organizationId: row.organization_id,
    tenantId: row.organization_id,
    name: row.display_name,
    status: row.status,
    role: row.legacy_role,
    roleLabel: row.role_label,
    company: row.company,
    enterpriseId: row.enterprise_id,
    roles: row.roles || [],
    permissions: row.permissions || [],
    ...parseObject(row.metadata),
  };
}
function mapAccess(row) {
  return {
    organizationId: row.organization_id,
    enterpriseId: row.enterprise_id,
    userId: row.user_id,
    accessLevel: row.access_level,
  };
}
function mapTaskEvent(row) {
  return {
    id: row.id,
    taxTaskId: row.tax_task_id,
    organizationId: row.organization_id,
    enterpriseId: row.enterprise_id,
    actorUserId: row.actor_user_id,
    action: row.action,
    before: parseValue(row.before_value, null),
    after: parseObject(row.after_value),
    createdAt: row.created_at,
  };
}
function mapBusinessObject(row) {
  return {
    id: row.id,
    organizationId: row.organization_id,
    enterpriseId: row.enterprise_id,
    type: row.type,
    status: row.status,
    sourceTaskId: row.source_task_id,
    payload: parseObject(row.payload_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
function mapObjectEvent(row) {
  return {
    id: row.id,
    businessObjectId: row.business_object_id,
    organizationId: row.organization_id,
    enterpriseId: row.enterprise_id,
    actorUserId: row.actor_user_id,
    action: row.action,
    fromStatus: row.from_status,
    toStatus: row.to_status,
    note: row.note,
    createdAt: row.created_at,
  };
}
function mapBusinessCase(row) {
  return {
    id: row.id,
    organizationId: row.organization_id,
    enterpriseId: row.enterprise_id,
    source: row.source,
    businessType: row.business_type,
    status: row.status,
    materialStatus: row.material_status,
    draftStatus: row.draft_status,
    reviewStatus: row.review_status,
    executionMode: row.execution_mode,
    executionStatus: row.execution_status,
    customerConfirmationStatus: row.customer_confirmation_status,
    currentOwnerUserId: row.current_owner_user_id,
    sourceTaskId: row.source_task_id,
    businessObjectId: row.business_object_id,
    idempotencyKey: row.idempotency_key,
    payload: parseObject(row.payload_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
function mapCaseEvent(row) {
  return {
    id: row.id,
    businessCaseId: row.business_case_id,
    organizationId: row.organization_id,
    enterpriseId: row.enterprise_id,
    actorUserId: row.actor_user_id,
    action: row.action,
    fromStatus: row.from_status,
    toStatus: row.to_status,
    note: row.note,
    detail: parseObject(row.detail_json),
    createdAt: row.created_at,
  };
}
function mapInsight(row) {
  return {
    id: row.id,
    organizationId: row.organization_id,
    enterpriseId: row.enterprise_id,
    insightKey: row.insight_key,
    type: row.type,
    title: row.title,
    explanation: row.explanation,
    severity: row.severity,
    suggestedActions: parseValue(row.suggested_actions, []),
    relatedBusinessObjects: parseValue(row.related_business_objects, []),
    createdAt: row.created_at,
  };
}
function mapAlert(row) {
  return {
    id: row.id,
    organizationId: row.organization_id,
    enterpriseId: row.enterprise_id,
    ruleCode: row.rule_code,
    level: row.level,
    title: row.title,
    message: row.message,
    sourceType: row.source_type,
    relatedId: row.related_id,
    status: row.status,
    handledBy: row.handled_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
function mapEfficiency(row) {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    organizationId: row.tenant_id,
    enterpriseId: row.enterprise_id,
    eventType: row.event_type,
    taskId: row.task_id,
    sessionId: row.session_id,
    source: row.source,
    durationMs: Number(row.duration_ms || 0),
    humanInvolved: Boolean(row.human_involved),
    resolvedByAi: Boolean(row.resolved_by_ai),
    handoff: Boolean(row.handoff),
    aiProvider: row.ai_provider,
    aiModel: row.ai_model,
    promptTokens: Number(row.prompt_tokens || 0),
    completionTokens: Number(row.completion_tokens || 0),
    totalTokens: Number(row.total_tokens || 0),
    estimatedCostCents: Number(row.estimated_cost_cents || 0),
    estimatedManualMinutesSaved: Number(
      row.estimated_manual_minutes_saved || 0,
    ),
    payload: parseObject(row.payload_json),
    occurredAt: row.occurred_at,
  };
}
function mapExecutionEvidence(row) {
  return {
    id: row.id,
    organizationId: row.organization_id,
    enterpriseId: row.enterprise_id,
    taskId: row.task_id,
    businessType: row.business_type,
    businessId: row.business_id,
    executionMode: row.execution_mode,
    externalSystem: row.external_system,
    externalTaskId: row.external_task_id,
    evidenceSource: row.evidence_source || 'manual_attestation',
    manualAttested: row.manual_attested !== 0,
    providerVerified: Boolean(row.provider_verified),
    providerRequestId: row.provider_request_id || '',
    providerResponseHash: row.provider_response_hash || '',
    providerCallbackId: row.provider_callback_id || '',
    businessResult: row.business_result,
    legalEffect: Boolean(row.legal_effect),
    receiptSummary: parseObject(row.receipt_summary),
    receiptFileRefs: parseValue(row.receipt_file_refs, []),
    operatorUserId: row.operator_user_id,
    executedAt: row.executed_at,
    reviewerUserId: row.reviewer_user_id,
    reviewedAt: row.reviewed_at,
    reviewStatus: row.review_status,
    failureReason: row.failure_reason,
    idempotencyKey: row.idempotency_key,
    version: Number(row.version || 1),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
function mapTaskScopedAttachment(row, expectedTaskId) {
  const details = parseObject(row.audit_details);
  const taskId = boundedAuditText(details.taskId, 160);
  if (details.purpose !== 'execution_receipt' || taskId !== expectedTaskId) {
    return null;
  }
  const organizationId = boundedAuditText(row.organization_id, 160);
  const enterpriseId = boundedAuditText(row.enterprise_id, 160);
  const id = boundedAuditText(row.id, 180);
  const conversationId = boundedAuditText(row.conversation_id, 180);
  const uploadedBy = boundedAuditText(row.uploaded_by, 180);
  const name = String(row.file_name || '').slice(0, 255);
  const mimeType = String(row.mime_type || '').slice(0, 160);
  const size = Number(row.size_bytes);
  const contentSha256 = String(row.content_sha256 || '').trim().toLowerCase();
  const storageKey = String(row.storage_key || '').slice(0, 1024);
  const createdAt = String(row.created_at || '');
  const updatedAt = String(row.updated_at || '');
  if (!organizationId
    || !enterpriseId
    || !id
    || !conversationId
    || !uploadedBy
    || !name
    || !mimeType
    || !Number.isSafeInteger(size)
    || size <= 0
    || !/^[a-f0-9]{64}$/.test(contentSha256)
    || !storageKey
    || row.processing_status !== 'processed'
    || !Number.isFinite(Date.parse(createdAt))
    || !Number.isFinite(Date.parse(updatedAt))) {
    return null;
  }
  const securityScan = mapTaskAttachmentSecurityScan(
    details.securityScan,
    { contentSha256, size }
  );
  if (details.securityScan != null && !securityScan) return null;
  return {
    id,
    organizationId,
    enterpriseId,
    conversationId,
    uploadedBy,
    name,
    mimeType,
    size,
    contentSha256,
    storageKey,
    storageVersionId: mapTaskAttachmentStorageVersionId(details.storageVersionId),
    processingStatus: 'processed',
    purpose: 'execution_receipt',
    taskId,
    securityScan,
    createdAt,
    updatedAt
  };
}
function mapTaskAttachmentAccessAudit(row) {
  return {
    id: row.id,
    organizationId: row.organization_id,
    enterpriseId: row.enterprise_id,
    actorId: row.actor_user_id,
    actorUserId: row.actor_user_id,
    sessionId: row.session_id,
    action: row.action,
    resourceType: row.resource_type,
    resourceId: row.resource_id,
    result: row.result,
    ipAddress: row.ip_address || '',
    userAgent: row.user_agent || '',
    requestId: row.request_id || '',
    detail: typeof row.details === 'string'
      ? row.details
      : JSON.stringify(row.details || {}),
    details: parseObject(row.details),
    createdAt: row.created_at
  };
}

function boundedAuditText(value, maximumLength) {
  const text = String(value || '').trim();
  return text && text.length <= maximumLength ? text : '';
}

function mapTaskAttachmentStorageVersionId(value) {
  const text = String(value || '').trim();
  return text
    && text.length <= 1024
    && /^[A-Za-z0-9._=:+/-]+$/.test(text)
    ? text
    : null;
}

function mapTaskAttachmentSecurityScan(value, attachment) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const provider = boundedAuditText(value.provider, 64);
  const contentSha256 = String(value.contentSha256 || '').trim().toLowerCase();
  const scannedBytes = Number(value.scannedBytes);
  const engineVersion = boundedAuditText(value.engineVersion, 80);
  const signatureVersion = boundedAuditText(value.signatureVersion, 80);
  const ruleVersion = boundedAuditText(value.ruleVersion, 80) || null;
  const attemptCount = Number(value.attemptCount);
  const scannedAt = String(value.scannedAt || '').slice(0, 40);
  if (value.verdict !== 'clean'
    || !provider
    || contentSha256 !== attachment.contentSha256
    || scannedBytes !== attachment.size
    || !engineVersion
    || !signatureVersion
    || !Number.isSafeInteger(attemptCount)
    || attemptCount < 1
    || !Number.isFinite(Date.parse(scannedAt))) {
    return null;
  }
  return {
    provider,
    verdict: 'clean',
    contentSha256,
    scannedBytes,
    engineVersion,
    signatureVersion,
    ruleVersion,
    attemptCount,
    scannedAt
  };
}
function mapIdempotencyRecord(row) {
  return {
    id: row.id,
    organizationId: row.organization_id,
    enterpriseId: row.enterprise_id,
    idempotencyKey: row.idempotency_key,
    businessType: row.business_type,
    businessId: row.business_id,
    result: parseObject(row.result),
    createdAt: row.created_at,
  };
}
function mapOnboardingEvent(row) {
  return {
    id: row.id,
    organizationId: row.organization_id,
    enterpriseId: row.enterprise_id,
    actorUserId: row.actor_user_id,
    fromState: row.from_state,
    toState: row.to_state,
    createdAt: row.created_at,
  };
}
function mapConversation(row, messageRows) {
  return {
    id: row.id,
    organizationId: row.organization_id,
    tenantId: row.organization_id,
    enterpriseId: row.enterprise_id,
    customerUserId: row.customer_user_id || row.created_by,
    customer: parseObject(row.customer_snapshot),
    currentIntent: row.current_intent || "idle",
    workflowState: row.workflow_state || "",
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...parseObject(row.metadata),
    messages: messageRows.map((m) => ({
      id: m.id,
      role: m.role,
      content: m.content,
      createdBy: m.created_by,
      createdAt: m.created_at,
      ...parseObject(m.metadata),
    })),
  };
}
function mapTicket(row) {
  return {
    id: row.id,
    sessionId: row.conversation_id,
    tenantId: row.organization_id,
    organizationId: row.organization_id,
    enterpriseId: row.enterprise_id,
    customerUserId: row.customer_user_id,
    createdBy: row.created_by,
    type: row.type,
    reason: row.reason,
    priority: row.priority,
    status: row.status,
    assignedTo: row.assigned_to,
    statusLabel: row.status_label,
    version: Number(row.version || 1),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...parseObject(row.metadata),
  };
}
function mapTicketEvent(row) {
  return {
    id: row.id,
    organizationId: row.organization_id,
    enterpriseId: row.enterprise_id,
    ticketId: row.ticket_id,
    actorUserId: row.actor_user_id,
    eventType: row.event_type,
    details: parseObject(row.details),
    createdAt: row.created_at,
  };
}
function mapInvoice(row) {
  const metadata = parseObject(row.metadata);
  return {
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
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...metadata,
  };
}
function mapKnowledgeEntry(row) {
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
    keywords: parseValue(row.keywords, []),
    confidence: Number(row.confidence_basis_points || 0) / 10000,
    publishedBy: row.published_by,
    publishedAt: row.published_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...parseObject(row.metadata),
    category: row.category || "",
    scope: row.scope || "tenant",
  };
}
function appendScopedKnowledgeRecord(
  state,
  record,
  organizationId,
  enterpriseId,
) {
  if (!Array.isArray(state[record?.collection_key])) return;
  const payload = parseObject(record.payload_json);
  const payloadOrganizationId = String(
    payload.organizationId || payload.tenantId || '',
  );
  const payloadEnterpriseId = String(payload.enterpriseId || '');
  const payloadScope = String(payload.scope || '');
  const scopedEnterpriseId = String(enterpriseId || '');
  if (
    payloadOrganizationId !== String(organizationId || '')
    || !['tenant', 'enterprise'].includes(payloadScope)
    || (payloadScope === 'tenant' && payloadEnterpriseId)
    || (
      payloadScope === 'enterprise'
      && (
        !payloadEnterpriseId
        || payloadEnterpriseId !== scopedEnterpriseId
      )
    )
  ) return;
  state[record.collection_key].push(payload);
}
function mapQueueJob(row) {
  return {
    id: row.id,
    organizationId: row.organization_id,
    enterpriseId: row.enterprise_id,
    taskId: row.task_id,
    jobType: row.job_type,
    idempotencyKey: row.idempotency_key,
    status: row.status,
    attemptCount: Number(row.attempt_count || 0),
    maxAttempts: Number(row.max_attempts || 3),
    nextRunAt: row.next_run_at,
    lockedAt: row.locked_at,
    lastError: row.last_error,
    payload: parseObject(row.payload_json),
    result: parseObject(row.result_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
function mapPlan(row) {
  return {
    id: row.id,
    name: row.name,
    target: row.target,
    status: row.status,
    enabledAgentIds: parseValue(row.enabled_agent_ids, []),
    workflowIds: parseValue(row.workflow_ids, []),
    knowledgeCollectionIds: parseValue(row.knowledge_collection_ids, []),
    customerLimit: Number(row.customer_limit || 0),
    monthlyPriceCents: Number(row.monthly_price_cents || 0),
    aiCallQuotaMonthly: Number(row.ai_call_quota_monthly || 0),
    cycleCredits: Number(row.cycle_credits || 1000),
    cycleRollover: Boolean(row.cycle_rollover),
    staffLimit: Number(row.staff_limit || 0),
    enterpriseLimit: Number(row.enterprise_limit || 0),
    currency: row.currency,
    billingCycle: row.billing_cycle,
  };
}
function mapPlanBinding(row) {
  return {
    id: row.id,
    organizationId: row.organization_id,
    planId: row.plan_id,
    status: row.status,
    billingStatus: row.billing_status,
    billingEffectiveAt: row.billing_effective_at,
    billingAnchorAt: row.billing_anchor_at,
    billingTimeZone: row.billing_time_zone,
    startedAt: row.started_at,
    renewalAt: row.renewal_at,
  };
}
function mapCreditPeriod(row) {
  return {
    id: row.id,
    organizationId: row.organization_id,
    planId: row.plan_id,
    periodIndex: Number(row.period_index || 0),
    anchorDay: Number(row.anchor_day),
    startsAt: row.starts_at,
    endsAt: row.ends_at,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
function mapCreditBatch(row) {
  return {
    id: row.id,
    organizationId: row.organization_id,
    periodId: row.period_id,
    source: row.source,
    idempotencyKey: row.idempotency_key,
    requestFingerprint: row.request_fingerprint || "",
    requestedExpiresAt: row.requested_expires_at,
    grantedCredits: Number(row.granted_credits),
    remainingCredits: Number(row.remaining_credits),
    reservedCredits: Number(row.reserved_credits || 0),
    status: row.status || 'active',
    reversedCredits: Number(row.reversed_credits || 0),
    reversalReservedCredits: Number(row.reversal_reserved_credits || 0),
    reversalReason: row.reversal_reason || '',
    reversedAt: row.reversed_at || null,
    reversedBy: row.reversed_by || null,
    effectiveAt: row.effective_at,
    expiresAt: row.expires_at,
    reason: row.reason,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
function mapCreditUserLimit(row) {
  return {
    id: row.id,
    organizationId: row.organization_id,
    userId: row.user_id,
    limit: Number(row.credit_limit),
    status: row.status,
    updatedBy: row.updated_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
function mapCreditReservation(row) {
  return {
    id: row.id,
    organizationId: row.organization_id,
    enterpriseId: row.enterprise_id,
    periodId: row.period_id,
    rootTaskId: row.root_task_id,
    linkedTaskId: row.linked_task_id,
    actorUserId: row.actor_user_id,
    idempotencyKey: row.idempotency_key,
    taskCreatedAt: row.task_created_at,
    credits: Number(row.credits),
    status: row.status,
    attemptCount: Number(row.attempt_count || 1),
    allocations: parseValue(row.allocations_json, []),
    reason: row.reason,
    ...(row.reversed_at ? { reversedAt: row.reversed_at } : {}),
    ...(row.reversed_by ? { reversedBy: row.reversed_by } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
function mapCreditLedger(row) {
  return {
    id: row.id,
    organizationId: row.organization_id,
    enterpriseId: row.enterprise_id,
    periodId: row.period_id,
    batchId: row.batch_id,
    reservationId: row.reservation_id,
    rootTaskId: row.root_task_id,
    action: row.action,
    credits: Number(row.credits),
    actorUserId: row.actor_user_id,
    resourceType: row.resource_type,
    resourceId: row.resource_id,
    reason: row.reason,
    createdAt: row.created_at,
  };
}
function mapProviderCost(row) {
  return {
    id: row.id,
    organizationId: row.organization_id,
    enterpriseId: row.enterprise_id,
    taskId: row.task_id,
    provider: row.provider,
    capability: row.capability,
    outcome: row.outcome,
    units: Number(row.units || 0),
    costMicros: Number(row.cost_micros || 0),
    fallbackResult: row.fallback_result,
    createdBy: row.created_by,
    createdAt: row.created_at,
  };
}

function safeMicrosTotal(value) {
  const total = Number(value || 0);
  if (!Number.isSafeInteger(total) || total < 0) throw codedError('T81_PROVIDER_COST_TOTAL_INVALID', 500);
  return total;
}
function emptyOrchestrationStore(actorId) {
  return {
    orchestrationActorId: actorId,
    organizations: [],
    enterprises: [],
    users: [],
    userEnterpriseAccess: [],
    sessions: [],
    onboardingEvents: [],
    taxTasks: [],
    taxTaskEvents: [],
    taskQueueJobs: [],
    businessObjects: [],
    businessObjectEvents: [],
    businessCases: [],
    businessCaseEvents: [],
    businessInsights: [],
    businessAlerts: [],
    efficiencyEvents: [],
    platformPlans: [],
    tenantPlanBindings: [],
    tenantCreditPeriods: [],
    tenantCreditBatches: [],
    tenantCreditUserLimits: [],
    tenantCreditReservations: [],
    tenantCreditLedger: [],
    externalProviderCostRecords: [],
    settings: {},
    knowledgeBase: [],
    knowledgeSources: [],
    knowledgeSourceVersions: [],
    auditLogs: [],
  };
}

function emptyConsultationStore(actorId) {
  return {
    ...emptyOrchestrationStore(actorId),
    tickets: [],
    ticketEvents: [],
    invoices: [],
    toolCalls: [],
    calculationAttempts: [],
    qualityReports: [],
    pendingKnowledge: [],
    memoryEvents: [],
    userMemories: {},
    bookkeepingDocuments: [],
    bookkeepingOcrResults: [],
    voucherDrafts: [],
    voucherDraftEvents: [],
  };
}

async function persistTenantCreditChanges(client, before = {}, after = {}) {
  const collections = [
    "tenantCreditPeriods", "tenantCreditBatches", "tenantCreditUserLimits",
    "tenantCreditReservations", "tenantCreditLedger", "externalProviderCostRecords",
  ];
  const organizationIds = [...new Set(collections.flatMap((collection) => [
    ...(before[collection] || []), ...(after[collection] || []),
  ]).map((item) => item.organizationId).filter(Boolean))].sort();
  if (!organizationIds.length) return;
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

  await persistChangedCreditRows(before.tenantCreditPeriods, after.tenantCreditPeriods, async (item, prior) => {
    const result = prior
      ? await client.query(
          "UPDATE tenant_credit_periods SET ends_at=$1,status=$2,updated_at=$3 WHERE id=$4 AND organization_id=$5 AND updated_at=$6",
          [item.endsAt, item.status || "active", item.updatedAt, item.id, item.organizationId, prior.updatedAt],
        )
      : await client.query(
          "INSERT INTO tenant_credit_periods (id,organization_id,plan_id,period_index,anchor_day,starts_at,ends_at,status,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT(id) DO NOTHING",
          [item.id, item.organizationId, item.planId, item.periodIndex || 0, item.anchorDay, item.startsAt, item.endsAt, item.status || "active", item.createdAt, item.updatedAt],
        );
    assertCreditWrite(result);
  });
  await persistChangedCreditRows(before.tenantCreditBatches, after.tenantCreditBatches, async (item, prior) => {
    const result = prior
      ? await client.query(
          "UPDATE tenant_credit_batches SET remaining_credits=$1,reserved_credits=$2,status=$3,reversed_credits=$4,reversal_reserved_credits=$5,reversal_reason=$6,reversed_at=$7,reversed_by=$8,expires_at=$9,reason=$10,updated_at=$11 WHERE id=$12 AND organization_id=$13 AND remaining_credits=$14 AND reserved_credits=$15 AND updated_at=$16",
          [item.remainingCredits, item.reservedCredits || 0, item.status || "active", item.reversedCredits || 0, item.reversalReservedCredits || 0, item.reversalReason || "", item.reversedAt || null, item.reversedBy || null, item.expiresAt || null, item.reason || "", item.updatedAt, item.id, item.organizationId, prior.remainingCredits, prior.reservedCredits || 0, prior.updatedAt],
        )
      : await client.query(
          "INSERT INTO tenant_credit_batches (id,organization_id,period_id,source,idempotency_key,request_fingerprint,requested_expires_at,granted_credits,remaining_credits,reserved_credits,status,reversed_credits,reversal_reserved_credits,reversal_reason,reversed_at,reversed_by,effective_at,expires_at,reason,created_by,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22) ON CONFLICT(id) DO NOTHING",
          [item.id, item.organizationId, item.periodId || null, item.source, item.idempotencyKey, item.requestFingerprint || "", item.requestedExpiresAt || null, item.grantedCredits, item.remainingCredits, item.reservedCredits || 0, item.status || "active", item.reversedCredits || 0, item.reversalReservedCredits || 0, item.reversalReason || "", item.reversedAt || null, item.reversedBy || null, item.effectiveAt, item.expiresAt || null, item.reason || "", item.createdBy, item.createdAt, item.updatedAt],
        );
    assertCreditWrite(result);
  });
  await persistChangedCreditRows(before.tenantCreditUserLimits, after.tenantCreditUserLimits, async (item) => {
    const result = await client.query(
      "INSERT INTO tenant_credit_user_limits (id,organization_id,user_id,credit_limit,status,updated_by,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(organization_id,user_id) DO UPDATE SET credit_limit=EXCLUDED.credit_limit,status=EXCLUDED.status,updated_by=EXCLUDED.updated_by,updated_at=EXCLUDED.updated_at",
      [item.id, item.organizationId, item.userId, item.limit, item.status || "active", item.updatedBy, item.createdAt, item.updatedAt],
    );
    assertCreditWrite(result);
  });
  await persistChangedCreditRows(before.tenantCreditReservations, after.tenantCreditReservations, async (item, prior) => {
    const result = prior
      ? await client.query(
          "UPDATE tenant_credit_reservations SET linked_task_id=$1,status=$2,allocations_json=$3,reason=$4,reversed_at=$5,reversed_by=$6,attempt_count=$7,updated_at=$8 WHERE id=$9 AND organization_id=$10 AND status=$11 AND updated_at=$12",
          [item.linkedTaskId || null, item.status, JSON.stringify(item.allocations || []), item.reason || "", item.reversedAt || null, item.reversedBy || null, item.attemptCount || 1, item.updatedAt, item.id, item.organizationId, prior.status, prior.updatedAt],
        )
      : await client.query(
          "INSERT INTO tenant_credit_reservations (id,organization_id,enterprise_id,period_id,root_task_id,linked_task_id,actor_user_id,idempotency_key,task_created_at,credits,status,attempt_count,allocations_json,reason,reversed_at,reversed_by,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) ON CONFLICT(id) DO NOTHING",
          [item.id, item.organizationId, item.enterpriseId, item.periodId || null, item.rootTaskId, item.linkedTaskId || null, item.actorUserId, item.idempotencyKey, item.taskCreatedAt || item.createdAt, item.credits || 1, item.status, item.attemptCount || 1, JSON.stringify(item.allocations || []), item.reason || "", item.reversedAt || null, item.reversedBy || null, item.createdAt, item.updatedAt],
        );
    assertCreditWrite(result);
  });
  await persistChangedCreditRows(before.tenantCreditLedger, after.tenantCreditLedger, async (item, prior) => {
    if (prior) throw codedError("T81_CREDIT_LEDGER_IMMUTABLE", 409);
    const result = await client.query(
      "INSERT INTO tenant_credit_ledger (id,organization_id,enterprise_id,period_id,batch_id,reservation_id,root_task_id,action,credits,actor_user_id,resource_type,resource_id,reason,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) ON CONFLICT(id) DO NOTHING",
      [item.id, item.organizationId, item.enterpriseId || null, item.periodId || null, item.batchId || null, item.reservationId || null, item.rootTaskId || null, item.action, item.credits, item.actorUserId, item.resourceType, item.resourceId, item.reason || "", item.createdAt],
    );
    assertCreditWrite(result);
  });
  await persistChangedCreditRows(before.externalProviderCostRecords, after.externalProviderCostRecords, async (item, prior) => {
    if (prior) throw codedError("T81_PROVIDER_COST_IMMUTABLE", 409);
    const result = await client.query(
      "INSERT INTO external_provider_cost_records (id,organization_id,enterprise_id,task_id,provider,capability,outcome,units,cost_micros,fallback_result,created_by,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT(id) DO NOTHING",
      [item.id, item.organizationId, item.enterpriseId, item.taskId, item.provider, item.capability, item.outcome, item.units || 0, item.costMicros || 0, item.fallbackResult || "", item.createdBy, item.createdAt],
    );
    assertCreditWrite(result);
  });
}

async function persistChangedCreditRows(before = [], after = [], write) {
  const previous = new Map((before || []).map((item) => [item.id, item]));
  for (const item of after || []) {
    const prior = previous.get(item.id);
    if (!prior || JSON.stringify(prior) !== JSON.stringify(item)) await write(item, prior);
  }
}

function assertCreditWrite(result) {
  if (Number(result?.rowCount) !== 1) throw codedError("STORE_VERSION_CONFLICT", 409);
}

async function persistNewRows(client, before = [], after = [], insert) {
  const ids = new Set(before.map((row) => row.id));
  for (const row of after) if (!ids.has(row.id)) await insert(client, row);
}
async function insertTaskEvent(client, e) {
  const normalizedEvent = normalizeTaxTaskEvent(e);
  await client.query(
    "INSERT INTO tax_task_events (id,tax_task_id,organization_id,enterprise_id,actor_user_id,action,before_value,after_value,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (id) DO NOTHING",
    [
      normalizedEvent.id,
      normalizedEvent.taxTaskId,
      normalizedEvent.organizationId,
      normalizedEvent.enterpriseId,
      normalizedEvent.actorUserId,
      normalizedEvent.action,
      normalizedEvent.before == null
        ? null
        : JSON.stringify(normalizedEvent.before),
      JSON.stringify(normalizedEvent.after || {}),
      normalizedEvent.createdAt,
    ],
  );
}
async function persistBusinessObjects(client, before, after) {
  const old = new Map((before.businessObjects || []).map((x) => [x.id, x]));
  for (const x of after.businessObjects || []) {
    if (old.has(x.id))
      await client.query(
        "UPDATE business_objects SET type=$1,status=$2,payload_json=$3,updated_at=$4 WHERE id=$5 AND organization_id=$6 AND enterprise_id=$7 AND updated_at=$8",
        [
          x.type,
          x.status,
          JSON.stringify(x.payload || {}),
          x.updatedAt,
          x.id,
          x.organizationId,
          x.enterpriseId,
          old.get(x.id).updatedAt,
        ],
      );
    else
      await client.query(
        "INSERT INTO business_objects (id,organization_id,enterprise_id,type,status,source_task_id,payload_json,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (id) DO NOTHING",
        [
          x.id,
          x.organizationId,
          x.enterpriseId,
          x.type,
          x.status,
          x.sourceTaskId,
          JSON.stringify(x.payload || {}),
          x.createdAt,
          x.updatedAt,
        ],
      );
  }
  await persistNewRows(
    client,
    before.businessObjectEvents,
    after.businessObjectEvents,
    async (c, e) =>
      c.query(
        "INSERT INTO business_object_events (id,business_object_id,organization_id,enterprise_id,actor_user_id,action,from_status,to_status,note,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (id) DO NOTHING",
        [
          e.id,
          e.businessObjectId,
          e.organizationId,
          e.enterpriseId,
          e.actorUserId,
          e.action,
          e.fromStatus || null,
          e.toStatus,
          e.note || "",
          e.createdAt,
        ],
      ),
  );
}
async function persistBusinessCases(client, before, after) {
  const old = new Map((before.businessCases || []).map((x) => [x.id, x]));
  for (const x of after.businessCases || []) {
    const values = [
      x.source,
      x.businessType,
      x.status,
      x.materialStatus,
      x.draftStatus,
      x.reviewStatus,
      x.executionMode,
      x.executionStatus,
      x.customerConfirmationStatus,
      x.currentOwnerUserId || null,
      x.businessObjectId || null,
      JSON.stringify(x.payload || {}),
      x.updatedAt,
      x.id,
      x.organizationId,
      x.enterpriseId,
    ];
    if (old.has(x.id))
      await client.query(
        "UPDATE business_cases SET source=$1,business_type=$2,status=$3,material_status=$4,draft_status=$5,review_status=$6,execution_mode=$7,execution_status=$8,customer_confirmation_status=$9,current_owner_user_id=$10,business_object_id=$11,payload_json=$12,updated_at=$13 WHERE id=$14 AND organization_id=$15 AND enterprise_id=$16",
        values,
      );
    else
      await client.query(
        "INSERT INTO business_cases (id,organization_id,enterprise_id,source,business_type,status,material_status,draft_status,review_status,execution_mode,execution_status,customer_confirmation_status,current_owner_user_id,source_task_id,business_object_id,idempotency_key,payload_json,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19) ON CONFLICT (id) DO NOTHING",
        [
          x.id,
          x.organizationId,
          x.enterpriseId,
          x.source,
          x.businessType,
          x.status,
          x.materialStatus,
          x.draftStatus,
          x.reviewStatus,
          x.executionMode,
          x.executionStatus,
          x.customerConfirmationStatus,
          x.currentOwnerUserId || null,
          x.sourceTaskId,
          x.businessObjectId || null,
          x.idempotencyKey,
          JSON.stringify(x.payload || {}),
          x.createdAt,
          x.updatedAt,
        ],
      );
  }
  await persistNewRows(
    client,
    before.businessCaseEvents,
    after.businessCaseEvents,
    async (c, e) =>
      c.query(
        "INSERT INTO business_case_events (id,business_case_id,organization_id,enterprise_id,actor_user_id,action,from_status,to_status,note,detail_json,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT (id) DO NOTHING",
        [
          e.id,
          e.businessCaseId,
          e.organizationId,
          e.enterpriseId,
          e.actorUserId,
          e.action,
          e.fromStatus || null,
          e.toStatus,
          e.note || "",
          JSON.stringify(e.detail || {}),
          e.createdAt,
        ],
      ),
  );
}
async function persistInsights(client, rows) {
  for (const x of rows)
    await client.query(
      "INSERT INTO business_insights (id,organization_id,enterprise_id,insight_key,type,title,explanation,severity,suggested_actions,related_business_objects,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT (organization_id,enterprise_id,insight_key) DO UPDATE SET type=EXCLUDED.type,title=EXCLUDED.title,explanation=EXCLUDED.explanation,severity=EXCLUDED.severity,suggested_actions=EXCLUDED.suggested_actions,related_business_objects=EXCLUDED.related_business_objects,created_at=EXCLUDED.created_at",
      [
        x.id,
        x.organizationId,
        x.enterpriseId,
        x.insightKey,
        x.type,
        x.title,
        x.explanation,
        x.severity,
        JSON.stringify(x.suggestedActions || []),
        JSON.stringify(x.relatedBusinessObjects || []),
        x.createdAt,
      ],
    );
}
async function persistAlerts(client, rows) {
  for (const x of rows)
    await client.query(
      "INSERT INTO alerts (id,organization_id,enterprise_id,rule_code,level,title,message,source_type,related_id,status,handled_by,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) ON CONFLICT (id) DO UPDATE SET level=EXCLUDED.level,title=EXCLUDED.title,message=EXCLUDED.message,status=EXCLUDED.status,handled_by=EXCLUDED.handled_by,updated_at=EXCLUDED.updated_at",
      [
        x.id,
        x.organizationId,
        x.enterpriseId,
        x.ruleCode,
        x.level,
        x.title,
        x.message,
        x.sourceType,
        x.relatedId,
        x.status,
        x.handledBy || null,
        x.createdAt,
        x.updatedAt,
      ],
    );
}
async function insertEfficiency(client, x) {
  await client.query(
    "INSERT INTO efficiency_events (id,tenant_id,enterprise_id,event_type,task_id,session_id,source,duration_ms,human_involved,resolved_by_ai,handoff,ai_provider,ai_model,prompt_tokens,completion_tokens,total_tokens,estimated_cost_cents,estimated_manual_minutes_saved,payload_json,occurred_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20) ON CONFLICT (id) DO NOTHING",
    [
      x.id,
      x.organizationId || x.tenantId,
      x.enterpriseId || null,
      x.eventType,
      x.taskId || null,
      x.sessionId || null,
      x.source || "",
      x.durationMs || 0,
      x.humanInvolved ? 1 : 0,
      x.resolvedByAi ? 1 : 0,
      x.handoff ? 1 : 0,
      x.aiProvider || "",
      x.aiModel || "",
      x.promptTokens || 0,
      x.completionTokens || 0,
      x.totalTokens || 0,
      x.estimatedCostCents || 0,
      x.estimatedManualMinutesSaved || 0,
      JSON.stringify(x.payload || {}),
      x.occurredAt,
    ],
  );
}
async function insertQueueJob(client, x) {
  const result = await client.query(
    "INSERT INTO task_queue_jobs (id,organization_id,enterprise_id,task_id,job_type,idempotency_key,status,attempt_count,max_attempts,next_run_at,locked_at,last_error,payload_json,result_json,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) ON CONFLICT (organization_id,enterprise_id,job_type,idempotency_key) DO NOTHING",
    [
      x.id,
      x.organizationId,
      x.enterpriseId || null,
      x.taskId || null,
      x.jobType,
      x.idempotencyKey,
      x.status,
      x.attemptCount || 0,
      x.maxAttempts || 3,
      x.nextRunAt,
      x.lockedAt || null,
      x.lastError || "",
      JSON.stringify(x.payload || {}),
      JSON.stringify(x.result || {}),
      x.createdAt,
      x.updatedAt,
    ],
  );
  if (result.rowCount !== 1) throw conflict();
}
async function insertTicket(client,t){await client.query("INSERT INTO tickets (id,organization_id,enterprise_id,conversation_id,created_by,type,status,reason,created_at,updated_at,deleted_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)",[t.id,t.organizationId||t.tenantId,t.enterpriseId,t.sessionId||null,t.createdBy||t.customerUserId,t.type||"human_handoff",t.status||"open",t.reason||"",t.createdAt,t.updatedAt,t.deletedAt||null]);const metadata={...t};for(const key of ["id","tenantId","organizationId","enterpriseId","sessionId","createdBy","customerUserId","assignedTo","type","status","statusLabel","reason","version","createdAt","updatedAt","deletedAt"])delete metadata[key];await client.query("INSERT INTO ticket_profiles (ticket_id,organization_id,enterprise_id,customer_user_id,assigned_to,status_label,version,metadata) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)",[t.id,t.organizationId||t.tenantId,t.enterpriseId,t.customerUserId||null,t.assignedTo||null,t.statusLabel||"",t.version||1,JSON.stringify(metadata)]);}
async function insertTicketEvent(client,e){await client.query("INSERT INTO ticket_events (id,organization_id,enterprise_id,ticket_id,actor_user_id,event_type,details,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)",[e.id,e.organizationId,e.enterpriseId,e.ticketId,e.actorUserId,e.eventType,JSON.stringify(e.details||{}),e.createdAt]);}
async function insertChatAttachment(client, attachment) {
  const inserted = await client.query(
    `INSERT INTO chat_attachments (
      id,organization_id,enterprise_id,conversation_id,uploaded_by,file_name,mime_type,
      size_bytes,content_sha256,storage_key,processing_status,created_at,updated_at
    )
    SELECT $1,$2,$3,conversation.id,$5,$6,$7,$8,$9,$10,$11,$12,$12
    FROM conversations conversation
    WHERE conversation.id=$4 AND conversation.organization_id=$2 AND conversation.enterprise_id=$3
      AND (
        conversation.created_by=$5 OR EXISTS (
          SELECT 1 FROM conversation_profiles profile
          WHERE profile.conversation_id=conversation.id
            AND profile.organization_id=$2
            AND profile.enterprise_id=$3
            AND profile.customer_user_id=$5
        ) OR EXISTS (
          SELECT 1 FROM user_enterprise_access access
          WHERE access.organization_id=$2 AND access.enterprise_id=$3 AND access.user_id=$5
        )
      )`,
    [attachment.id, attachment.organizationId, attachment.enterpriseId, attachment.conversationId, attachment.uploadedBy, attachment.name, attachment.mimeType, attachment.size, attachment.contentSha256, attachment.storageKey, attachment.processingStatus || "processed", attachment.createdAt],
  );
  if (inserted.rowCount !== 1) throw codedError("ATTACHMENT_SCOPE_INVALID", 403);
}
async function persistBookkeepingUpload(client, before, after) {
  await persistNewRows(client, before.bookkeepingDocuments, after.bookkeepingDocuments, async (queryable, document) => {
    await queryable.query(
      "INSERT INTO bookkeeping_documents (id,organization_id,enterprise_id,conversation_id,attachment_id,file_name,mime_type,document_type,status,ocr_result_id,voucher_draft_id,created_by,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)",
      [document.id, document.organizationId, document.enterpriseId, document.sessionId || null, document.attachmentId, document.fileName, document.mimeType, document.documentType, document.status, document.ocrResultId || null, document.voucherDraftId || null, document.createdBy, document.createdAt, document.updatedAt],
    );
  });
  await persistNewRows(client, before.bookkeepingOcrResults, after.bookkeepingOcrResults, async (queryable, result) => {
    await queryable.query(
      "INSERT INTO bookkeeping_ocr_results (id,document_id,organization_id,enterprise_id,provider,status,confidence_basis_points,extracted_fields,line_items,error_code,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)",
      [result.id, result.documentId, result.organizationId, result.enterpriseId, result.provider, result.status, result.confidenceBasisPoints || 0, JSON.stringify(result.extractedFields || {}), JSON.stringify(result.lineItems || []), result.errorCode || null, result.createdAt],
    );
  });
  await persistNewRows(client, before.voucherDrafts, after.voucherDrafts, async (queryable, draft) => {
    await queryable.query(
      "INSERT INTO voucher_drafts (id,organization_id,enterprise_id,document_id,ocr_result_id,status,title,summary,debit_account,credit_account,amount_cents,tax_amount_cents,currency,occurred_at,reviewed_by,reviewed_at,review_comment,version,created_by,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)",
      [draft.id, draft.organizationId, draft.enterpriseId, draft.documentId, draft.ocrResultId, draft.status, draft.title, draft.summary, draft.debitAccount, draft.creditAccount, draft.amountCents || 0, draft.taxAmountCents || 0, draft.currency || "CNY", draft.occurredAt || null, draft.reviewedBy || null, draft.reviewedAt || null, draft.reviewComment || "", draft.version || 1, draft.createdBy, draft.createdAt, draft.updatedAt],
    );
  });
  await persistNewRows(client, before.voucherDraftEvents, after.voucherDraftEvents, async (queryable, event) => {
    await queryable.query(
      "INSERT INTO voucher_draft_events (id,voucher_draft_id,organization_id,enterprise_id,actor_user_id,action,before_value,after_value,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)",
      [event.id, event.voucherDraftId, event.organizationId, event.enterpriseId, event.actorUserId, event.action, event.before == null ? null : JSON.stringify(event.before), JSON.stringify(event.after || {}), event.createdAt],
    );
  });
}
async function persistConsultationFacts(client, before, after, organizationId) {
  const sessions = new Map((after.sessions || []).map((session) => [session.id, session]));
  await persistNewRows(client, before.toolCalls, after.toolCalls, async (queryable, call) => {
    const session = sessions.get(call.sessionId);
    await queryable.query(
      "INSERT INTO tool_calls (id,organization_id,enterprise_id,conversation_id,name,status,payload,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (id) DO NOTHING",
      [call.id, organizationId, call.enterpriseId || session?.enterpriseId || null, call.sessionId || null, call.name || "tool", call.status || "completed", JSON.stringify(call), call.createdAt],
    );
  });
  await persistNewRows(client, before.calculationAttempts, after.calculationAttempts, async (queryable, attempt) => {
    await queryable.query(
      "INSERT INTO calculation_attempts (id,organization_id,enterprise_id,actor_user_id,calculator_set,rule_version,status,input_summary,output_summary,error_code,error_message,external_api_called,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) ON CONFLICT (id) DO NOTHING",
      [attempt.id, organizationId, attempt.enterpriseId, attempt.actorUserId, JSON.stringify(attempt.calculatorSet || []), attempt.ruleVersion, attempt.status, JSON.stringify(attempt.inputSummary || {}), attempt.outputSummary == null ? null : JSON.stringify(attempt.outputSummary), attempt.errorCode || null, attempt.errorMessage || "", attempt.externalApiCalled ? 1 : 0, attempt.createdAt],
    );
  });
  await persistNewRows(client, before.qualityReports, after.qualityReports, async (queryable, report) => {
    const session = sessions.get(report.sessionId);
    await queryable.query(
      "INSERT INTO quality_reports (id,organization_id,enterprise_id,conversation_id,customer_user_id,payload,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (id) DO NOTHING",
      [report.id, organizationId, report.enterpriseId || session?.enterpriseId, report.sessionId || null, report.customerUserId || session?.customerUserId || null, JSON.stringify(report), report.createdAt],
    );
  });
  await persistNewRows(client, before.pendingKnowledge, after.pendingKnowledge, async (queryable, item) => {
    const session = sessions.get(item.sessionId);
    await queryable.query(
      "INSERT INTO pending_knowledge (id,organization_id,enterprise_id,payload,created_at) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (id) DO NOTHING",
      [item.id, organizationId, item.enterpriseId || session?.enterpriseId || null, JSON.stringify(item), item.createdAt || item.createTime],
    );
  });
  await persistNewRows(client, before.memoryEvents, after.memoryEvents, async (queryable, event) => {
    await queryable.query(
      "INSERT INTO memory_events (id,organization_id,enterprise_id,user_id,actor_user_id,action,memory_key,before_value,after_value,session_id,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT (id) DO NOTHING",
      [event.id, organizationId, event.enterpriseId, event.userId, event.actorUserId, event.action, event.memoryKey, event.beforeValue === undefined ? null : JSON.stringify(event.beforeValue), event.afterValue === undefined ? null : JSON.stringify(event.afterValue), event.sessionId || null, event.createdAt],
    );
  });
  await persistUserMemories(client, before.userMemories || {}, after.userMemories || {}, organizationId);
}
async function persistUserMemories(client, before, after, organizationId) {
  for (const [userId, memory] of Object.entries(after)) {
    const previous = before[userId];
    if (JSON.stringify(previous) === JSON.stringify(memory)) continue;
    if (!previous) {
      const inserted = await client.query(
        "INSERT INTO user_memories (organization_id,user_id,profile,updated_at) VALUES ($1,$2,$3,$4) ON CONFLICT (organization_id,user_id) DO NOTHING",
        [organizationId, userId, JSON.stringify(memory), memory.updatedAt],
      );
      if (inserted.rowCount !== 1) throw conflict();
      continue;
    }
    const updated = await client.query(
      "UPDATE user_memories SET profile=$1,updated_at=$2 WHERE organization_id=$3 AND user_id=$4 AND updated_at=$5",
      [JSON.stringify(memory), memory.updatedAt, organizationId, userId, previous.updatedAt],
    );
    if (updated.rowCount !== 1) throw conflict();
  }
}
async function insertExecutionEvidence(client, evidence) {
  await client.query(
    `INSERT INTO execution_evidence_records (
      id,organization_id,enterprise_id,task_id,business_type,business_id,execution_mode,
      external_system,external_task_id,business_result,legal_effect,receipt_summary,receipt_file_refs,
      operator_user_id,executed_at,reviewer_user_id,reviewed_at,review_status,failure_reason,
      idempotency_key,version,evidence_source,manual_attested,provider_verified,provider_request_id,
      provider_response_hash,provider_callback_id,created_at,updated_at
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29)`,
    [evidence.id,evidence.organizationId,evidence.enterpriseId,evidence.taskId,evidence.businessType,evidence.businessId,
      evidence.executionMode,evidence.externalSystem || '',evidence.externalTaskId || '',evidence.businessResult,
      evidence.legalEffect ? 1 : 0,JSON.stringify(evidence.receiptSummary || {}),JSON.stringify(evidence.receiptFileRefs || []),
      evidence.operatorUserId,evidence.executedAt || null,evidence.reviewerUserId || null,evidence.reviewedAt || null,
      evidence.reviewStatus,evidence.failureReason || '',evidence.idempotencyKey,evidence.version || 1,
      evidence.evidenceSource || 'manual_attestation',evidence.manualAttested === false ? 0 : 1,
      evidence.providerVerified ? 1 : 0,evidence.providerRequestId || '',evidence.providerResponseHash || '',
      evidence.providerCallbackId || '',
      evidence.createdAt,evidence.updatedAt],
  );
}
async function persistExecutionEvidenceChanges(client, beforeRows = [], afterRows = []) {
  const before = new Map(beforeRows.map((item) => [item.id, item]));
  for (const evidence of afterRows) {
    const previous = before.get(evidence.id);
    if (!previous) {
      await insertExecutionEvidence(client, evidence);
      continue;
    }
    if (JSON.stringify(previous) === JSON.stringify(evidence)) continue;
    const updated = await client.query(
      `UPDATE execution_evidence_records SET
        reviewer_user_id=$1,reviewed_at=$2,review_status=$3,failure_reason=$4,version=$5,updated_at=$6
       WHERE id=$7 AND organization_id=$8 AND enterprise_id=$9 AND version=$10`,
      [evidence.reviewerUserId || null,evidence.reviewedAt || null,evidence.reviewStatus,evidence.failureReason || '',
        evidence.version,evidence.updatedAt,evidence.id,evidence.organizationId,evidence.enterpriseId,previous.version],
    );
    if (updated.rowCount !== 1) throw conflict();
  }
}
async function insertIdempotencyRecord(client, record) {
  await client.query(
    `INSERT INTO idempotency_records (
      id,organization_id,enterprise_id,idempotency_key,business_type,business_id,result,created_at
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [record.id,record.organizationId,record.enterpriseId,record.idempotencyKey,record.businessType,
      record.businessId,JSON.stringify(record.result || {}),record.createdAt],
  );
}
async function insertAudit(client, a) {
  await client.query(
    "INSERT INTO audit_logs (id,organization_id,enterprise_id,actor_user_id,session_id,action,resource_type,resource_id,result,ip_address,user_agent,request_id,details,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) ON CONFLICT (id) DO NOTHING",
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
      JSON.stringify(a.details || a.detail || {}),
      a.createdAt,
    ],
  );
}
async function persistEnterpriseAndSessions(client, before, after, task) {
  const oldEnterprise = before.enterprises?.find(
    (x) => x.id === task.enterpriseId,
  );
  const enterprise = after.enterprises?.find((x) => x.id === task.enterpriseId);
  if (
    oldEnterprise &&
    enterprise &&
    JSON.stringify(oldEnterprise) !== JSON.stringify(enterprise)
  ) {
    const result = await client.query(
      "UPDATE enterprises SET onboarding_status=$1,updated_at=$2 WHERE id=$3 AND organization_id=$4 AND updated_at=$5",
      [
        enterprise.onboardingStatus,
        enterprise.updatedAt,
        enterprise.id,
        task.organizationId,
        oldEnterprise.updatedAt,
      ],
    );
    if (result.rowCount !== 1) throw conflict();
  }
  await persistNewRows(
    client,
    before.onboardingEvents,
    after.onboardingEvents,
    async (c, e) =>
      c.query(
        "INSERT INTO enterprise_onboarding_events (id,organization_id,enterprise_id,actor_user_id,from_state,to_state,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (id) DO NOTHING",
        [
          e.id,
          e.organizationId,
          e.enterpriseId,
          e.actorUserId,
          e.fromState,
          e.toState,
          e.createdAt,
        ],
      ),
  );
  for (const session of after.sessions || []) {
    const old = before.sessions?.find((x) => x.id === session.id);
    if (!old) continue;
    if (
      old.workflowState !== session.workflowState ||
      old.updatedAt !== session.updatedAt
    ) {
      await client.query(
        "UPDATE conversations SET updated_at=$1 WHERE id=$2 AND organization_id=$3",
        [session.updatedAt, session.id, task.organizationId],
      );
      await client.query(
        "UPDATE conversation_profiles SET workflow_state=$1 WHERE conversation_id=$2 AND organization_id=$3",
        [session.workflowState || "", session.id, task.organizationId],
      );
    }
    const ids = new Set((old?.messages || []).map((m) => m.id));
    for (const m of session.messages || []) {
      if (ids.has(m.id)) continue;
      await client.query(
        "INSERT INTO messages (id,organization_id,enterprise_id,conversation_id,created_by,role,content,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (id) DO NOTHING",
        [
          m.id,
          task.organizationId,
          task.enterpriseId,
          session.id,
          m.createdBy || task.reviewedBy,
          m.role,
          m.content,
          m.createdAt,
        ],
      );
      const metadata = { ...m };
      delete metadata.id;
      delete metadata.role;
      delete metadata.content;
      delete metadata.createdAt;
      await client.query(
        "INSERT INTO message_metadata (message_id,organization_id,enterprise_id,metadata) VALUES ($1,$2,$3,$4) ON CONFLICT (message_id) DO NOTHING",
        [
          m.id,
          task.organizationId,
          task.enterpriseId,
          JSON.stringify(metadata),
        ],
      );
    }
  }
}
async function persistOrchestrationState(
  client,
  before,
  after,
  organizationId,
) {
  for (const enterprise of after.enterprises || []) {
    const old = before.enterprises?.find((x) => x.id === enterprise.id);
    if (old && JSON.stringify(old) !== JSON.stringify(enterprise)) {
      const result = await client.query(
        "UPDATE enterprises SET name=$1,credit_code=$2,enterprise_type=$3,industry=$4,has_agent=$5,onboarding_status=$6,tax_config=$7,profile_generated_at=$8,updated_at=$9 WHERE id=$10 AND organization_id=$11 AND updated_at=$12",
        [
          enterprise.name,
          enterprise.creditCode || "",
          enterprise.enterpriseType || "",
          enterprise.industry || "",
          enterprise.hasAgent ? 1 : 0,
          enterprise.onboardingStatus,
          JSON.stringify(enterprise.taxConfig || {}),
          enterprise.profileGeneratedAt || null,
          enterprise.updatedAt,
          enterprise.id,
          organizationId,
          old.updatedAt,
        ],
      );
      if (result.rowCount !== 1) throw conflict();
    }
  }
  await persistNewRows(
    client,
    before.onboardingEvents,
    after.onboardingEvents,
    async (c, e) =>
      c.query(
        "INSERT INTO enterprise_onboarding_events (id,organization_id,enterprise_id,actor_user_id,from_state,to_state,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (id) DO NOTHING",
        [
          e.id,
          e.organizationId,
          e.enterpriseId,
          e.actorUserId,
          e.fromState,
          e.toState,
          e.createdAt,
        ],
      ),
  );
  for (const session of after.sessions || []) {
    const old = before.sessions?.find((x) => x.id === session.id);
    if (!old) {
      await client.query("INSERT INTO conversations (id,organization_id,enterprise_id,created_by,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'active',$5,$6)",[session.id,organizationId,session.enterpriseId,session.customerUserId||after.orchestrationActorId,session.createdAt,session.updatedAt]);
      await client.query("INSERT INTO conversation_profiles (conversation_id,organization_id,enterprise_id,customer_user_id,customer_snapshot,current_intent,workflow_state,metadata) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)",[session.id,organizationId,session.enterpriseId,session.customerUserId||after.orchestrationActorId,JSON.stringify(session.customer||{}),session.currentIntent||"idle",session.workflowState||"",JSON.stringify(sessionMetadata(session))]);
    } else {
      await persistExistingConversationState(client, old, session, organizationId, after.orchestrationActorId);
      continue;
    }
    const ids = new Set((old?.messages || []).map((m) => m.id));
    for (const m of session.messages || []) {
      if (ids.has(m.id)) continue;
      await client.query(
        "INSERT INTO messages (id,organization_id,enterprise_id,conversation_id,created_by,role,content,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)",
        [
          m.id,
          organizationId,
          session.enterpriseId,
          session.id,
          m.createdBy || after.orchestrationActorId,
          m.role,
          m.content,
          m.createdAt,
        ],
      );
      const metadata = { ...m };
      delete metadata.id;
      delete metadata.role;
      delete metadata.content;
      delete metadata.createdAt;
      delete metadata.createdBy;
      await client.query(
        "INSERT INTO message_metadata (message_id,organization_id,enterprise_id,metadata) VALUES ($1,$2,$3,$4)",
        [m.id, organizationId, session.enterpriseId, JSON.stringify(metadata)],
      );
    }
  }
}
async function persistExistingConversationState(client, old, session, organizationId, actorUserId) {
  const existingMessageIds = new Set((old.messages || []).map((message) => message.id));
  const newMessages = (session.messages || [])
    .filter((message) => !existingMessageIds.has(message.id))
    .map((message) => ({
      id: message.id,
      created_by: message.createdBy || actorUserId,
      role: message.role,
      content: message.content,
      created_at: message.createdAt,
      metadata: messageMetadata(message),
    }));
  const result = await client.query(
    `
    WITH updated_conversation AS (
      UPDATE conversations SET updated_at=$1
      WHERE id=$2 AND organization_id=$3 AND updated_at=$4
      RETURNING id
    ), updated_profile AS (
      UPDATE conversation_profiles profile
      SET current_intent=$5,workflow_state=$6,metadata=$7
      FROM updated_conversation
      WHERE profile.conversation_id=$2 AND profile.organization_id=$3
      RETURNING profile.conversation_id
    ), message_input AS (
      SELECT * FROM jsonb_to_recordset($9::jsonb) AS message_row(
        id text,created_by text,role text,content text,created_at timestamptz,metadata jsonb
      )
    ), inserted_messages AS (
      INSERT INTO messages (id,organization_id,enterprise_id,conversation_id,created_by,role,content,created_at)
      SELECT message_row.id,$3,$8,$2,message_row.created_by,message_row.role,message_row.content,message_row.created_at
      FROM message_input message_row CROSS JOIN updated_conversation
      RETURNING id
    ), inserted_metadata AS (
      INSERT INTO message_metadata (message_id,organization_id,enterprise_id,metadata)
      SELECT message_row.id,$3,$8,message_row.metadata
      FROM message_input message_row JOIN inserted_messages inserted ON inserted.id=message_row.id
      RETURNING message_id
    )
    SELECT
      (SELECT COUNT(*) FROM updated_conversation) AS conversation_count,
      (SELECT COUNT(*) FROM inserted_messages) AS message_count,
      (SELECT COUNT(*) FROM inserted_metadata) AS metadata_count
    /* consultation_conversation_write */
    `,
    [
      session.updatedAt,
      session.id,
      organizationId,
      old.updatedAt,
      session.currentIntent || "idle",
      session.workflowState || "",
      JSON.stringify(sessionMetadata(session)),
      session.enterpriseId,
      JSON.stringify(newMessages),
    ],
  );
  const counts = result.rows[0] || {};
  if (Number(counts.conversation_count) !== 1) throw conflict();
  if (Number(counts.message_count) !== newMessages.length || Number(counts.metadata_count) !== newMessages.length)
    throw conflict();
}
function messageMetadata(message) {
  const metadata = { ...message };
  delete metadata.id;
  delete metadata.role;
  delete metadata.content;
  delete metadata.createdAt;
  delete metadata.createdBy;
  return metadata;
}
function sessionMetadata(session) {
  const metadata = { ...session };
  for (const key of [
    "id",
    "organizationId",
    "tenantId",
    "enterpriseId",
    "customerUserId",
    "customer",
    "currentIntent",
    "workflowState",
    "status",
    "createdAt",
    "updatedAt",
    "messages",
  ])
    delete metadata[key];
  return metadata;
}
function parseObject(v) {
  if (v && typeof v === "object" && !Array.isArray(v)) return v;
  try {
    return JSON.parse(v || "{}");
  } catch {
    return {};
  }
}
function normalizeTaxTaskEvent(event) {
  const legacyT80Action = typeof event.action === "string"
    && event.action.startsWith("t80:")
    ? event.action.slice(4)
    : null;
  const canonicalAction = ["created", "updated", "confirmed"].includes(event.action)
    ? event.action
    : "updated";
  if (!legacyT80Action) return { ...event, action: canonicalAction };
  return {
    ...event,
    action: canonicalAction,
    before: {
      ...(event.before && typeof event.before === "object" ? event.before : {}),
      t80Action: legacyT80Action,
    },
    after: {
      ...(event.after && typeof event.after === "object" ? event.after : {}),
      t80Action: legacyT80Action,
    },
  };
}
function parseValue(v, f) {
  if (v === null || v === undefined || v === "") return f;
  if (typeof v === "object") return v;
  try {
    return JSON.parse(v);
  } catch {
    return f;
  }
}
function conflict() {
  const e = codedError("STORE_VERSION_CONFLICT");
  e.httpStatus = 409;
  return e;
}

function taskStatus(value) {
  const status = String(value || "").trim();
  if (!status) return "";
  if (status.length > 80 || !/^[a-z][a-z0-9_]*$/.test(status))
    throw codedError("INVALID_TASK_STATUS");
  return status;
}

function boundedInteger(value, minimum, maximum, field) {
  const number = Number(value ?? (field === "PAGE" ? 1 : 50));
  if (!Number.isInteger(number) || number < minimum || number > maximum) {
    throw codedError(`INVALID_${field}`);
  }
  return number;
}

function codedError(code, httpStatus) {
  const error = new Error(code);
  error.code = code;
  if (httpStatus) error.httpStatus = httpStatus;
  return error;
}
