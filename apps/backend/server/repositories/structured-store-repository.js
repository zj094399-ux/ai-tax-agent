import crypto from 'node:crypto';
import { transaction } from '../db/connection.js';
import {
  PERMISSIONS,
  ROLES,
  ROLE_PERMISSION_GRANTS
} from '../db/statuses.js';
import { assertExecutionEvidenceReceipt } from '../manual-executions/evidence-rules.js';
import { encodeAttachmentStorageVersionIdForAudit } from '../attachments/chat-attachment-service.js';
import {
  projectLegacyTaskState,
  validateTaskStateV2
} from '../../../../packages/api-contract/src/task-state-v2.js';

const now = () => new Date().toISOString();
const newId = (prefix) => `${prefix}_${crypto.randomUUID()}`;
const formalServiceCollections = Object.freeze([
  'accountBooks',
  'accountingPeriods',
  'accountingDocuments',
  'accountingVoucherDrafts',
  'accountingVoucherEntries',
  'accountingLedgerEntries',
  'accountingTrialBalances',
  'accountingFinancialStatements',
  'accountingReportExports',
  'accountingFilingPreparations',
  'accountingFilingReceipts',
  'accountingOpeningBalances',
  'accountingServiceEvents',
  'aiActions',
  'businessCommands',
  'approvalRequests',
  'executionRecords',
  'executionControlEvents',
  'agentEvaluationEvents',
  'agentRunEvaluations',
  'agentToolCalls',
  'agentWorkflowProposals',
  'agentWorkflowProposalEvents',
  'aiArtifacts',
  'aiArtifactEvents',
  'knowledgeSources',
  'knowledgeSourceVersions',
  'knowledgeReferences'
]);

export class StructuredStoreRepository {
  constructor(database) {
    this.database = database;
    this.ensureRbacCatalog();
    this.migrateP0StructuredRows();
  }

  isEmpty() {
    return this.database.prepare('SELECT COUNT(*) AS count FROM organizations').get().count === 0;
  }

  getRevision() {
    return Number(this.database.prepare(`
      SELECT value FROM store_metadata WHERE key = 'revision'
    `).get()?.value || 0);
  }

  loadStore() {
    if (this.isEmpty()) return null;
    const organizations = this.database.prepare(`
      SELECT * FROM organizations WHERE deleted_at IS NULL ORDER BY created_at ASC
    `).all().map((row) => ({
      id: row.id,
      name: row.name,
      status: row.status,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      deletedAt: row.deleted_at
    }));
    const enterprises = this.database.prepare(`
      SELECT e.*, p.metadata
      FROM enterprises e
      LEFT JOIN enterprise_profiles p ON p.enterprise_id = e.id
      WHERE e.deleted_at IS NULL
      ORDER BY e.created_at ASC
    `).all().map((row) => ({
      id: row.id,
      organizationId: row.organization_id,
      name: row.name,
      taxpayerIdentifier: row.taxpayer_identifier,
      creditCode: row.credit_code || row.taxpayer_identifier,
      enterpriseType: row.enterprise_type || '',
      industry: row.industry || '',
      hasAgent: Boolean(row.has_agent),
      onboardingStatus: row.onboarding_status || 'INIT',
      taxConfig: parseObject(row.tax_config),
      profileGeneratedAt: row.profile_generated_at,
      status: row.status,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      deletedAt: row.deleted_at,
      ...parseObject(row.metadata)
    }));
    const roleRows = this.database.prepare(`
      SELECT ur.user_id, r.name
      FROM rbac_user_roles ur
      JOIN rbac_roles r ON r.id = ur.role_id
      ORDER BY ur.created_at ASC
    `).all();
    const permissionRows = this.database.prepare(`
      SELECT ur.user_id, p.code
      FROM rbac_user_roles ur
      JOIN role_permissions rp ON rp.role_id = ur.role_id
      JOIN permissions p ON p.id = rp.permission_id
    `).all();
    const users = this.database.prepare(`
      SELECT u.*, p.legacy_role, p.role_label, p.company, p.enterprise_id,
             p.password_changed_at, p.metadata
      FROM users u
      LEFT JOIN user_profiles p ON p.user_id = u.id
      WHERE u.deleted_at IS NULL
      ORDER BY u.created_at ASC
    `).all().map((row) => {
      const roles = roleRows.filter((item) => item.user_id === row.id).map((item) => item.name);
      return {
        id: row.id,
        organizationId: row.organization_id,
        tenantId: row.organization_id,
        username: row.username,
        passwordHash: row.password_hash,
        name: row.display_name,
        displayName: row.display_name,
        status: row.status,
        role: row.legacy_role || legacyRoleFor(roles),
        roleLabel: row.role_label || row.display_name,
        company: row.company || '',
        enterpriseId: row.enterprise_id || undefined,
        roles,
        permissions: unique(permissionRows
          .filter((item) => item.user_id === row.id)
          .map((item) => item.code)),
        passwordChangedAt: row.password_changed_at || undefined,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        ...parseObject(row.metadata)
      };
    });
    const userEnterpriseAccess = this.database.prepare(`
      SELECT * FROM user_enterprise_access ORDER BY created_at ASC
    `).all().map((row) => ({
      id: row.id,
      organizationId: row.organization_id,
      userId: row.user_id,
      enterpriseId: row.enterprise_id,
      accessLevel: row.access_level,
      createdAt: row.created_at,
      createdBy: row.created_by
    }));
    const authSessions = this.database.prepare(`
      SELECT * FROM sessions WHERE status = 'active' ORDER BY created_at ASC
    `).all().map((row) => ({
      id: row.id,
      actorId: row.user_id,
      organizationId: row.organization_id,
      tokenHash: row.token_hash,
      authenticationLevel: row.authentication_level || 'full',
      mfaAttemptCount: Number(row.mfa_attempt_count || 0),
      expiresAt: row.expires_at,
      createdAt: row.created_at
    }));
    const authLoginAttempts = this.database.prepare(`
      SELECT * FROM auth_login_attempts ORDER BY updated_at ASC
    `).all().map((row) => ({
      keyHash: row.key_hash,
      failureCount: row.failure_count,
      startedAt: row.started_at,
      lockedUntil: row.locked_until || null,
      updatedAt: row.updated_at
    }));
    const sessions = this.loadConversations();
    const invoices = this.loadInvoices();
    const tickets = this.loadTickets();
    const approvals = this.database.prepare(`
      SELECT * FROM approval_instances ORDER BY created_at DESC
    `).all().map(mapApproval);
    const approvalEvents = this.database.prepare(`
      SELECT * FROM approval_events ORDER BY created_at DESC, id DESC
    `).all().map((row) => ({
      id: row.id,
      approvalId: row.approval_id,
      organizationId: row.organization_id,
      enterpriseId: row.enterprise_id,
      fromState: row.from_state,
      toState: row.to_state,
      actorUserId: row.actor_user_id,
      actorRole: row.actor_role,
      comment: row.comment,
      details: parseObject(row.details),
      createdAt: row.created_at
    }));
    const approvalExecutionAttempts = this.database.prepare(`
      SELECT * FROM approval_execution_attempts
      ORDER BY approval_id, attempt_number
    `).all().map(mapExecutionAttempt);
    const declarations = this.database.prepare(`
      SELECT * FROM declaration_workflows ORDER BY created_at DESC
    `).all().map((row) => ({
      id: row.id,
      organizationId: row.organization_id,
      enterpriseId: row.enterprise_id,
      createdBy: row.created_by,
      declarationType: row.declaration_type,
      period: row.period,
      status: row.business_status,
      approvalId: row.approval_id,
      idempotencyKey: row.idempotency_key,
      inputSummary: parseObject(row.input_summary),
      resultSummary: parseJson(row.result_summary, null),
      failureReason: row.failure_reason,
      version: row.version,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      completedAt: row.completed_at
    }));
    const businessExecutionAttempts = this.database.prepare(`
      SELECT * FROM business_execution_attempts
      ORDER BY business_type, business_id, attempt_number
    `).all().map((row) => ({
      id: row.id,
      organizationId: row.organization_id,
      enterpriseId: row.enterprise_id,
      approvalId: row.approval_id,
      businessType: row.business_type,
      businessId: row.business_id,
      attemptNumber: row.attempt_number,
      environment: row.environment,
      mode: row.mode,
      provider: row.provider,
      providerRequestId: row.provider_request_id,
      operation: row.operation,
      status: row.status,
      startedAt: row.started_at,
      finishedAt: row.finished_at,
      inputSummary: parseObject(row.input_summary),
      outputSummary: parseJson(row.output_summary, null),
      errorCode: row.error_code,
      errorMessage: row.error_message,
      externalApiCalled: Boolean(row.external_api_called),
      executorVersion: row.executor_version,
      idempotencyKey: row.idempotency_key,
      actorUserId: row.actor_user_id,
      version: row.version,
      reconciliationRequired: Boolean(row.reconciliation_required)
    }));
    const executionAttemptEvents = this.database.prepare(`
      SELECT * FROM execution_attempt_events ORDER BY created_at DESC
    `).all().map((row) => ({
      id: row.id,
      executionAttemptId: row.execution_attempt_id,
      organizationId: row.organization_id,
      enterpriseId: row.enterprise_id,
      fromState: row.from_state,
      toState: row.to_state,
      actorUserId: row.actor_user_id,
      externalApiCalled: Boolean(row.external_api_called),
      details: parseObject(row.details),
      createdAt: row.created_at
    }));
    const calculationAttempts = this.database.prepare(`
      SELECT * FROM calculation_attempts ORDER BY created_at DESC
    `).all().map((row) => ({
      id: row.id,
      organizationId: row.organization_id,
      enterpriseId: row.enterprise_id,
      actorUserId: row.actor_user_id,
      calculatorSet: parseArray(row.calculator_set),
      ruleVersion: row.rule_version,
      status: row.status,
      inputSummary: parseObject(row.input_summary),
      outputSummary: parseJson(row.output_summary, null),
      errorCode: row.error_code,
      errorMessage: row.error_message,
      externalApiCalled: Boolean(row.external_api_called),
      createdAt: row.created_at
    }));
    const memoryEvents = this.database.prepare(`
      SELECT * FROM memory_events ORDER BY created_at DESC
    `).all().map((row) => ({
      id: row.id,
      organizationId: row.organization_id,
      enterpriseId: row.enterprise_id,
      userId: row.user_id,
      actorUserId: row.actor_user_id,
      action: row.action,
      memoryKey: row.memory_key,
      beforeValue: parseJson(row.before_value, null),
      afterValue: parseJson(row.after_value, null),
      sessionId: row.session_id,
      createdAt: row.created_at
    }));
    const bookkeepingDocuments = this.database.prepare(`
      SELECT * FROM bookkeeping_documents ORDER BY created_at DESC
    `).all().map((row) => ({
      id: row.id,
      organizationId: row.organization_id,
      enterpriseId: row.enterprise_id,
      sessionId: row.conversation_id,
      attachmentId: row.attachment_id,
      fileName: row.file_name,
      mimeType: row.mime_type,
      documentType: row.document_type,
      status: row.status,
      ocrResultId: row.ocr_result_id,
      voucherDraftId: row.voucher_draft_id,
      createdBy: row.created_by,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    }));
    const bookkeepingOcrResults = this.database.prepare(`
      SELECT * FROM bookkeeping_ocr_results ORDER BY created_at DESC
    `).all().map((row) => ({
      id: row.id,
      documentId: row.document_id,
      organizationId: row.organization_id,
      enterpriseId: row.enterprise_id,
      provider: row.provider,
      status: row.status,
      confidenceBasisPoints: row.confidence_basis_points,
      extractedFields: parseObject(row.extracted_fields),
      lineItems: parseArray(row.line_items),
      errorCode: row.error_code,
      createdAt: row.created_at
    }));
    const voucherDrafts = this.database.prepare(`
      SELECT * FROM voucher_drafts ORDER BY created_at DESC
    `).all().map((row) => ({
      id: row.id,
      organizationId: row.organization_id,
      enterpriseId: row.enterprise_id,
      documentId: row.document_id,
      ocrResultId: row.ocr_result_id,
      status: row.status,
      title: row.title,
      summary: row.summary,
      debitAccount: row.debit_account,
      creditAccount: row.credit_account,
      amountCents: row.amount_cents,
      taxAmountCents: row.tax_amount_cents,
      currency: row.currency,
      occurredAt: row.occurred_at,
      reviewedBy: row.reviewed_by,
      reviewedAt: row.reviewed_at,
      reviewComment: row.review_comment,
      version: row.version,
      createdBy: row.created_by,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    }));
    const voucherDraftEvents = this.database.prepare(`
      SELECT * FROM voucher_draft_events ORDER BY created_at DESC
    `).all().map((row) => ({
      id: row.id,
      voucherDraftId: row.voucher_draft_id,
      organizationId: row.organization_id,
      enterpriseId: row.enterprise_id,
      actorUserId: row.actor_user_id,
      action: row.action,
      before: parseJson(row.before_value, null),
      after: parseObject(row.after_value),
      createdAt: row.created_at
    }));
    const bookkeepingPeriodClosings = this.database.prepare(`
      SELECT * FROM bookkeeping_period_closings ORDER BY updated_at DESC
    `).all().map((row) => ({
      id: row.id,
      organizationId: row.organization_id,
      enterpriseId: row.enterprise_id,
      period: row.period,
      status: row.status,
      checks: parseArray(row.checks_json),
      closedBy: row.closed_by,
      closedAt: row.closed_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    }));
    const taxTasks = this.database.prepare(`
      SELECT * FROM tax_tasks ORDER BY created_at DESC
    `).all().map(mapTaxTaskRow);
    const taxTaskEvents = this.database.prepare(`
      SELECT * FROM tax_task_events ORDER BY created_at DESC
    `).all().map((row) => ({
      id: row.id,
      taxTaskId: row.tax_task_id,
      organizationId: row.organization_id,
      enterpriseId: row.enterprise_id,
      actorUserId: row.actor_user_id,
      action: row.action,
      before: parseJson(row.before_value, null),
      after: parseObject(row.after_value),
      createdAt: row.created_at
    }));
    const businessObjects = this.database.prepare(`
      SELECT * FROM business_objects ORDER BY updated_at DESC
    `).all().map((row) => ({
      id: row.id,
      organizationId: row.organization_id,
      enterpriseId: row.enterprise_id,
      type: row.type,
      status: row.status,
      sourceTaskId: row.source_task_id,
      payload: parseObject(row.payload_json),
      createdAt: row.created_at,
      updatedAt: row.updated_at
    }));
    const businessObjectEvents = this.database.prepare(`
      SELECT * FROM business_object_events ORDER BY created_at DESC
    `).all().map((row) => ({
      id: row.id,
      businessObjectId: row.business_object_id,
      organizationId: row.organization_id,
      enterpriseId: row.enterprise_id,
      actorUserId: row.actor_user_id,
      action: row.action,
      fromStatus: row.from_status,
      toStatus: row.to_status,
      note: row.note,
      createdAt: row.created_at
    }));
    const businessCases = this.database.prepare(`
      SELECT * FROM business_cases ORDER BY updated_at DESC, created_at DESC
    `).all().map((row) => ({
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
      updatedAt: row.updated_at
    }));
    const businessCaseEvents = this.database.prepare(`
      SELECT * FROM business_case_events ORDER BY created_at DESC
    `).all().map((row) => ({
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
      createdAt: row.created_at
    }));
    const businessInsights = this.database.prepare(`
      SELECT * FROM business_insights ORDER BY created_at DESC
    `).all().map((row) => ({
      id: row.id,
      organizationId: row.organization_id,
      enterpriseId: row.enterprise_id,
      insightKey: row.insight_key,
      type: row.type,
      title: row.title,
      explanation: row.explanation,
      severity: row.severity,
      suggestedActions: parseArray(row.suggested_actions),
      relatedBusinessObjects: parseArray(row.related_business_objects),
      createdAt: row.created_at
    }));
    const businessAlerts = this.database.prepare(`
      SELECT * FROM alerts ORDER BY created_at DESC
    `).all().map((row) => ({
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
      updatedAt: row.updated_at
    }));
    const onboardingEvents = this.database.prepare(`
      SELECT * FROM enterprise_onboarding_events ORDER BY created_at DESC
    `).all().map((row) => ({
      id: row.id,
      organizationId: row.organization_id,
      enterpriseId: row.enterprise_id,
      actorUserId: row.actor_user_id,
      fromState: row.from_state,
      toState: row.to_state,
      createdAt: row.created_at
    }));
    const domainEvents = this.database.prepare(`
      SELECT * FROM domain_events ORDER BY created_at DESC
    `).all().map((row) => ({
      id: row.id,
      type: row.type,
      organizationId: row.organization_id,
      enterpriseId: row.enterprise_id,
      actorUserId: row.actor_user_id,
      payload: parseObject(row.payload),
      createdAt: row.created_at
    }));
    const alerts = this.database.prepare(`
      SELECT * FROM operational_alerts ORDER BY last_seen_at DESC
    `).all().map((row) => ({
      id: row.id,
      organizationId: row.organization_id,
      enterpriseId: row.enterprise_id,
      ruleCode: row.rule_code,
      severity: row.severity,
      status: row.status,
      summary: row.summary,
      occurrenceCount: row.occurrence_count,
      firstSeenAt: row.first_seen_at,
      lastSeenAt: row.last_seen_at,
      acknowledgedBy: row.acknowledged_by,
      acknowledgedAt: row.acknowledged_at,
      closedBy: row.closed_by,
      closedAt: row.closed_at
    }));
    const alertEvents = this.database.prepare(`
      SELECT * FROM operational_alert_events ORDER BY created_at DESC
    `).all().map((row) => ({
      id: row.id,
      alertId: row.alert_id,
      organizationId: row.organization_id,
      actorUserId: row.actor_user_id,
      action: row.action,
      details: parseObject(row.details),
      createdAt: row.created_at
    }));
    const vendorCallbacks = this.database.prepare(`
      SELECT * FROM vendor_callback_records ORDER BY received_at DESC
    `).all().map((row) => ({
      id: row.id,
      providerEventId: row.provider_event_id,
      executionAttemptId: row.execution_attempt_id,
      organizationId: row.organization_id,
      enterpriseId: row.enterprise_id,
      providerRequestId: row.provider_request_id,
      status: row.status,
      resultSummary: parseObject(row.result_summary),
      receivedAt: row.received_at
    }));
    const reconciliationRecords = this.database.prepare(`
      SELECT * FROM execution_reconciliation_records ORDER BY created_at DESC
    `).all().map((row) => ({
      id: row.id,
      executionAttemptId: row.execution_attempt_id,
      organizationId: row.organization_id,
      enterpriseId: row.enterprise_id,
      outcome: row.outcome,
      providerEvidenceReference: row.provider_evidence_reference,
      comment: row.comment,
      actorUserId: row.actor_user_id,
      createdAt: row.created_at
    }));
    const executionEvidenceRecords = this.database.prepare(`
      SELECT * FROM execution_evidence_records ORDER BY updated_at DESC, created_at DESC
    `).all().map((row) => ({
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
      receiptFileRefs: parseArray(row.receipt_file_refs),
      operatorUserId: row.operator_user_id,
      executedAt: row.executed_at,
      reviewerUserId: row.reviewer_user_id,
      reviewedAt: row.reviewed_at,
      reviewStatus: row.review_status,
      failureReason: row.failure_reason,
      idempotencyKey: row.idempotency_key,
      version: row.version,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    }));
    const vendorCallbackNonces = this.database.prepare(`
      SELECT * FROM vendor_callback_nonces WHERE expires_at > ?
    `).all(now()).map((row) => ({
      organizationId: row.organization_id,
      nonce: row.nonce,
      expiresAt: row.expires_at
    }));
    const idempotencyRecords = this.database.prepare(`
      SELECT * FROM idempotency_records ORDER BY created_at ASC
    `).all().map((row) => ({
      id: row.id,
      organizationId: row.organization_id,
      enterpriseId: row.enterprise_id,
      idempotencyKey: row.idempotency_key,
      businessType: row.business_type,
      businessId: row.business_id,
      result: parseJson(row.result, row.result),
      createdAt: row.created_at
    }));
    const efficiencyEvents = this.database.prepare(`
      SELECT * FROM efficiency_events ORDER BY occurred_at DESC, id DESC
    `).all().map((row) => ({
      id: row.id,
      tenantId: row.tenant_id,
      organizationId: row.tenant_id,
      enterpriseId: row.enterprise_id,
      eventType: row.event_type,
      taskId: row.task_id,
      sessionId: row.session_id,
      source: row.source,
      durationMs: row.duration_ms,
      humanInvolved: Boolean(row.human_involved),
      resolvedByAi: Boolean(row.resolved_by_ai),
      handoff: Boolean(row.handoff),
      aiProvider: row.ai_provider,
      aiModel: row.ai_model,
      promptTokens: row.prompt_tokens,
      completionTokens: row.completion_tokens,
      totalTokens: row.total_tokens,
      estimatedCostCents: row.estimated_cost_cents,
      estimatedManualMinutesSaved: row.estimated_manual_minutes_saved,
      payload: parseObject(row.payload_json),
      occurredAt: row.occurred_at
    }));
    const taskQueueJobs = this.database.prepare(`
      SELECT * FROM task_queue_jobs ORDER BY created_at DESC, id DESC
    `).all().map((row) => ({
      id: row.id,
      organizationId: row.organization_id,
      tenantId: row.organization_id,
      enterpriseId: row.enterprise_id,
      taskId: row.task_id,
      jobType: row.job_type,
      idempotencyKey: row.idempotency_key,
      status: row.status,
      attemptCount: row.attempt_count,
      maxAttempts: row.max_attempts,
      nextRunAt: row.next_run_at,
      lockedAt: row.locked_at,
      lastError: row.last_error,
      payload: parseObject(row.payload_json),
      result: parseObject(row.result_json),
      createdAt: row.created_at,
      updatedAt: row.updated_at
    }));
    const platformPlans = this.database.prepare(`
      SELECT * FROM platform_plans ORDER BY created_at ASC, id ASC
    `).all().map((row) => ({
      id: row.id,
      name: row.name,
      target: row.target,
      enabledAgentIds: parseArray(row.enabled_agent_ids),
      workflowIds: parseArray(row.workflow_ids),
      knowledgeCollectionIds: parseArray(row.knowledge_collection_ids),
      customerLimit: row.customer_limit,
      monthlyPriceCents: row.monthly_price_cents,
      aiCallQuotaMonthly: row.ai_call_quota_monthly,
      cycleCredits: row.cycle_credits,
      cycleRollover: Boolean(row.cycle_rollover),
      staffLimit: row.staff_limit,
      enterpriseLimit: row.enterprise_limit,
      currency: row.currency,
      billingCycle: row.billing_cycle,
      status: row.status,
      createdBy: row.created_by,
      updatedBy: row.updated_by,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    }));
    const tenantPlanBindings = this.database.prepare(`
      SELECT * FROM tenant_plan_bindings ORDER BY created_at ASC, id ASC
    `).all().map((row) => ({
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
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      updatedBy: row.updated_by
    }));
    const tenantCreditPeriods = this.database.prepare(`
      SELECT * FROM tenant_credit_periods ORDER BY starts_at ASC, id ASC
    `).all().map((row) => ({
      id: row.id,
      organizationId: row.organization_id,
      planId: row.plan_id,
      periodIndex: row.period_index,
      anchorDay: row.anchor_day,
      startsAt: row.starts_at,
      endsAt: row.ends_at,
      status: row.status,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    }));
    const tenantCreditBatches = this.database.prepare(`
      SELECT * FROM tenant_credit_batches ORDER BY effective_at ASC, id ASC
    `).all().map((row) => ({
      id: row.id,
      organizationId: row.organization_id,
      periodId: row.period_id,
      source: row.source,
      idempotencyKey: row.idempotency_key,
      requestFingerprint: row.request_fingerprint || '',
      requestedExpiresAt: row.requested_expires_at,
      grantedCredits: row.granted_credits,
      remainingCredits: row.remaining_credits,
      reservedCredits: row.reserved_credits,
      status: row.status,
      reversedCredits: row.reversed_credits,
      reversalReservedCredits: row.reversal_reserved_credits,
      reversalReason: row.reversal_reason,
      reversedAt: row.reversed_at,
      reversedBy: row.reversed_by,
      effectiveAt: row.effective_at,
      expiresAt: row.expires_at,
      reason: row.reason,
      createdBy: row.created_by,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    }));
    const tenantCreditUserLimits = this.database.prepare(`
      SELECT * FROM tenant_credit_user_limits ORDER BY organization_id ASC, user_id ASC
    `).all().map((row) => ({
      id: row.id,
      organizationId: row.organization_id,
      userId: row.user_id,
      limit: row.credit_limit,
      status: row.status,
      updatedBy: row.updated_by,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    }));
    const tenantCreditReservations = this.database.prepare(`
      SELECT * FROM tenant_credit_reservations ORDER BY created_at ASC, id ASC
    `).all().map((row) => ({
      id: row.id,
      organizationId: row.organization_id,
      enterpriseId: row.enterprise_id,
      periodId: row.period_id,
      rootTaskId: row.root_task_id,
      linkedTaskId: row.linked_task_id,
      actorUserId: row.actor_user_id,
      idempotencyKey: row.idempotency_key,
      taskCreatedAt: row.task_created_at,
      credits: row.credits,
      status: row.status,
      attemptCount: row.attempt_count,
      allocations: parseArray(row.allocations_json),
      reason: row.reason,
      ...(row.reversed_at ? { reversedAt: row.reversed_at } : {}),
      ...(row.reversed_by ? { reversedBy: row.reversed_by } : {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at
    }));
    const tenantCreditLedger = this.database.prepare(`
      SELECT * FROM tenant_credit_ledger ORDER BY created_at ASC, id ASC
    `).all().map((row) => ({
      id: row.id,
      organizationId: row.organization_id,
      enterpriseId: row.enterprise_id,
      periodId: row.period_id,
      batchId: row.batch_id,
      reservationId: row.reservation_id,
      rootTaskId: row.root_task_id,
      action: row.action,
      credits: row.credits,
      actorUserId: row.actor_user_id,
      resourceType: row.resource_type,
      resourceId: row.resource_id,
      reason: row.reason,
      createdAt: row.created_at
    }));
    const externalProviderCostRecords = this.database.prepare(`
      SELECT * FROM external_provider_cost_records ORDER BY created_at ASC, id ASC
    `).all().map((row) => ({
      id: row.id,
      organizationId: row.organization_id,
      enterpriseId: row.enterprise_id,
      taskId: row.task_id,
      provider: row.provider,
      capability: row.capability,
      outcome: row.outcome,
      units: row.units,
      costMicros: row.cost_micros,
      fallbackResult: row.fallback_result,
      createdBy: row.created_by,
      createdAt: row.created_at
    }));
    const tenantBranding = this.database.prepare(`
      SELECT * FROM tenant_branding ORDER BY created_at ASC, id ASC
    `).all().map((row) => ({
      id: row.id,
      organizationId: row.organization_id,
      botName: row.bot_name,
      logoAssetRef: row.logo_asset_ref,
      themeColor: row.theme_color,
      welcomeMessage: row.welcome_message,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      updatedBy: row.updated_by
    }));
    const tenantAgentConfigs = this.database.prepare(`
      SELECT * FROM tenant_agent_configs ORDER BY organization_id ASC, agent_id ASC
    `).all().map((row) => ({
      id: row.id,
      organizationId: row.organization_id,
      agentId: row.agent_id,
      enabled: Boolean(row.enabled),
      model: row.model,
      workflow: row.workflow,
      knowledgeBaseIds: parseArray(row.knowledge_base_ids),
      knowledgeBaseReindexRequired: Boolean(row.knowledge_base_reindex_required),
      knowledgeBaseReindexReason: row.knowledge_base_reindex_reason,
      knowledgeBaseReindexAt: row.knowledge_base_reindex_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      updatedBy: row.updated_by
    }));
    const platformBillingRecords = this.database.prepare(`
      SELECT * FROM platform_billing_records ORDER BY period_month DESC, organization_id ASC
    `).all().map((row) => ({
      id: row.id,
      organizationId: row.organization_id,
      planId: row.plan_id,
      periodMonth: row.period_month,
      amountCents: row.amount_cents,
      currency: row.currency,
      status: row.status,
      dueDate: row.due_date,
      paidAt: row.paid_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      updatedBy: row.updated_by
    }));
    const platformImportJobs = this.database.prepare(`
      SELECT * FROM platform_import_jobs ORDER BY created_at DESC, id DESC
    `).all().map((row) => ({
      id: row.id,
      organizationId: row.organization_id,
      enterpriseId: row.enterprise_id,
      connectorId: row.connector_id,
      importType: row.import_type,
      status: row.status,
      source: row.source,
      payloadSummary: parseObject(row.payload_summary),
      createdBy: row.created_by,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    }));
    const knowledgeBase = this.loadKnowledge();
    const auditLogs = this.database.prepare(`
      SELECT * FROM audit_logs ORDER BY created_at DESC, id DESC
    `).all().map((row) => ({
      id: row.id,
      tenantId: row.organization_id,
      organizationId: row.organization_id,
      enterpriseId: row.enterprise_id,
      actorId: row.actor_user_id,
      actorUserId: row.actor_user_id,
      sessionId: row.session_id,
      action: row.action,
      resourceType: row.resource_type,
      resourceId: row.resource_id,
      result: row.result,
      ipAddress: row.ip_address,
      userAgent: row.user_agent,
      requestId: row.request_id,
      detail: row.details,
      details: parseObject(row.details),
      createdAt: row.created_at
    }));
    const settingsRow = this.database.prepare(`
      SELECT settings FROM application_settings ORDER BY updated_at DESC LIMIT 1
    `).get();
    const formalState = this.loadFormalServiceState();
    const attachmentUploadAuditByScope = new Map();
    for (const audit of auditLogs) {
      if (audit.action !== 'attachment:uploaded'
        || audit.resourceType !== 'attachment'
        || audit.result !== 'success'
        || !audit.resourceId
      ) continue;
      const scopeKey = attachmentUploadAuditScopeKey({
        attachmentId: audit.resourceId,
        organizationId: audit.organizationId,
        enterpriseId: audit.enterpriseId,
        sessionId: audit.sessionId,
        actorUserId: audit.actorUserId
      });
      if (!scopeKey || attachmentUploadAuditByScope.has(scopeKey)) continue;
      attachmentUploadAuditByScope.set(scopeKey, audit.details || {});
    }
    const chatAttachments = this.database.prepare(`
      SELECT * FROM chat_attachments ORDER BY created_at DESC, id DESC
    `).all().map((row) => {
      const scopeKey = attachmentUploadAuditScopeKey({
        attachmentId: row.id,
        organizationId: row.organization_id,
        enterpriseId: row.enterprise_id,
        sessionId: row.conversation_id,
        actorUserId: row.uploaded_by
      });
      const upload = attachmentUploadAuditByScope.get(scopeKey) || {};
      return {
        id: row.id,
        organizationId: row.organization_id,
        enterpriseId: row.enterprise_id,
        conversationId: row.conversation_id,
        uploadedBy: row.uploaded_by,
        name: row.file_name,
        mimeType: row.mime_type,
        size: row.size_bytes,
        contentSha256: row.content_sha256,
        storageKey: row.storage_key,
        storageVersionId: restoreAttachmentStorageVersionId(upload),
        processingStatus: upload.processingStatus || row.processing_status,
        purpose: upload.purpose || 'customer_material',
        taskId: upload.taskId || null,
        securityScan: restoreAttachmentSecurityScan(
          upload.securityScan,
          row.content_sha256,
          row.size_bytes
        ),
        createdAt: row.created_at,
        updatedAt: row.updated_at
      };
    });

    return {
      _storageRevision: this.getRevision(),
      organizations,
      enterprises,
      users,
      userEnterpriseAccess,
      authSessions,
      authLoginAttempts,
      sessions,
      invoices,
      tickets,
      chatAttachments,
      ticketEvents: this.loadTicketEvents(),
      approvals,
      approvalEvents,
      approvalExecutionAttempts,
      declarations,
      businessExecutionAttempts,
      executionAttemptEvents,
      calculationAttempts,
      memoryEvents,
      bookkeepingDocuments,
      bookkeepingOcrResults,
      voucherDrafts,
      voucherDraftEvents,
      bookkeepingPeriodClosings,
      taxTasks,
      taxTaskEvents,
      businessObjects,
      businessObjectEvents,
      businessCases,
      businessCaseEvents,
      businessInsights,
      businessAlerts,
      onboardingEvents,
      domainEvents,
      alerts,
      alertEvents,
      vendorCallbacks,
      vendorCallbackNonces,
      reconciliationRecords,
      executionEvidenceRecords,
      idempotencyRecords,
      efficiencyEvents,
      taskQueueJobs,
      platformPlans,
      tenantPlanBindings,
      tenantCreditPeriods,
      tenantCreditBatches,
      tenantCreditUserLimits,
      tenantCreditReservations,
      tenantCreditLedger,
      externalProviderCostRecords,
      tenantBranding,
      tenantAgentConfigs,
      platformBillingRecords,
      platformImportJobs,
      knowledgeBase,
      auditLogs,
      ...formalState,
      settings: parseObject(settingsRow?.settings),
      toolCalls: this.loadPayloadRows('tool_calls'),
      qualityReports: this.loadPayloadRows('quality_reports'),
      policyUpdateTasks: this.loadPayloadRows('policy_update_tasks'),
      pendingKnowledge: this.loadPayloadRows('pending_knowledge'),
      userMemories: Object.fromEntries(this.database.prepare(`
        SELECT user_id, profile FROM user_memories
      `).all().map((row) => [row.user_id, parseObject(row.profile)]))
    };
  }

  saveStore(store, { expectedRevision = store?._storageRevision } = {}) {
    return transaction(this.database, () => {
      const currentRevision = this.getRevision();
      if (expectedRevision !== undefined && Number(expectedRevision) !== currentRevision) {
        throw codedError('STORE_VERSION_CONFLICT');
      }
      const nextRevision = this.saveStoreRows(store, currentRevision);
      store._storageRevision = nextRevision;
      return nextRevision;
    });
  }

  replaceStore(store, { expectedRevision = store?._storageRevision } = {}) {
    return transaction(this.database, () => {
      const currentRevision = this.getRevision();
      if (expectedRevision !== undefined && Number(expectedRevision) !== currentRevision) {
        throw codedError('STORE_VERSION_CONFLICT');
      }
      this.clearApplicationRows();
      this.ensureRbacCatalog();
      const nextRevision = this.saveStoreRows(store, currentRevision);
      store._storageRevision = nextRevision;
      return nextRevision;
    });
  }

  saveStoreRows(store, currentRevision) {
      this.saveOrganizations(store);
      this.saveEnterprises(store);
      this.saveUsers(store);
      this.saveAccess(store);
      this.saveAuthSessions(store);
      this.saveAuthLoginAttempts(store);
      this.saveConversations(store);
      this.saveTickets(store);
      this.saveChatAttachments(store);
      this.saveApprovals(store);
      this.saveInvoices(store);
      this.saveP2Workflows(store);
      this.saveP5Onboarding(store);
      this.saveExecutionEvidenceRecords(store);
      this.saveTaskQueueJobs(store);
      this.savePlatformBackend(store);
      this.saveTenantCredits(store);
      this.saveP6BusinessObjects(store);
      this.saveBusinessCases(store);
      this.saveP7InsightsAndAlerts(store);
      this.saveBookkeeping(store);
      this.saveEfficiencyEvents(store);
      this.saveKnowledge(store);
      this.saveFormalServiceState(store);
      this.saveAuditLogs(store);
      this.saveApplicationState(store);
      const nextRevision = currentRevision + 1;
      this.database.prepare(`
        UPDATE store_metadata SET value = ?, updated_at = ? WHERE key = 'revision'
      `).run(String(nextRevision), now());
      return nextRevision;
  }

  clearApplicationRows() {
    const preservedTables = new Set(['schema_migrations', 'store_metadata', 'rbac_roles', 'permissions', 'role_permissions']);
    const tables = this.database.prepare(`
      SELECT name
      FROM sqlite_master
      WHERE type = 'table'
        AND name NOT LIKE 'sqlite_%'
      ORDER BY name
    `).all()
      .map((row) => row.name)
      .filter((name) => !preservedTables.has(name));
    const ordered = orderSqliteTablesByForeignKeys(this.database, tables);
    for (const table of ordered.reverse()) {
      this.database.prepare(`DELETE FROM ${quoteIdentifier(table)}`).run();
    }
  }

  ensureRbacCatalog() {
    const timestamp = now();
    const insertRole = this.database.prepare(`
      INSERT OR IGNORE INTO rbac_roles (id, name, description, created_at)
      VALUES (?, ?, ?, ?)
    `);
    const insertPermission = this.database.prepare(`
      INSERT OR IGNORE INTO permissions (id, code, description, created_at)
      VALUES (?, ?, ?, ?)
    `);
    const link = this.database.prepare(`
      INSERT OR IGNORE INTO role_permissions (role_id, permission_id, created_at)
      VALUES (?, ?, ?)
    `);
    const clearRoleLinks = this.database.prepare(`
      DELETE FROM role_permissions WHERE role_id = ?
    `);
    for (const role of Object.values(ROLES)) {
      insertRole.run(`rbac_role_${role}`, role, role, timestamp);
    }
    for (const permission of Object.values(PERMISSIONS)) {
      insertPermission.run(`permission_${permission}`, permission, permission, timestamp);
    }
    for (const [role, permissions] of Object.entries(ROLE_PERMISSION_GRANTS)) {
      clearRoleLinks.run(`rbac_role_${role}`);
      for (const permission of permissions) {
        link.run(`rbac_role_${role}`, `permission_${permission}`, timestamp);
      }
    }
  }

  migrateP0StructuredRows() {
    this.database.exec(`
      INSERT OR IGNORE INTO rbac_user_roles (
        organization_id, user_id, role_id, created_at, created_by
      )
      SELECT ur.organization_id, ur.user_id, 'rbac_role_' || r.name,
             ur.created_at, ur.user_id
      FROM user_roles ur
      JOIN roles r ON r.id = ur.role_id
      JOIN rbac_roles rr ON rr.id = 'rbac_role_' || r.name;

      INSERT OR IGNORE INTO user_profiles (
        user_id, organization_id, legacy_role, role_label, company,
        enterprise_id, password_changed_at, metadata
      )
      SELECT u.id, u.organization_id,
        CASE
          WHEN EXISTS (
            SELECT 1 FROM user_roles ur
            JOIN roles r ON r.id = ur.role_id
            WHERE ur.user_id = u.id
              AND r.name IN ('system_admin', 'organization_admin')
          ) THEN 'admin'
          WHEN EXISTS (
            SELECT 1 FROM user_roles ur
            JOIN roles r ON r.id = ur.role_id
            WHERE ur.user_id = u.id
              AND r.name IN ('finance_operator', 'reviewer')
          ) THEN 'service'
          ELSE 'customer'
        END,
        u.display_name, '', (
          SELECT enterprise_id FROM user_enterprise_access a
          WHERE a.user_id = u.id AND a.organization_id = u.organization_id
          ORDER BY a.created_at ASC LIMIT 1
        ), NULL, '{}'
      FROM users u;

      INSERT OR IGNORE INTO invoice_workflows (
        id, organization_id, enterprise_id, conversation_id, customer_user_id,
        created_by, business_status, title, taxpayer_identifier,
        buyer_name, buyer_taxpayer_identifier, seller_name, seller_taxpayer_identifier,
        email, total_amount_cents, total_tax_cents, approval_id, idempotency_key,
        version, metadata, created_at, updated_at
      )
      SELECT i.id, i.organization_id, i.enterprise_id, NULL, i.created_by,
        i.created_by,
        CASE i.status
          WHEN 'pending_review' THEN 'under_review'
          WHEN 'approved' THEN 'approved'
          WHEN 'executing' THEN 'executing'
          WHEN 'succeeded' THEN 'completed'
          WHEN 'failed' THEN 'failed'
          WHEN 'rejected' THEN 'rejected'
          WHEN 'cancelled' THEN 'cancelled'
          ELSE 'draft'
        END,
        i.title, i.taxpayer_identifier, i.title, i.taxpayer_identifier,
        '', '', i.email, i.amount_cents, 0,
        (
          SELECT a.id FROM approval_instances a
          WHERE a.organization_id = i.organization_id
            AND a.enterprise_id = i.enterprise_id
            AND a.business_id = i.id
          ORDER BY a.created_at DESC LIMIT 1
        ),
        'p1-legacy:' || i.id, i.version, '{}', i.created_at, i.updated_at
      FROM invoice_requests i;
    `);
  }

  loadConversations() {
    const messages = this.database.prepare(`
      SELECT m.*, mm.metadata
      FROM messages m
      LEFT JOIN message_metadata mm ON mm.message_id = m.id
      ORDER BY m.created_at ASC, m.id ASC
    `).all();
    return this.database.prepare(`
      SELECT c.*, p.customer_user_id, p.customer_snapshot, p.current_intent,
             p.workflow_state, p.metadata
      FROM conversations c
      LEFT JOIN conversation_profiles p ON p.conversation_id = c.id
      ORDER BY c.created_at ASC
    `).all().map((row) => ({
      id: row.id,
      tenantId: row.organization_id,
      organizationId: row.organization_id,
      enterpriseId: row.enterprise_id,
      customerUserId: row.customer_user_id || row.created_by,
      customer: parseObject(row.customer_snapshot),
      currentIntent: row.current_intent || 'idle',
      workflowState: row.workflow_state || '',
      status: row.status,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      ...parseObject(row.metadata),
      messages: messages
        .filter((message) => message.conversation_id === row.id)
        .map((message) => ({
          id: message.id,
          role: message.role,
          content: message.content,
          createdAt: message.created_at,
          ...parseObject(message.metadata)
        }))
    }));
  }

  loadTickets() {
    return this.database.prepare(`
      SELECT t.*, p.customer_user_id, p.assigned_to, p.status_label, p.version, p.metadata
      FROM tickets t
      LEFT JOIN ticket_profiles p ON p.ticket_id = t.id
      WHERE t.deleted_at IS NULL
      ORDER BY t.created_at DESC
    `).all().map((row) => ({
      id: row.id,
      tenantId: row.organization_id,
      organizationId: row.organization_id,
      enterpriseId: row.enterprise_id,
      sessionId: row.conversation_id,
      customerUserId: row.customer_user_id,
      createdBy: row.created_by,
      assignedTo: row.assigned_to,
      type: row.type,
      status: row.status,
      statusLabel: row.status_label,
      reason: row.reason,
      version: row.version || 1,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      ...parseObject(row.metadata)
    }));
  }

  loadTicketEvents() {
    return this.database.prepare(`
      SELECT * FROM ticket_events ORDER BY created_at ASC, id ASC
    `).all().map((row) => ({
      id: row.id,
      organizationId: row.organization_id,
      enterpriseId: row.enterprise_id,
      ticketId: row.ticket_id,
      actorUserId: row.actor_user_id,
      eventType: row.event_type,
      details: parseObject(row.details),
      createdAt: row.created_at
    }));
  }

  loadInvoices() {
    const items = this.database.prepare(`
      SELECT * FROM invoice_workflow_items ORDER BY created_at ASC, id ASC
    `).all();
    return this.database.prepare(`
      SELECT * FROM invoice_workflows WHERE deleted_at IS NULL ORDER BY created_at DESC
    `).all().map((row) => {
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
        statusLabel: metadata.statusLabel || invoiceStatusLabel(row.business_status),
        title: row.title,
        taxId: row.taxpayer_identifier,
        buyerName: row.buyer_name,
        buyerTaxId: row.buyer_taxpayer_identifier,
        sellerName: row.seller_name,
        sellerTaxId: row.seller_taxpayer_identifier,
        email: row.email,
        amount: row.total_amount_cents / 100,
        totalAmountCents: row.total_amount_cents,
        totalTaxCents: row.total_tax_cents,
        approvalId: row.approval_id,
        idempotencyKey: row.idempotency_key,
        version: row.version,
        confirmedAt: row.confirmed_at,
        submittedAt: row.submitted_at,
        completedAt: row.completed_at,
        resultSummary: row.result_summary,
        failureReason: row.failure_reason,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        ...metadata,
        items: items.filter((item) => item.invoice_id === row.id).map((item) => ({
          id: item.id,
          itemName: item.item_name,
          item: item.item_name,
          specification: item.specification,
          unit: item.unit,
          quantityMilli: item.quantity_milli,
          unitPriceCents: item.unit_price_cents,
          amountCents: item.amount_cents,
          taxRateBasisPoints: item.tax_rate_basis_points,
          taxAmountCents: item.tax_amount_cents
        }))
      };
    });
  }

  loadKnowledge() {
    return this.database.prepare(`
      SELECT k.*, p.status, p.version, p.keywords, p.confidence_basis_points,
             p.metadata, p.published_by, p.published_at, p.category, p.scope
      FROM knowledge_entries k
      LEFT JOIN knowledge_entry_profiles p ON p.knowledge_entry_id = k.id
      ORDER BY k.created_at DESC
    `).all().map((row) => ({
      id: row.id,
      tenantId: row.organization_id,
      organizationId: row.organization_id,
      enterpriseId: row.enterprise_id,
      documentId: row.document_id,
      title: row.title,
      answer: row.answer,
      source: row.source,
      createdBy: row.created_by,
      status: row.status || 'published',
      version: row.version || 1,
      keywords: parseArray(row.keywords),
      confidence: Number(row.confidence_basis_points || 0) / 10000,
      publishedBy: row.published_by,
      publishedAt: row.published_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      ...parseObject(row.metadata),
      category: row.category || '',
      scope: row.scope || 'tenant'
    }));
  }

  loadPayloadRows(table) {
    if (table === 'tool_calls') {
      return this.database.prepare('SELECT payload FROM tool_calls ORDER BY created_at DESC')
        .all().map((row) => parseObject(row.payload));
    }
    if (table === 'quality_reports') {
      return this.database.prepare('SELECT payload FROM quality_reports ORDER BY created_at DESC')
        .all().map((row) => parseObject(row.payload));
    }
    if (table === 'policy_update_tasks') {
      return this.database.prepare('SELECT payload FROM policy_update_tasks ORDER BY created_at DESC')
        .all().map((row) => parseObject(row.payload));
    }
    return this.database.prepare('SELECT payload FROM pending_knowledge ORDER BY created_at DESC')
      .all().map((row) => parseObject(row.payload));
  }

  loadFormalServiceState() {
    const state = Object.fromEntries(formalServiceCollections.map((collection) => [collection, []]));
    const allowed = new Set(formalServiceCollections);
    const rows = this.database.prepare(`
      SELECT collection_key, payload_json
      FROM formal_service_records
      ORDER BY updated_at DESC, record_id ASC
    `).all();
    for (const row of rows) {
      if (!allowed.has(row.collection_key)) continue;
      state[row.collection_key].push(parseObject(row.payload_json));
    }
    return state;
  }

  saveOrganizations(store) {
    const statement = this.database.prepare(`
      INSERT INTO organizations (id, name, status, created_at, updated_at, deleted_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        status = excluded.status,
        updated_at = excluded.updated_at,
        deleted_at = excluded.deleted_at
    `);
    for (const item of store.organizations || []) {
      statement.run(
        item.id,
        item.name,
        item.status || 'active',
        item.createdAt || now(),
        item.updatedAt || now(),
        item.deletedAt || null
      );
    }
  }

  saveEnterprises(store) {
    const statement = this.database.prepare(`
      INSERT INTO enterprises (
        id, organization_id, name, taxpayer_identifier, credit_code,
        enterprise_type, industry, has_agent, onboarding_status, tax_config,
        profile_generated_at, status, created_at, updated_at, deleted_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        organization_id = excluded.organization_id,
        name = excluded.name,
        taxpayer_identifier = excluded.taxpayer_identifier,
        credit_code = excluded.credit_code,
        enterprise_type = excluded.enterprise_type,
        industry = excluded.industry,
        has_agent = excluded.has_agent,
        onboarding_status = excluded.onboarding_status,
        tax_config = excluded.tax_config,
        profile_generated_at = excluded.profile_generated_at,
        status = excluded.status,
        updated_at = excluded.updated_at,
        deleted_at = excluded.deleted_at
    `);
    const profile = this.database.prepare(`
      INSERT INTO enterprise_profiles (enterprise_id, organization_id, metadata)
      VALUES (?, ?, ?)
      ON CONFLICT(enterprise_id) DO UPDATE SET metadata = excluded.metadata
    `);
    for (const item of store.enterprises || []) {
      statement.run(
        item.id,
        item.organizationId,
        item.name,
        item.taxpayerIdentifier || `FICTIONAL-${item.id}`,
        item.creditCode || item.taxpayerIdentifier || '',
        item.enterpriseType || '',
        item.industry || '',
        item.hasAgent ? 1 : 0,
        item.onboardingStatus || 'INIT',
        stringify(item.taxConfig || {}),
        item.profileGeneratedAt || null,
        item.status || 'active',
        item.createdAt || now(),
        item.updatedAt || now(),
        item.deletedAt || null
      );
      profile.run(item.id, item.organizationId, stringify(omit(item, [
        'id', 'organizationId', 'name', 'taxpayerIdentifier', 'creditCode',
        'enterpriseType', 'industry', 'hasAgent', 'onboardingStatus', 'taxConfig',
        'profileGeneratedAt', 'status',
        'createdAt', 'updatedAt', 'deletedAt'
      ])));
    }
  }

  saveP5Onboarding(store) {
    const task = this.database.prepare(`
      INSERT INTO tax_tasks (
        id, organization_id, enterprise_id, type, title, summary, status,
        status_label, source, source_message, created_by, reviewed_by,
        reviewed_at, idempotency_key, version, created_at, updated_at,
        state_model_version, task_state_json, state_projection_status,
        configuration_snapshot_json, t80_workflow_id, t80_agent_id,
        t80_business_period, t80_idempotency_fingerprint,
        t80_workflow_state_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        title = excluded.title,
        summary = excluded.summary,
        status = excluded.status,
        status_label = excluded.status_label,
        reviewed_by = excluded.reviewed_by,
        reviewed_at = excluded.reviewed_at,
        version = excluded.version,
        state_model_version = excluded.state_model_version,
        task_state_json = excluded.task_state_json,
        state_projection_status = excluded.state_projection_status,
        t80_workflow_state_json = excluded.t80_workflow_state_json,
        updated_at = excluded.updated_at
    `);
    for (const item of store.taxTasks || []) {
      task.run(
        item.id,
        item.organizationId,
        item.enterpriseId,
        item.type,
        sanitizeText(item.title),
        sanitizeText(item.summary || ''),
        item.status,
        sanitizeText(item.statusLabel || ''),
        item.source,
        sanitizeText(item.sourceMessage || ''),
        item.createdBy,
        item.reviewedBy || null,
        item.reviewedAt || null,
        item.idempotencyKey,
        item.version || 1,
        item.createdAt || now(),
        item.updatedAt || now(),
        item.stateModelVersion || 'legacy',
        stringify(item.stateModelVersion === 'v2' ? (item.stateV2 || {}) : {}),
        item.stateProjectionStatus || (item.stateModelVersion === 'v2' ? 'v2_active' : 'legacy_unverified'),
        stringify(item.configurationSnapshot || {}),
        item.t80Execution?.workflowId || null,
        item.t80Execution?.agentId || null,
        item.t80Execution?.businessPeriod || null,
        item.t80Execution?.idempotencyFingerprint || null,
        stringify(item.t80Execution?.state || {})
      );
    }

    const taskEvent = this.database.prepare(`
      INSERT OR IGNORE INTO tax_task_events (
        id, tax_task_id, organization_id, enterprise_id, actor_user_id,
        action, before_value, after_value, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const item of store.taxTaskEvents || []) {
      const normalizedEvent = normalizeTaxTaskEvent(item);
      taskEvent.run(
        normalizedEvent.id,
        normalizedEvent.taxTaskId,
        normalizedEvent.organizationId,
        normalizedEvent.enterpriseId,
        normalizedEvent.actorUserId,
        normalizedEvent.action,
        normalizedEvent.before === null || normalizedEvent.before === undefined
          ? null
          : stringify(normalizedEvent.before),
        stringify(normalizedEvent.after || {}),
        normalizedEvent.createdAt || now()
      );
    }

    const onboardingEvent = this.database.prepare(`
      INSERT OR IGNORE INTO enterprise_onboarding_events (
        id, organization_id, enterprise_id, actor_user_id,
        from_state, to_state, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    for (const item of store.onboardingEvents || []) {
      onboardingEvent.run(
        item.id,
        item.organizationId,
        item.enterpriseId,
        item.actorUserId,
        item.fromState,
        item.toState,
        item.createdAt || now()
      );
    }

    const domainEvent = this.database.prepare(`
      INSERT OR IGNORE INTO domain_events (
        id, type, organization_id, enterprise_id, actor_user_id, payload, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    for (const item of store.domainEvents || []) {
      domainEvent.run(
        item.id,
        item.type,
        item.organizationId,
        item.enterpriseId,
        item.actorUserId,
        stringify(item.payload || {}),
        item.createdAt || now()
      );
    }
  }

  saveP6BusinessObjects(store) {
    const businessObject = this.database.prepare(`
      INSERT INTO business_objects (
        id, organization_id, enterprise_id, type, status, source_task_id,
        payload_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        type = excluded.type,
        status = excluded.status,
        payload_json = excluded.payload_json,
        updated_at = excluded.updated_at
    `);
    for (const item of store.businessObjects || []) {
      businessObject.run(
        item.id,
        item.organizationId,
        item.enterpriseId,
        item.type,
        item.status,
        item.sourceTaskId,
        stringify(item.payload || {}),
        item.createdAt || now(),
        item.updatedAt || now()
      );
    }

    const businessObjectEvent = this.database.prepare(`
      INSERT OR IGNORE INTO business_object_events (
        id, business_object_id, organization_id, enterprise_id, actor_user_id,
        action, from_status, to_status, note, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const item of store.businessObjectEvents || []) {
      businessObjectEvent.run(
        item.id,
        item.businessObjectId,
        item.organizationId,
        item.enterpriseId,
        item.actorUserId,
        item.action,
        item.fromStatus || null,
        item.toStatus,
        sanitizeText(item.note || ''),
        item.createdAt || now()
      );
    }
  }

  saveBusinessCases(store) {
    const businessCase = this.database.prepare(`
      INSERT INTO business_cases (
        id, organization_id, enterprise_id, source, business_type, status,
        material_status, draft_status, review_status, execution_mode,
        execution_status, customer_confirmation_status, current_owner_user_id,
        source_task_id, business_object_id, idempotency_key, payload_json,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        source = excluded.source,
        business_type = excluded.business_type,
        status = excluded.status,
        material_status = excluded.material_status,
        draft_status = excluded.draft_status,
        review_status = excluded.review_status,
        execution_mode = excluded.execution_mode,
        execution_status = excluded.execution_status,
        customer_confirmation_status = excluded.customer_confirmation_status,
        current_owner_user_id = excluded.current_owner_user_id,
        business_object_id = excluded.business_object_id,
        payload_json = excluded.payload_json,
        updated_at = excluded.updated_at
    `);
    for (const item of store.businessCases || []) {
      businessCase.run(
        item.id,
        item.organizationId,
        item.enterpriseId,
        sanitizeText(item.source || 'enterprise_client'),
        item.businessType || 'risk',
        item.status || 'created',
        item.materialStatus || 'not_required',
        item.draftStatus || 'not_started',
        item.reviewStatus || 'not_started',
        ['manual_external', 'provider_sandbox', 'provider_production'].includes(item.executionMode)
          ? item.executionMode
          : 'manual_external',
        item.executionStatus || 'not_started',
        item.customerConfirmationStatus || 'not_started',
        item.currentOwnerUserId || null,
        item.sourceTaskId,
        item.businessObjectId || null,
        item.idempotencyKey || `business-case:${item.sourceTaskId}`,
        stringify(item.payload || {}),
        item.createdAt || now(),
        item.updatedAt || now()
      );
    }

    const businessCaseEvent = this.database.prepare(`
      INSERT OR IGNORE INTO business_case_events (
        id, business_case_id, organization_id, enterprise_id, actor_user_id,
        action, from_status, to_status, note, detail_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const item of store.businessCaseEvents || []) {
      businessCaseEvent.run(
        item.id,
        item.businessCaseId,
        item.organizationId,
        item.enterpriseId,
        item.actorUserId,
        item.action,
        item.fromStatus || null,
        item.toStatus,
        sanitizeText(item.note || ''),
        stringify(item.detail || {}),
        item.createdAt || now()
      );
    }
  }

  saveP7InsightsAndAlerts(store) {
    const insight = this.database.prepare(`
      INSERT INTO business_insights (
        id, organization_id, enterprise_id, insight_key, type, title, explanation,
        severity, suggested_actions, related_business_objects, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        type = excluded.type,
        title = excluded.title,
        explanation = excluded.explanation,
        severity = excluded.severity,
        suggested_actions = excluded.suggested_actions,
        related_business_objects = excluded.related_business_objects,
        created_at = excluded.created_at
    `);
    for (const item of store.businessInsights || []) {
      insight.run(
        item.id,
        item.organizationId,
        item.enterpriseId,
        item.insightKey,
        item.type,
        sanitizeText(item.title),
        sanitizeText(item.explanation),
        item.severity,
        stringify(item.suggestedActions || []),
        stringify(item.relatedBusinessObjects || []),
        item.createdAt || now()
      );
    }

    const alert = this.database.prepare(`
      INSERT INTO alerts (
        id, organization_id, enterprise_id, rule_code, level, title, message,
        source_type, related_id, status, handled_by, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        level = excluded.level,
        title = excluded.title,
        message = excluded.message,
        status = excluded.status,
        handled_by = excluded.handled_by,
        updated_at = excluded.updated_at
    `);
    for (const item of store.businessAlerts || []) {
      alert.run(
        item.id,
        item.organizationId,
        item.enterpriseId,
        item.ruleCode,
        item.level,
        sanitizeText(item.title),
        sanitizeText(item.message),
        item.sourceType,
        item.relatedId,
        item.status || 'open',
        item.handledBy || null,
        item.createdAt || now(),
        item.updatedAt || item.createdAt || now()
      );
    }
  }

  saveBookkeeping(store) {
    const document = this.database.prepare(`
      INSERT INTO bookkeeping_documents (
        id, organization_id, enterprise_id, conversation_id, attachment_id,
        file_name, mime_type, document_type, status, ocr_result_id,
        voucher_draft_id, created_by, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        status = excluded.status,
        ocr_result_id = excluded.ocr_result_id,
        voucher_draft_id = excluded.voucher_draft_id,
        updated_at = excluded.updated_at
    `);
    for (const item of store.bookkeepingDocuments || []) {
      document.run(
        item.id,
        item.organizationId,
        item.enterpriseId,
        item.sessionId || null,
        item.attachmentId,
        sanitizeText(item.fileName),
        item.mimeType || '',
        item.documentType || 'other',
        item.status,
        item.ocrResultId || null,
        item.voucherDraftId || null,
        item.createdBy,
        item.createdAt || now(),
        item.updatedAt || now()
      );
    }

    const ocrResult = this.database.prepare(`
      INSERT OR IGNORE INTO bookkeeping_ocr_results (
        id, document_id, organization_id, enterprise_id, provider, status,
        confidence_basis_points, extracted_fields, line_items, error_code, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const item of store.bookkeepingOcrResults || []) {
      ocrResult.run(
        item.id,
        item.documentId,
        item.organizationId,
        item.enterpriseId,
        item.provider,
        item.status,
        Number(item.confidenceBasisPoints || 0),
        stringify(item.extractedFields || {}),
        stringify(item.lineItems || []),
        item.errorCode || null,
        item.createdAt || now()
      );
    }

    const voucher = this.database.prepare(`
      INSERT INTO voucher_drafts (
        id, organization_id, enterprise_id, document_id, ocr_result_id,
        status, title, summary, debit_account, credit_account,
        amount_cents, tax_amount_cents, currency, occurred_at,
        reviewed_by, reviewed_at, review_comment, version,
        created_by, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        status = excluded.status,
        title = excluded.title,
        summary = excluded.summary,
        debit_account = excluded.debit_account,
        credit_account = excluded.credit_account,
        amount_cents = excluded.amount_cents,
        tax_amount_cents = excluded.tax_amount_cents,
        occurred_at = excluded.occurred_at,
        reviewed_by = excluded.reviewed_by,
        reviewed_at = excluded.reviewed_at,
        review_comment = excluded.review_comment,
        version = excluded.version,
        updated_at = excluded.updated_at
    `);
    for (const item of store.voucherDrafts || []) {
      voucher.run(
        item.id,
        item.organizationId,
        item.enterpriseId,
        item.documentId,
        item.ocrResultId,
        item.status,
        sanitizeText(item.title),
        sanitizeText(item.summary),
        sanitizeText(item.debitAccount),
        sanitizeText(item.creditAccount),
        Number(item.amountCents || 0),
        Number(item.taxAmountCents || 0),
        item.currency || 'CNY',
        item.occurredAt || null,
        item.reviewedBy || null,
        item.reviewedAt || null,
        sanitizeText(item.reviewComment || ''),
        item.version || 1,
        item.createdBy,
        item.createdAt || now(),
        item.updatedAt || now()
      );
    }

    const event = this.database.prepare(`
      INSERT OR IGNORE INTO voucher_draft_events (
        id, voucher_draft_id, organization_id, enterprise_id, actor_user_id,
        action, before_value, after_value, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const item of store.voucherDraftEvents || []) {
      event.run(
        item.id,
        item.voucherDraftId,
        item.organizationId,
        item.enterpriseId,
        item.actorUserId,
        item.action,
        item.before === null || item.before === undefined ? null : stringify(item.before),
        stringify(item.after || {}),
        item.createdAt || now()
      );
    }

    const closing = this.database.prepare(`
      INSERT INTO bookkeeping_period_closings (
        id, organization_id, enterprise_id, period, status, checks_json,
        closed_by, closed_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(organization_id, enterprise_id, period) DO UPDATE SET
        status = excluded.status,
        checks_json = excluded.checks_json,
        closed_by = excluded.closed_by,
        closed_at = excluded.closed_at,
        updated_at = excluded.updated_at
    `);
    for (const item of store.bookkeepingPeriodClosings || []) {
      closing.run(
        item.id,
        item.organizationId,
        item.enterpriseId,
        item.period,
        item.status || 'closed',
        stringify(item.checks || []),
        item.closedBy,
        item.closedAt || now(),
        item.createdAt || now(),
        item.updatedAt || now()
      );
    }
  }

  saveUsers(store) {
    const userStatement = this.database.prepare(`
      INSERT INTO users (
        id, organization_id, username, password_hash, display_name,
        status, created_at, updated_at, deleted_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        organization_id = excluded.organization_id,
        username = excluded.username,
        password_hash = excluded.password_hash,
        display_name = excluded.display_name,
        status = excluded.status,
        updated_at = excluded.updated_at,
        deleted_at = excluded.deleted_at
    `);
    const profileStatement = this.database.prepare(`
      INSERT INTO user_profiles (
        user_id, organization_id, legacy_role, role_label, company,
        enterprise_id, password_changed_at, metadata
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET
        organization_id = excluded.organization_id,
        legacy_role = excluded.legacy_role,
        role_label = excluded.role_label,
        company = excluded.company,
        enterprise_id = excluded.enterprise_id,
        password_changed_at = excluded.password_changed_at,
        metadata = excluded.metadata
    `);
    const deleteRoles = this.database.prepare('DELETE FROM rbac_user_roles');
    deleteRoles.run();
    const assignRole = this.database.prepare(`
      INSERT INTO rbac_user_roles (
        organization_id, user_id, role_id, created_at, created_by
      ) VALUES (?, ?, ?, ?, ?)
    `);
    for (const user of store.users || []) {
      const organizationId = user.organizationId || user.tenantId;
      userStatement.run(
        user.id,
        organizationId,
        user.username,
        user.passwordHash,
        user.name || user.displayName || user.username,
        user.status || 'active',
        user.createdAt || now(),
        user.updatedAt || now(),
        user.deletedAt || null
      );
      profileStatement.run(
        user.id,
        organizationId,
        user.role || legacyRoleFor(user.roles || []),
        user.roleLabel || user.role || '',
        user.company || '',
        user.enterpriseId || null,
        user.passwordChangedAt || null,
        stringify(omit(user, [
          'id', 'organizationId', 'tenantId', 'username', 'passwordHash',
          'name', 'displayName', 'status', 'role', 'roleLabel', 'company',
          'enterpriseId', 'roles', 'permissions', 'passwordChangedAt',
          'createdAt', 'updatedAt', 'deletedAt'
        ]))
      );
    }
    for (const user of store.users || []) {
      const organizationId = user.organizationId || user.tenantId;
      for (const role of normalizeRoles(user)) {
        assignRole.run(
          organizationId,
          user.id,
          `rbac_role_${role}`,
          user.createdAt || now(),
          adminForOrganization(store, organizationId) || user.id
        );
      }
    }
  }

  saveAccess(store) {
    this.database.prepare('DELETE FROM user_enterprise_access').run();
    const statement = this.database.prepare(`
      INSERT INTO user_enterprise_access (
        id, organization_id, user_id, enterprise_id, access_level, created_at, created_by
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    for (const grant of store.userEnterpriseAccess || []) {
      statement.run(
        grant.id || newId('access'),
        grant.organizationId,
        grant.userId,
        grant.enterpriseId,
        grant.accessLevel || 'read',
        grant.createdAt || now(),
        grant.createdBy
      );
    }
  }

  saveAuthSessions(store) {
    this.database.prepare('DELETE FROM sessions').run();
    const statement = this.database.prepare(`
      INSERT INTO sessions (
        id, organization_id, user_id, token_hash, status, expires_at, created_at, revoked_at,
        authentication_level, mfa_attempt_count
      ) VALUES (?, ?, ?, ?, 'active', ?, ?, NULL, ?, ?)
    `);
    for (const session of store.authSessions || []) {
      const user = (store.users || []).find((item) => item.id === session.actorId);
      if (!user || !session.tokenHash) continue;
      statement.run(
        session.id,
        user.organizationId || user.tenantId,
        session.actorId,
        session.tokenHash,
        session.expiresAt,
        session.createdAt || now(),
        session.authenticationLevel || 'full',
        Number(session.mfaAttemptCount || 0)
      );
    }
  }

  saveAuthLoginAttempts(store) {
    this.database.prepare('DELETE FROM auth_login_attempts').run();
    const statement = this.database.prepare(`
      INSERT INTO auth_login_attempts (
        key_hash, failure_count, started_at, locked_until, updated_at
      ) VALUES (?, ?, ?, ?, ?)
    `);
    for (const attempt of store.authLoginAttempts || []) {
      statement.run(
        attempt.keyHash,
        Number(attempt.failureCount || 0),
        attempt.startedAt,
        attempt.lockedUntil || null,
        attempt.updatedAt || attempt.startedAt
      );
    }
  }

  saveConversations(store) {
    const conversation = this.database.prepare(`
      INSERT INTO conversations (
        id, organization_id, enterprise_id, created_by, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        organization_id = excluded.organization_id,
        enterprise_id = excluded.enterprise_id,
        status = excluded.status,
        updated_at = excluded.updated_at
    `);
    const profile = this.database.prepare(`
      INSERT INTO conversation_profiles (
        conversation_id, organization_id, enterprise_id, customer_user_id,
        customer_snapshot, current_intent, workflow_state, metadata
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(conversation_id) DO UPDATE SET
        customer_snapshot = excluded.customer_snapshot,
        current_intent = excluded.current_intent,
        workflow_state = excluded.workflow_state,
        metadata = excluded.metadata
    `);
    const message = this.database.prepare(`
      INSERT OR IGNORE INTO messages (
        id, organization_id, enterprise_id, conversation_id,
        created_by, role, content, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const messageMetadata = this.database.prepare(`
      INSERT INTO message_metadata (message_id, organization_id, enterprise_id, metadata)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(message_id) DO UPDATE SET metadata = excluded.metadata
    `);
    for (const item of store.sessions || []) {
      const organizationId = item.organizationId || item.tenantId;
      const customerUserId = item.customerUserId;
      conversation.run(
        item.id,
        organizationId,
        item.enterpriseId,
        customerUserId,
        item.status || 'active',
        item.createdAt || now(),
        item.updatedAt || now()
      );
      profile.run(
        item.id,
        organizationId,
        item.enterpriseId,
        customerUserId,
        stringify(item.customer || {}),
        item.currentIntent || 'idle',
        item.workflowState || '',
        stringify(omit(item, [
          'id', 'tenantId', 'organizationId', 'enterpriseId', 'customerUserId',
          'customer', 'currentIntent', 'workflowState', 'messages',
          'status', 'createdAt', 'updatedAt'
        ]))
      );
      for (const entry of item.messages || []) {
        message.run(
          entry.id,
          organizationId,
          item.enterpriseId,
          item.id,
          customerUserId,
          ['user', 'assistant', 'system'].includes(entry.role) ? entry.role : 'assistant',
          entry.content || '',
          entry.createdAt || now()
        );
        messageMetadata.run(
          entry.id,
          organizationId,
          item.enterpriseId,
          stringify(omit(entry, ['id', 'role', 'content', 'createdAt']))
        );
      }
    }
  }

  saveChatAttachments(store) {
    const statement = this.database.prepare(`
      INSERT INTO chat_attachments (
        id, organization_id, enterprise_id, conversation_id, uploaded_by,
        file_name, mime_type, size_bytes, content_sha256, storage_key,
        processing_status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        processing_status = excluded.processing_status,
        updated_at = excluded.updated_at
    `);
    for (const item of store.chatAttachments || []) {
      statement.run(
        item.id,
        item.organizationId,
        item.enterpriseId,
        item.conversationId,
        item.uploadedBy,
        item.name,
        item.mimeType,
        item.size,
        item.contentSha256,
        item.storageKey,
        item.processingStatus || 'stored',
        item.createdAt || now(),
        item.updatedAt || item.createdAt || now()
      );
    }
  }

  saveTickets(store) {
    const ticket = this.database.prepare(`
      INSERT INTO tickets (
        id, organization_id, enterprise_id, conversation_id, created_by,
        type, status, reason, created_at, updated_at, deleted_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        conversation_id = excluded.conversation_id,
        type = excluded.type,
        status = excluded.status,
        reason = excluded.reason,
        updated_at = excluded.updated_at,
        deleted_at = excluded.deleted_at
    `);
    const profile = this.database.prepare(`
      INSERT INTO ticket_profiles (
        ticket_id, organization_id, enterprise_id, customer_user_id,
        assigned_to, status_label, version, metadata
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(ticket_id) DO UPDATE SET
        assigned_to = excluded.assigned_to,
        status_label = excluded.status_label,
        version = excluded.version,
        metadata = excluded.metadata
    `);
    const event = this.database.prepare(`
      INSERT OR IGNORE INTO ticket_events (
        id, organization_id, enterprise_id, ticket_id,
        actor_user_id, event_type, details, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const item of store.tickets || []) {
      const organizationId = item.organizationId || item.tenantId;
      ticket.run(
        item.id,
        organizationId,
        item.enterpriseId,
        item.sessionId || null,
        item.createdBy || item.customerUserId,
        item.type || 'human_handoff',
        normalizeTicketStatus(item.status),
        item.reason || '',
        item.createdAt || now(),
        item.updatedAt || now(),
        item.deletedAt || null
      );
      profile.run(
        item.id,
        organizationId,
        item.enterpriseId,
        item.customerUserId || null,
        item.assignedTo || null,
        item.statusLabel || '',
        item.version || 1,
        stringify(omit(item, [
          'id', 'tenantId', 'organizationId', 'enterpriseId', 'sessionId',
          'createdBy', 'customerUserId', 'assignedTo', 'type', 'status',
          'statusLabel', 'reason', 'version', 'createdAt', 'updatedAt', 'deletedAt'
        ]))
      );
    }
    for (const item of store.ticketEvents || []) {
      event.run(
        item.id || newId('ticket_event'),
        item.organizationId,
        item.enterpriseId,
        item.ticketId,
        item.actorUserId,
        item.eventType,
        stringify(item.details || {}),
        item.createdAt || now()
      );
    }
  }

  saveInvoices(store) {
    const invoice = this.database.prepare(`
      INSERT INTO invoice_workflows (
        id, organization_id, enterprise_id, conversation_id, customer_user_id,
        created_by, business_status, title, taxpayer_identifier,
        buyer_name, buyer_taxpayer_identifier, seller_name, seller_taxpayer_identifier,
        email, total_amount_cents, total_tax_cents, approval_id, idempotency_key,
        version, confirmed_at, submitted_at, completed_at, result_summary,
        failure_reason, metadata, created_at, updated_at, deleted_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        business_status = excluded.business_status,
        title = excluded.title,
        taxpayer_identifier = excluded.taxpayer_identifier,
        buyer_name = excluded.buyer_name,
        buyer_taxpayer_identifier = excluded.buyer_taxpayer_identifier,
        seller_name = excluded.seller_name,
        seller_taxpayer_identifier = excluded.seller_taxpayer_identifier,
        email = excluded.email,
        total_amount_cents = excluded.total_amount_cents,
        total_tax_cents = excluded.total_tax_cents,
        approval_id = excluded.approval_id,
        version = excluded.version,
        confirmed_at = excluded.confirmed_at,
        submitted_at = excluded.submitted_at,
        completed_at = excluded.completed_at,
        result_summary = excluded.result_summary,
        failure_reason = excluded.failure_reason,
        metadata = excluded.metadata,
        updated_at = excluded.updated_at,
        deleted_at = excluded.deleted_at
    `);
    const itemStatement = this.database.prepare(`
      INSERT INTO invoice_workflow_items (
        id, invoice_id, organization_id, enterprise_id, item_name,
        specification, unit, quantity_milli, unit_price_cents,
        amount_cents, tax_rate_basis_points, tax_amount_cents, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        item_name = excluded.item_name,
        specification = excluded.specification,
        unit = excluded.unit,
        quantity_milli = excluded.quantity_milli,
        unit_price_cents = excluded.unit_price_cents,
        amount_cents = excluded.amount_cents,
        tax_rate_basis_points = excluded.tax_rate_basis_points,
        tax_amount_cents = excluded.tax_amount_cents
    `);
    for (const entry of store.invoices || []) {
      const organizationId = entry.organizationId || entry.tenantId;
      const amountCents = Number.isInteger(entry.totalAmountCents)
        ? entry.totalAmountCents
        : Math.max(0, Math.round(Number(entry.amount || 0) * 100));
      invoice.run(
        entry.id,
        organizationId,
        entry.enterpriseId,
        entry.sessionId || null,
        entry.customerUserId,
        entry.createdBy || entry.customerUserId,
        normalizeInvoiceState(entry.status),
        entry.title || '',
        entry.taxId || '',
        entry.buyerName || entry.title || '',
        entry.buyerTaxId || entry.taxId || '',
        entry.sellerName || '',
        entry.sellerTaxId || '',
        entry.email || '',
        amountCents,
        Number(entry.totalTaxCents || 0),
        entry.approvalId || null,
        entry.idempotencyKey || `invoice:${entry.id}`,
        entry.version || 1,
        entry.confirmedAt || null,
        entry.submittedAt || null,
        entry.completedAt || null,
        entry.resultSummary || null,
        entry.failureReason || null,
        stringify(omit(entry, [
          'id', 'tenantId', 'organizationId', 'enterpriseId', 'sessionId',
          'customerUserId', 'createdBy', 'status', 'title', 'taxId',
          'buyerName', 'buyerTaxId', 'sellerName', 'sellerTaxId', 'email',
          'amount', 'totalAmountCents', 'totalTaxCents', 'approvalId',
          'idempotencyKey', 'version', 'confirmedAt', 'submittedAt',
          'completedAt', 'resultSummary', 'failureReason', 'items',
          'createdAt', 'updatedAt', 'deletedAt'
        ])),
        entry.createdAt || now(),
        entry.updatedAt || now(),
        entry.deletedAt || null
      );
      const items = entry.items?.length ? entry.items : [{
        id: `${entry.id}_item`,
        itemName: entry.item || '待补充项目',
        quantityMilli: 1000,
        unitPriceCents: amountCents,
        amountCents,
        taxRateBasisPoints: Number(entry.taxRateBasisPoints || 0),
        taxAmountCents: Number(entry.totalTaxCents || 0)
      }];
      for (const line of items) {
        itemStatement.run(
          line.id || newId('invoice_item'),
          entry.id,
          organizationId,
          entry.enterpriseId,
          line.itemName || line.item || '待补充项目',
          line.specification || '',
          line.unit || '',
          Number(line.quantityMilli || 1000),
          Number(line.unitPriceCents ?? line.amountCents ?? amountCents),
          Number(line.amountCents ?? amountCents),
          Number(line.taxRateBasisPoints || 0),
          Number(line.taxAmountCents || 0),
          line.createdAt || entry.createdAt || now()
        );
      }
    }
  }

  saveApprovals(store) {
    const approval = this.database.prepare(`
      INSERT INTO approval_instances (
        id, organization_id, enterprise_id, business_type, business_id,
        current_state, submitted_by, reviewed_by, submitted_at, reviewed_at,
        review_comment, execution_result, failure_reason, idempotency_key,
        version, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        current_state = excluded.current_state,
        reviewed_by = excluded.reviewed_by,
        submitted_at = excluded.submitted_at,
        reviewed_at = excluded.reviewed_at,
        review_comment = excluded.review_comment,
        execution_result = excluded.execution_result,
        failure_reason = excluded.failure_reason,
        version = excluded.version,
        updated_at = excluded.updated_at
    `);
    const event = this.database.prepare(`
      INSERT OR IGNORE INTO approval_events (
        id, approval_id, organization_id, enterprise_id, from_state, to_state,
        actor_user_id, actor_role, comment, details, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const attempt = this.database.prepare(`
      INSERT OR IGNORE INTO approval_execution_attempts (
        id, approval_id, organization_id, enterprise_id, attempt_number, status,
        started_at, finished_at, input_summary, output_summary, error_code,
        error_message, external_api_called, executor_version, idempotency_key,
        actor_user_id, version
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)
    `);
    for (const item of store.approvals || []) {
      approval.run(
        item.id,
        item.organizationId,
        item.enterpriseId,
        item.businessType,
        item.businessId,
        item.currentState,
        item.submittedBy,
        item.reviewedBy || null,
        item.submittedAt || null,
        item.reviewedAt || null,
        item.reviewComment || '',
        item.executionResult ? stringify(item.executionResult) : null,
        item.failureReason || null,
        item.idempotencyKey,
        item.version || 1,
        item.createdAt || now(),
        item.updatedAt || now()
      );
    }
    for (const item of store.approvalEvents || []) {
      event.run(
        item.id,
        item.approvalId,
        item.organizationId,
        item.enterpriseId,
        item.fromState || null,
        item.toState,
        item.actorUserId,
        item.actorRole,
        item.comment || '',
        stringify(item.details || {}),
        item.createdAt || now()
      );
    }
    for (const item of store.approvalExecutionAttempts || []) {
      attempt.run(
        item.id,
        item.approvalId,
        item.organizationId,
        item.enterpriseId,
        item.attemptNumber,
        item.status,
        item.startedAt,
        item.finishedAt || null,
        stringify(item.inputSummary || {}),
        item.outputSummary ? stringify(item.outputSummary) : null,
        item.errorCode || null,
        sanitizeText(item.errorMessage || ''),
        item.executorVersion || 'local-simulator-v1',
        item.idempotencyKey,
        item.actorUserId,
        item.version || 1
      );
    }
    this.database.prepare('DELETE FROM idempotency_records').run();
    const idem = this.database.prepare(`
      INSERT INTO idempotency_records (
        id, organization_id, enterprise_id, idempotency_key,
        business_type, business_id, result, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const item of store.idempotencyRecords || []) {
      idem.run(
        item.id,
        item.organizationId,
        item.enterpriseId,
        item.idempotencyKey,
        item.businessType,
        item.businessId,
        stringify(item.result),
        item.createdAt || now()
      );
    }
  }

  saveKnowledge(store) {
    const entry = this.database.prepare(`
      INSERT INTO knowledge_entries (
        id, organization_id, enterprise_id, document_id, title,
        answer, source, created_by, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        enterprise_id = excluded.enterprise_id,
        title = excluded.title,
        answer = excluded.answer,
        source = excluded.source,
        updated_at = excluded.updated_at
    `);
    const profile = this.database.prepare(`
      INSERT INTO knowledge_entry_profiles (
        knowledge_entry_id, organization_id, enterprise_id, status, version,
        keywords, confidence_basis_points, metadata, published_by, published_at,
        category, scope
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(knowledge_entry_id) DO UPDATE SET
        enterprise_id = excluded.enterprise_id,
        status = excluded.status,
        version = excluded.version,
        keywords = excluded.keywords,
        confidence_basis_points = excluded.confidence_basis_points,
        metadata = excluded.metadata,
        published_by = excluded.published_by,
        published_at = excluded.published_at,
        category = excluded.category,
        scope = excluded.scope
    `);
    for (const item of store.knowledgeBase || []) {
      const organizationId = item.organizationId || item.tenantId
        || store.organizations?.[0]?.id;
      const createdBy = item.createdBy || adminForOrganization(store, organizationId)
        || store.users?.find((user) => (user.organizationId || user.tenantId) === organizationId)?.id;
      if (!organizationId || !createdBy) continue;
      entry.run(
        item.id,
        organizationId,
        item.enterpriseId || null,
        item.documentId || null,
        item.title || '',
        item.answer || '',
        item.source || '',
        createdBy,
        item.createdAt || now(),
        item.updatedAt || now()
      );
      profile.run(
        item.id,
        organizationId,
        item.enterpriseId || null,
        item.status || 'published',
        item.version || 1,
        stringify(item.keywords || []),
        Math.round(Number(item.confidence || 0) * 10000),
        stringify(omit(item, [
          'id', 'organizationId', 'tenantId', 'enterpriseId', 'documentId',
          'title', 'answer', 'source', 'createdBy', 'status', 'version',
          'keywords', 'confidence', 'publishedBy', 'publishedAt',
          'createdAt', 'updatedAt', 'category', 'scope'
        ])),
        item.publishedBy || createdBy,
        item.publishedAt || item.createdAt || now(),
        item.category || '',
        ['global', 'tenant', 'enterprise'].includes(item.scope) ? item.scope : 'tenant'
      );
    }
  }

  saveP2Workflows(store) {
    const declaration = this.database.prepare(`
      INSERT INTO declaration_workflows (
        id, organization_id, enterprise_id, created_by, declaration_type,
        period, business_status, approval_id, idempotency_key, input_summary,
        result_summary, failure_reason, version, created_at, updated_at, completed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        business_status = excluded.business_status,
        approval_id = excluded.approval_id,
        input_summary = excluded.input_summary,
        result_summary = excluded.result_summary,
        failure_reason = excluded.failure_reason,
        version = excluded.version,
        updated_at = excluded.updated_at,
        completed_at = excluded.completed_at
    `);
    for (const item of store.declarations || []) {
      declaration.run(
        item.id,
        item.organizationId,
        item.enterpriseId,
        item.createdBy,
        item.declarationType,
        item.period,
        item.status,
        item.approvalId || null,
        item.idempotencyKey,
        stringify(item.inputSummary || {}),
        item.resultSummary ? stringify(item.resultSummary) : null,
        item.failureReason || null,
        item.version || 1,
        item.createdAt || now(),
        item.updatedAt || now(),
        item.completedAt || null
      );
    }

    const businessAttempt = this.database.prepare(`
      INSERT INTO business_execution_attempts (
        id, organization_id, enterprise_id, approval_id, business_type,
        business_id, attempt_number, environment, mode, provider,
        provider_request_id, operation, status, started_at, finished_at,
        input_summary, output_summary, error_code, error_message,
        external_api_called, executor_version, idempotency_key,
        actor_user_id, version, reconciliation_required
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        mode = excluded.mode,
        provider = excluded.provider,
        provider_request_id = excluded.provider_request_id,
        status = excluded.status,
        finished_at = excluded.finished_at,
        output_summary = excluded.output_summary,
        error_code = excluded.error_code,
        error_message = excluded.error_message,
        external_api_called = excluded.external_api_called,
        version = excluded.version,
        reconciliation_required = excluded.reconciliation_required
    `);
    for (const item of store.businessExecutionAttempts || []) {
      businessAttempt.run(
        item.id,
        item.organizationId,
        item.enterpriseId,
        item.approvalId || null,
        item.businessType,
        item.businessId,
        item.attemptNumber,
        item.environment || 'sandbox',
        item.mode || 'local_mock',
        item.provider || 'unconfigured-sandbox',
        item.providerRequestId || null,
        item.operation,
        item.status,
        item.startedAt,
        item.finishedAt || null,
        stringify(item.inputSummary || {}),
        item.outputSummary ? stringify(item.outputSummary) : null,
        item.errorCode || null,
        sanitizeText(item.errorMessage || ''),
        item.externalApiCalled ? 1 : 0,
        item.executorVersion,
        item.idempotencyKey,
        item.actorUserId,
        item.version || 1,
        item.reconciliationRequired ? 1 : 0
      );
    }

    const executionEvent = this.database.prepare(`
      INSERT OR IGNORE INTO execution_attempt_events (
        id, execution_attempt_id, organization_id, enterprise_id, from_state,
        to_state, actor_user_id, external_api_called, details, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const item of store.executionAttemptEvents || []) {
      executionEvent.run(
        item.id,
        item.executionAttemptId,
        item.organizationId,
        item.enterpriseId,
        item.fromState || null,
        item.toState,
        item.actorUserId,
        item.externalApiCalled ? 1 : 0,
        stringify(item.details || {}),
        item.createdAt || now()
      );
    }

    const calculation = this.database.prepare(`
      INSERT OR IGNORE INTO calculation_attempts (
        id, organization_id, enterprise_id, actor_user_id, calculator_set,
        rule_version, status, input_summary, output_summary, error_code,
        error_message, external_api_called, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const item of store.calculationAttempts || []) {
      calculation.run(
        item.id,
        item.organizationId,
        item.enterpriseId,
        item.actorUserId,
        stringify(item.calculatorSet || []),
        item.ruleVersion,
        item.status,
        stringify(item.inputSummary || {}),
        item.outputSummary ? stringify(item.outputSummary) : null,
        item.errorCode || null,
        sanitizeText(item.errorMessage || ''),
        item.externalApiCalled ? 1 : 0,
        item.createdAt || now()
      );
    }

    const memoryEvent = this.database.prepare(`
      INSERT OR IGNORE INTO memory_events (
        id, organization_id, enterprise_id, user_id, actor_user_id, action,
        memory_key, before_value, after_value, session_id, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const item of store.memoryEvents || []) {
      memoryEvent.run(
        item.id,
        item.organizationId,
        item.enterpriseId,
        item.userId,
        item.actorUserId,
        item.action,
        item.memoryKey,
        item.beforeValue === undefined ? null : stringify(item.beforeValue),
        item.afterValue === undefined ? null : stringify(item.afterValue),
        item.sessionId || null,
        item.createdAt || now()
      );
    }

    const alert = this.database.prepare(`
      INSERT INTO operational_alerts (
        id, organization_id, enterprise_id, rule_code, severity, status, summary,
        occurrence_count, first_seen_at, last_seen_at, acknowledged_by,
        acknowledged_at, closed_by, closed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        status = excluded.status,
        summary = excluded.summary,
        occurrence_count = excluded.occurrence_count,
        last_seen_at = excluded.last_seen_at,
        acknowledged_by = excluded.acknowledged_by,
        acknowledged_at = excluded.acknowledged_at,
        closed_by = excluded.closed_by,
        closed_at = excluded.closed_at
    `);
    for (const item of store.alerts || []) {
      alert.run(
        item.id,
        item.organizationId,
        item.enterpriseId || null,
        item.ruleCode,
        item.severity,
        item.status,
        sanitizeText(item.summary),
        item.occurrenceCount || 1,
        item.firstSeenAt,
        item.lastSeenAt,
        item.acknowledgedBy || null,
        item.acknowledgedAt || null,
        item.closedBy || null,
        item.closedAt || null
      );
    }

    const alertEvent = this.database.prepare(`
      INSERT OR IGNORE INTO operational_alert_events (
        id, alert_id, organization_id, actor_user_id, action, details, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    for (const item of store.alertEvents || []) {
      alertEvent.run(
        item.id,
        item.alertId,
        item.organizationId,
        item.actorUserId,
        item.action,
        stringify(item.details || {}),
        item.createdAt || now()
      );
    }

    const vendorCallback = this.database.prepare(`
      INSERT OR IGNORE INTO vendor_callback_records (
        id, provider_event_id, execution_attempt_id, organization_id,
        enterprise_id, provider_request_id, status, result_summary, received_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const item of store.vendorCallbacks || []) {
      vendorCallback.run(
        item.id,
        item.providerEventId,
        item.executionAttemptId,
        item.organizationId,
        item.enterpriseId,
        item.providerRequestId,
        item.status,
        stringify(item.resultSummary || {}),
        item.receivedAt || now()
      );
    }

    this.database.prepare(`DELETE FROM vendor_callback_nonces WHERE expires_at <= ?`).run(now());
    const callbackNonce = this.database.prepare(`
      INSERT OR IGNORE INTO vendor_callback_nonces (
        organization_id, nonce, expires_at
      ) VALUES (?, ?, ?)
    `);
    for (const item of store.vendorCallbackNonces || []) {
      callbackNonce.run(item.organizationId, item.nonce, item.expiresAt);
    }

    const reconciliation = this.database.prepare(`
      INSERT OR IGNORE INTO execution_reconciliation_records (
        id, execution_attempt_id, organization_id, enterprise_id, outcome,
        provider_evidence_reference, comment, actor_user_id, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const item of store.reconciliationRecords || []) {
      reconciliation.run(
        item.id,
        item.executionAttemptId,
        item.organizationId,
        item.enterpriseId,
        item.outcome,
        sanitizeText(item.providerEvidenceReference || ''),
        sanitizeText(item.comment || ''),
        item.actorUserId,
        item.createdAt || now()
      );
    }
  }

  saveExecutionEvidenceRecords(store) {
    const executionEvidence = this.database.prepare(`
      INSERT INTO execution_evidence_records (
        id, organization_id, enterprise_id, task_id, business_type, business_id,
        execution_mode, external_system, external_task_id, business_result,
        legal_effect, receipt_summary, receipt_file_refs, operator_user_id,
        executed_at, reviewer_user_id, reviewed_at, review_status,
        failure_reason, idempotency_key, version, evidence_source,
        manual_attested, provider_verified, provider_request_id,
        provider_response_hash, provider_callback_id, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        external_system = excluded.external_system,
        external_task_id = excluded.external_task_id,
        evidence_source = excluded.evidence_source,
        manual_attested = excluded.manual_attested,
        provider_verified = excluded.provider_verified,
        provider_request_id = excluded.provider_request_id,
        provider_response_hash = excluded.provider_response_hash,
        provider_callback_id = excluded.provider_callback_id,
        business_result = excluded.business_result,
        legal_effect = excluded.legal_effect,
        receipt_summary = excluded.receipt_summary,
        receipt_file_refs = excluded.receipt_file_refs,
        executed_at = excluded.executed_at,
        reviewer_user_id = excluded.reviewer_user_id,
        reviewed_at = excluded.reviewed_at,
        review_status = excluded.review_status,
        failure_reason = excluded.failure_reason,
        version = excluded.version,
        updated_at = excluded.updated_at
    `);
    for (const item of store.executionEvidenceRecords || []) {
      assertExecutionEvidenceReceipt(item);
      executionEvidence.run(
        item.id,
        item.organizationId,
        item.enterpriseId,
        item.taskId,
        item.businessType,
        item.businessId,
        item.executionMode || 'manual_external',
        sanitizeText(item.externalSystem || ''),
        sanitizeText(item.externalTaskId || ''),
        item.businessResult || 'unknown',
        item.legalEffect ? 1 : 0,
        stringify(item.receiptSummary || {}),
        stringify(Array.isArray(item.receiptFileRefs) ? item.receiptFileRefs : []),
        item.operatorUserId,
        item.executedAt || null,
        item.reviewerUserId || null,
        item.reviewedAt || null,
        item.reviewStatus || 'draft',
        sanitizeText(item.failureReason || ''),
        item.idempotencyKey,
        item.version || 1,
        item.evidenceSource || 'manual_attestation',
        item.manualAttested === false ? 0 : 1,
        item.providerVerified ? 1 : 0,
        sanitizeText(item.providerRequestId || ''),
        sanitizeText(item.providerResponseHash || ''),
        sanitizeText(item.providerCallbackId || ''),
        item.createdAt || now(),
        item.updatedAt || now()
      );
    }
  }

  saveAuditLogs(store) {
    const statement = this.database.prepare(`
      INSERT OR IGNORE INTO audit_logs (
        id, organization_id, enterprise_id, actor_user_id, session_id, action,
        resource_type, resource_id, result, ip_address, user_agent, request_id,
        details, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const item of store.auditLogs || []) {
      const organizationId = item.organizationId || item.tenantId;
      const rawDetails = item.details || parseJson(item.detail, { detail: item.detail || '' });
      const details = item.action === 'attachment:uploaded'
        && item.resourceType === 'attachment'
        ? sanitizeAttachmentUploadAuditDetails(rawDetails)
        : sanitizeDetails(rawDetails);
      statement.run(
        item.id,
        organizationId,
        item.enterpriseId || null,
        item.actorUserId || item.actorId,
        item.sessionId || null,
        item.action,
        item.resourceType || 'legacy',
        item.resourceId || null,
        item.result || 'success',
        item.ipAddress || '',
        item.userAgent || '',
        item.requestId || '',
        stringify(details),
        item.createdAt || now()
      );
    }
  }

  saveTaskQueueJobs(store) {
    const statement = this.database.prepare(`
      INSERT INTO task_queue_jobs (
        id, organization_id, enterprise_id, task_id, job_type, idempotency_key,
        status, attempt_count, max_attempts, next_run_at, locked_at, last_error,
        payload_json, result_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        status = excluded.status,
        attempt_count = excluded.attempt_count,
        max_attempts = excluded.max_attempts,
        next_run_at = excluded.next_run_at,
        locked_at = excluded.locked_at,
        last_error = excluded.last_error,
        payload_json = excluded.payload_json,
        result_json = excluded.result_json,
        updated_at = excluded.updated_at
    `);
    for (const item of store.taskQueueJobs || []) {
      statement.run(
        item.id,
        item.organizationId || item.tenantId,
        item.enterpriseId || null,
        item.taskId || null,
        item.jobType,
        item.idempotencyKey,
        item.status,
        Number(item.attemptCount || 0),
        Number(item.maxAttempts || 3),
        item.nextRunAt || now(),
        item.lockedAt || null,
        item.lastError || '',
        stringify(item.payload || {}),
        stringify(item.result || {}),
        item.createdAt || now(),
        item.updatedAt || now()
      );
    }
  }

  savePlatformBackend(store) {
    const plan = this.database.prepare(`
      INSERT INTO platform_plans (
        id, name, target, enabled_agent_ids, workflow_ids, knowledge_collection_ids, customer_limit,
        monthly_price_cents, ai_call_quota_monthly, cycle_credits, cycle_rollover,
        staff_limit, enterprise_limit, currency, billing_cycle, status,
        created_by, updated_by, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        target = excluded.target,
        enabled_agent_ids = excluded.enabled_agent_ids,
        workflow_ids = excluded.workflow_ids,
        knowledge_collection_ids = excluded.knowledge_collection_ids,
        customer_limit = excluded.customer_limit,
        monthly_price_cents = excluded.monthly_price_cents,
        ai_call_quota_monthly = excluded.ai_call_quota_monthly,
        cycle_credits = excluded.cycle_credits,
        cycle_rollover = excluded.cycle_rollover,
        staff_limit = excluded.staff_limit,
        enterprise_limit = excluded.enterprise_limit,
        currency = excluded.currency,
        billing_cycle = excluded.billing_cycle,
        status = excluded.status,
        updated_by = excluded.updated_by,
        updated_at = excluded.updated_at
    `);
    for (const item of store.platformPlans || []) {
      plan.run(
        item.id,
        sanitizeText(item.name),
        sanitizeText(item.target || ''),
        stringify(item.enabledAgentIds || []),
        stringify(item.workflowIds || []),
        stringify(item.knowledgeCollectionIds || []),
        Number(item.customerLimit || 0),
        Number(item.monthlyPriceCents || 0),
        Number(item.aiCallQuotaMonthly || 0),
        Number(item.cycleCredits ?? 1000),
        item.cycleRollover ? 1 : 0,
        Number(item.staffLimit || 0),
        Number(item.enterpriseLimit || 0),
        item.currency || 'CNY',
        item.billingCycle || 'monthly',
        item.status || 'active',
        item.createdBy || '',
        item.updatedBy || '',
        item.createdAt || now(),
        item.updatedAt || now()
      );
    }

    const binding = this.database.prepare(`
      INSERT INTO tenant_plan_bindings (
        id, organization_id, plan_id, status, started_at,
        renewal_at, billing_status, billing_effective_at, billing_anchor_at,
        billing_time_zone, created_at, updated_at, updated_by
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(organization_id) DO UPDATE SET
        plan_id = excluded.plan_id,
        status = excluded.status,
        renewal_at = excluded.renewal_at,
        billing_status = excluded.billing_status,
        billing_effective_at = excluded.billing_effective_at,
        billing_anchor_at = excluded.billing_anchor_at,
        billing_time_zone = excluded.billing_time_zone,
        updated_at = excluded.updated_at,
        updated_by = excluded.updated_by
    `);
    for (const item of store.tenantPlanBindings || []) {
      binding.run(
        item.id,
        item.organizationId,
        item.planId,
        item.status || 'active',
        item.startedAt || now(),
        item.renewalAt || null,
        item.billingStatus || 'disabled',
        item.billingEffectiveAt || null,
        item.billingAnchorAt || null,
        item.billingTimeZone || 'Asia/Shanghai',
        item.createdAt || now(),
        item.updatedAt || now(),
        item.updatedBy || ''
      );
    }

    const branding = this.database.prepare(`
      INSERT INTO tenant_branding (
        id, organization_id, bot_name, logo_asset_ref, theme_color,
        welcome_message, created_at, updated_at, updated_by
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(organization_id) DO UPDATE SET
        bot_name = excluded.bot_name,
        logo_asset_ref = excluded.logo_asset_ref,
        theme_color = excluded.theme_color,
        welcome_message = excluded.welcome_message,
        updated_at = excluded.updated_at,
        updated_by = excluded.updated_by
    `);
    for (const item of store.tenantBranding || []) {
      branding.run(
        item.id,
        item.organizationId,
        sanitizeText(item.botName || '帐灵财税助手'),
        sanitizeText(item.logoAssetRef || ''),
        item.themeColor || '#2563EB',
        sanitizeText(item.welcomeMessage || ''),
        item.createdAt || now(),
        item.updatedAt || now(),
        item.updatedBy || ''
      );
    }

    const agentConfig = this.database.prepare(`
      INSERT INTO tenant_agent_configs (
        id, organization_id, agent_id, enabled, model, workflow,
        knowledge_base_ids, knowledge_base_reindex_required, knowledge_base_reindex_reason,
        knowledge_base_reindex_at, created_at, updated_at, updated_by
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(organization_id, agent_id) DO UPDATE SET
        enabled = excluded.enabled,
        model = excluded.model,
        workflow = excluded.workflow,
        knowledge_base_ids = excluded.knowledge_base_ids,
        knowledge_base_reindex_required = excluded.knowledge_base_reindex_required,
        knowledge_base_reindex_reason = excluded.knowledge_base_reindex_reason,
        knowledge_base_reindex_at = excluded.knowledge_base_reindex_at,
        updated_at = excluded.updated_at,
        updated_by = excluded.updated_by
    `);
    for (const item of store.tenantAgentConfigs || []) {
      agentConfig.run(
        item.id,
        item.organizationId,
        item.agentId,
        item.enabled === false ? 0 : 1,
        sanitizeText(item.model || ''),
        sanitizeText(item.workflow || ''),
        stringify(item.knowledgeBaseIds || []),
        item.knowledgeBaseReindexRequired ? 1 : 0,
        sanitizeText(item.knowledgeBaseReindexReason || ''),
        item.knowledgeBaseReindexAt || null,
        item.createdAt || now(),
        item.updatedAt || now(),
        item.updatedBy || ''
      );
    }

    const billing = this.database.prepare(`
      INSERT INTO platform_billing_records (
        id, organization_id, plan_id, period_month, amount_cents, currency,
        status, due_date, paid_at, created_at, updated_at, updated_by
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(organization_id, period_month) DO UPDATE SET
        plan_id = excluded.plan_id,
        amount_cents = excluded.amount_cents,
        currency = excluded.currency,
        status = excluded.status,
        due_date = excluded.due_date,
        paid_at = excluded.paid_at,
        updated_at = excluded.updated_at,
        updated_by = excluded.updated_by
    `);
    for (const item of store.platformBillingRecords || []) {
      billing.run(
        item.id,
        item.organizationId,
        item.planId || '',
        item.periodMonth,
        Number(item.amountCents || 0),
        item.currency || 'CNY',
        item.status || 'pending',
        item.dueDate || null,
        item.paidAt || null,
        item.createdAt || now(),
        item.updatedAt || now(),
        item.updatedBy || ''
      );
    }

    const importJob = this.database.prepare(`
      INSERT INTO platform_import_jobs (
        id, organization_id, enterprise_id, connector_id, import_type,
        status, source, payload_summary, created_by, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        status = excluded.status,
        payload_summary = excluded.payload_summary,
        updated_at = excluded.updated_at
    `);
    for (const item of store.platformImportJobs || []) {
      importJob.run(
        item.id,
        item.organizationId,
        item.enterpriseId || null,
        item.connectorId,
        item.importType,
        item.status,
        sanitizeText(item.source || ''),
        stringify(item.payloadSummary || {}),
        item.createdBy,
        item.createdAt || now(),
        item.updatedAt || now()
      );
    }
  }

  saveTenantCredits(store) {
    const period = this.database.prepare(`
      INSERT INTO tenant_credit_periods (
        id, organization_id, plan_id, period_index, anchor_day, starts_at,
        ends_at, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        ends_at = excluded.ends_at,
        status = excluded.status,
        updated_at = excluded.updated_at
    `);
    for (const item of store.tenantCreditPeriods || []) {
      period.run(
        item.id,
        item.organizationId,
        item.planId,
        Number(item.periodIndex || 0),
        Number(item.anchorDay),
        item.startsAt,
        item.endsAt,
        item.status || 'active',
        item.createdAt || now(),
        item.updatedAt || now()
      );
    }

    const batch = this.database.prepare(`
      INSERT INTO tenant_credit_batches (
        id, organization_id, period_id, source, idempotency_key,
        request_fingerprint, requested_expires_at, granted_credits,
        remaining_credits, reserved_credits, status, reversed_credits,
        reversal_reserved_credits, reversal_reason, reversed_at, reversed_by,
        effective_at, expires_at, reason, created_by, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        remaining_credits = excluded.remaining_credits,
        reserved_credits = excluded.reserved_credits,
        status = excluded.status,
        reversed_credits = excluded.reversed_credits,
        reversal_reserved_credits = excluded.reversal_reserved_credits,
        reversal_reason = excluded.reversal_reason,
        reversed_at = excluded.reversed_at,
        reversed_by = excluded.reversed_by,
        expires_at = excluded.expires_at,
        reason = excluded.reason,
        updated_at = excluded.updated_at
    `);
    for (const item of store.tenantCreditBatches || []) {
      batch.run(
        item.id,
        item.organizationId,
        item.periodId || null,
        item.source,
        item.idempotencyKey,
        item.requestFingerprint || '',
        item.requestedExpiresAt || null,
        Number(item.grantedCredits),
        Number(item.remainingCredits),
        Number(item.reservedCredits || 0),
        item.status || 'active',
        Number(item.reversedCredits || 0),
        Number(item.reversalReservedCredits || 0),
        sanitizeText(item.reversalReason || ''),
        item.reversedAt || null,
        item.reversedBy || null,
        item.effectiveAt,
        item.expiresAt || null,
        sanitizeText(item.reason || ''),
        item.createdBy,
        item.createdAt || now(),
        item.updatedAt || now()
      );
    }

    const userLimit = this.database.prepare(`
      INSERT INTO tenant_credit_user_limits (
        id, organization_id, user_id, credit_limit, status, updated_by,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(organization_id, user_id) DO UPDATE SET
        credit_limit = excluded.credit_limit,
        status = excluded.status,
        updated_by = excluded.updated_by,
        updated_at = excluded.updated_at
    `);
    for (const item of store.tenantCreditUserLimits || []) {
      userLimit.run(
        item.id,
        item.organizationId,
        item.userId,
        Number(item.limit),
        item.status || 'active',
        item.updatedBy,
        item.createdAt || now(),
        item.updatedAt || now()
      );
    }

    const reservation = this.database.prepare(`
      INSERT INTO tenant_credit_reservations (
        id, organization_id, enterprise_id, period_id, root_task_id,
        linked_task_id, actor_user_id, idempotency_key, task_created_at,
        credits, status, attempt_count, allocations_json, reason, reversed_at, reversed_by,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        linked_task_id = excluded.linked_task_id,
        status = excluded.status,
        attempt_count = excluded.attempt_count,
        allocations_json = excluded.allocations_json,
        reason = excluded.reason,
        reversed_at = excluded.reversed_at,
        reversed_by = excluded.reversed_by,
        updated_at = excluded.updated_at
    `);
    for (const item of store.tenantCreditReservations || []) {
      reservation.run(
        item.id,
        item.organizationId,
        item.enterpriseId,
        item.periodId || null,
        item.rootTaskId,
        item.linkedTaskId || null,
        item.actorUserId,
        item.idempotencyKey,
        item.taskCreatedAt || item.createdAt || now(),
        Number(item.credits || 1),
        item.status,
        Number(item.attemptCount || 1),
        stringify(item.allocations || []),
        sanitizeText(item.reason || ''),
        item.reversedAt || null,
        item.reversedBy || null,
        item.createdAt || now(),
        item.updatedAt || now()
      );
    }

    const ledger = this.database.prepare(`
      INSERT OR IGNORE INTO tenant_credit_ledger (
        id, organization_id, enterprise_id, period_id, batch_id,
        reservation_id, root_task_id, action, credits, actor_user_id,
        resource_type, resource_id, reason, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const item of store.tenantCreditLedger || []) {
      ledger.run(
        item.id,
        item.organizationId,
        item.enterpriseId || null,
        item.periodId || null,
        item.batchId || null,
        item.reservationId || null,
        item.rootTaskId || null,
        item.action,
        Number(item.credits),
        item.actorUserId,
        item.resourceType,
        item.resourceId,
        sanitizeText(item.reason || ''),
        item.createdAt || now()
      );
    }

    const providerCost = this.database.prepare(`
      INSERT OR IGNORE INTO external_provider_cost_records (
        id, organization_id, enterprise_id, task_id, provider, capability,
        outcome, units, cost_micros, fallback_result, created_by, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const item of store.externalProviderCostRecords || []) {
      providerCost.run(
        item.id,
        item.organizationId,
        item.enterpriseId,
        item.taskId,
        sanitizeText(item.provider),
        sanitizeText(item.capability),
        sanitizeText(item.outcome),
        Number(item.units || 0),
        Number(item.costMicros || 0),
        sanitizeText(item.fallbackResult || ''),
        item.createdBy,
        item.createdAt || now()
      );
    }
  }

  saveEfficiencyEvents(store) {
    const statement = this.database.prepare(`
      INSERT OR IGNORE INTO efficiency_events (
        id, tenant_id, enterprise_id, event_type, task_id, session_id, source,
        duration_ms, human_involved, resolved_by_ai, handoff, ai_provider,
        ai_model, prompt_tokens, completion_tokens, total_tokens,
        estimated_cost_cents, estimated_manual_minutes_saved, payload_json,
        occurred_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const item of store.efficiencyEvents || []) {
      const tenantId = item.tenantId || item.organizationId;
      if (!tenantId) continue;
      statement.run(
        item.id,
        tenantId,
        item.enterpriseId || null,
        item.eventType,
        item.taskId || null,
        item.sessionId || null,
        item.source || '',
        Number(item.durationMs || 0),
        item.humanInvolved ? 1 : 0,
        item.resolvedByAi ? 1 : 0,
        item.handoff ? 1 : 0,
        item.aiProvider || '',
        item.aiModel || '',
        Number(item.promptTokens || 0),
        Number(item.completionTokens || 0),
        Number(item.totalTokens || 0),
        Number(item.estimatedCostCents || 0),
        Number(item.estimatedManualMinutesSaved || 0),
        stringify(item.payload || {}),
        item.occurredAt || now()
      );
    }
  }

  saveApplicationState(store) {
    const organizationId = store.organizations?.[0]?.id;
    const adminId = adminForOrganization(store, organizationId) || store.users?.[0]?.id;
    if (organizationId && adminId) {
      this.database.prepare(`
        INSERT INTO application_settings (
          organization_id, settings, version, updated_by, updated_at
        ) VALUES (?, ?, 1, ?, ?)
        ON CONFLICT(organization_id) DO UPDATE SET
          settings = excluded.settings,
          version = application_settings.version + 1,
          updated_by = excluded.updated_by,
          updated_at = excluded.updated_at
      `).run(organizationId, stringify(store.settings || {}), adminId, now());
    }
    this.replacePayloadRows('tool_calls', store.toolCalls || [], store);
    this.replacePayloadRows('quality_reports', store.qualityReports || [], store);
    this.replacePayloadRows('policy_update_tasks', store.policyUpdateTasks || [], store);
    this.replacePayloadRows('pending_knowledge', store.pendingKnowledge || [], store);
    this.database.prepare('DELETE FROM user_memories').run();
    const memory = this.database.prepare(`
      INSERT INTO user_memories (organization_id, user_id, profile, updated_at)
      VALUES (?, ?, ?, ?)
    `);
    for (const [userId, profile] of Object.entries(store.userMemories || {})) {
      const user = (store.users || []).find((item) => item.id === userId);
      if (user) memory.run(user.organizationId || user.tenantId, userId, stringify(profile), now());
    }
  }

  saveFormalServiceState(store) {
    this.database.prepare('DELETE FROM formal_service_records').run();
    const insert = this.database.prepare(`
      INSERT INTO formal_service_records (
        organization_id, collection_key, record_id, enterprise_id,
        account_book_id, status, payload_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const collection of formalServiceCollections) {
      for (const [index, record] of (store[collection] || []).entries()) {
        const organizationId = record.organizationId || record.tenantId;
        if (!organizationId) throw codedError('FORMAL_SERVICE_RECORD_SCOPE_REQUIRED');
        insert.run(
          organizationId,
          collection,
          formalServiceRecordId(collection, record, index),
          record.enterpriseId || null,
          record.accountBookId || null,
          record.status || record.reviewStatus || '',
          stringify(record),
          record.createdAt || record.occurredAt || now(),
          record.updatedAt || record.completedAt || record.createdAt || record.occurredAt || now()
        );
      }
    }
  }

  replacePayloadRows(table, rows, store) {
    this.database.prepare(`DELETE FROM ${table}`).run();
    if (table === 'tool_calls') {
      const statement = this.database.prepare(`
        INSERT INTO tool_calls (
          id, organization_id, enterprise_id, conversation_id,
          name, status, payload, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const row of rows) {
        const scope = scopeForPayload(store, row);
        statement.run(
          row.id || newId('tool'),
          scope.organizationId,
          scope.enterpriseId,
          row.sessionId || null,
          row.name || 'tool',
          row.status || 'completed',
          stringify(row),
          row.createdAt || now()
        );
      }
      return;
    }
    if (table === 'quality_reports') {
      const statement = this.database.prepare(`
        INSERT INTO quality_reports (
          id, organization_id, enterprise_id, conversation_id,
          customer_user_id, payload, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      for (const row of rows) {
        const scope = scopeForPayload(store, row);
        if (!scope.enterpriseId) continue;
        statement.run(
          row.id || newId('quality'),
          scope.organizationId,
          scope.enterpriseId,
          row.sessionId || null,
          row.customerUserId || null,
          stringify(row),
          row.createdAt || now()
        );
      }
      return;
    }
    if (table === 'policy_update_tasks') {
      const statement = this.database.prepare(`
        INSERT INTO policy_update_tasks (
          id, organization_id, status, payload, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?)
      `);
      for (const row of rows) {
        statement.run(
          row.id || newId('policy'),
          row.organizationId || row.tenantId || store.organizations?.[0]?.id,
          row.status || 'pending',
          stringify(row),
          row.createdAt || now(),
          row.updatedAt || now()
        );
      }
      return;
    }
    const statement = this.database.prepare(`
      INSERT INTO pending_knowledge (
        id, organization_id, enterprise_id, payload, created_at
      ) VALUES (?, ?, ?, ?, ?)
    `);
    for (const row of rows) {
      const scope = scopeForPayload(store, row);
      statement.run(
        row.id || newId('pending_knowledge'),
        scope.organizationId,
        scope.enterpriseId,
        stringify(row),
        row.createdAt || now()
      );
    }
  }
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
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function mapExecutionAttempt(row) {
  return {
    id: row.id,
    approvalId: row.approval_id,
    organizationId: row.organization_id,
    enterpriseId: row.enterprise_id,
    attemptNumber: row.attempt_number,
    status: row.status,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    inputSummary: parseObject(row.input_summary),
    outputSummary: parseJson(row.output_summary, null),
    errorCode: row.error_code,
    errorMessage: row.error_message,
    externalApiCalled: false,
    executorVersion: row.executor_version,
    idempotencyKey: row.idempotency_key,
    actorUserId: row.actor_user_id,
    version: row.version
  };
}

function normalizeRoles(user) {
  if (Array.isArray(user.roles) && user.roles.length) return unique(user.roles);
  if (user.role === 'admin') return [ROLES.ORGANIZATION_ADMIN, ROLES.REVIEWER];
  if (user.role === 'service') {
    return [ROLES.FINANCE_OPERATOR, ROLES.INVOICE_OPERATOR, ROLES.REVIEWER];
  }
  return [ROLES.ENTERPRISE_USER];
}

function legacyRoleFor(roles) {
  if (roles.includes(ROLES.SYSTEM_ADMIN) || roles.includes(ROLES.ORGANIZATION_ADMIN)) return 'admin';
  if (roles.some((role) => [
    ROLES.FINANCE_OPERATOR,
    ROLES.CLIENT_SERVICE,
    ROLES.ACCOUNTING_OPERATOR,
    ROLES.INVOICE_OPERATOR,
    ROLES.REVIEWER,
    ROLES.KNOWLEDGE_ADMIN,
    ROLES.KNOWLEDGE_EDITOR,
    ROLES.KNOWLEDGE_PUBLISHER,
    ROLES.AUDITOR
  ].includes(role))) return 'service';
  return 'customer';
}

function adminForOrganization(store, organizationId) {
  return (store.users || []).find((user) => {
    return (user.organizationId || user.tenantId) === organizationId
      && (user.role === 'admin' || user.roles?.includes(ROLES.ORGANIZATION_ADMIN));
  })?.id;
}

function scopeForPayload(store, row) {
  const conversation = (store.sessions || []).find((item) => item.id === row.sessionId);
  const organizationId = row.organizationId || row.tenantId
    || conversation?.organizationId || conversation?.tenantId
    || store.organizations?.[0]?.id;
  return {
    organizationId,
    enterpriseId: row.enterpriseId || conversation?.enterpriseId || null
  };
}

function normalizeTicketStatus(value) {
  if (['open', 'in_progress', 'resolved', 'closed', 'cancelled'].includes(value)) return value;
  return value === 'pending' ? 'open' : 'open';
}

function normalizeInvoiceState(value) {
  const map = {
    blocked: 'supplement_required',
    pending_review: 'under_review',
    succeeded: 'completed'
  };
  const normalized = map[value] || value || 'draft';
  return [
    'draft', 'awaiting_customer_confirmation', 'submitted', 'supplement_required',
    'under_review', 'approved', 'executing', 'completed', 'failed',
    'rejected', 'cancelled'
  ].includes(normalized) ? normalized : 'draft';
}

function invoiceStatusLabel(status) {
  return {
    draft: '草稿',
    awaiting_customer_confirmation: '待客户确认',
    submitted: '已提交',
    supplement_required: '待补充',
    under_review: '审核中',
    approved: '已批准',
    executing: '模拟执行中',
    completed: '模拟完成',
    failed: '模拟失败',
    rejected: '已拒绝',
    cancelled: '已取消'
  }[status] || status;
}

function omit(value, keys) {
  const copy = { ...value };
  keys.forEach((key) => delete copy[key]);
  return copy;
}

function unique(values) {
  return [...new Set(values)];
}

function parseObject(value) {
  return parseJson(value, {});
}

function mapTaxTaskRow(row) {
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
    version: row.version,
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
  if (row.state_model_version === 'v2') {
    const persisted = parseObject(row.task_state_json);
    const validation = validateTaskStateV2(persisted);
    if (validation.ok) {
      const legacy = projectLegacyTaskState(task, { sourceFamily: 'tax_tasks' });
      return {
        ...task,
        stateModelVersion: 'v2',
        stateV2: persisted,
        stateProjectionStatus: legacy.mainStatus === persisted.mainStatus
          ? (row.state_projection_status || 'v2_active')
          : 'comparison_mismatch'
      };
    }
    return {
      ...task,
      stateModelVersion: 'v2',
      stateV2: persisted,
      stateV2FallbackProjection: projectLegacyTaskState(task, { sourceFamily: 'tax_tasks' }),
      stateProjectionStatus: 'manual_verification_required',
      stateProjectionErrors: validation.errors
    };
  }
  return {
    ...task,
    stateModelVersion: 'legacy',
    stateV2: projectLegacyTaskState(task, { sourceFamily: 'tax_tasks' }),
    stateProjectionStatus: row.state_projection_status || 'legacy_unverified'
  };
}

function parseArray(value) {
  return parseJson(value, []);
}

function parseJson(value, fallback) {
  if (value === null || value === undefined || value === '') return fallback;
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function stringify(value) {
  return JSON.stringify(value ?? {});
}

function normalizeTaxTaskEvent(event) {
  const legacyT80Action = typeof event.action === 'string'
    && event.action.startsWith('t80:')
    ? event.action.slice(4)
    : null;
  const canonicalAction = ['created', 'updated', 'confirmed'].includes(event.action)
    ? event.action
    : 'updated';
  if (!legacyT80Action) return { ...event, action: canonicalAction };
  return {
    ...event,
    action: canonicalAction,
    before: {
      ...(event.before && typeof event.before === 'object' ? event.before : {}),
      t80Action: legacyT80Action
    },
    after: {
      ...(event.after && typeof event.after === 'object' ? event.after : {}),
      t80Action: legacyT80Action
    }
  };
}

function formalServiceRecordId(collection, record, index) {
  const idFields = {
    accountBooks: 'accountBookId',
    accountingDocuments: 'documentId',
    accountingVoucherDrafts: 'voucherDraftId',
    accountingVoucherEntries: 'voucherEntryId',
    accountingLedgerEntries: 'ledgerEntryId',
    accountingTrialBalances: 'trialBalanceId',
    accountingFinancialStatements: 'statementId',
    accountingReportExports: 'exportId',
    accountingFilingPreparations: 'filingPreparationId',
    accountingFilingReceipts: 'filingReceiptId',
    accountingServiceEvents: 'eventId',
    aiActions: 'aiActionId',
    businessCommands: 'businessCommandId',
    approvalRequests: 'approvalRequestId',
    executionRecords: 'executionRecordId',
    executionControlEvents: 'eventId',
    agentEvaluationEvents: 'eventId',
    agentRunEvaluations: 'evaluationId',
    agentToolCalls: 'toolCallId',
    agentWorkflowProposals: 'workflowProposalId',
    agentWorkflowProposalEvents: 'eventId',
    aiArtifacts: 'artifactId',
    aiArtifactEvents: 'eventId',
    knowledgeSources: 'knowledgeSourceId',
    knowledgeSourceVersions: 'knowledgeVersionId',
    knowledgeReferences: 'knowledgeReferenceId'
  };
  const explicitId = record[idFields[collection]] || record.id;
  if (explicitId) return String(explicitId);
  const fingerprint = crypto.createHash('sha256')
    .update(`${collection}:${stringify(record)}:${index}`)
    .digest('hex')
    .slice(0, 32);
  return `${collection}_${fingerprint}`;
}

function attachmentUploadAuditScopeKey({
  attachmentId,
  organizationId,
  enterpriseId,
  sessionId,
  actorUserId
}) {
  const scope = [attachmentId, organizationId, enterpriseId, sessionId, actorUserId];
  if (scope.some((value) => typeof value !== 'string' || value.length === 0)) return null;
  return JSON.stringify(scope);
}

function restoreAttachmentSecurityScan(value, contentSha256, sizeBytes) {
  if (!isPlainObject(value) || value.verdict !== 'clean') return null;
  const authoritativeHash = String(contentSha256 || '').trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(authoritativeHash)) return null;
  if (!Number.isSafeInteger(value.scannedBytes)
    || value.scannedBytes !== Number(sizeBytes)) return null;
  const provider = boundedAuditText(value.provider, 64);
  const engineVersion = boundedAuditText(value.engineVersion, 80);
  const signatureVersion = boundedAuditText(value.signatureVersion, 80);
  if (!provider || provider === 'unknown' || !engineVersion || !signatureVersion) return null;
  return {
    provider,
    verdict: 'clean',
    contentSha256: authoritativeHash,
    scannedBytes: value.scannedBytes,
    engineVersion,
    signatureVersion,
    ruleVersion: boundedAuditText(value.ruleVersion, 80) || null,
    attemptCount: Number.isSafeInteger(value.attemptCount) && value.attemptCount > 0
      ? value.attemptCount
      : 1,
    scannedAt: boundedAuditText(value.scannedAt, 40)
  };
}

function sanitizeAttachmentUploadAuditDetails(value) {
  const input = isPlainObject(value) ? { ...value } : {};
  const storageVersionId = boundedAttachmentStorageVersionId(
    input.storageVersionId
  );
  delete input.storageVersionId;
  if (isPlainObject(input.securityScan)) {
    input.securityScan = { ...input.securityScan };
    delete input.securityScan.contentSha256;
  }
  const details = sanitizeDetails(input);
  return storageVersionId
    ? {
        ...details,
        storageVersionIdBase64: encodeAttachmentStorageVersionIdForAudit(
          storageVersionId
        )
      }
    : details;
}

function restoreAttachmentStorageVersionId(upload) {
  const encoded = String(upload?.storageVersionIdBase64 || '').trim();
  if (encoded
    && encoded.length <= 1460
    && encoded.split('.').every(
      (segment) => segment.length >= 1
        && segment.length <= 24
        && /^[A-Za-z0-9_-]+$/.test(segment)
    )) {
    try {
      const decoded = Buffer.from(
        encoded.replaceAll('.', ''),
        'base64url'
      ).toString('utf8');
      if (encodeAttachmentStorageVersionIdForAudit(decoded) === encoded) {
        return boundedAttachmentStorageVersionId(decoded);
      }
    } catch {
      return null;
    }
  }
  return boundedAttachmentStorageVersionId(upload?.storageVersionId);
}

function boundedAttachmentStorageVersionId(value) {
  const normalized = String(value || '').trim();
  if (!normalized
    || normalized.length > 1024
    || !/^[A-Za-z0-9._=:+/-]+$/.test(normalized)
    || Array.from(normalized).some((character) => {
      const codePoint = character.codePointAt(0);
      return codePoint <= 0x1f || codePoint === 0x7f || character.trim() === '';
    })) return null;
  return normalized;
}

function boundedAuditText(value, maxLength) {
  const text = String(value || '').trim();
  return text.length <= maxLength ? text : '';
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function sanitizeDetails(value) {
  return parseJson(sanitizeText(stringify(value)), {});
}

function sanitizeText(value) {
  return String(value || '')
    .replace(/("(?:password|token|apiKey|cookie|authorization)"\s*:\s*)"[^"]*"/gi, '$1"[redacted]"')
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[redacted-email]')
    .replace(/\b(?:Bearer\s+)?[a-f0-9]{32,}\b/gi, '[redacted-token]')
    .slice(0, 2000);
}

function orderSqliteTablesByForeignKeys(database, tableNames) {
  const tableSet = new Set(tableNames);
  const ordered = [];
  const visiting = new Set();
  const visited = new Set();

  function visit(table) {
    if (visited.has(table)) return;
    if (visiting.has(table)) throw codedError(`STORE_TABLE_DEPENDENCY_CYCLE_${table}`);
    visiting.add(table);
    const dependencies = database.prepare(`PRAGMA foreign_key_list(${quoteIdentifier(table)})`).all()
      .map((row) => row.table)
      .filter((dependency) => dependency !== table && tableSet.has(dependency));
    for (const dependency of dependencies) visit(dependency);
    visiting.delete(table);
    visited.add(table);
    ordered.push(table);
  }

  for (const table of tableNames) visit(table);
  return ordered;
}

function quoteIdentifier(identifier) {
  return `"${String(identifier).replaceAll('"', '""')}"`;
}

function codedError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}
