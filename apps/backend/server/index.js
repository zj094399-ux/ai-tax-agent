import crypto from "node:crypto";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { createStoreStorage } from "./storage.js";
import { buildCustomerAnswerEnvelope } from "./ai/customer-intelligent-answer.js";
import {
  clearMemory,
  createInitialStore,
  createOrUpdateInvoice,
  createTicket,
  ensureChatSession,
  handleChatMessage as handleChatMessageWithRawKnowledge,
  login,
  logout,
  normalizeStore,
  publicSettings,
  publicStoreForUser,
  runComplianceCheck,
  runInvoiceVerification,
  runKnowledgeSearch as runKnowledgeSearchWithRawKnowledge,
  getReadinessReport,
  getActor,
  validateAuthSession,
  validateAuthToken,
  runWebSearch,
  getSearchIntegrationStatus,
  testSearchIntegration,
  runQualityCheck,
  runPolicyUpdateCollection,
  reviewPolicyUpdateTask,
  listPolicyUpdateTasks,
  changePassword,
  setupMfa,
  enableMfa,
  verifyMfaLogin,
  createCustomer,
  importCustomers,
  reviewImportedCustomer,
  createOperator,
  removeOperator,
  updateKnowledgeBase,
  updateSettings,
  updateUsers,
} from "./logic.js";
import {
  appendAuthorizationAudit,
  buildTrustedAccessContext,
  canAccessEnterprise,
  hasPermission,
  PERMISSIONS,
} from "./security/access-context.js";
import { runPostgresPolicyMaintenance } from "./integrations/policy-maintenance-runner.js";
import { listPolicyGovernance } from "./policy-governance/service.js";
import { validateCookieMutationOrigin } from "./security/csrf-origin.js";
import {
  createApprovalDraft,
  listApprovalsForContext,
  listUnifiedApprovalsForContext,
  simulateApprovedExecution,
  transitionApproval,
} from "./approvals/state-machine.js";
import {
  createInvoiceWorkflowDraft,
  executeInvoiceSandbox,
  executeInvoiceSimulation,
  listInvoicesForContext,
  prepareInvoiceExecutionRetry,
  requestCustomerConfirmation,
  returnInvoiceForSupplement,
  reviewInvoiceSupplementAttachment,
  reviewInvoice,
  submitConfirmedInvoice,
  supplementInvoice,
  updateInvoiceWorkflowDraft,
} from "./invoices/workflow.js";
import {
  createDeclarationDraft,
  executeDeclarationSandbox,
  listDeclarations,
  reviewDeclaration,
  submitDeclaration,
} from "./declarations/workflow.js";
import { executeCalculation } from "./calculations/workflow.js";
import { deleteMemory, listMemory, updateMemory } from "./memory/workflow.js";
import { getSandboxIntegrationStatus } from "./integrations/sandbox-gateway.js";
import { isPolicyCollectionSchedulerEnabled } from "./integrations/policy-maintenance-policy.js";
import { updateProviderSettings } from "./providers/settings.js";
import {
  isModelProbeRequiredForReadiness,
  isProductionReadinessRequired,
  runStartupSecurityChecks,
} from "./providers/config.js";
import { evaluateProductionReadiness } from "./readiness/production-readiness-evaluator.js";
import {
  cancelPendingExecution,
  reconcileExecution,
  requireManualReconciliation,
  recoverInterruptedExecutions,
} from "./executions/state-machine.js";
import { processInvoiceSandboxCallback } from "./providers/callbacks.js";
import {
  evaluateOperationalAlerts,
  listAlertAssignees,
  listAlertEvents,
  listAlerts,
  transitionAlert,
} from "./alerts/workflow.js";
import {
  dispatchRuntimeAlerts,
  getRuntimeMetrics,
  incrementMetric,
  normalizeCorrelationId,
  recordAdmissionCompletion,
  recordAdmissionRejection,
  startResourceSampler,
  structuredLog,
  updateAdmissionSnapshot,
  updateReadinessStatus,
} from "./observability/runtime.js";
import {
  createClientErrorRecorder,
  processClientErrorReport,
} from "./observability/client-error.js";
import { buildEfficiencyMetrics } from "./efficiency/metrics.js";
import { queueMetrics } from "./task-os/queue.js";
import { assertOptionalTaskVersion } from "./task-os/version.js";
import { sendMaterialReminder } from "./task-os/material-reminders.js";
import {
  applyTaskActionStateV2,
  assertTaskStateV2Ready,
  isTaskStateV2,
} from "./task-state-v2/runtime.js";
import {
  assignTicket,
  listTicketsForContext,
  replyTicket,
  transitionTicket,
} from "./tickets/workflow.js";
import {
  createKnowledgeDraft,
  listKnowledgeForContext,
  projectTrustedKnowledgeSearchStore,
  publishKnowledgeEntry,
  updateKnowledgeDraft,
} from "./knowledge/workflow.js";
import {
  createKnowledgeSource,
  createKnowledgeSourceVersion,
  deprecateKnowledgeSource,
  publishKnowledgeSourceVersion,
  rollbackKnowledgeSourceVersion,
} from "./knowledge-os/service.js";
import { listAuditLogsForContext } from "./audit/query.js";
import {
  detectTaxIntent,
  orchestrateTaxAIMessage,
} from "./ai/tax-ai-orchestrator.js";
import {
  reviewOnboardingTask,
  transitionOnboardingTask,
} from "./onboarding/state-machine.js";
import {
  confirmBusinessCaseByCustomer,
  createOrSyncBusinessObject,
  disputeBusinessCaseByCustomer,
} from "./business-objects/service.js";
import {
  BusinessInsightEngine,
  buildEnterpriseInsightMetrics,
} from "./insights/business-insight-engine.js";
import {
  AlertEngine,
  transitionBusinessAlert,
} from "./insights/alert-engine.js";
import {
  listAgentInvocations,
  listBusinessCapabilities,
  listFixedAgents,
  updateFixedAgent,
} from "./agents/fixed-agent-registry.js";
import {
  bindPlanToTenant,
  createImportJob,
  getBillingSummary,
  getPlatformAgentQuality,
  getModelCostSummary,
  getPlatformPolicies,
  getTenantBranding,
  listEntryMappings,
  listImportConnectors,
  listImportJobs,
  listPlatformAuditLogs,
  listPlans,
  listPlatformTenants,
  listTenantAgentConfigs,
  setPlatformTenantStatus,
  uploadTenantBrandingAsset,
  updateTenantAgentConfig,
  upsertBillingInvoice,
  upsertModelCostRules,
  submitModelCostRule,
  reviewModelCostRule,
  rollbackModelCostRule,
  upsertPlatformPolicies,
  upsertPlan,
  upsertPlatformTenant,
  upsertTenantBranding,
} from "./platform/admin.js";
import {
  activateTenantCreditBilling,
  disableTenantCreditBilling,
  ensureCurrentCreditPeriod,
  getTenantCreditSummary,
  getUserCreditUsage,
  listProviderCosts,
  listTenantUserCreditUsage,
  listTenantCreditLedger,
  recordProviderInvocations,
  reverseConsumedRootTaskCredit,
  reverseTopUpCreditBatch,
  setTenantUserCreditLimit,
  transitionRootTaskCredit,
  toEnterpriseBillingError,
  topUpTenantCredits,
} from "./billing/credits.js";
import {
  endPlatformInspection,
  getPlatformInspection,
  startPlatformInspection,
} from "./platform/inspection.js";
import {
  isDemoDataResetAvailable,
  performDemoDataReset,
} from "./platform/demo-data-reset.js";
import { readBrandingAssetFromUrl } from "./platform/branding-assets.js";
import {
  listAgentWorkflows,
  publishAgentWorkflow,
  rollbackAgentWorkflow,
  saveAgentWorkflowDraft,
  testAgentWorkflow,
  validateAgentWorkflow,
} from "./agents/workflow-studio.js";
import {
  listT80TenantConfiguration,
  isT80ExecutionReceiptUploadReady,
  publishT80TenantConfiguration,
  rollbackT80TenantConfiguration,
  saveT80TenantConfigurationDraft,
  transitionT80TaxTaskWorkflow,
} from "./t80/standard-configuration.js";
import {
  deleteChatAttachmentFile,
  deriveChatAttachmentId,
  encodeAttachmentStorageVersionIdForAudit,
  inspectChatAttachmentPayload,
  publicChatAttachment,
  readChatAttachmentFile,
  saveChatAttachment,
} from "./attachments/chat-attachment-service.js";
import {
  findPendingInvoiceSupplement,
  recordInvoiceSupplementAttachment,
  validateInvoiceSupplementReplacement,
} from "./attachments/business-context.js";
import { buildBootstrapDTO } from "./contracts/bootstrap.js";
import {
  listManualExecutionEvidence,
  reviewManualExecutionReceipt,
  startManualExecution,
  uploadManualExecutionReceipt,
} from "./manual-executions/workflow.js";
import {
  closeBookkeepingPeriod,
  generateFinancialReports,
  getBookkeepingLedger,
  listBookkeepingForContext,
  processBookkeepingAttachment,
  reviewVoucherDraft,
  runBookkeepingOcr,
} from "./bookkeeping/workflow.js";
import {
  accountingHttpStatus,
  accountingPermissionForRoute,
  handleAccountingServiceRoute,
  isAccountingServiceRoute,
} from "./accounting/service.js";
import { buildAgentEvaluationMetrics } from "./agent-evaluation/service.js";
import { processWecomCallback, verifyWecomUrl } from "./wecom/callback.js";
import { PostgresWecomControlService } from "./wecom/postgres-control-service.js";
import { createWecomCredentialStore } from "./wecom/credential-store.js";
import { PostgresWecomCallbackService } from "./wecom/postgres-callback-service.js";
import { processFeishuCallback } from "./feishu/callback.js";
import { processDingtalkCallback } from "./dingtalk/callback.js";
import { buildLoginAttemptKeys } from "./security/login-protection.js";
import { createLoginCaptchaService } from "./security/login-captcha.js";
import { PostgresAuthService } from "./security/postgres-auth-service.js";
import { PostgresAccountManagementService } from "./account-management/postgres-service.js";
import { PostgresOrganizationImportService } from "./org-import/postgres-service.js";
import {
  commitCustomerImportForStore,
  listCustomerImportConnectorsForStore,
  listCustomerImportJobsForStore,
  preflightCustomerImportForStore,
} from "./org-import/store-service.js";
import { PostgresLifecycleService } from "./lifecycle/postgres-service.js";
import { PostgresOrgOperationsService } from "./org-operations/postgres-service.js";
import { PostgresTicketService } from "./tickets/postgres-service.js";
import { PostgresConversationService } from "./conversations/postgres-service.js";
import { PostgresBusinessCaseService } from "./business-cases/postgres-service.js";
import { PostgresApprovalService } from "./approvals/postgres-service.js";
import { PostgresTaskOsService } from "./task-os/postgres-service.js";
import { PostgresAiArtifactService } from "./ai-artifacts/postgres-service.js";
import { PostgresKnowledgeGovernanceService } from "./knowledge-os/postgres-service.js";
import {
  PostgresAccountingService,
  POSTGRES_ACCOUNTING_READ_ROUTES,
  POSTGRES_ACCOUNTING_WRITE_ROUTES,
} from "./accounting/postgres-service.js";
import { PostgresPlatformService } from "./platform/postgres-service.js";
import { PostgresTenantCreditService } from "./billing/postgres-service.js";
import { PostgresConfigurationService } from "./configuration/postgres-service.js";
import { PostgresAgentOrchestrationService } from "./agent-orchestration/postgres-service.js";
import { PostgresBootstrapService } from "./bootstrap/postgres-service.js";
import { PostgresSessionContextService, buildSessionContext } from "./session/postgres-service.js";
import { PostgresConsultationService } from "./consultation/postgres-service.js";
import { PostgresAttachmentService } from "./attachments/postgres-service.js";
import { createAttachmentDownloadAuthorizer } from "./attachments/download-authorization.js";
import { createAttachmentSecurityScanner } from "./providers/attachment-security-scanner.js";
import { createAttachmentStorageProvider } from "./providers/attachment-storage-provider.js";
import { createClamAvScannerAdapter } from "./providers/clamav-scanner-adapter.js";
import { createRestrictedAttachmentScannerAdapter } from "./providers/restricted-attachment-scanner-adapter.js";
import { resolveCredentialReference } from "./providers/credentials.js";
import { PostgresOperationalAlertService } from "./alerts/postgres-service.js";
import { createFifoSerializer } from "./http/fifo-serializer.js";
import { InflightReadResponseCoalescer } from "./http/inflight-read-response-coalescer.js";
import { createAdmissionController, CapacityBusyError } from "./http/admission-controller.js";
import { resolveProductionCapacityProfile } from "./http/production-capacity-profile.js";
import {
  APPROVAL_REVIEW_PERMISSION,
  createRequestAdmission,
  writeCapacityBusyResponse,
} from "./http/request-admission.js";
import { launchQuotaMessage } from "./launch/quotas.js";
import {
  handleCapacityValidationRoute,
  resolveCapacityValidationLane,
} from "./http/capacity-validation-route.js";
import { runPostgresChatMessage } from "./chat/postgres-router.js";
import { probeModelGateway } from "./model-gateway/index.js";
import {
  actOnEnterpriseServiceException,
  assignEnterpriseServiceOwner,
  buildOrganizationOperationsSnapshot,
  transitionEnterpriseCustomerLifecycle,
  updateEnterpriseBillingFacts,
  updateEnterpriseServiceProfile,
} from "./org-operations/service.js";
import {
  createPlatformServiceTemplate,
  importPlatformServiceTemplates,
  listPlatformServiceTemplates,
  publishPlatformServiceTemplate,
  rollbackPlatformServiceTemplate,
  savePlatformServiceTemplateDraft,
  testPlatformServiceTemplate,
  validatePlatformServiceTemplate,
} from "./platform/service-templates.js";
import {
  createPlatformGlobalKnowledgeDraft,
  independentlyReviewPlatformGlobalKnowledge,
  initializePlatformCommonKnowledgeV1Drafts,
  listPlatformGlobalKnowledge,
  professionallyReviewPlatformGlobalKnowledge,
  publishPlatformGlobalKnowledge,
  rollbackPlatformGlobalKnowledge,
  startPlatformGlobalKnowledgeNewVersion,
  submitPlatformGlobalKnowledgeForReview,
  updatePlatformGlobalKnowledgeDraft,
} from "./platform/global-knowledge.js";
import { platformGlobalKnowledgeHttpStatus } from "./platform/global-knowledge-http.js";
import {
  listPlatformAnnouncements,
  listPlatformOperationsPending,
  listPlatformRollouts,
  listPlatformSuppliers,
  publishPlatformAnnouncement,
  publishPlatformRollout,
  recordPlatformSupplierCost,
  rollbackPlatformRollout,
  savePlatformAnnouncementDraft,
  savePlatformRolloutDraft,
  submitPlatformAnnouncement,
  submitPlatformRollout,
  upsertPlatformSupplier,
  validatePlatformRollout,
  withdrawPlatformAnnouncement,
} from "./platform/operations-governance.js";
import {
  distributePolicyPackage,
  listExternalGovernance,
  publishExternalAdmission,
  publishExternalPilot,
  publishPolicyPackage,
  retryPolicyDistribution,
  rollbackExternalPilot,
  rollbackPolicyDistribution,
  saveExternalAdmissionDraft,
  saveExternalPilotDraft,
  savePolicyPackageDraft,
  submitExternalAdmission,
  submitExternalPilot,
  submitPolicyPackage,
  transitionExternalAdmission,
  validateExternalAdmission,
} from "./platform/external-governance.js";
import {
  taskStatePilotReportWithAudit,
  taskStatePilotRehearsalWithAudit,
} from "./platform/task-state-pilot.js";

function handleChatMessage(store, payload) {
  return handleChatMessageWithRawKnowledge(
    projectTrustedKnowledgeSearchStore(store),
    payload,
  );
}

function runKnowledgeSearch(store, query, meta) {
  return runKnowledgeSearchWithRawKnowledge(
    projectTrustedKnowledgeSearchStore(store),
    query,
    meta,
  );
}

const dataDir = fileURLToPath(new URL("../data", import.meta.url));
const storage = createStoreStorage({ dataDir });
const sqliteAggregateMutationSerializer = createFifoSerializer();
const clientErrorRecorder = createClientErrorRecorder();
const loginCaptcha = createLoginCaptchaService();
const loginWindowMs = 10 * 60 * 1000;
const maxLoginAttempts = 5;
const policyMaintenanceIntervalMs = 6 * 60 * 60 * 1000;
const businessInsightEngine = new BusinessInsightEngine();
const businessAlertEngine = new AlertEngine();
const postgresReadResponseCoalescer = new InflightReadResponseCoalescer();
const productionCapacityProfile = resolveProductionCapacityProfile(process.env, {
  productionRequired: isProductionReadinessRequired(process.env),
});
const admissionController = productionCapacityProfile.admissionEnabled
  ? createAdmissionController(productionCapacityProfile.admission, {
      onChange: updateAdmissionSnapshot,
    })
  : null;
if (admissionController) updateAdmissionSnapshot(admissionController.snapshot());
const requestAdmission = createRequestAdmission({
  profile: productionCapacityProfile,
  controller: admissionController,
  authenticate: authenticateAdmissionCredential,
  permissionCheck: hasAdmissionPermission,
  onCompletion: recordAdmissionCompletion,
  onRejection: recordAdmissionRejection,
  logger: structuredLog,
});
let modelProbeCache = null;
let modelProbePending = null;
let postgresAuthService = null;
let postgresAccountManagementService = null;
let postgresOrganizationImportService = null;
let postgresLifecycleService = null;
let postgresOrgOperationsService = null;
let postgresTicketService = null;
let postgresConversationService = null;
let postgresBusinessCaseService = null;
let postgresApprovalService = null;
let postgresTaskOsService = null;
let postgresAiArtifactService = null;
let postgresKnowledgeGovernanceService = null;
let postgresAccountingService = null;
let postgresPlatformService = null;
let postgresTenantCreditService = null;
let postgresConfigurationService = null;
let postgresAgentOrchestrationService = null;
let postgresBootstrapService = null;
let postgresSessionContextService = null;
let postgresConsultationService = null;
let postgresAttachmentService = null;
let postgresOperationalAlertService = null;
let postgresWecomControlService = null;
let postgresWecomCallbackService = null;
async function readStore() {
  const stored = await storage.read();
  if (stored) return normalizeStore(stored);
  if (storage.driver !== "sqlite-structured") {
    const store = createInitialStore();
    await writeStore(store);
    return store;
  }
  return runSqliteAggregateMutationOperation(async () => {
    const current = await storage.read();
    if (current) return normalizeStore(current);
    const store = createInitialStore();
    await writeStore(store);
    return store;
  });
}

async function writeStore(store, options = {}) {
  const persistence = storage.write(store, options);
  await sqliteAggregateMutationSerializer.track(persistence);
}

const port = process.env.PORT || 3001;
const host = process.env.HOST || "127.0.0.1";
const authCookieName = "zhangling_session";
const appOnlyPaths = new Set([
  "/agent/run",
  "/approval/action",
  "/execution/run",
  "/chat/message",
  "/task/generate",
  "/enterprise/status",
  "/enterprise/metrics",
]);

function isAppOnlyPath(pathname) {
  return (
    pathname === "/api" ||
    pathname.startsWith("/api/") ||
    pathname === "/health" ||
    pathname.startsWith("/health/") ||
    appOnlyPaths.has(pathname)
  );
}

function customerMutationProjection(result = {}) {
  const taskId =
    result.task?.id ||
    result.taskOs?.id ||
    result.taskLink?.taskId ||
    result.businessCase?.sourceTaskId ||
    null;
  const projected = {
    ...buildCustomerAnswerEnvelope({
      result,
      requestId: result.requestId,
    }),
    taskId,
    businessCaseId: result.businessCase?.id || null,
    message: result.error
      ? result.message?.content || result.message || result.response || result.error
      : undefined,
  };
  if (result.attachment) {
    projected.attachment = {
      id: result.attachment.id,
      name: result.attachment.name,
      mimeType: result.attachment.mimeType,
      size: result.attachment.size,
      ocrStatus: result.attachment.ocrStatus || null,
      reviewStatus: result.attachment.reviewStatus || null,
      reviewVersion: result.attachment.reviewVersion || null,
      replacesAttachmentId: result.attachment.replacesAttachmentId || null,
    };
  }
  if (result.ticket) {
    projected.ticket = {
      id: result.ticket.id,
      status: result.ticket.status,
      statusLabel: result.ticket.statusLabel || "",
    };
  }
  if (result.businessCase) {
    projected.businessCase = {
      id: result.businessCase.id,
      status: result.businessCase.status,
      businessType: result.businessCase.businessType,
      businessObjectId: result.businessCase.businessObjectId || null,
      sourceTaskId: result.businessCase.sourceTaskId,
      customerConfirmationStatus:
        result.businessCase.customerConfirmationStatus || "pending",
      updatedAt: result.businessCase.updatedAt,
    };
  }
  if (result.businessObject) {
    projected.businessObject = {
      id: result.businessObject.id,
      type: result.businessObject.type,
      status: result.businessObject.status,
      updatedAt: result.businessObject.updatedAt,
    };
  }
  if (result.onboarding) {
    projected.onboarding = {
      state: result.onboarding.state,
      updatedAt: result.onboarding.updatedAt || null,
    };
  }
  return projected;
}

async function runT81CustomerSafeTaskCreation(actor, operation) {
  try {
    return await operation();
  } catch (error) {
    if (
      actor?.role !== "customer"
      || !String(error?.code || "").startsWith("T81_")
    ) {
      throw error;
    }
    const safe = toEnterpriseBillingError();
    const protectedError = new Error(safe.message);
    protectedError.code = safe.code;
    throw protectedError;
  }
}

function sendJson(res, statusCode, payload) {
  sendSerializedJson(res, statusCode, JSON.stringify(payload));
}

function sendSerializedJson(res, statusCode, body) {
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "same-origin",
    "content-security-policy":
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

async function sendCoalescedPostgresRead(
  res,
  credential,
  url,
  input,
  load,
) {
  const body = await postgresReadResponseCoalescer.serialize(
    { credential, route: url.pathname, input },
    load,
  );
  sendSerializedJson(res, 200, body);
}

async function readBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > 3 * 1024 * 1024) {
      throw new Error("REQUEST_BODY_TOO_LARGE");
    }
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new Error("INVALID_JSON_BODY");
  }
}

async function readRawBody(req, maxBytes = 64 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) throw new Error("REQUEST_BODY_TOO_LARGE");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function handleApi(req, res, url) {
  if (await handlePostgresSessionContextApi(req, res, url)) return;
  if (await handlePostgresConversationApi(req, res, url)) return;
  if (await handlePostgresBootstrapApi(req, res, url)) return;
  if (await handlePostgresOperationsReadApi(req, res, url)) return;
  if (
    storage.driver === "postgres" &&
    req.method === "GET" &&
    url.pathname === "/api/public-settings"
  ) {
    sendJson(res, 200, publicSettings({ settings: {} }));
    return;
  }
  if (req.method === "GET" && url.pathname === "/api/health") {
    const storageHealth = await getStorageHealth();
    const readiness = await evaluateRuntimeReadiness(storageHealth);
    const body = {
      ok: readiness.ok,
      status: readiness.status,
      service: "zhangling-ai",
      storage: storage.driver,
      database: sanitizeStorageHealth(storageHealth),
      readiness: readiness.summary,
      dependencies: readiness.dependencies,
    };
    sendJson(res, readiness.ok ? 200 : 503, body);
    return;
  }
  if (req.method === "GET" && url.pathname === "/api/readiness") {
    const storageHealth = await getStorageHealth();
    const readiness = await evaluateRuntimeReadiness(storageHealth);
    if (!storageHealth.ok) {
      sendJson(res, 503, detailedReadinessResponse(readiness));
      return;
    }
    const store = await readStore();
    const actor = getRequestActor(req, store);
    if (rejectPasswordChangeRequired(res, req, store, actor, "readiness"))
      return;
    if (rejectMfaEnrollmentRequired(res, req, store, actor, "readiness"))
      return;
    const context = actor
      ? withRequestContext(buildTrustedAccessContext(store, actor), req)
      : null;
    if (!actor || !hasPermission(context, PERMISSIONS.AUDIT_READ)) {
      sendJson(res, actor ? 403 : 401, {
        error: actor ? "FORBIDDEN" : "UNAUTHORIZED",
      });
      return;
    }
    sendJson(res, readiness.ok ? 200 : 503, detailedReadinessResponse(readiness));
    return;
  }
  if (req.method === "GET" && url.pathname === "/api/metrics") {
    const store = await readStore();
    const actor = getRequestActor(req, store);
    if (rejectPasswordChangeRequired(res, req, store, actor, "metrics")) return;
    if (rejectMfaEnrollmentRequired(res, req, store, actor, "metrics")) return;
    const context = actor
      ? withRequestContext(buildTrustedAccessContext(store, actor), req)
      : null;
    if (!actor || !hasPermission(context, PERMISSIONS.AUDIT_READ)) {
      sendJson(res, actor ? 403 : 401, {
        error: actor ? "FORBIDDEN" : "UNAUTHORIZED",
      });
      return;
    }
    sendJson(res, 200, {
      ok: true,
      metrics: await publishRuntimeMetrics(store, context, req),
    });
    return;
  }
  if (req.method === "GET" && url.pathname === "/api/auth/captcha") {
    sendJson(res, 200, { ok: true, ...loginCaptcha.issue() });
    return;
  }
  if (req.method === "GET" && url.pathname === "/api/export") {
    if (storage.driver === "postgres") {
      sendJson(res, 410, {
        error: "LEGACY_FULL_STORE_EXPORT_DISABLED",
        message: "生产环境不支持全库导出，请使用按机构授权的数据导出。",
      });
      return;
    }
    const store = await readStore();
    const actor = getRequestActor(req, store);
    if (
      rejectPasswordChangeRequired(res, req, store, actor, "sensitive_export")
    )
      return;
    if (rejectMfaEnrollmentRequired(res, req, store, actor, "sensitive_export"))
      return;
    const context = actor
      ? withRequestContext(buildTrustedAccessContext(store, actor), req)
      : null;
    if (!actor || !hasPermission(context, PERMISSIONS.SENSITIVE_EXPORT)) {
      sendJson(res, 403, {
        error: "FORBIDDEN",
        message: "当前账号无权导出数据",
      });
      return;
    }
    const { authSessions, ...backupStore } = store;
    sendJson(res, 200, {
      exportedAt: new Date().toISOString(),
      store: backupStore,
    });
    return;
  }
  if (req.method === "GET" && url.pathname === "/api/bootstrap") {
    const store = await readStore();
    const actor = getRequestActor(req, store);
    if (!actor) {
      sendJson(res, 401, {
        error: "UNAUTHORIZED",
        message: "登录已失效，请重新登录",
      });
      return;
    }
    if (rejectPasswordChangeRequired(res, req, store, actor, "bootstrap"))
      return;
    if (rejectMfaEnrollmentRequired(res, req, store, actor, "bootstrap"))
      return;
    const publicStore = publicStoreForUser(store, actor.id);
    if (actor.role === "admin") {
      const context = withRequestContext(
        buildTrustedAccessContext(store, actor),
        req,
      );
      publicStore.fixedAgents = listFixedAgents(store, context);
      publicStore.agentWorkflows = listAgentWorkflows(store, context);
      publicStore.agentInvocations = listAgentInvocations(store, context, 50);
    }
    sendJson(res, 200, buildBootstrapDTO(publicStore));
    return;
  }
  if (req.method === "GET" && url.pathname === "/api/session/context") {
    const store = await readStore();
    const actor = getRequestActor(req, store);
    if (!actor) {
      sendJson(res, 401, { error: "UNAUTHORIZED", message: "登录已失效，请重新登录" });
      return;
    }
    sendJson(res, 200, buildSessionContext({
      ...actor,
      organizationName: store.organizations?.find((item) => item.id === actor.organizationId)?.name,
      organizationShortName: store.organizations?.find((item) => item.id === actor.organizationId)?.shortName
    }));
    return;
  }
  if (req.method === "GET" && url.pathname === "/api/public-settings") {
    const store = await readStore();
    sendJson(res, 200, publicSettings(store));
    return;
  }
  if (
    req.method === "POST" &&
    url.pathname === "/api/observability/client-errors"
  ) {
    if (storage.driver !== "postgres") {
      sendJson(res, 503, {
        ok: false,
        error: "CLIENT_ERROR_REPORTING_NOT_AVAILABLE",
      });
      return;
    }
    if (
      String(req.headers["content-type"] || "")
        .split(";", 1)[0]
        .trim()
        .toLowerCase() !== "application/json"
    ) {
      sendJson(res, 415, {
        ok: false,
        error: "CONTENT_TYPE_NOT_SUPPORTED",
      });
      return;
    }
    const rawBody = await readRawBody(req, 4096);
    let clientErrorInput = null;
    try {
      clientErrorInput = rawBody ? JSON.parse(rawBody) : {};
    } catch {
      sendJson(res, 400, {
        ok: false,
        error: "CLIENT_ERROR_REPORT_INVALID",
      });
      return;
    }
    const result = await processClientErrorReport({
      credential: requestAuthCredential(req),
      authenticate: (credential) =>
        getPostgresAuthService().then((service) =>
          service.authenticate(credential),
        ),
      recorder: clientErrorRecorder,
      validateContext: validateClientErrorBusinessContext,
      onAccepted: (details) =>
        dispatchAlertsSafely(getRuntimeMetrics({}), {
          ...details,
          requestId: details.requestId,
        }),
      input: clientErrorInput,
      requestId: req.headers["x-request-id"],
      traceId: req.headers["x-trace-id"],
    });
    sendJson(res, result.status, result.body);
    return;
  }
  if (req.method === "GET" && url.pathname.startsWith("/api/sessions/")) {
    const store = await readStore();
    const actor = getRequestActor(req, store);
    if (!actor) {
      sendJson(res, 401, {
        error: "UNAUTHORIZED",
        message: "登录已失效，请重新登录",
      });
      return;
    }
    if (rejectPasswordChangeRequired(res, req, store, actor, "conversation"))
      return;
    if (rejectMfaEnrollmentRequired(res, req, store, actor, "conversation"))
      return;
    const sessionId = decodeURIComponent(
      url.pathname.replace("/api/sessions/", ""),
    );
    const session = store.sessions.find((item) => item.id === sessionId);
    const context = withRequestContext(
      buildTrustedAccessContext(store, actor),
      req,
    );
    const allowed =
      session &&
      session.organizationId === context?.organizationId &&
      canAccessEnterprise(store, context, session.enterpriseId) &&
      (actor.role !== "customer" || session.customerUserId === actor.id);
    if (!allowed) {
      appendAuthorizationAudit(store, {
        context,
        enterpriseId: session?.enterpriseId || null,
        action: "authorization:denied",
        resourceType: "conversation",
        resourceId: sessionId,
        details: { reason: "RESOURCE_SCOPE_DENIED" },
      });
      await writeStore(store);
    }
    sendJson(
      res,
      allowed ? 200 : 404,
      allowed ? { session } : { error: "SESSION_NOT_FOUND" },
    );
    return;
  }

  const body = await readBody(req);
  body.requestId = String(req.headers["x-request-id"] || "").slice(0, 120);
  body.traceId = String(req.headers["x-trace-id"] || body.requestId).slice(0, 120);
  if (
    req.method === "POST" &&
    url.pathname === "/api/auth/login" &&
    !loginCaptcha.verify(body.captchaId, body.captchaCode)
  ) {
    sendJson(res, 401, {
      ok: false,
      error: "CAPTCHA_INVALID",
      message: "验证码错误或已失效",
    });
    return;
  }
  if (await handlePostgresAuthApi(req, res, url, body)) return;
  if (await handlePostgresAccountManagementApi(req, res, url, body)) return;
  if (await handlePostgresOrganizationImportApi(req, res, url, body)) return;
  if (await handlePostgresLifecycleApi(req, res, url, body)) return;
  if (await handlePostgresWecomControlApi(req, res, url, body)) return;
  if (await handlePostgresOrgOperationsApi(req, res, url, body)) return;
  if (await handlePostgresTicketApi(req, res, url, body)) return;
  if (await handlePostgresBusinessCaseApi(req, res, url, body)) return;
  if (await handlePostgresApprovalApi(req, res, url, body)) return;
  if (await handlePostgresAttachmentApi(req, res, url, body)) return;
  if (await handlePostgresConsultationApi(req,res,url,body)) return;
  if (await handlePostgresAgentOrchestrationApi(req, res, url, body)) return;
  if (await handlePostgresTaskOsApi(req, res, url, body)) return;
  if (await handlePostgresAiArtifactApi(req, res, url, body)) return;
  if (await handlePostgresAccountingApi(req, res, url, body)) return;
  if (await handlePostgresKnowledgeGovernanceApi(req, res, url, body)) return;
  if (await handlePostgresConfigurationApi(req, res, url, body)) return;
  if (await handlePostgresTenantCreditApi(req, res, url, body)) return;
  if (await handlePostgresPlatformApi(req, res, url, body)) return;
  if (await handlePostgresOperationalAlertApi(req, res, url, body)) return;
  if (storage.driver === "postgres") {
    sendJson(res, 501, {
      error: "POSTGRES_ROUTE_NOT_MIGRATED",
      message: "该功能暂未开放。",
    });
    return;
  }
  const store = await readStore();
  if (await handleAggregateAttachmentDownloadApi(req, res, url, store)) return;
  const auditIdsBefore = new Set((store.auditLogs || []).map((log) => log.id));
  let result = null;
  let writeOptions = {};
  let pendingAttachmentCommit = null;

  if (req.method === "POST" && url.pathname === "/api/auth/login") {
    const attemptKey = getLoginAttemptKey(req, body.username);
    if (isLoginRateLimited(store, attemptKey)) {
      appendAuthorizationAudit(store, {
        context: null,
        action: "auth:login_blocked",
        resourceType: "authentication",
        result: "denied",
        details: { reason: "LOGIN_RATE_LIMITED" },
      });
      await writeStore(store);
      sendJson(res, 429, {
        error: "LOGIN_RATE_LIMITED",
        message: "登录失败次数过多，请十分钟后重试",
      });
      return;
    }
    result = login(store, body);
    if (result.ok && result.user?.token) {
      setAuthCookie(res, result.user.token, result.user.tokenExpiresAt);
    }
    const attemptResult = recordLoginAttempt(store, attemptKey, result.ok);
    if (attemptResult.locked || attemptResult.unlocked) {
      appendAuthorizationAudit(store, {
        context: null,
        action: attemptResult.locked
          ? "auth:login_locked"
          : "auth:login_unlocked",
        resourceType: "authentication",
        result: attemptResult.locked ? "denied" : "success",
        details: {
          reason: attemptResult.locked
            ? "MAX_LOGIN_ATTEMPTS"
            : "VALID_CREDENTIALS",
        },
      });
    }
    if (!result.ok) {
      appendAuthorizationAudit(store, {
        context: null,
        action: "auth:login_failed",
        resourceType: "authentication",
        result: "denied",
        details: {
          usernameFingerprint: crypto
            .createHash("sha256")
            .update(
              String(body.username || "")
                .trim()
                .toLowerCase(),
            )
            .digest("hex")
            .slice(0, 12),
        },
      });
    }
  } else if (req.method === "POST" && url.pathname === "/api/auth/logout") {
    if (
      !requireAuthenticated(res, req, store, body, {
        allowPasswordChangePending: true,
      })
    )
      return;
    result = logout(store, body.actorId, requestAuthCredential(req));
    clearAuthCookie(res);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/policy-updates/list"
  ) {
    if (!requireAuthenticated(res, req, store, body)) return;
    result = listPolicyUpdateTasks(store, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/auth/change-password"
  ) {
    if (
      !requireAuthenticated(res, req, store, body, {
        allowPasswordChangePending: true,
      })
    )
      return;
    result = changePassword(store, body);
    if (result.ok && result.user?.token) {
      setAuthCookie(res, result.user.token, result.user.tokenExpiresAt);
    }
  } else if (req.method === "POST" && url.pathname === "/api/auth/mfa/setup") {
    if (
      !requireAuthenticated(res, req, store, body, {
        allowPasswordChangePending: false,
        allowMfaEnrollmentPending: true,
      })
    )
      return;
    result = setupMfa(store, body);
  } else if (req.method === "POST" && url.pathname === "/api/auth/mfa/enable") {
    if (
      !requireAuthenticated(res, req, store, body, {
        allowPasswordChangePending: false,
        allowMfaEnrollmentPending: true,
      })
    )
      return;
    result = enableMfa(store, body);
    if (result.ok && result.user?.token)
      setAuthCookie(res, result.user.token, result.user.tokenExpiresAt);
  } else if (req.method === "POST" && url.pathname === "/api/auth/mfa/verify") {
    result = verifyMfaLogin(store, body);
    if (result.ok && result.user?.token)
      setAuthCookie(res, result.user.token, result.user.tokenExpiresAt);
  } else if (
    req.method === "POST" &&
    ["/api/chat/messages", "/chat/message"].includes(url.pathname)
  ) {
    const actor = requirePermission(
      res,
      req,
      store,
      body,
      PERMISSIONS.CONVERSATION_WRITE,
    );
    if (!actor) return;
    if (actor.role === "customer") {
      const session = ensureChatSession(store, body);
      body.sessionId = session.id;
      body.enterpriseId = session.enterpriseId;
      body.accessContext = {
        ...body.accessContext,
        sessionId: session.id,
        enterpriseId: session.enterpriseId,
      };
      result = await runT81CustomerSafeTaskCreation(actor, () => (
        orchestrateTaxAIMessage(
          store,
          body.accessContext,
          body.message,
          () => handleChatMessage(store, body),
        )
      ));
      result.sessionId = session.id;
      result = customerMutationProjection(result);
    } else {
      result = await handleChatMessage(store, body);
    }
  } else if (req.method === "POST" && url.pathname === "/task/generate") {
    const actor = requirePermission(
      res,
      req,
      store,
      body,
      PERMISSIONS.CONVERSATION_WRITE,
    );
    if (!actor) return;
    const session = resolveTaskOsSession(store, actor, body);
    if (!session) {
      sendJson(res, 404, {
        error: "SESSION_NOT_FOUND",
        message: "未找到当前账号可访问的企业会话",
      });
      return;
    }
    body.sessionId = session.id;
    body.enterpriseId = session.enterpriseId;
    body.accessContext = {
      ...body.accessContext,
      sessionId: session.id,
      enterpriseId: session.enterpriseId,
    };
    const message = String(
      body.message || body.input || body.prompt || "",
    ).trim();
    result = await runT81CustomerSafeTaskCreation(actor, () => (
      orchestrateTaxAIMessage(
        store,
        body.accessContext,
        message,
        () => handleChatMessage(store, { ...body, message }),
      )
    ));
    result.taskOs = toTaskOsContract(result.task, store);
    if (actor.role === "customer") result = customerMutationProjection(result);
  } else if (req.method === "GET" && url.pathname === "/enterprise/status") {
    body.enterpriseId =
      url.searchParams.get("enterpriseId") || body.enterpriseId;
    const actor = requireAuthenticated(res, req, store, body);
    if (!actor) return;
    const enterprise = resolveEnterpriseForActor(store, actor, body);
    if (!enterprise) {
      sendJson(res, 404, {
        error: "ENTERPRISE_NOT_FOUND",
        message: "未找到当前账号可访问的企业",
      });
      return;
    }
    result = buildEnterpriseStatusContract(
      store,
      body.accessContext,
      enterprise,
    );
  } else if (req.method === "GET" && url.pathname === "/enterprise/metrics") {
    body.enterpriseId =
      url.searchParams.get("enterpriseId") || body.enterpriseId;
    const actor = requireAuthenticated(res, req, store, body);
    if (!actor) return;
    const enterprise = resolveEnterpriseForActor(store, actor, body);
    if (!enterprise) {
      sendJson(res, 404, {
        error: "ENTERPRISE_NOT_FOUND",
        message: "未找到当前账号可访问的企业",
      });
      return;
    }
    result = buildEnterpriseMetricsContract(
      store,
      body.accessContext,
      enterprise,
    );
  } else if (
    req.method === "GET" &&
    url.pathname === "/api/efficiency/metrics"
  ) {
    const actor = requireAuthenticated(res, req, store, body);
    if (!actor) return;
    result = {
      ok: true,
      metrics: {
        ...buildEfficiencyMetrics(store, body.accessContext),
        taskQueue: queueMetrics({
          taskQueueJobs: (store.taskQueueJobs || []).filter((job) => {
            return (
              job.organizationId === body.accessContext.organizationId &&
              (!job.enterpriseId ||
                body.accessContext.allowedEnterpriseIds.includes(
                  job.enterpriseId,
                ))
            );
          }),
        }),
      },
    };
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/chat/attachments"
  ) {
    const executionReceipt = String(
      body.purpose || "customer_material",
    ).trim() === "execution_receipt";
    const actor = requirePermission(
      res,
      req,
      store,
      body,
      executionReceipt
        ? [
            PERMISSIONS.EXECUTION_MANAGE,
            PERMISSIONS.STANDARD_WORKFLOW_TRANSITION,
          ]
        : PERMISSIONS.CONVERSATION_WRITE,
    );
    if (!actor) return;
    if (executionReceipt) {
      const uploadedReceipt = await uploadAggregateT80ExecutionReceiptAttachment(
        store,
        actor,
        body,
      );
      result = uploadedReceipt.result;
      pendingAttachmentCommit = uploadedReceipt.pendingAttachmentCommit;
    } else {
      if (actor.role !== "customer") {
        sendJson(res, 403, {
          error: "PERMISSION_DENIED",
          message: "仅企业客户可以上传会话资料",
        });
        return;
      }
    const session = ensureChatSession(store, body);
    body.sessionId = session.id;
    body.enterpriseId = session.enterpriseId;
    body.accessContext = {
      ...body.accessContext,
      sessionId: session.id,
      enterpriseId: session.enterpriseId,
    };
    const attachmentContext = {
      ...body.accessContext,
      sessionId: body.sessionId,
      enterpriseId: body.enterpriseId,
    };
    const pendingInvoice = findPendingInvoiceSupplement(
      store,
      attachmentContext,
      session,
    );
    if (pendingInvoice) {
      validateInvoiceSupplementReplacement(
        store,
        pendingInvoice,
        body.replacesAttachmentId,
      );
    }
    const attachment = await saveChatAttachment(body.accessContext, body);
    if (storage.driver === "postgres") {
      try {
        const attachmentRepository = await storage.attachments();
        await attachmentRepository.create({
          ...attachment,
          organizationId: body.accessContext.organizationId,
          enterpriseId: body.accessContext.enterpriseId,
          conversationId: session.id,
          uploadedBy: body.accessContext.actorUserId,
        });
      } catch (error) {
        await deleteChatAttachmentFile(attachment);
        throw error;
      }
    }
    let bookkeeping = null;
    if (pendingInvoice) {
      result = recordInvoiceSupplementAttachment(store, attachmentContext, {
        session,
        invoice: pendingInvoice,
        attachment,
        replacesAttachmentId: body.replacesAttachmentId,
      });
    } else {
      const message = `上传做账附件：${attachment.name}。请生成资料核对、OCR识别和凭证草稿审核任务。`;
      result = await runT81CustomerSafeTaskCreation(actor, () => (
        orchestrateTaxAIMessage(
          store,
          attachmentContext,
          message,
          () => handleChatMessage(store, { ...body, message }),
        )
      ));
      const providerCostTaskId = result?.task?.id || result?.taskLink?.taskId || null;
      if (
        providerCostTaskId &&
        hasPermission(body.accessContext, PERMISSIONS.BOOKKEEPING_CREATE) &&
        hasPermission(body.accessContext, PERMISSIONS.BOOKKEEPING_OCR_RUN)
      ) {
        bookkeeping = await runT81CustomerSafeTaskCreation(actor, () => (
          processBookkeepingAttachment(store, body.accessContext, {
            ...body,
            attachment,
            attachmentId: attachment.id,
            fileName: attachment.name,
            mimeType: attachment.mimeType,
            documentType: body.uploadType || body.documentType || "receipt",
            taskId: providerCostTaskId,
          }, {
            attachmentContentResolver: (storedAttachment) =>
              readChatAttachmentFile(storedAttachment),
          })
        ));
        attachment.ocrStatus =
          bookkeeping.ocrResult?.status || attachment.ocrStatus;
        attachment.voucherDraftId = bookkeeping.voucherDraft?.id || null;
      }
    }
    const uploadedMessage = [...(session?.messages || [])]
      .reverse()
      .find((item) => item.role === "user");
    const messageAttachment = result?.attachment || attachment;
    if (uploadedMessage) uploadedMessage.attachment = messageAttachment;
    recordAggregateAttachmentFact(store, actor, session, {
      ...attachment,
      purpose: "customer_material",
      taskId: result?.task?.id || result?.taskLink?.taskId || null,
      processingStatus: "processed",
    }, body);
    result.attachment = messageAttachment;
    result.bookkeeping = bookkeeping;
    result.sessionId = session.id;
    result = customerMutationProjection(result);
    }
  } else if (
    req.method === "POST" &&
    ["/agent/run", "/api/agent/run"].includes(url.pathname)
  ) {
    const actor = requirePermission(
      res,
      req,
      store,
      body,
      PERMISSIONS.CONVERSATION_WRITE,
    );
    if (!actor) return;
    const session = resolveTaskOsSession(store, actor, body);
    if (!session) {
      sendJson(res, 404, {
        error: "SESSION_NOT_FOUND",
        message: "未找到当前账号可访问的企业会话",
      });
      return;
    }
    body.sessionId = session.id;
    body.enterpriseId = session.enterpriseId;
    body.accessContext = {
      ...body.accessContext,
      sessionId: session.id,
      enterpriseId: session.enterpriseId,
    };
    const message = String(body.message || body.input || "").trim();
    result = await runT81CustomerSafeTaskCreation(actor, () => (
      orchestrateTaxAIMessage(
        store,
        body.accessContext,
        message,
        () => handleChatMessage(store, { ...body, message }),
      )
    ));
    result.taskOs = toTaskOsContract(result.task, store);
    if (actor.role === "customer") result = customerMutationProjection(result);
  } else if (
    req.method === "POST" &&
    ["/approval/action", "/api/approval/action"].includes(url.pathname)
  ) {
    if (
      !requirePermission(res, req, store, body, [
        PERMISSIONS.TICKET_UPDATE,
        PERMISSIONS.INVOICE_REVIEW,
        PERMISSIONS.DECLARATION_REVIEW,
      ])
    )
      return;
    result = runTaskOsApprovalAction(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    ["/execution/run", "/api/execution/run"].includes(url.pathname)
  ) {
    if (!requirePermission(res, req, store, body, PERMISSIONS.EXECUTION_MANAGE))
      return;
    result = await runTaskOsExecution(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/manual-executions/start"
  ) {
    if (!requirePermission(res, req, store, body, PERMISSIONS.EXECUTION_MANAGE))
      return;
    result = startManualExecution(store, body.accessContext, body);
    if (result.rawTask) {
      result.businessObject = createOrSyncBusinessObject(
        store,
        result.rawTask,
        body.accessContext,
      );
      attachBusinessCaseResult(store, result);
    }
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/manual-executions/receipt"
  ) {
    if (!requireManualExecutionMutationPermission(res, req, store, body))
      return;
    result = uploadManualExecutionReceipt(store, body.accessContext, body);
    if (result.rawTask) {
      result.businessObject = createOrSyncBusinessObject(
        store,
        result.rawTask,
        body.accessContext,
      );
      attachBusinessCaseResult(store, result);
    }
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/manual-executions/review"
  ) {
    if (!requireManualExecutionMutationPermission(res, req, store, body))
      return;
    result = reviewManualExecutionReceipt(store, body.accessContext, body);
    if (result.rawTask) {
      result.businessObject = createOrSyncBusinessObject(
        store,
        result.rawTask,
        body.accessContext,
      );
      attachBusinessCaseResult(store, result);
    }
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/manual-executions/list"
  ) {
    if (!requirePermission(res, req, store, body, PERMISSIONS.EXECUTION_MANAGE))
      return;
    result = listManualExecutionEvidence(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    businessCaseCustomerConfirmId(url.pathname)
  ) {
    if (!requireAuthenticated(res, req, store, body)) return;
    body.businessObjectId = businessCaseCustomerConfirmId(url.pathname);
    result = confirmBusinessCaseByCustomer(store, body.accessContext, body);
    attachBusinessCaseResult(store, result);
  } else if (
    req.method === "POST" &&
    businessCaseCustomerDisputeId(url.pathname)
  ) {
    if (!requireAuthenticated(res, req, store, body)) return;
    body.businessObjectId = businessCaseCustomerDisputeId(url.pathname);
    result = disputeBusinessCaseByCustomer(store, body.accessContext, body);
    attachBusinessCaseResult(store, result);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/onboarding/tasks/review"
  ) {
    if (!requirePermission(res, req, store, body, PERMISSIONS.TICKET_UPDATE))
      return;
    result = reviewOnboardingTask(
      store,
      {
        ...body.accessContext,
        enterpriseId: body.enterpriseId,
      },
      body,
    );
    result.businessObject = createOrSyncBusinessObject(
      store,
      result.task,
      body.accessContext,
    );
    const insightContext = {
      ...body.accessContext,
      enterpriseId: result.task.enterpriseId,
    };
    result.businessInsights = businessInsightEngine.analyze(
      store,
      insightContext,
      {
        businessObject: result.businessObject,
      },
    );
    result.businessAlerts = businessAlertEngine.evaluate(
      store,
      insightContext,
      {
        businessObject: result.businessObject,
      },
    );
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/onboarding/tasks/transition"
  ) {
    if (!requirePermission(res, req, store, body, PERMISSIONS.TICKET_UPDATE))
      return;
    result = transitionOnboardingTask(
      store,
      {
        ...body.accessContext,
        enterpriseId: body.enterpriseId,
      },
      body,
    );
    result.businessObject = createOrSyncBusinessObject(
      store,
      result.task,
      body.accessContext,
    );
    const insightContext = {
      ...body.accessContext,
      enterpriseId: result.task.enterpriseId,
    };
    result.businessInsights = businessInsightEngine.analyze(
      store,
      insightContext,
      {
        businessObject: result.businessObject,
      },
    );
    result.businessAlerts = businessAlertEngine.evaluate(
      store,
      insightContext,
      {
        businessObject: result.businessObject,
      },
    );
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/business-alerts/transition"
  ) {
    if (!requirePermission(res, req, store, body, PERMISSIONS.TICKET_UPDATE))
      return;
    result = transitionBusinessAlert(
      store,
      {
        ...body.accessContext,
        enterpriseId: body.enterpriseId,
      },
      body,
    );
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/tenants/list"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    result = listPlatformTenants(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/tenants/upsert"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    result = upsertPlatformTenant(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/tenants/status"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    result = setPlatformTenantStatus(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/plans/list"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    result = listPlans(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/plans/upsert"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    const formalOrganizationId = String(body.organizationId || "").trim();
    const previousBinding = formalOrganizationId
      ? structuredClone((store.tenantPlanBindings || []).find((item) => item.organizationId === formalOrganizationId) || null)
      : null;
    result = upsertPlan(store, body.accessContext, body);
    if (formalOrganizationId && result.plan.status === "active") {
      const currentBinding = (store.tenantPlanBindings || []).find((item) => item.organizationId === formalOrganizationId);
      const needsActivation = previousBinding?.planId !== result.plan.id
        || previousBinding?.billingStatus !== "active";
      if (needsActivation) {
        const activation = activateTenantCreditBilling(store, body.accessContext, {
          organizationId: formalOrganizationId,
          planId: result.plan.id,
          billingEffectiveAt: body.billingEffectiveAt || new Date().toISOString(),
          timeZone: body.timeZone || "Asia/Shanghai",
        });
        result.binding = activation.binding;
      } else {
        result.binding = structuredClone(currentBinding);
      }
      ensureT81PeriodIfActive(store, body.accessContext, {
        organizationId: formalOrganizationId,
      });
    }
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/credits/activate"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    result = activateTenantCreditBilling(store, body.accessContext, body);
    ensureT81PeriodIfActive(store, body.accessContext, {
      organizationId: body.organizationId,
    });
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/credits/disable"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    result = disableTenantCreditBilling(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/credits/top-up"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    result = topUpTenantCredits(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/credits/top-up/reverse"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    result = reverseTopUpCreditBatch(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/credits/reverse"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    result = reverseConsumedRootTaskCredit(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/credits/unknown/resolve"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    result = transitionRootTaskCredit(store, body.accessContext, {
      ...body,
      toStatus: body.resolution,
      manualResolution: true,
    });
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/credits/summary"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    ensureT81PeriodIfActive(store, body.accessContext, {
      organizationId: body.organizationId,
    });
    result = {
      ...getTenantCreditSummary(store, body.accessContext, body),
      userLimits: listTenantUserCreditUsage(store, body.accessContext, body),
    };
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/credits/ledger"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    result = {
      ok: true,
      organizationId: body.organizationId,
      items: listTenantCreditLedger(store, body.accessContext, body),
    };
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/provider-costs/list"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    result = {
      ok: true,
      organizationId: body.organizationId,
      items: listProviderCosts(store, body.accessContext, body),
    };
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/org/credits/summary"
  ) {
    if (!requirePermission(res, req, store, body, PERMISSIONS.AUDIT_READ)) return;
    ensureT81PeriodIfActive(store, body.accessContext);
    result = {
      ...getTenantCreditSummary(store, body.accessContext),
      userLimits: listTenantUserCreditUsage(store, body.accessContext),
    };
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/org/credits/ledger"
  ) {
    if (!requirePermission(res, req, store, body, PERMISSIONS.AUDIT_READ)) return;
    result = {
      ok: true,
      organizationId: body.accessContext.organizationId,
      items: listTenantCreditLedger(store, body.accessContext),
    };
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/org/credits/user-limit"
  ) {
    if (!requirePermission(res, req, store, body, PERMISSIONS.USER_MANAGE)) return;
    result = setTenantUserCreditLimit(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/workbench/credits/me"
  ) {
    const actor = requireAuthenticated(res, req, store, body);
    if (!actor) return;
    if (!canViewWorkbenchCredits(actor, body.accessContext)) {
      const error = new Error("T81_ENTERPRISE_CREDIT_DETAILS_FORBIDDEN");
      error.code = "T81_ENTERPRISE_CREDIT_DETAILS_FORBIDDEN";
      throw error;
    }
    ensureT81PeriodIfActive(store, body.accessContext);
    result = getUserCreditUsage(store, body.accessContext);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/service-templates/list"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    result = listPlatformServiceTemplates(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/service-templates/create"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    result = createPlatformServiceTemplate(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/service-templates/import"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    result = importPlatformServiceTemplates(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/service-templates/save-draft"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    result = savePlatformServiceTemplateDraft(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/service-templates/validate"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    result = validatePlatformServiceTemplate(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/service-templates/test"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    result = testPlatformServiceTemplate(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/service-templates/publish"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    result = publishPlatformServiceTemplate(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/service-templates/rollback"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    result = rollbackPlatformServiceTemplate(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/global-knowledge/list"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    result = listPlatformGlobalKnowledge(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/global-knowledge/drafts"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    result = createPlatformGlobalKnowledgeDraft(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/global-knowledge/initialize-v1"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    result = initializePlatformCommonKnowledgeV1Drafts(store, body.accessContext);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/global-knowledge/update"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    result = updatePlatformGlobalKnowledgeDraft(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/global-knowledge/new-version"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    result = startPlatformGlobalKnowledgeNewVersion(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/global-knowledge/submit"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    result = submitPlatformGlobalKnowledgeForReview(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/global-knowledge/professional-review"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    result = professionallyReviewPlatformGlobalKnowledge(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/global-knowledge/independent-review"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    result = independentlyReviewPlatformGlobalKnowledge(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/global-knowledge/publish"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    result = publishPlatformGlobalKnowledge(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/global-knowledge/rollback"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    result = rollbackPlatformGlobalKnowledge(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/policy-updates/list"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    result = listPolicyGovernance(store, {
      ...body.accessContext,
      permissions: [...new Set([...(body.accessContext.permissions || []), PERMISSIONS.KNOWLEDGE_EDIT])],
    });
  } else if (
    req.method === "POST" &&
    url.pathname.startsWith("/api/platform/external-governance/")
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    const operations = {
      "/api/platform/external-governance/list": listExternalGovernance,
      "/api/platform/external-governance/admissions/save-draft": saveExternalAdmissionDraft,
      "/api/platform/external-governance/admissions/validate": validateExternalAdmission,
      "/api/platform/external-governance/admissions/submit": submitExternalAdmission,
      "/api/platform/external-governance/admissions/publish": publishExternalAdmission,
      "/api/platform/external-governance/admissions/transition": transitionExternalAdmission,
      "/api/platform/external-governance/pilots/save-draft": saveExternalPilotDraft,
      "/api/platform/external-governance/pilots/submit": submitExternalPilot,
      "/api/platform/external-governance/pilots/publish": publishExternalPilot,
      "/api/platform/external-governance/pilots/rollback": rollbackExternalPilot,
      "/api/platform/external-governance/policies/save-draft": savePolicyPackageDraft,
      "/api/platform/external-governance/policies/submit": submitPolicyPackage,
      "/api/platform/external-governance/policies/publish": publishPolicyPackage,
      "/api/platform/external-governance/distributions/start": distributePolicyPackage,
      "/api/platform/external-governance/distributions/retry": retryPolicyDistribution,
      "/api/platform/external-governance/distributions/rollback": rollbackPolicyDistribution,
    };
    const operation = operations[url.pathname];
    if (!operation) {
      sendJson(res, 404, { error: "EXTERNAL_GOVERNANCE_ROUTE_NOT_FOUND" });
      return;
    }
    result = operation(store, platformGovernanceContext(store, body.accessContext), body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/suppliers/list"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    result = listPlatformSuppliers(store, platformGovernanceContext(store, body.accessContext), body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/suppliers/upsert"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    result = upsertPlatformSupplier(store, platformGovernanceContext(store, body.accessContext), body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/suppliers/costs/record"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    result = recordPlatformSupplierCost(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/announcements/list"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    result = listPlatformAnnouncements(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/announcements/save-draft"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    result = savePlatformAnnouncementDraft(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/announcements/submit"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    result = submitPlatformAnnouncement(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/announcements/publish"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    result = publishPlatformAnnouncement(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/announcements/withdraw"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    result = withdrawPlatformAnnouncement(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/rollouts/list"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    result = listPlatformRollouts(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/rollouts/save-draft"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    result = savePlatformRolloutDraft(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/rollouts/validate"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    result = validatePlatformRollout(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/rollouts/submit"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    result = submitPlatformRollout(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/rollouts/publish"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    result = publishPlatformRollout(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/rollouts/rollback"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    result = rollbackPlatformRollout(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/operations/pending"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    result = listPlatformOperationsPending(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/task-state-pilot/report"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    result = taskStatePilotReportWithAudit(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/task-state-pilot/rehearse"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    result = taskStatePilotRehearsalWithAudit(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/tenants/bind-plan"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    const previousBinding = structuredClone((store.tenantPlanBindings || []).find(
      (item) => item.organizationId === String(body.organizationId || "").trim()
    ) || null);
    result = bindPlanToTenant(store, body.accessContext, body);
    if (body.activateCredits === true) {
      const needsActivation = previousBinding?.planId !== String(body.planId || "").trim()
        || previousBinding?.billingStatus !== "active";
      if (needsActivation) {
        const activation = activateTenantCreditBilling(store, body.accessContext, {
          organizationId: body.organizationId,
          planId: body.planId,
          billingEffectiveAt: body.billingEffectiveAt || new Date().toISOString(),
          timeZone: body.timeZone || "Asia/Shanghai",
        });
        result.binding = activation.binding;
      }
      ensureT81PeriodIfActive(store, body.accessContext, {
        organizationId: body.organizationId,
      });
    }
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/branding/get"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    result = getTenantBranding(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/branding/upsert"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    result = upsertTenantBranding(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/branding/assets/upload"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    result = await uploadTenantBrandingAsset(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/agent-configs/list"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    result = listTenantAgentConfigs(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/agent-configs/update"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    result = updateTenantAgentConfig(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/agents/quality"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    result = getPlatformAgentQuality(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/model-health/probe"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    result = { ok: true, probe: await getCachedModelProbe(true) };
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/entry-mappings/list"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    result = listEntryMappings(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/policies/get"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    result = getPlatformPolicies(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/policies/upsert"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    result = upsertPlatformPolicies(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/billing/summary"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    result = getBillingSummary(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/billing/invoices/upsert"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    result = upsertBillingInvoice(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/model-cost/summary"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    result = getModelCostSummary(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/model-cost/rules/upsert"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    result = upsertModelCostRules(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/model-cost/rules/submit"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    result = submitModelCostRule(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/model-cost/rules/review"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    result = reviewModelCostRule(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/model-cost/rules/rollback"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    result = rollbackModelCostRule(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/imports/connectors"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    result = listImportConnectors(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/imports/list"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    result = listImportJobs(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/imports/create"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    result = createImportJob(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/demo-data/reset"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    if (!isDemoDataResetAvailable(process.env)) {
      sendJson(res, 404, { error: "NOT_FOUND", message: "接口不存在" });
      return;
    }
    const shouldExecute = body.execute === true;
    if (
      shouldExecute &&
      String(body.confirmPhrase || "").trim() !== "清空演示数据"
    ) {
      result = {
        ok: false,
        error: "DEMO_DATA_RESET_CONFIRMATION_REQUIRED",
        message: "请输入确认短语:清空演示数据",
      };
    } else {
      result = await performDemoDataReset(store, {
        execute: shouldExecute,
        initialPassword: body.initialPassword,
        period: body.period,
        backupDir:
          process.env.DEMO_RESET_BACKUP_DIR || "/app/backups/demo-reset",
      });
      if (shouldExecute) writeOptions = { replace: true };
    }
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/audit/list"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    result = listPlatformAuditLogs(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/inspections/start"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    result = startPlatformInspection(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/inspections/get"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    result = getPlatformInspection(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/platform/inspections/end"
  ) {
    if (!requirePlatformAdmin(res, req, store, body)) return;
    result = endPlatformInspection(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/org/imports/connectors"
  ) {
    if (!requirePermission(res, req, store, body, PERMISSIONS.ROLE_MANAGE))
      return;
    result = listCustomerImportConnectorsForStore();
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/org/imports/preflight"
  ) {
    if (!requirePermission(res, req, store, body, PERMISSIONS.ROLE_MANAGE))
      return;
    try {
      result = preflightCustomerImportForStore(store, body);
    } catch (error) {
      result = {
        ok: false,
        error: error.code || "ORGANIZATION_IMPORT_FAILED",
        message: organizationImportErrorMessage(error.code),
      };
    }
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/org/imports/commit"
  ) {
    if (!requirePermission(res, req, store, body, PERMISSIONS.ROLE_MANAGE))
      return;
    try {
      result = commitCustomerImportForStore(store, body, createCustomer);
    } catch (error) {
      result = {
        ok: false,
        error: error.code || "ORGANIZATION_IMPORT_FAILED",
        message: organizationImportErrorMessage(error.code),
      };
    }
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/org/imports/list"
  ) {
    if (!requirePermission(res, req, store, body, PERMISSIONS.ROLE_MANAGE))
      return;
    result = listCustomerImportJobsForStore(store, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/org/imports/create"
  ) {
    if (!requirePermission(res, req, store, body, PERMISSIONS.ROLE_MANAGE))
      return;
    sendJson(res, 410, {
      ok: false,
      error: "IMPORT_PREFLIGHT_REQUIRED",
      message: "请先预检导入内容，再确认提交",
    });
    return;
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/org/operations/overview"
  ) {
    if (!requirePermission(res, req, store, body, PERMISSIONS.USER_MANAGE))
      return;
    result = buildOrganizationOperationsSnapshot(store, body.accessContext);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/org/customers/assignment/update"
  ) {
    if (!requirePermission(res, req, store, body, PERMISSIONS.USER_MANAGE))
      return;
    result = assignEnterpriseServiceOwner(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/org/customers/service/update"
  ) {
    if (!requirePermission(res, req, store, body, PERMISSIONS.USER_MANAGE))
      return;
    result = updateEnterpriseServiceProfile(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/org/customers/billing/update"
  ) {
    if (!requirePermission(res, req, store, body, PERMISSIONS.USER_MANAGE))
      return;
    result = updateEnterpriseBillingFacts(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/org/customers/lifecycle/transition"
  ) {
    if (!requirePermission(res, req, store, body, PERMISSIONS.USER_MANAGE))
      return;
    result = transitionEnterpriseCustomerLifecycle(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/org/customers/exceptions/action"
  ) {
    if (!requirePermission(res, req, store, body, PERMISSIONS.EXECUTION_MANAGE))
      return;
    result = actOnEnterpriseServiceException(store, body.accessContext, body);
  } else if (req.method === "POST" && url.pathname === "/api/agents/list") {
    if (!requirePermission(res, req, store, body, PERMISSIONS.AUDIT_READ))
      return;
    result = {
      ok: true,
      agents: listFixedAgents(store, body.accessContext),
      businessCapabilities: listBusinessCapabilities(store, body.accessContext),
      invocations: listAgentInvocations(store, body.accessContext, body.limit),
    };
  } else if (req.method === "POST" && url.pathname === "/api/agents/update") {
    if (!requirePermission(res, req, store, body, PERMISSIONS.ROLE_MANAGE))
      return;
    result = updateFixedAgent(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/agent-workflows/list"
  ) {
    if (!requirePermission(res, req, store, body, PERMISSIONS.AUDIT_READ))
      return;
    result = {
      ok: true,
      workflows: listAgentWorkflows(store, body.accessContext),
    };
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/agent-workflows/save-draft"
  ) {
    if (!requirePermission(res, req, store, body, PERMISSIONS.ROLE_MANAGE))
      return;
    result = saveAgentWorkflowDraft(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/agent-workflows/validate"
  ) {
    if (!requirePermission(res, req, store, body, PERMISSIONS.ROLE_MANAGE))
      return;
    result = validateAgentWorkflow(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/agent-workflows/test"
  ) {
    if (!requirePermission(res, req, store, body, PERMISSIONS.ROLE_MANAGE))
      return;
    result = testAgentWorkflow(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/agent-workflows/publish"
  ) {
    if (!requirePermission(res, req, store, body, PERMISSIONS.ROLE_MANAGE))
      return;
    result = publishAgentWorkflow(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/agent-workflows/rollback"
  ) {
    if (!requirePermission(res, req, store, body, PERMISSIONS.ROLE_MANAGE))
      return;
    result = rollbackAgentWorkflow(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/t80/configuration/list"
  ) {
    if (!requirePermission(res, req, store, body, PERMISSIONS.AUDIT_READ))
      return;
    result = {
      ok: true,
      configuration: listT80TenantConfiguration(store, body.accessContext),
    };
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/t80/configuration/save-draft"
  ) {
    if (!requirePermission(res, req, store, body, PERMISSIONS.ROLE_MANAGE))
      return;
    result = saveT80TenantConfigurationDraft(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/t80/configuration/publish"
  ) {
    if (!requirePermission(res, req, store, body, PERMISSIONS.ROLE_MANAGE))
      return;
    result = publishT80TenantConfiguration(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/t80/configuration/rollback"
  ) {
    if (!requirePermission(res, req, store, body, PERMISSIONS.ROLE_MANAGE))
      return;
    result = rollbackT80TenantConfiguration(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/t80/workflow-executions/transition"
  ) {
    if (
      !requirePermission(
        res,
        req,
        store,
        body,
        PERMISSIONS.STANDARD_WORKFLOW_TRANSITION,
      )
    )
      return;
    result = transitionT80TaxTaskWorkflow(store, body.accessContext, body);
    if (result.task) {
      result.businessObject = createOrSyncBusinessObject(
        store,
        result.task,
        body.accessContext,
      );
      attachBusinessCaseResult(store, result);
    }
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/enterprise-insights/metrics"
  ) {
    if (!requireAuthenticated(res, req, store, body)) return;
    result = {
      ok: true,
      metrics: buildEnterpriseInsightMetrics(store, {
        ...body.accessContext,
        enterpriseId: body.enterpriseId,
      }),
    };
  } else if (req.method === "POST" && url.pathname === "/api/invoices") {
    if (
      !requirePermission(res, req, store, body, [
        PERMISSIONS.INVOICE_CREATE,
        PERMISSIONS.INVOICE_SUPPLEMENT,
      ])
    )
      return;
    if (!requireInvoiceAccess(res, store, body)) return;
    result = createOrUpdateInvoice(store, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/invoice-workflow/drafts"
  ) {
    if (!requirePermission(res, req, store, body, PERMISSIONS.INVOICE_CREATE))
      return;
    result = createInvoiceWorkflowDraft(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/invoice-workflow/update"
  ) {
    if (
      !requirePermission(res, req, store, body, [
        PERMISSIONS.INVOICE_CREATE,
        PERMISSIONS.INVOICE_SUPPLEMENT,
      ])
    )
      return;
    result = updateInvoiceWorkflowDraft(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/invoice-workflow/request-confirmation"
  ) {
    if (!requirePermission(res, req, store, body, PERMISSIONS.INVOICE_CREATE))
      return;
    result = requestCustomerConfirmation(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/invoice-workflow/submit"
  ) {
    if (!requirePermission(res, req, store, body, PERMISSIONS.INVOICE_CREATE))
      return;
    result = submitConfirmedInvoice(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/invoice-workflow/supplement"
  ) {
    if (
      !requirePermission(res, req, store, body, PERMISSIONS.INVOICE_SUPPLEMENT)
    )
      return;
    result = supplementInvoice(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/invoice-workflow/return"
  ) {
    if (!requirePermission(res, req, store, body, PERMISSIONS.INVOICE_REVIEW))
      return;
    result = returnInvoiceForSupplement(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/invoice-workflow/supplement-attachments/review"
  ) {
    if (!requirePermission(res, req, store, body, PERMISSIONS.INVOICE_REVIEW))
      return;
    result = reviewInvoiceSupplementAttachment(
      store,
      body.accessContext,
      body,
    );
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/invoice-workflow/review"
  ) {
    if (!requirePermission(res, req, store, body, PERMISSIONS.INVOICE_REVIEW))
      return;
    result = reviewInvoice(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/invoice-workflow/execute-simulation"
  ) {
    if (
      !requirePermission(
        res,
        req,
        store,
        body,
        PERMISSIONS.INVOICE_EXECUTE_SIMULATION,
      )
    )
      return;
    result = executeInvoiceSimulation(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/invoice-workflow/execute-sandbox"
  ) {
    if (
      !requirePermission(
        res,
        req,
        store,
        body,
        PERMISSIONS.INVOICE_EXECUTE_SIMULATION,
      )
    )
      return;
    result = await executeInvoiceSandbox(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/invoice-workflow/retry"
  ) {
    if (
      !requirePermission(
        res,
        req,
        store,
        body,
        PERMISSIONS.INVOICE_EXECUTE_SIMULATION,
      )
    )
      return;
    result = prepareInvoiceExecutionRetry(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/invoice-workflow/list"
  ) {
    if (!requirePermission(res, req, store, body, PERMISSIONS.INVOICE_CREATE))
      return;
    result = {
      ok: true,
      invoices: listInvoicesForContext(store, body.accessContext),
    };
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/approvals/drafts"
  ) {
    if (!requirePermission(res, req, store, body, PERMISSIONS.INVOICE_CREATE))
      return;
    result = createApprovalDraft(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/approvals/submit"
  ) {
    if (!requireAuthenticated(res, req, store, body)) return;
    result = transitionApproval(store, body.accessContext, {
      ...body,
      toState: "pending_review",
    });
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/approvals/review"
  ) {
    if (!requirePermission(res, req, store, body, PERMISSIONS.INVOICE_REVIEW))
      return;
    result = transitionApproval(store, body.accessContext, {
      ...body,
      toState: body.decision === "reject" ? "rejected" : "approved",
    });
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/approvals/execute-simulation"
  ) {
    if (
      !requirePermission(
        res,
        req,
        store,
        body,
        PERMISSIONS.INVOICE_EXECUTE_SIMULATION,
      )
    )
      return;
    result = simulateApprovedExecution(store, body.accessContext, body);
  } else if (req.method === "POST" && url.pathname === "/api/approvals/list") {
    if (!requireAuthenticated(res, req, store, body)) return;
    const approvals = listApprovalsForContext(store, body.accessContext);
    result = {
      ok: true,
      approvals,
      items: listUnifiedApprovalsForContext(store, body.accessContext),
      total: approvals.length
    };
  } else if (req.method === "POST" && url.pathname === "/api/tickets") {
    const actor = requirePermission(
      res,
      req,
      store,
      body,
      PERMISSIONS.TICKET_CREATE,
    );
    if (!actor) return;
    if (actor.role === "customer") {
      const session = ensureChatSession(store, body);
      body.sessionId = session.id;
      body.enterpriseId = session.enterpriseId;
      body.accessContext = {
        ...body.accessContext,
        sessionId: session.id,
        enterpriseId: session.enterpriseId,
      };
    }
    result = createTicket(store, body);
  } else if (req.method === "POST" && url.pathname === "/api/tickets/assign") {
    if (!requirePermission(res, req, store, body, PERMISSIONS.TICKET_ASSIGN))
      return;
    result = assignTicket(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/tickets/transition"
  ) {
    if (!requirePermission(res, req, store, body, PERMISSIONS.TICKET_UPDATE))
      return;
    result = transitionTicket(store, body.accessContext, body);
  } else if (req.method === "POST" && url.pathname === "/api/tickets/reply") {
    if (
      !requirePermission(res, req, store, body, [
        PERMISSIONS.TICKET_UPDATE,
        PERMISSIONS.CONVERSATION_WRITE,
      ])
    )
      return;
    result = replyTicket(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/task-os/material-reminders/send"
  ) {
    if (
      !requirePermission(res, req, store, body, [
        PERMISSIONS.TICKET_UPDATE,
        PERMISSIONS.CONVERSATION_WRITE,
      ])
    )
      return;
    result = sendMaterialReminder(store, body.accessContext, body);
  } else if (req.method === "POST" && url.pathname === "/api/tickets/list") {
    if (
      !requirePermission(res, req, store, body, PERMISSIONS.CONVERSATION_READ)
    )
      return;
    result = {
      ok: true,
      ...listTicketsForContext(store, body.accessContext, body),
    };
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/declarations/drafts"
  ) {
    if (
      !requirePermission(res, req, store, body, PERMISSIONS.DECLARATION_CREATE)
    )
      return;
    result = createDeclarationDraft(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/declarations/submit"
  ) {
    if (
      !requirePermission(res, req, store, body, PERMISSIONS.DECLARATION_CREATE)
    )
      return;
    result = submitDeclaration(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/declarations/review"
  ) {
    if (
      !requirePermission(res, req, store, body, PERMISSIONS.DECLARATION_REVIEW)
    )
      return;
    result = reviewDeclaration(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/declarations/execute-sandbox"
  ) {
    if (
      !requirePermission(
        res,
        req,
        store,
        body,
        PERMISSIONS.DECLARATION_EXECUTE_SANDBOX,
      )
    )
      return;
    result = await executeDeclarationSandbox(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/declarations/list"
  ) {
    if (
      !requirePermission(res, req, store, body, PERMISSIONS.DECLARATION_CREATE)
    )
      return;
    result = {
      ok: true,
      declarations: listDeclarations(store, body.accessContext),
    };
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/calculations/execute"
  ) {
    if (
      !requirePermission(res, req, store, body, PERMISSIONS.CALCULATION_EXECUTE)
    )
      return;
    result = executeCalculation(store, body.accessContext, body);
  } else if (req.method === "POST" && isAccountingServiceRoute(url.pathname)) {
    const permission = accountingPermissionForRoute(url.pathname);
    if (!permission || !requirePermission(res, req, store, body, permission))
      return;
    result = handleAccountingServiceRoute(
      url.pathname,
      store,
      body.accessContext,
      body,
    );
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/agent-evaluation/metrics"
  ) {
    if (!requireAuthenticated(res, req, store, body)) return;
    result = buildAgentEvaluationMetrics(store, body.accessContext, {
      enterpriseId: body.enterpriseId,
      accountBookId: body.accountBookId,
      period: body.period,
      agentType: body.agentType,
      taskType: body.taskType,
      outcome: body.outcome,
    });
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/bookkeeping/ocr/run"
  ) {
    if (
      !requirePermission(res, req, store, body, PERMISSIONS.BOOKKEEPING_OCR_RUN)
    )
      return;
    const attachmentContentResolver = async (storedAttachment) =>
      readChatAttachmentFile(storedAttachment);
    result = body.documentId
      ? await runBookkeepingOcr(store, body.accessContext, body, {
          attachmentContentResolver,
        })
      : await processBookkeepingAttachment(store, body.accessContext, body, {
          attachmentContentResolver,
        });
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/bookkeeping/vouchers/review"
  ) {
    if (
      !requirePermission(
        res,
        req,
        store,
        body,
        PERMISSIONS.BOOKKEEPING_VOUCHER_REVIEW,
      )
    )
      return;
    result = reviewVoucherDraft(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/bookkeeping/list"
  ) {
    if (
      !requirePermission(res, req, store, body, PERMISSIONS.BOOKKEEPING_CREATE)
    )
      return;
    result = {
      ok: true,
      ...listBookkeepingForContext(store, body.accessContext),
    };
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/bookkeeping/ledger"
  ) {
    if (
      !requirePermission(res, req, store, body, PERMISSIONS.BOOKKEEPING_CREATE)
    )
      return;
    result = getBookkeepingLedger(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/bookkeeping/reports"
  ) {
    if (
      !requirePermission(res, req, store, body, PERMISSIONS.BOOKKEEPING_CREATE)
    )
      return;
    result = generateFinancialReports(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/bookkeeping/close"
  ) {
    if (
      !requirePermission(
        res,
        req,
        store,
        body,
        PERMISSIONS.BOOKKEEPING_VOUCHER_REVIEW,
      )
    )
      return;
    result = closeBookkeepingPeriod(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/tools/knowledge-search"
  ) {
    if (!requireAuthenticated(res, req, store, body)) return;
    if (
      body.enterpriseId &&
      !canAccessEnterprise(store, body.accessContext, body.enterpriseId)
    ) {
      appendAuthorizationAudit(store, {
        context: body.accessContext,
        enterpriseId: body.enterpriseId,
        action: "authorization:denied",
        resourceType: "knowledge_search",
        details: { reason: "ENTERPRISE_SCOPE_DENIED" },
      });
      sendJson(res, 403, {
        error: "FORBIDDEN",
        message: "当前账号无权访问该企业知识",
      });
      return;
    }
    result = runKnowledgeSearch(store, body.query ?? "", {
      sessionId: body.sessionId,
      organizationId: body.organizationId,
      enterpriseId: body.enterpriseId,
      capabilityId: body.capabilityId,
    });
    store.toolCalls.unshift(result.toolCall);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/tools/web-search"
  ) {
    if (!requireAuthenticated(res, req, store, body)) return;
    const taskId = String(body.taskId || "").trim();
    if (!taskId) {
      sendJson(res, 400, {
        error: "T81_PROVIDER_COST_TASK_REQUIRED",
        message: "联网检索必须关联当前任务",
      });
      return;
    }
    const task = (store.taxTasks || []).find(
      (item) =>
        item.id === taskId &&
        item.organizationId === body.accessContext.organizationId,
    );
    if (
      !task ||
      !canAccessEnterprise(store, body.accessContext, task.enterpriseId)
    ) {
      sendJson(res, 403, {
        error: "T81_PROVIDER_COST_TASK_SCOPE_DENIED",
        message: "当前账号无权为该任务执行联网检索",
      });
      return;
    }
    result = await runWebSearch(
      body.query ?? "",
      { sessionId: body.sessionId },
      store.settings,
    );
    if (Array.isArray(result.result?.providerInvocations)) {
      recordProviderInvocations(
        store,
        {
          ...body.accessContext,
          enterpriseId: task.enterpriseId,
          providerRuntimeTrusted: true,
        },
        {
          taskId: task.id,
          enterpriseId: task.enterpriseId,
          invocations: result.result.providerInvocations,
        },
      );
    }
    store.toolCalls.unshift(result.toolCall);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/tools/compliance-check"
  ) {
    if (!requireAuthenticated(res, req, store, body)) return;
    result = runComplianceCheck(body);
    store.toolCalls.unshift(result.toolCall);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/tools/invoice-verify"
  ) {
    if (!requireAuthenticated(res, req, store, body)) return;
    result = runInvoiceVerification(body);
    store.toolCalls.unshift(result.toolCall);
  } else if (req.method === "POST" && url.pathname === "/api/quality/run") {
    if (
      !requirePermission(res, req, store, body, PERMISSIONS.CONVERSATION_READ)
    )
      return;
    result = runQualityCheck(store, body);
    store.qualityReports.unshift(result.report);
  } else if (req.method === "GET" && url.pathname === "/api/knowledge-base") {
    const actor = requirePermission(
      res,
      req,
      store,
      body,
      PERMISSIONS.KNOWLEDGE_EDIT,
    );
    if (!actor) return;
    result = {
      knowledgeBase: store.knowledgeBase.filter((entry) => {
        return (
          entry.scope === "global" ||
          !entry.tenantId ||
          entry.tenantId === actor.tenantId
        );
      }),
    };
  } else if (req.method === "POST" && url.pathname === "/api/knowledge-base") {
    if (!requirePermission(res, req, store, body, PERMISSIONS.KNOWLEDGE_EDIT))
      return;
    result = updateKnowledgeBase(store, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/knowledge-governance/sources"
  ) {
    if (!requirePermission(res, req, store, body, PERMISSIONS.KNOWLEDGE_EDIT)) return;
    result = { ok: true, ...createKnowledgeSource(store, body.accessContext, body) };
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/knowledge-governance/versions"
  ) {
    if (!requirePermission(res, req, store, body, PERMISSIONS.KNOWLEDGE_EDIT)) return;
    result = { ok: true, ...createKnowledgeSourceVersion(store, body.accessContext, body) };
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/knowledge-governance/publish"
  ) {
    if (!requirePermission(res, req, store, body, PERMISSIONS.KNOWLEDGE_PUBLISH)) return;
    result = { ok: true, ...publishKnowledgeSourceVersion(store, body.accessContext, body) };
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/knowledge-governance/rollback"
  ) {
    if (!requirePermission(res, req, store, body, PERMISSIONS.KNOWLEDGE_PUBLISH)) return;
    result = { ok: true, ...rollbackKnowledgeSourceVersion(store, body.accessContext, body) };
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/knowledge-governance/deprecate"
  ) {
    if (!requirePermission(res, req, store, body, PERMISSIONS.KNOWLEDGE_PUBLISH)) return;
    result = { ok: true, ...deprecateKnowledgeSource(store, body.accessContext, body) };
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/knowledge-governance/list"
  ) {
    if (!requirePermission(res, req, store, body, PERMISSIONS.CONVERSATION_READ)) return;
    const enterpriseId = String(body.enterpriseId || "");
    if (enterpriseId && !canAccessEnterprise(store, body.accessContext, enterpriseId)) {
      result = { ok: true, sources: [], total: 0 };
    } else {
      const status = String(body.status || "");
      result = {
        ok: true,
        sources: (store.knowledgeSources || [])
          .filter((source) => source.organizationId === body.accessContext.organizationId)
          .filter((source) => !enterpriseId || source.enterpriseId === enterpriseId)
          .filter((source) => !status || source.status === status)
          .filter((source) => !source.enterpriseId || canAccessEnterprise(store, body.accessContext, source.enterpriseId))
          .map((source) => ({
            ...source,
            versions: (store.knowledgeSourceVersions || [])
              .filter((version) => version.knowledgeSourceId === source.knowledgeSourceId)
              .sort((left, right) => right.versionNo - left.versionNo)
          })),
      };
      result.total = result.sources.length;
    }
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/knowledge-workflow/drafts"
  ) {
    if (!requirePermission(res, req, store, body, PERMISSIONS.KNOWLEDGE_EDIT))
      return;
    result = createKnowledgeDraft(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/knowledge-workflow/update"
  ) {
    if (!requirePermission(res, req, store, body, PERMISSIONS.KNOWLEDGE_EDIT))
      return;
    result = updateKnowledgeDraft(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/knowledge-workflow/publish"
  ) {
    if (
      !requirePermission(res, req, store, body, PERMISSIONS.KNOWLEDGE_PUBLISH)
    )
      return;
    result = publishKnowledgeEntry(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/knowledge-workflow/list"
  ) {
    if (
      !requirePermission(res, req, store, body, PERMISSIONS.CONVERSATION_READ)
    )
      return;
    result = {
      ok: true,
      ...listKnowledgeForContext(store, body.accessContext, body),
    };
  } else if (req.method === "POST" && url.pathname === "/api/audit-logs/list") {
    if (!requirePermission(res, req, store, body, PERMISSIONS.AUDIT_READ))
      return;
    result = {
      ok: true,
      ...listAuditLogsForContext(store, body.accessContext, body),
    };
  } else if (req.method === "POST" && url.pathname === "/api/settings") {
    if (!requirePermission(res, req, store, body, PERMISSIONS.ROLE_MANAGE))
      return;
    result = updateSettings(store, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/integrations/search/status"
  ) {
    if (
      !requirePermission(
        res,
        req,
        store,
        body,
        PERMISSIONS.PROVIDER_CONFIG_MANAGE,
      )
    )
      return;
    result = getSearchIntegrationStatus(store);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/integrations/search/test"
  ) {
    if (
      !requirePermission(
        res,
        req,
        store,
        body,
        PERMISSIONS.PROVIDER_CONFIG_MANAGE,
      )
    )
      return;
    result = await testSearchIntegration(store, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/integrations/sandbox/status"
  ) {
    if (!requirePermission(res, req, store, body, PERMISSIONS.ROLE_MANAGE))
      return;
    result = {
      ok: true,
      integrations: getSandboxIntegrationStatus(
        store.settings?.integrations?.sandboxProviders,
      ),
    };
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/integrations/sandbox/settings"
  ) {
    if (
      !requirePermission(
        res,
        req,
        store,
        body,
        PERMISSIONS.PROVIDER_CONFIG_MANAGE,
      )
    )
      return;
    result = updateProviderSettings(store, body.accessContext, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/executions/cancel"
  ) {
    if (!requirePermission(res, req, store, body, PERMISSIONS.EXECUTION_MANAGE))
      return;
    result = {
      ok: true,
      attempt: cancelPendingExecution(
        store,
        body.accessContext,
        body.executionAttemptId,
      ),
    };
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/executions/manual-reconciliation"
  ) {
    if (!requirePermission(res, req, store, body, PERMISSIONS.EXECUTION_MANAGE))
      return;
    result = {
      ok: true,
      attempt: requireManualReconciliation(
        store,
        body.accessContext,
        body.executionAttemptId,
        body.reason,
      ),
    };
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/executions/reconcile"
  ) {
    if (!requirePermission(res, req, store, body, PERMISSIONS.EXECUTION_MANAGE))
      return;
    result = {
      ok: true,
      ...reconcileExecution(
        store,
        body.accessContext,
        body.executionAttemptId,
        body.outcome,
        body,
      ),
    };
  } else if (req.method === "POST" && url.pathname === "/api/alerts/evaluate") {
    if (!requireOperationalAlertManager(res, req, store, body))
      return;
    result = {
      ok: true,
      alerts: evaluateOperationalAlerts(store, body.accessContext),
    };
  } else if (req.method === "POST" && url.pathname === "/api/alerts/list") {
    if (!requireOperationalAlertManager(res, req, store, body))
      return;
    result = {
      ok: true,
      alerts: listAlerts(store, body.accessContext).map((alert) => ({
        ...alert,
        events: listAlertEvents(store, body.accessContext, alert.id),
      })),
      assignees: listAlertAssignees(store, body.accessContext),
    };
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/alerts/transition"
  ) {
    if (!requireOperationalAlertManager(res, req, store, body))
      return;
    result = transitionAlert(store, body.accessContext, body);
  } else if (req.method === "POST" && url.pathname === "/api/users") {
    if (!requirePermission(res, req, store, body, PERMISSIONS.USER_MANAGE))
      return;
    result = updateUsers(store, body);
  } else if (req.method === "POST" && url.pathname === "/api/customers") {
    if (!requirePermission(res, req, store, body, PERMISSIONS.USER_MANAGE))
      return;
    result = createCustomer(store, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/customers/import"
  ) {
    if (!requirePermission(res, req, store, body, PERMISSIONS.USER_MANAGE))
      return;
    result = importCustomers(store, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/customers/import/review"
  ) {
    if (!requirePermission(res, req, store, body, PERMISSIONS.USER_MANAGE))
      return;
    result = reviewImportedCustomer(store, body);
  } else if (req.method === "POST" && url.pathname === "/api/operators") {
    if (!requirePermission(res, req, store, body, PERMISSIONS.USER_MANAGE))
      return;
    result = createOperator(store, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/operators/remove"
  ) {
    if (!requirePermission(res, req, store, body, PERMISSIONS.USER_MANAGE))
      return;
    result = removeOperator(store, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/policy-updates/run"
  ) {
    if (!requirePermission(res, req, store, body, PERMISSIONS.KNOWLEDGE_EDIT))
      return;
    result = await runPolicyUpdateCollection(store, body);
  } else if (
    req.method === "POST" &&
    url.pathname === "/api/policy-updates/review"
  ) {
    if (
      !requirePermission(res, req, store, body, PERMISSIONS.KNOWLEDGE_PUBLISH)
    )
      return;
    result = reviewPolicyUpdateTask(store, body);
  } else if (req.method === "POST" && url.pathname === "/api/memory/clear") {
    if (!requireAuthenticated(res, req, store, body)) return;
    result = clearMemory(store, body);
  } else if (req.method === "POST" && url.pathname === "/api/memory/list") {
    if (!requirePermission(res, req, store, body, PERMISSIONS.MEMORY_MANAGE))
      return;
    result = listMemory(store, body.accessContext, body);
  } else if (req.method === "POST" && url.pathname === "/api/memory/update") {
    if (!requirePermission(res, req, store, body, PERMISSIONS.MEMORY_MANAGE))
      return;
    result = updateMemory(store, body.accessContext, body);
  } else if (req.method === "POST" && url.pathname === "/api/memory/delete") {
    if (!requirePermission(res, req, store, body, PERMISSIONS.MEMORY_MANAGE))
      return;
    result = deleteMemory(store, body.accessContext, body);
  }

  if (!result) {
    sendJson(res, 404, { error: "API_NOT_FOUND" });
    return;
  }

  enrichNewAuditLogs(
    store,
    auditIdsBefore,
    body.accessContext ||
      (result?.user
        ? withRequestContext(
            buildTrustedAccessContext(store, getActor(store, result.user.id)),
            req,
          )
        : null),
    req,
  );
  try {
    await writeStore(store, writeOptions);
  } catch (error) {
    if (pendingAttachmentCommit) {
      await rollbackAggregateAttachmentCommit(pendingAttachmentCommit).catch(
        (rollbackError) => reportAsyncFailure(
          "attachment_commit_rollback_failed",
          rollbackError,
          {
            requestId: body.requestId,
            traceId: body.traceId,
            attachmentId: pendingAttachmentCommit.id,
          },
        ),
      );
    }
    throw error;
  }
  const responseStatus =
    url.pathname === "/api/auth/login" && result?.ok === false ? 401 : 200;
  sendJson(res, responseStatus, result);
}

async function handlePostgresOperationalAlertApi(req, res, url, body) {
  if (storage.driver !== "postgres" || req.method !== "POST") return false;
  const actions = {
    "/api/alerts/list": "list",
    "/api/alerts/evaluate": "evaluate",
    "/api/alerts/transition": "transition",
  };
  const action = actions[url.pathname];
  if (!action) return false;
  try {
    const service = await getPostgresOperationalAlertService();
    const input = {
      ...body,
      requestId: String(
        req.headers["x-request-id"] || body.requestId || crypto.randomUUID(),
      ).slice(0, 120),
      traceId: String(
        req.headers["x-trace-id"] ||
          body.traceId ||
          req.headers["x-request-id"] ||
          crypto.randomUUID(),
      ).slice(0, 120),
      ipAddress: String(req.socket.remoteAddress || "").slice(0, 120),
      userAgent: String(req.headers["user-agent"] || "").slice(0, 300),
    };
    sendJson(
      res,
      200,
      await service[action](requestAuthCredential(req), input),
    );
  } catch (error) {
    const httpStatus = operationalAlertHttpStatus(error.code, error.httpStatus);
    if (!httpStatus) throw error;
    sendJson(res, httpStatus, {
      error: error.code || "OPERATIONAL_ALERT_OPERATION_FAILED",
      message: operationalAlertErrorMessage(error.code),
    });
  }
  return true;
}

async function getPostgresOperationalAlertService() {
  if (postgresOperationalAlertService) return postgresOperationalAlertService;
  postgresOperationalAlertService = new PostgresOperationalAlertService(
    await storage.operationalAlerts(),
    await getPostgresAuthService(),
  );
  return postgresOperationalAlertService;
}

function operationalAlertErrorMessage(code) {
  const messages = {
    UNAUTHORIZED: "登录已失效，请重新登录",
    PASSWORD_CHANGE_REQUIRED: "首次登录必须修改密码后才能继续",
    PERMISSION_DENIED: "当前账号无权查看或处置运行告警",
    ALERT_NOT_FOUND: "告警不存在或不在当前访问范围",
    ALERT_ACTION_INVALID: "告警操作不受支持",
    ALERT_STATE_INVALID: "告警当前状态不允许该操作",
    ALERT_COMMENT_REQUIRED: "请填写完整的处置说明",
    ALERT_ASSIGNEE_SCOPE_DENIED: "接收人不在当前机构或没有告警处置权限",
    ALERT_ASSIGNEE_UNCHANGED: "接收人与当前负责人相同",
    ALERT_ACTOR_SCOPE_DENIED: "跨机构告警仅支持查看，请由对应机构人员处置",
    ALERT_STATE_CONFLICT: "告警状态已更新，请刷新后重试",
  };
  return messages[code] || "运行告警操作未完成，请刷新后重试";
}

function operationalAlertHttpStatus(code, explicitStatus) {
  const statuses = {
    UNAUTHORIZED: 401,
    PASSWORD_CHANGE_REQUIRED: 403,
    PERMISSION_DENIED: 403,
    ALERT_NOT_FOUND: 404,
    ALERT_ACTION_INVALID: 400,
    ALERT_STATE_INVALID: 409,
    ALERT_COMMENT_REQUIRED: 400,
    ALERT_ASSIGNEE_SCOPE_DENIED: 403,
    ALERT_ASSIGNEE_UNCHANGED: 409,
    ALERT_ACTOR_SCOPE_DENIED: 403,
    ALERT_STATE_CONFLICT: 409,
  };
  if (!Object.hasOwn(statuses, code)) return null;
  return Number(explicitStatus || statuses[code]);
}

async function handlePostgresConversationApi(req, res, url) {
  if (
    storage.driver !== "postgres" ||
    req.method !== "GET" ||
    !url.pathname.startsWith("/api/sessions/")
  )
    return false;
  const conversationId = decodeURIComponent(
    url.pathname.replace("/api/sessions/", ""),
  );
  try {
    const service = await getPostgresConversationService();
    sendJson(
      res,
      200,
      await service.get(requestAuthCredential(req), conversationId),
    );
  } catch (error) {
    sendJson(res, error.httpStatus || 400, {
      error: error.code || "SESSION_READ_FAILED",
      message:
        error.code === "SESSION_NOT_FOUND" ? "未找到当前会话" : "会话加载失败",
    });
  }
  return true;
}

async function getPostgresConversationService() {
  if (postgresConversationService) return postgresConversationService;
  postgresConversationService = new PostgresConversationService(
    await storage.conversations(),
    await getPostgresAuthService(),
  );
  return postgresConversationService;
}

async function handlePostgresBusinessCaseApi(req, res, url, body) {
  if (storage.driver !== "postgres" || req.method !== "POST") return false;
  const confirmId = businessCaseCustomerConfirmId(url.pathname);
  const disputeId = businessCaseCustomerDisputeId(url.pathname);
  if (!confirmId && !disputeId) return false;
  try {
    const service = await getPostgresBusinessCaseService();
    const result = confirmId
      ? await service.confirm(requestAuthCredential(req), confirmId, body)
      : await service.dispute(requestAuthCredential(req), disputeId, body);
    sendJson(res, 200, result);
  } catch (error) {
    const status =
      error.httpStatus || (error.code === "STORE_VERSION_CONFLICT" ? 409 : 400);
    sendJson(res, status, {
      error: error.code || "BUSINESS_CASE_ACTION_FAILED",
      message: businessCaseErrorMessage(error.code),
    });
  }
  return true;
}

async function getPostgresBusinessCaseService() {
  if (postgresBusinessCaseService) return postgresBusinessCaseService;
  postgresBusinessCaseService = new PostgresBusinessCaseService(
    await storage.businessCases(),
    await getPostgresAuthService(),
  );
  return postgresBusinessCaseService;
}

async function handlePostgresApprovalApi(req, res, url, body) {
  if (storage.driver !== "postgres" || req.method !== "POST") return false;
  const actions = {
    "/api/approvals/list": "list",
    "/api/approvals/submit": "submit",
    "/api/approvals/review": "review",
  };
  const action = actions[url.pathname];
  if (!action) return false;
  try {
    const service = await getPostgresApprovalService();
    const credential = requestAuthCredential(req);
    if (action === "list") {
      await sendCoalescedPostgresRead(res, credential, url, body, () =>
        service[action](credential, body),
      );
    } else {
      sendJson(res, 200, await service[action](credential, body));
    }
  } catch (error) {
    sendJson(res, error.httpStatus || 400, {
      error: error.code || "APPROVAL_LIST_FAILED",
      message: approvalErrorMessage(error.code),
    });
  }
  return true;
}

async function getPostgresApprovalService() {
  if (postgresApprovalService) return postgresApprovalService;
  postgresApprovalService = new PostgresApprovalService(
    await storage.approvals(),
    await getPostgresAuthService(),
  );
  return postgresApprovalService;
}

function approvalErrorMessage(code) {
  const messages = {
    UNAUTHORIZED: "登录已失效，请重新登录",
    PASSWORD_CHANGE_REQUIRED: "首次登录必须修改密码后才能继续",
    INVALID_APPROVAL_STATE: "审批状态无效",
    INVALID_PAGE: "页码无效",
    INVALID_PAGE_SIZE: "每页数量无效",
    APPROVAL_NOT_FOUND: "审批事项不存在或无权访问",
    APPROVAL_VERSION_CONFLICT: "审批事项已更新，请刷新后重试",
    ILLEGAL_APPROVAL_TRANSITION: "当前审批状态不能执行该操作",
    SELF_REVIEW_FORBIDDEN: "当前账号没有确认该事项的权限",
    REVIEW_ROLE_REQUIRED: "当前账号没有审批权限",
  };
  return messages[code] || "审批列表加载失败，请刷新后重试";
}

async function handlePostgresTaskOsApi(req, res, url, body) {
  if (storage.driver !== "postgres") return false;
  const action =
    req.method === "POST" && url.pathname === "/api/task-os/tasks/list"
      ? "list"
      : req.method === "POST" && ["/approval/action", "/api/approval/action"].includes(url.pathname)
        ? "approval"
      : req.method === "POST" && url.pathname === "/api/task-os/material-reminders/send"
        ? "materialReminder"
      : req.method === "POST" && url.pathname === "/api/manual-executions/start"
        ? "startExecution"
      : req.method === "POST" && url.pathname === "/api/manual-executions/receipt"
        ? "receipt"
      : req.method === "POST" && url.pathname === "/api/manual-executions/review"
        ? "reviewExecution"
      : req.method === "POST" && url.pathname === "/api/onboarding/tasks/review"
        ? "review"
      : req.method === "POST" &&
            url.pathname === "/api/onboarding/tasks/transition"
          ? "transition"
          : req.method === "POST" &&
              url.pathname === "/api/t80/workflow-executions/transition"
            ? "transitionStandardWorkflow"
          : req.method === "GET" &&
              url.pathname === "/api/task-os/queue/metrics"
            ? "queueMetrics"
            : null;
  if (!action) return false;
  try {
    const service = await getPostgresTaskOsService();
    sendJson(res, 200, await service[action](requestAuthCredential(req), body));
  } catch (error) {
    const errorCode = error.code || "TASK_OS_READ_FAILED";
    const isManualExecutionRequest = url.pathname.startsWith("/api/manual-executions/");
    sendJson(res, error.httpStatus || (isManualExecutionRequest
      ? (manualExecutionHttpStatus(errorCode) ?? 500)
      : 400), {
      error: errorCode,
      message: isManualExecutionRequest
        ? manualExecutionErrorMessage(errorCode)
        : taskOsErrorMessage(errorCode),
    });
  }
  return true;
}

async function handlePostgresBootstrapApi(req, res, url) {
  if (
    storage.driver !== "postgres" ||
    req.method !== "GET" ||
    url.pathname !== "/api/bootstrap"
  )
    return false;
  try {
    const service = await getPostgresBootstrapService();
    sendSerializedJson(res, 200, await service.getSerialized(requestAuthCredential(req)));
  } catch (error) {
    sendJson(res, error.httpStatus || 400, {
      error: error.code || "BOOTSTRAP_FAILED",
      message:
        error.code === "UNAUTHORIZED"
          ? "登录已失效，请重新登录"
          : "工作空间加载失败，请刷新后重试",
    });
  }
  return true;
}
async function handlePostgresSessionContextApi(req, res, url) {
  if (
    storage.driver !== "postgres" ||
    req.method !== "GET" ||
    url.pathname !== "/api/session/context"
  ) return false;
  try {
    if (!postgresSessionContextService) {
      postgresSessionContextService = new PostgresSessionContextService(await getPostgresAuthService());
    }
    sendJson(res, 200, await postgresSessionContextService.get(requestAuthCredential(req)));
  } catch (error) {
    sendJson(res, error.httpStatus || 400, {
      error: error.code || "SESSION_CONTEXT_FAILED",
      message: error.code === "UNAUTHORIZED" ? "登录已失效，请重新登录" : "登录状态读取失败"
    });
  }
  return true;
}
async function getPostgresBootstrapService() {
  if (postgresBootstrapService) return postgresBootstrapService;
  postgresBootstrapService = new PostgresBootstrapService(
    await storage.bootstrap(),
    await getPostgresAuthService(),
  );
  return postgresBootstrapService;
}
async function handlePostgresOperationsReadApi(req, res, url) {
  if (
    storage.driver !== "postgres" ||
    req.method !== "GET" ||
    !["/api/readiness", "/api/metrics"].includes(url.pathname)
  )
    return false;
  try {
    const service = await getPostgresBootstrapService();
    const { actor, store } = await service.loadForPermission(
      requestAuthCredential(req),
      PERMISSIONS.AUDIT_READ,
    );
    if (url.pathname === "/api/metrics") {
      const context = {
        organizationId: actor.organizationId,
        allowedEnterpriseIds: (store.enterprises || []).map((item) => item.id),
      };
      sendJson(res, 200, {
        ok: true,
        metrics: await publishRuntimeMetrics(store, context, req),
      });
    } else {
      const storageHealth = await getStorageHealth();
      const readiness = await evaluateRuntimeReadiness(storageHealth);
      sendJson(res, readiness.ok ? 200 : 503, detailedReadinessResponse(readiness));
    }
  } catch (error) {
    sendJson(res, error.httpStatus || 400, {
      error: error.code || "OPERATIONS_READ_FAILED",
      message:
        error.code === "PERMISSION_DENIED"
          ? "当前账号无权查看运行状态"
          : "运行状态加载失败",
    });
  }
  return true;
}

async function handlePostgresAgentOrchestrationApi(req, res, url, body) {
  if (
    storage.driver !== "postgres" ||
    req.method !== "POST" ||
    !["/task/generate", "/agent/run", "/api/agent/run"].includes(url.pathname)
  )
    return false;
  const message = String(
    body.message || body.input || body.prompt || "",
  ).trim();
  if (detectTaxIntent(message) === "consultation") return false;
  try {
    const service = await getPostgresAgentOrchestrationService();
    sendJson(res, 200, await service.run(requestAuthCredential(req), body));
    return true;
  } catch (error) {
    if (error.code === "AGGREGATE_CHAT_FALLBACK_REQUIRED") return false;
    sendJson(res, error.httpStatus || 400, {
      error: error.code || "AGENT_ORCHESTRATION_FAILED",
      message:
        error.code === "SESSION_NOT_FOUND"
          ? "未找到当前账号可访问的企业会话"
          : "任务生成失败，请刷新后重试",
    });
    return true;
  }
}

async function handlePostgresAttachmentApi(req, res, url, body) {
  if (storage.driver !== "postgres") return false;
  const downloadRoute = /^\/api\/chat\/attachments\/(attachment_[A-Za-z0-9_-]{8,80})\/(download-authorization|content)$/.exec(url.pathname);
  const isUpload = req.method === "POST" && url.pathname === "/api/chat/attachments";
  const isAuthorization = req.method === "POST" && downloadRoute?.[2] === "download-authorization";
  const isContent = req.method === "GET" && downloadRoute?.[2] === "content";
  if (!isUpload && !isAuthorization && !isContent) return false;
  try {
    const service = await getPostgresAttachmentService();
    if (isUpload) {
      sendJson(
        res,
        200,
        await service.upload(requestAuthCredential(req), body),
      );
      return true;
    }
    if (isAuthorization) {
      sendJson(
        res,
        200,
        await service.authorizeDownload(
          requestAuthCredential(req),
          downloadRoute[1],
          {
            requestId: req.headers["x-request-id"],
            traceId: req.headers["x-trace-id"],
          },
        ),
      );
      return true;
    }
    const result = await service.download(
      requestAuthCredential(req),
      String(req.headers["x-attachment-download-grant"] || ""),
      {
        attachmentId: downloadRoute[1],
        requestId: req.headers["x-request-id"],
        traceId: req.headers["x-trace-id"],
      },
    );
    const fileName = String(result.attachment?.name || "attachment")
      .replace(/[\r\n"]/g, "_")
      .slice(0, 160);
    const asciiName = `${String(result.attachment?.id || "attachment").replace(/[^A-Za-z0-9_-]/g, "_")}.${attachmentExtension(result.attachment?.mimeType)}`;
    res.writeHead(200, {
      "content-type": result.attachment?.mimeType || "application/octet-stream",
      "content-disposition": `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(fileName)}`,
      "content-length": result.buffer.length,
      "cache-control": "private, no-store, max-age=0",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'",
      "referrer-policy": "no-referrer",
    });
    res.end(result.buffer);
  } catch (error) {
    const storageHandoff = error.code === "ATTACHMENT_STORAGE_UNAVAILABLE";
    const securityScanHandoff = [
      "ATTACHMENT_SECURITY_CHECK_REJECTED",
      "ATTACHMENT_SECURITY_CHECK_UNAVAILABLE",
    ].includes(error.code);
    const attachmentHandoff = storageHandoff || securityScanHandoff;
    const handoffRecorded =
      attachmentHandoff && error.manualHandoffRecorded === true;
    sendJson(res, error.httpStatus || 400, {
      error: error.code || "ATTACHMENT_UPLOAD_FAILED",
      message:
        error.code === "ATTACHMENT_STORAGE_NOT_ENABLED"
          ? "资料上传暂未开放，请联系财税人员人工提交。"
          : securityScanHandoff
            ? handoffRecorded
              ? "资料安全检查未完成，已转财税人员人工复核，请勿重复提交。"
              : "资料安全检查未完成，请联系财税人员人工提交，请勿重复提交。"
          : storageHandoff
            ? handoffRecorded
              ? "附件服务暂不可用，已转财税人员人工处理，请勿重复提交。"
              : "附件服务暂不可用，请联系财税人员人工提交，请勿重复提交。"
          : "附件上传或处理失败，请重试。",
      ...(attachmentHandoff
        ? {
            manualHandoffRequired: true,
            manualHandoffRecorded: handoffRecorded,
            ...(handoffRecorded && error.ticketId
              ? { ticketId: error.ticketId }
              : {}),
          }
        : {}),
    });
  }
  return true;
}

async function handleAggregateAttachmentDownloadApi(req, res, url, store) {
  if (storage.driver === "postgres") return false;
  const route = /^\/api\/chat\/attachments\/(attachment_[A-Za-z0-9_-]{8,80})\/(download-authorization|content)$/.exec(
    url.pathname,
  );
  const isAuthorization = req.method === "POST"
    && route?.[2] === "download-authorization";
  const isContent = req.method === "GET" && route?.[2] === "content";
  if (!isAuthorization && !isContent) return false;
  try {
    if (process.env.NODE_ENV === "production"
      || process.env.APP_ENV === "production") {
      throw taskOsMutationError("ATTACHMENT_DOWNLOAD_NOT_CONFIGURED", 503);
    }
    const authenticated = getRequestAuthSession(req, store);
    const actor = authenticated?.actor;
    if (!actor || authenticated?.session?.authenticationLevel !== "full") {
      throw taskOsMutationError("UNAUTHORIZED", 401);
    }
    const context = withRequestContext(
      buildTrustedAccessContext(store, actor, authenticated.session.id),
      req,
    );
    if (!hasPermission(context, PERMISSIONS.CONVERSATION_READ)) {
      throw taskOsMutationError("PERMISSION_DENIED", 403);
    }
    const attachment = (store.chatAttachments || []).find((item) => {
      if (item.id !== route[1]
        || item.organizationId !== context.organizationId
        || !context.allowedEnterpriseIds.includes(item.enterpriseId)) {
        return false;
      }
      if (actor.role !== "customer") return true;
      const conversation = (store.sessions || []).find(
        (session) => session.id === item.conversationId,
      );
      return conversation?.customerUserId === actor.id;
    });
    if (!attachment) {
      throw taskOsMutationError("ATTACHMENT_NOT_FOUND", 404);
    }
    if (attachment.processingStatus !== "processed") {
      throw taskOsMutationError("ATTACHMENT_NOT_READY", 409);
    }
    const signingKey = String(
      process.env.LOCAL_ATTACHMENT_DOWNLOAD_SIGNING_KEY || "",
    );
    if (Buffer.byteLength(signingKey, "utf8") < 32) {
      throw taskOsMutationError("ATTACHMENT_DOWNLOAD_NOT_CONFIGURED", 503);
    }
    const authorizer = createAttachmentDownloadAuthorizer({ signingKey });
    if (isAuthorization) {
      const grant = authorizer.issue({
        attachmentId: attachment.id,
        organizationId: context.organizationId,
        actorUserId: actor.id,
        authSessionId: authenticated.session.id,
      });
      await persistAggregateAttachmentAccessAudit(store, context, attachment, {
        action: "attachment:download_authorized",
        requestId: req.headers["x-request-id"],
        traceId: req.headers["x-trace-id"],
      });
      sendJson(res, 200, {
        ok: true,
        attachment: publicChatAttachment(attachment),
        expiresAt: grant.expiresAt,
        downloadUrl: `/api/chat/attachments/${encodeURIComponent(attachment.id)}/content`,
        downloadGrant: grant.token,
      });
      return true;
    }
    const verified = authorizer.verify(
      String(req.headers["x-attachment-download-grant"] || ""),
      {
        organizationId: context.organizationId,
        actorUserId: actor.id,
        authSessionId: authenticated.session.id,
      },
    );
    if (verified.attachmentId !== attachment.id) {
      throw taskOsMutationError(
        "ATTACHMENT_DOWNLOAD_GRANT_SCOPE_INVALID",
        403,
      );
    }
    const stored = await readChatAttachmentFile(attachment);
    await persistAggregateAttachmentAccessAudit(store, context, attachment, {
      action: "attachment:content_downloaded",
      requestId: req.headers["x-request-id"],
      traceId: req.headers["x-trace-id"],
    });
    const fileName = String(attachment.name || "attachment")
      .replace(/[\r\n"]/g, "_")
      .slice(0, 160);
    const asciiName = `${String(attachment.id).replace(/[^A-Za-z0-9_-]/g, "_")}.${attachmentExtension(attachment.mimeType)}`;
    res.writeHead(200, {
      "content-type": attachment.mimeType || "application/octet-stream",
      "content-disposition": `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(fileName)}`,
      "content-length": stored.buffer.length,
      "cache-control": "private, no-store, max-age=0",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'",
      "referrer-policy": "no-referrer",
    });
    res.end(stored.buffer);
  } catch (error) {
    const status = Number(error.httpStatus || {
      UNAUTHORIZED: 401,
      PERMISSION_DENIED: 403,
      ATTACHMENT_NOT_FOUND: 404,
      ATTACHMENT_NOT_READY: 409,
      ATTACHMENT_DOWNLOAD_GRANT_INVALID: 403,
      ATTACHMENT_DOWNLOAD_GRANT_EXPIRED: 403,
      ATTACHMENT_DOWNLOAD_GRANT_SCOPE_INVALID: 403,
      ATTACHMENT_DOWNLOAD_NOT_CONFIGURED: 503,
      ATTACHMENT_AUDIT_UNAVAILABLE: 503,
    }[error.code] || 500);
    sendJson(res, status, {
      error: status === 500
        ? "ATTACHMENT_DOWNLOAD_FAILED"
        : error.code,
      message: status === 500
        ? "附件下载失败，请稍后重试"
        : error.code,
    });
  }
  return true;
}

async function persistAggregateAttachmentAccessAudit(
  initialStore,
  context,
  attachment,
  { action, requestId, traceId },
) {
  let currentStore = initialStore;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    appendAuthorizationAudit(currentStore, {
      context,
      enterpriseId: attachment.enterpriseId,
      action,
      resourceType: "attachment",
      resourceId: attachment.id,
      result: "success",
      details: {
        traceId: traceId || requestId || null,
        purpose: attachment.purpose || "customer_material",
        taskId: attachment.taskId || null,
        conversationId: attachment.conversationId,
      },
    });
    try {
      await writeStore(currentStore);
      return;
    } catch (error) {
      if (error?.code !== "STORE_VERSION_CONFLICT" || attempt === 2) {
        throw taskOsMutationError("ATTACHMENT_AUDIT_UNAVAILABLE", 503);
      }
      currentStore = await readStore();
    }
  }
}

async function getPostgresAttachmentService() {
  if (postgresAttachmentService) return postgresAttachmentService;
  const signingKey = await resolveCredentialReference(
    process.env.ATTACHMENT_DOWNLOAD_SIGNING_KEY_REF,
    { secretRoot: process.env.P3_SECRET_ROOT },
  );
  const scanProvider = String(
    process.env.ATTACHMENT_SECURITY_SCAN_PROVIDER || "disabled",
  ).trim().toLowerCase();
  const scanValidationEvidence =
    process.env.ATTACHMENT_SECURITY_SCAN_ENABLED === "true" && scanProvider === "clamav"
      ? await resolveCredentialReference(
          process.env.ATTACHMENT_SECURITY_SCAN_PROVIDER_VALIDATION_EVIDENCE_REF,
          { secretRoot: process.env.P3_SECRET_ROOT },
        )
      : "";
  const securityScanner =
    process.env.ATTACHMENT_SECURITY_SCAN_ENABLED === "true"
      && ["clamav", "restricted_file"].includes(scanProvider)
      ? createAttachmentSecurityScanner({
          env: process.env,
          adapters: {
            clamav: createClamAvScannerAdapter({ env: process.env }),
            restricted_file: createRestrictedAttachmentScannerAdapter(),
          },
          validationEvidence: scanValidationEvidence,
        })
      : null;
  const storageProvider = process.env.ATTACHMENT_STORAGE_PROVIDER === "postgres_object_store"
    ? createAttachmentStorageProvider({
        env: process.env,
        adapters: {
          postgres_object_store: await storage.attachmentObjectStore(),
        },
      })
    : null;
  postgresAttachmentService = new PostgresAttachmentService({
    bootstrapRepository: await storage.bootstrap(),
    taskRepository: await storage.taskOs(),
    attachmentRepository: await storage.attachments(),
    authService: await getPostgresAuthService(),
    downloadAuthorizer: signingKey
      ? createAttachmentDownloadAuthorizer({ signingKey })
      : null,
    securityScanner,
    storageProvider,
    fallbackHandler: handleChatMessage,
    ensureSession: ensureChatSession,
    environment: process.env,
  });
  return postgresAttachmentService;
}

function attachmentExtension(mimeType) {
  if (mimeType === "application/pdf") return "pdf";
  if (mimeType === "image/png") return "png";
  if (mimeType === "image/jpeg") return "jpg";
  return "bin";
}

async function handlePostgresConsultationApi(req, res, url, body) {
  const isHandoff = url.pathname === "/api/tickets";
  if (
    storage.driver !== "postgres" ||
    req.method !== "POST" ||
    (!isHandoff && !["/api/chat/messages", "/chat/message"].includes(url.pathname))
  )
    return false;
  if (isHandoff) {
    try {
      const consultationService = await getPostgresConsultationService();
      sendJson(res, 200, await consultationService.handoff(requestAuthCredential(req), body));
    } catch (error) {
      sendJson(res, error.httpStatus || 400, {
        error: error.code || "TICKET_CREATE_FAILED",
        message: ticketErrorMessage(error.code),
      });
    }
    return true;
  }
  const message = String(body.message || body.input || "").trim();
  if (!message) return false;
  try {
    const [consultationService, agentService] = await Promise.all([
      getPostgresConsultationService(),
      getPostgresAgentOrchestrationService(),
    ]);
    sendJson(
      res,
      200,
      await runPostgresChatMessage({
        token: requestAuthCredential(req),
        input: body,
        detectIntent: detectTaxIntent,
        consultationService,
        agentService,
      }),
    );
    return true;
  } catch (error) {
    sendJson(res, error.httpStatus || 400, {
      error: error.code || "CONSULTATION_FAILED",
      message: "咨询处理失败，请刷新后重试",
    });
    return true;
  }
}
async function getPostgresConsultationService(){if(postgresConsultationService)return postgresConsultationService;postgresConsultationService=new PostgresConsultationService(await storage.bootstrap(),await storage.taskOs(),await getPostgresAuthService(),handleChatMessage,ensureChatSession);return postgresConsultationService;}

async function getPostgresAgentOrchestrationService() {
  if (postgresAgentOrchestrationService)
    return postgresAgentOrchestrationService;
  postgresAgentOrchestrationService = new PostgresAgentOrchestrationService(
    await storage.taskOs(),
    await getPostgresAuthService(),
  );
  return postgresAgentOrchestrationService;
}

async function getPostgresTaskOsService() {
  if (postgresTaskOsService) return postgresTaskOsService;
  postgresTaskOsService = new PostgresTaskOsService(
    await storage.taskOs(),
    await getPostgresAuthService(),
    runTaskOsApprovalAction,
    { start: startManualExecution, receipt: uploadManualExecutionReceipt, review: reviewManualExecutionReceipt },
  );
  return postgresTaskOsService;
}

async function validateClientErrorBusinessContext(actor, requested = {}) {
  const taskId = normalizeCorrelationId(requested.taskId);
  const enterpriseId = normalizeCorrelationId(requested.enterpriseId);
  const context = {
    actorId: actor.id,
    organizationId: actor.organizationId,
    roles: actor.roles,
    permissions: actor.permissions,
  };
  if (taskId) {
    const repository = await storage.taskOs();
    const store = await repository.loadMutationStore(context, taskId);
    const task = store.taxTasks?.find((item) => item.id === taskId);
    if (!task || (enterpriseId && task.enterpriseId !== enterpriseId)) return null;
    return {
      taskId: task.id,
      enterpriseId: task.enterpriseId,
    };
  }
  if (!enterpriseId) return null;
  const store = await (await storage.bootstrap()).load(actor);
  const enterprise = store.enterprises?.find((item) => item.id === enterpriseId);
  return enterprise
    ? { taskId: "", enterpriseId: enterprise.id }
    : null;
}

function taskOsErrorMessage(code) {
  const messages = {
    UNAUTHORIZED: "登录已失效，请重新登录",
    PASSWORD_CHANGE_REQUIRED: "首次登录必须修改密码后才能继续",
    INVALID_PAGE: "页码无效",
    INVALID_PAGE_SIZE: "每页数量无效",
    INVALID_TASK_STATUS: "任务状态无效",
    TASK_VERSION_CONFLICT: "任务已由其他人员更新，请刷新后重试",
    TASK_STATE_V2_ACTION_UNSUPPORTED: "当前任务需按新版流程继续办理",
    MATERIAL_REMINDER_IDEMPOTENCY_KEY_INVALID: "提醒请求标识无效，请重新发起",
    MATERIAL_REMINDER_IDEMPOTENCY_CONFLICT: "相同提醒请求已用于其他事项",
    MATERIAL_REMINDER_TASK_NOT_COLLECTING: "当前事项不在资料收集阶段",
    MATERIAL_REMINDER_CONVERSATION_NOT_FOUND: "未找到该客户可接收提醒的工作台会话",
    MATERIAL_REMINDER_CONVERSATION_AMBIGUOUS: "该客户存在多个接收会话，请先从具体客户会话发送",
    T80_WORKFLOW_EXECUTION_NOT_FOUND: "标准工作流任务不存在或无权访问",
    T80_WORKFLOW_EXECUTION_VERSION_CONFLICT: "任务已由其他人员更新，请刷新后重试",
    T80_WORKFLOW_ACTOR_ROLE_FORBIDDEN: "当前账号不能使用所选业务责任角色",
    T80_ACCOUNTING_SERVICE_ACTOR_REQUIRED: "正式账务写入只能由 Accounting Service 发起",
    T80_IDEMPOTENCY_KEY_REUSE_CONFLICT: "相同幂等键已用于不同任务载荷",
    T80_EXTERNAL_AUTHORIZATION_CONFLICT: "外部授权首次记录不可替换",
    T80_EXTERNAL_AUTHORIZATION_EXPIRED: "外部授权已过期，请重新授权后再办理",
    T80_RECEIPT_CONFLICT: "办理回执首次记录不可替换",
    T80_RECEIPT_REVIEW_CONFLICT: "回执复核人首次记录不可替换",
    T80_RECEIPT_AUTHORIZATION_MISMATCH: "办理回执与当前外部授权不一致",
    T80_RECEIPT_EVIDENCE_NOT_FOUND: "回执证据不存在或不属于当前任务",
    T80_RECEIPT_EVIDENCE_CONFLICT: "回执证据标识存在冲突",
    T80_RECEIPT_EVIDENCE_INVALID: "回执证据不完整、未受信或未形成有效结果",
    T80_RECEIPT_EVIDENCE_TIME_INVALID: "回执证据时间无效或晚于当前受信操作时间",
    T80_RECEIPT_EVIDENCE_PERIOD_MISMATCH: "回执证据所属期与当前任务不一致",
    T80_RECEIPT_EVIDENCE_STATUS_CONFLICT: "回执证据已处于不允许当前操作的状态",
    T80_PROTECTED_ACTION_STATUS_CONFLICT: "当前任务状态不允许首次写入受保护证据",
    T80_COMPLETION_STATUS_CONFLICT: "当前任务状态不允许完成",
  };
  return messages[code] || "工作事项加载失败，请刷新后重试";
}

async function handlePostgresAiArtifactApi(req, res, url, body) {
  if (storage.driver !== "postgres" || req.method !== "POST") return false;
  const actions = {
    "/api/ai-artifacts/list": "list",
    "/api/ai-artifacts/review": "review",
  };
  const action = actions[url.pathname];
  if (!action) return false;
  try {
    const service = await getPostgresAiArtifactService();
    sendJson(res, 200, await service[action](requestAuthCredential(req), body));
  } catch (error) {
    sendJson(
      res,
      error.httpStatus || (error.code === "STORE_VERSION_CONFLICT" ? 409 : 400),
      {
        error: error.code || "AI_ARTIFACT_ACTION_FAILED",
        message: aiArtifactErrorMessage(error.code),
      },
    );
  }
  return true;
}

async function getPostgresAiArtifactService() {
  if (postgresAiArtifactService) return postgresAiArtifactService;
  postgresAiArtifactService = new PostgresAiArtifactService(
    await storage.aiArtifacts(),
    await getPostgresAuthService(),
  );
  return postgresAiArtifactService;
}

function aiArtifactErrorMessage(code) {
  const messages = {
    UNAUTHORIZED: "登录已失效，请重新登录",
    PASSWORD_CHANGE_REQUIRED: "首次登录必须修改密码后才能继续",
    PERMISSION_DENIED: "当前账号没有 AI 产物审核权限",
    AI_ARTIFACT_NOT_FOUND: "AI 产物不存在或无权访问",
    AI_ARTIFACT_REVIEW_NOT_ALLOWED: "当前状态不能审核",
    AI_ARTIFACT_SELF_REVIEW_FORBIDDEN: "当前账号没有确认该 AI 建议的权限",
    INVALID_AI_ARTIFACT_REVIEW_DECISION: "审核决定无效",
    REQUIRED_AI_ARTIFACT_MODIFICATION_REASON: "修改 AI 内容时必须填写修改原因",
    STORE_VERSION_CONFLICT: "AI 产物已更新，请刷新后重试",
  };
  return messages[code] || "AI 产物操作失败，请刷新后重试";
}

async function handlePostgresAccountingApi(req, res, url, body) {
  if (
    storage.driver !== "postgres" ||
    req.method !== "POST" ||
    (!POSTGRES_ACCOUNTING_READ_ROUTES.has(url.pathname) &&
      !POSTGRES_ACCOUNTING_WRITE_ROUTES.has(url.pathname))
  ) {
    return false;
  }
  try {
    const service = await getPostgresAccountingService();
    const credential = requestAuthCredential(req);
    if (POSTGRES_ACCOUNTING_READ_ROUTES.has(url.pathname)) {
      await sendCoalescedPostgresRead(res, credential, url, body, () =>
        service.handle(url.pathname, credential, body),
      );
    } else {
      sendJson(
        res,
        200,
        await service.handle(url.pathname, credential, body),
      );
    }
  } catch (error) {
    const errorCode = error.code || "ACCOUNTING_READ_FAILED";
    sendJson(res, error.httpStatus || accountingHttpStatus(errorCode) || 400, {
      error: errorCode,
      message: accountingNativeErrorMessage(error.code),
    });
  }
  return true;
}

async function getPostgresAccountingService() {
  if (postgresAccountingService) return postgresAccountingService;
  postgresAccountingService = new PostgresAccountingService(
    await storage.accounting(),
    await getPostgresAuthService(),
  );
  return postgresAccountingService;
}

function accountingNativeErrorMessage(code) {
  const messages = {
    UNAUTHORIZED: "登录已失效，请重新登录",
    PASSWORD_CHANGE_REQUIRED: "首次登录必须修改密码后才能继续",
    PERMISSION_DENIED: "当前账号无权查看账务数据",
    ENTERPRISE_NOT_FOUND: "客户不存在或无权访问",
    ACCOUNT_BOOK_NOT_FOUND: "账套不存在或无权访问",
    INVALID_ENTERPRISE_ID: "客户标识无效",
    INVALID_ACCOUNT_BOOK_ID: "账套标识无效",
  };
  return messages[code] || "账务数据加载失败，请刷新后重试";
}

async function handlePostgresConfigurationApi(req, res, url, body) {
  if (storage.driver !== "postgres" || req.method !== "POST") return false;
  const actions = {
    "/api/agents/list": "listAgents",
    "/api/agents/update": "updateAgent",
    "/api/agent-workflows/list": "listWorkflows",
    "/api/agent-workflows/save-draft": "saveWorkflowDraft",
    "/api/agent-workflows/validate": "validateWorkflow",
    "/api/agent-workflows/test": "testWorkflow",
    "/api/agent-workflows/publish": "publishWorkflow",
    "/api/agent-workflows/rollback": "rollbackWorkflow",
    "/api/knowledge-workflow/list": "listKnowledge",
    "/api/knowledge-workflow/drafts": "createKnowledge",
    "/api/knowledge-workflow/update": "updateKnowledge",
    "/api/knowledge-workflow/publish": "publishKnowledge",
    "/api/policy-updates/list": "listPolicyUpdates",
    "/api/policy-updates/run": "runPolicyUpdate",
    "/api/policy-updates/review": "reviewPolicyUpdate",
    "/api/professional-governance/list": "listProfessionalGovernance",
    "/api/professional-governance/industry-packs/save-draft": "saveIndustryKnowledgePack",
    "/api/professional-governance/industry-packs/submit": "submitIndustryKnowledgePack",
    "/api/professional-governance/industry-packs/publish": "publishIndustryKnowledgePack",
    "/api/professional-governance/annual-tasks/save-draft": "saveAnnualTaskTemplate",
    "/api/professional-governance/annual-tasks/submit": "submitAnnualTaskTemplate",
    "/api/professional-governance/annual-tasks/publish": "publishAnnualTaskTemplate",
    "/api/professional-governance/sops/save-draft": "saveInstitutionSop",
    "/api/professional-governance/sops/validate": "validateInstitutionSop",
    "/api/professional-governance/sops/submit": "submitInstitutionSop",
    "/api/professional-governance/sops/publish": "publishInstitutionSop",
    "/api/professional-governance/risk-cases/save-draft": "saveRiskCase",
    "/api/professional-governance/risk-cases/submit": "submitRiskCase",
    "/api/professional-governance/risk-cases/publish": "publishRiskCase",
    "/api/professional-governance/feedback": "recordProfessionalFeedback",
    "/api/t80/configuration/list": "listT80Configuration",
    "/api/t80/configuration/save-draft": "saveT80ConfigurationDraft",
    "/api/t80/configuration/publish": "publishT80Configuration",
    "/api/t80/configuration/rollback": "rollbackT80Configuration",
    "/api/integrations/search/status": "getSearchIntegrationStatus",
    "/api/integrations/search/test": "testSearchIntegration",
  };
  const action = actions[url.pathname];
  if (!action) return false;
  try {
    const service = await getPostgresConfigurationService();
    sendJson(res, 200, await service.execute(requestAuthCredential(req), action, body));
  } catch (error) {
    const requestCode = error.code || "CONFIGURATION_REQUEST_FAILED";
    const code = url.pathname.startsWith("/api/t80/configuration/")
      && requestCode === "STORE_VERSION_CONFLICT"
      ? "T80_CONFIGURATION_VERSION_CONFLICT"
      : requestCode;
    const status = error.httpStatus
      || (code === "KNOWLEDGE_VERSION_CONFLICT" || code === "STORE_VERSION_CONFLICT" || code === "PROFESSIONAL_VERSION_CONFLICT" || code === "POLICY_VERSION_CONFLICT" || code === "T80_CONFIGURATION_VERSION_CONFLICT" ? 409 : 400);
    sendJson(res, status, {
      error: code,
      message: url.pathname.startsWith("/api/t80/configuration/")
        ? t80ConfigurationErrorMessage(code)
        : configurationErrorMessage(code),
    });
  }
  return true;
}

async function handlePostgresKnowledgeGovernanceApi(req, res, url, body) {
  if (storage.driver !== "postgres" || req.method !== "POST") return false;
  const actions = {
    "/api/knowledge-governance/list": "list",
    "/api/knowledge-governance/sources": "create",
    "/api/knowledge-governance/versions": "createVersion",
    "/api/knowledge-governance/publish": "publish",
    "/api/knowledge-governance/rollback": "rollback",
    "/api/knowledge-governance/deprecate": "deprecate",
  };
  const action = actions[url.pathname];
  if (!action) return false;
  try {
    const service = await getPostgresKnowledgeGovernanceService();
    sendJson(res, 200, await service.execute(requestAuthCredential(req), action, body));
  } catch (error) {
    const code = error.code || "KNOWLEDGE_GOVERNANCE_REQUEST_FAILED";
    const status = error.httpStatus
      || (code.includes("CONFLICT") ? 409 : code === "UNAUTHORIZED" ? 401 : 400);
    sendJson(res, status, { error: code, message: knowledgeGovernanceErrorMessage(code) });
  }
  return true;
}

async function getPostgresKnowledgeGovernanceService() {
  if (postgresKnowledgeGovernanceService) return postgresKnowledgeGovernanceService;
  postgresKnowledgeGovernanceService = new PostgresKnowledgeGovernanceService(
    await storage.knowledgeGovernance(),
    await getPostgresAuthService(),
  );
  return postgresKnowledgeGovernanceService;
}

function knowledgeGovernanceErrorMessage(code) {
  const messages = {
    UNAUTHORIZED: "登录已失效，请重新登录",
    PASSWORD_CHANGE_REQUIRED: "首次登录必须修改密码后才能继续",
    PERMISSION_DENIED: "当前账号无权管理知识库",
    ENTERPRISE_NOT_FOUND: "客户不存在或无权访问",
    KNOWLEDGE_SELF_PUBLISH_FORBIDDEN: "知识编辑人与发布人必须相互独立",
    KNOWLEDGE_CAPABILITY_BINDING_REQUIRED: "发布前必须指定允许使用该知识的业务能力",
    KNOWLEDGE_GLOBAL_SCOPE_FORBIDDEN: "机构知识不能发布为跨机构全局知识",
    KNOWLEDGE_SOURCE_VERSION_CONFLICT: "知识内容已更新，请刷新后重试",
  };
  return messages[code] || "知识治理操作未完成，请检查内容后重试";
}

async function getPostgresConfigurationService() {
  if (postgresConfigurationService) return postgresConfigurationService;
  postgresConfigurationService = new PostgresConfigurationService(
    await storage.platform(),
    await getPostgresAuthService(),
  );
  return postgresConfigurationService;
}

function configurationErrorMessage(code) {
  const messages = {
    UNAUTHORIZED: "登录已失效，请重新登录",
    PASSWORD_CHANGE_REQUIRED: "首次登录必须修改密码后才能继续",
    PERMISSION_DENIED: "当前账号无权管理该配置",
    KNOWLEDGE_SELF_PUBLISH_FORBIDDEN: "知识编辑人与发布人必须相互独立",
    KNOWLEDGE_VERSION_CONFLICT: "知识内容已更新，请刷新后重试",
    STORE_VERSION_CONFLICT: "配置已由其他人员更新，请刷新后重试",
    PROFESSIONAL_VERSION_CONFLICT: "专业配置已由其他人员更新，请刷新后重试",
    PROFESSIONAL_SELF_PUBLISH_FORBIDDEN: "编辑人和提交人不能发布自己的内容",
    PROFESSIONAL_KNOWLEDGE_NOT_USABLE: "引用知识必须已发布、已生效且属于当前机构",
    PROFESSIONAL_SENSITIVE_DATA_FORBIDDEN: "风险案例包含未脱敏的敏感信息",
    PROFESSIONAL_ROLE_SEPARATION_REQUIRED: "经办人与审核角色必须分离",
    POLICY_TASK_NOT_FOUND: "政策任务不存在或不属于当前机构",
    POLICY_VERSION_CONFLICT: "政策任务已由其他人员更新，请刷新后重试",
    POLICY_SELF_REVIEW_FORBIDDEN: "当前账号没有确认发布权限",
    POLICY_OFFICIAL_SOURCE_REQUIRED: "发布前必须保留可核验的政府官网来源",
    POLICY_REGION_REQUIRED: "请填写政策适用地区",
    POLICY_TAX_TYPES_REQUIRED: "请至少选择一个适用税种或业务类别",
    POLICY_EFFECTIVE_FROM_REQUIRED: "请填写政策生效日期",
    POLICY_EFFECTIVE_RANGE_INVALID: "失效日期不能早于生效日期",
    POLICY_DIFFERENCE_REQUIRED: "请说明与现行口径的差异",
    POLICY_SUMMARY_REQUIRED: "请填写人工复核后的政策摘要",
    POLICY_REVIEW_NOTE_REQUIRED: "请填写复核意见或停用原因",
    POLICY_REVIEW_NOT_ALLOWED: "当前状态不能进行政策复核",
    POLICY_DEPRECATE_NOT_ALLOWED: "只有已发布政策可以停用",
  };
  return messages[code] || "配置操作未完成，请检查内容后重试";
}

function t80ConfigurationErrorMessage(code) {
  const messages = {
    UNAUTHORIZED: "登录已失效，请重新登录",
    PASSWORD_CHANGE_REQUIRED: "首次登录必须修改密码后才能继续",
    PERMISSION_DENIED: "当前账号缺少执行该操作的权限",
    T80_CONFIGURATION_VERSION_CONFLICT: "配置已由其他人员更新，请刷新后重试",
    T80_CONFIGURATION_DRAFT_REQUIRED: "请先保存机构配置草稿",
    T80_CONFIGURATION_PUBLISH_REASON_REQUIRED: "请填写配置发布原因",
    T80_CONFIGURATION_ROLLBACK_REASON_REQUIRED: "请填写配置回滚原因",
    T80_CONFIGURATION_ROLLBACK_TARGET_REQUIRED: "请选择要回滚的配置版本",
    T80_CONFIGURATION_ROLLBACK_TARGET_NOT_FOUND: "回滚目标不存在或不属于当前机构",
    T80_CONFIGURATION_ROLLBACK_TARGET_ACTIVE: "所选配置版本已经生效",
    T80_PROTECTED_CONFIGURATION_FIELD: "受保护配置不能修改",
    T80_AGENT_KNOWLEDGE_NOT_AVAILABLE:
      "所选机构知识未发布、已失效或不属于当前机构及能力范围",
    T80_WORKFLOW_VERSION_NOT_SUPPORTED:
      "机构配置绑定的工作流版本不受支持，请联系平台管理员",
    T80_AGENT_CONFIG_VERSION_NOT_SUPPORTED:
      "机构配置绑定的 Agent 版本不受支持，请联系平台管理员",
    T80_PLATFORM_TEMPLATE_VERSION_NOT_SUPPORTED:
      "机构配置绑定的平台模板版本组合不受支持，请联系平台管理员",
  };
  return messages[code] || "T80 配置操作未完成，请检查内容后重试";
}

function t80WorkflowErrorMessage(code) {
  const messages = {
    PERMISSION_DENIED: "当前账号缺少任务操作权限",
    T80_WORKFLOW_EXECUTION_NOT_FOUND: "标准工作流任务不存在或无权访问",
    T80_WORKFLOW_EXECUTION_VERSION_CONFLICT: "任务已由其他人员更新，请刷新后重试",
    T80_WORKFLOW_ACTOR_ROLE_FORBIDDEN: "当前账号不能使用所选业务责任角色",
    T80_ACCOUNTING_SERVICE_ACTOR_REQUIRED: "正式账务写入只能由 Accounting Service 发起",
    T80_IDEMPOTENCY_KEY_REUSE_CONFLICT: "相同幂等键已用于不同任务载荷",
    T80_ACCOUNTING_SERVICE_WRITE_CONFLICT: "正式账务首次写入记录不可替换",
    T80_EXTERNAL_AUTHORIZATION_CONFLICT: "外部授权首次记录不可替换",
    T80_EXTERNAL_AUTHORIZATION_EXPIRED: "外部授权已过期，请重新授权后再办理",
    T80_RECEIPT_CONFLICT: "办理回执首次记录不可替换",
    T80_RECEIPT_REVIEW_CONFLICT: "回执复核人首次记录不可替换",
    T80_RECEIPT_AUTHORIZATION_MISMATCH: "办理回执与当前外部授权不一致",
    T80_RECEIPT_EVIDENCE_NOT_FOUND: "回执证据不存在或不属于当前任务",
    T80_RECEIPT_EVIDENCE_CONFLICT: "回执证据标识存在冲突",
    T80_RECEIPT_EVIDENCE_INVALID: "回执证据不完整、未受信或未形成有效结果",
    T80_RECEIPT_EVIDENCE_TIME_INVALID: "回执证据时间无效或晚于当前受信操作时间",
    T80_RECEIPT_EVIDENCE_PERIOD_MISMATCH: "回执证据所属期与当前任务不一致",
    T80_RECEIPT_EVIDENCE_STATUS_CONFLICT: "回执证据已处于不允许当前操作的状态",
    T80_PROTECTED_ACTION_STATUS_CONFLICT: "当前任务状态不允许首次写入受保护证据",
    T80_COMPLETION_STATUS_CONFLICT: "当前任务状态不允许完成",
    T80_RETRY_LIMIT_EXCEEDED: "已达到最大重试次数，请人工接管",
    T80_CONFIGURATION_SNAPSHOT_REQUIRED: "任务缺少受信配置快照，已停止办理",
    T80_WORKFLOW_VERSION_NOT_SUPPORTED: "任务绑定的工作流版本不受支持，已停止办理",
    T80_AGENT_CONFIG_VERSION_NOT_SUPPORTED: "任务绑定的 Agent 版本不受支持，已停止办理",
    T80_PLATFORM_TEMPLATE_VERSION_NOT_SUPPORTED: "任务绑定的平台模板版本组合不受支持，已停止办理",
    T80_WORKFLOW_VERSION_MISMATCH: "任务快照与工作流身份不一致，已停止办理",
    T80_AGENT_CONFIG_VERSION_MISMATCH: "任务快照与 Agent 身份不一致，已停止办理",
    T80_TASK_EXECUTION_SNAPSHOT_MISMATCH: "任务与执行记录的配置快照不一致，已停止办理",
  };
  return messages[code] || "标准工作流操作未完成，请检查状态后重试";
}

function t80WorkflowHttpStatus(code) {
  if ([
    "T80_WORKFLOW_EXECUTION_NOT_FOUND",
    "T80_STANDARD_WORKFLOW_NOT_FOUND",
  ].includes(code)) return 404;
  if ([
    "T80_WORKFLOW_EXECUTION_VERSION_CONFLICT",
    "STORE_VERSION_CONFLICT",
    "T80_IDEMPOTENCY_KEY_REUSE_CONFLICT",
    "T80_ACCOUNTING_SERVICE_WRITE_CONFLICT",
    "T80_EXTERNAL_AUTHORIZATION_CONFLICT",
    "T80_EXTERNAL_AUTHORIZATION_EXPIRED",
    "T80_RECEIPT_CONFLICT",
    "T80_RECEIPT_REVIEW_CONFLICT",
    "T80_RECEIPT_AUTHORIZATION_MISMATCH",
    "T80_RECEIPT_EVIDENCE_NOT_FOUND",
    "T80_RECEIPT_EVIDENCE_CONFLICT",
    "T80_RECEIPT_EVIDENCE_INVALID",
    "T80_RECEIPT_EVIDENCE_TIME_INVALID",
    "T80_RECEIPT_EVIDENCE_PERIOD_MISMATCH",
    "T80_RECEIPT_EVIDENCE_STATUS_CONFLICT",
    "T80_PROTECTED_ACTION_STATUS_CONFLICT",
    "T80_COMPLETION_STATUS_CONFLICT",
    "T80_RETRY_LIMIT_EXCEEDED",
    "T80_WORKFLOW_EXECUTION_IDENTITY_IMMUTABLE",
    "T80_CONFIGURATION_SNAPSHOT_REQUIRED",
    "T80_WORKFLOW_VERSION_NOT_SUPPORTED",
    "T80_AGENT_CONFIG_VERSION_NOT_SUPPORTED",
    "T80_PLATFORM_TEMPLATE_VERSION_NOT_SUPPORTED",
    "T80_WORKFLOW_VERSION_MISMATCH",
    "T80_AGENT_CONFIG_VERSION_MISMATCH",
    "T80_TASK_EXECUTION_SNAPSHOT_MISMATCH",
  ].includes(code)) return 409;
  if ([
    "T80_WORKFLOW_ACTOR_ROLE_FORBIDDEN",
    "T80_ACCOUNTING_SERVICE_ACTOR_REQUIRED",
    "T80_SELF_REVIEW_FORBIDDEN",
    "T80_RECEIPT_SELF_REVIEW_FORBIDDEN",
  ].includes(code)) return 403;
  if ([
    "T80_TAX_TASK_ID_REQUIRED",
    "T80_TRUSTED_ORGANIZATION_REQUIRED",
    "T80_WORKFLOW_EXECUTION_INVALID",
    "T80_WORKFLOW_ACTION_REQUIRED",
    "T80_WORKFLOW_ACTION_REASON_REQUIRED",
    "T80_WORKFLOW_ACTION_UNSUPPORTED",
    "T80_HUMAN_ACTOR_REQUIRED",
    "T80_HUMAN_ROLE_REQUIRED",
    "T80_HUMAN_USER_ID_REQUIRED",
    "T80_OWNER_REQUIRED",
    "T80_OWNER_ROLE_REQUIRED",
    "T80_WORKFLOW_ROLE_NOT_ALLOWED",
    "T80_INDEPENDENT_REVIEW_ROLE_REQUIRED",
    "T80_REVIEW_NOT_PENDING",
    "T80_REVIEW_REQUIRED",
    "T80_EXTERNAL_AUTHORIZATION_NOT_REQUIRED",
    "T80_EXTERNAL_AUTHORIZATION_REQUIRED",
    "T80_EXTERNAL_AUTHORIZATION_ID_REQUIRED",
    "T80_ACCOUNTING_SERVICE_WRITE_NOT_ALLOWED",
    "T80_ACCOUNTING_SERVICE_WRITE_ID_REQUIRED",
    "T80_ACCOUNTING_SERVICE_WRITE_REQUIRED",
    "T80_RECEIPT_NOT_REQUIRED",
    "T80_RECEIPT_REQUIRED",
    "T80_RECEIPT_ID_REQUIRED",
    "T80_RECEIPT_REVIEW_REQUIRED",
    "T80_RETRY_NOT_ALLOWED",
    "T80_RESTORE_NOT_ALLOWED",
    "T80_REOPEN_NOT_ALLOWED",
    "T80_WORKFLOW_TERMINAL",
    "T80_FIELD_TOO_LONG",
  ].includes(code)) return 400;
  return null;
}

function t81CreditHttpStatus(code) {
  if (!String(code || "").startsWith("T81_")) return null;
  if ([
    "T81_CROSS_TENANT_FORBIDDEN",
    "T81_PLATFORM_ADMIN_REQUIRED",
    "T81_ORGANIZATION_ADMIN_REQUIRED",
    "T81_ENTERPRISE_CREDIT_DETAILS_FORBIDDEN",
    "T81_ENTERPRISE_ACCESS_FORBIDDEN",
    "T81_CREDIT_BALANCE_ACCESS_DENIED",
    "T81_CREDIT_LEDGER_ACCESS_DENIED",
    "T81_PROVIDER_COST_ACCESS_DENIED",
    "T81_USER_USAGE_ACCESS_DENIED",
    "T81_USER_LIMIT_LIST_ACCESS_DENIED",
    "T81_USER_DISABLED",
    "T81_TENANT_SCOPE_REQUIRED",
    "T81_TENANT_SCOPE_DENIED",
  ].includes(code)) return 403;
  if ([
    "T81_ORGANIZATION_NOT_FOUND",
    "T81_PLAN_NOT_FOUND",
    "T81_ENTERPRISE_NOT_FOUND",
    "T81_USER_NOT_FOUND",
    "T81_CREDIT_RESERVATION_NOT_FOUND",
    "T81_CREDIT_BATCH_NOT_FOUND",
    "T81_TOP_UP_REVERSAL_BATCH_NOT_FOUND",
    "T81_BILLING_BINDING_NOT_FOUND",
  ].includes(code)) return 404;
  if ([
    "T81_IDEMPOTENCY_KEY_REUSE_CONFLICT",
    "T81_ROOT_TASK_IDEMPOTENCY_CONFLICT",
    "T81_CREDITS_INSUFFICIENT",
    "T81_BILLING_DISABLED",
    "T81_CREDIT_TRANSITION_INVALID",
    "T81_CREDIT_REVERSAL_NOT_CONSUMED",
    "T81_CREDIT_BALANCE_INVARIANT",
    "T81_USER_CREDIT_LIMIT_EXCEEDED",
    "T81_UNKNOWN_MANUAL_REVIEW_REQUIRED",
    "T81_LINKED_TASK_INVALID",
    "T81_UNKNOWN_LINKED_TASK_INVALID",
    "T81_BILLING_DISABLE_CONFLICT",
    "T81_TOP_UP_REVERSAL_CONFLICT",
    "T81_TOP_UP_REVERSAL_NO_AVAILABLE_CREDITS",
  ].includes(code)) return 409;
  return 400;
}

function t81CreditErrorMessage(code) {
  const messages = {
    T81_CREDITS_INSUFFICIENT: "当前机构可用任务额度不足，请联系平台补充",
    T81_BILLING_DISABLED: "当前套餐已停用，不能新建计费任务",
    T81_USER_CREDIT_LIMIT_EXCEEDED: "本人本周期可用任务额度已用完",
    T81_ENTERPRISE_CREDIT_DETAILS_FORBIDDEN: "企业客户不能查看机构套餐或任务额度明细",
    T81_UNKNOWN_MANUAL_REVIEW_REQUIRED: "该笔额度状态不确定，必须由授权人员人工核对",
    T81_LINKED_TASK_INVALID: "关联根任务不存在或范围不一致，不能完成本次任务消费",
    T81_UNKNOWN_LINKED_TASK_INVALID: "关联根任务不存在或范围不一致，不能确认本次任务消费",
    T81_PLAN_TIER_INVALID: "请选择 Plus、Pro 或 Pro Max 套餐",
    T81_PLAN_TIER_CREDITS_INVALID: "套餐额度与所选档位不一致",
  };
  return messages[code] || code;
}

function manualExecutionErrorMessage(code) {
  const messages = {
    MANUAL_EXECUTION_TASK_NOT_FOUND: "人工办理任务不存在或无权访问",
    MANUAL_EXECUTION_VERSION_REQUIRED: "请刷新任务后再提交",
    MANUAL_EXECUTION_VERSION_CONFLICT: "任务已由其他人员更新，请刷新后重试",
    MANUAL_EXECUTION_APPROVAL_REQUIRED: "人工办理必须先完成受控审批",
    MANUAL_EXECUTION_STATE_INVALID: "当前任务状态不能上传办理回执",
    MANUAL_EXECUTION_RECEIPT_REQUIRED: "请先上传办理回执",
    MANUAL_EXECUTION_EVIDENCE_NOT_FOUND: "办理回执不存在或不属于当前任务",
    MANUAL_EXECUTION_SELF_REVIEW_FORBIDDEN: "当前账号没有确认办理回执的权限",
    MANUAL_EXECUTION_IDEMPOTENCY_REQUIRED: "提交人工办理结果必须携带幂等键",
    MANUAL_EXECUTION_IDEMPOTENCY_CONFLICT: "相同幂等键已用于其他人工办理请求",
    MANUAL_EXECUTION_REVIEW_DECISION_INVALID: "回执复核决定无效",
    EXECUTION_EVIDENCE_RECEIPT_INCOMPLETE: "回执字段不完整，请补齐后再提交复核",
    EXECUTION_EVIDENCE_RECEIPT_INVALID: "回执字段格式不正确，请核对后重试",
    T80_RECEIPT_LEGAL_EFFECT_ATTESTATION_REQUIRED: "请明确确认该回执对应真实办理结果及其法律或业务效果",
    T80_RECEIPT_BUSINESS_RESULT_INVALID: "T80 回执只能绑定已成功的真实办理结果",
    T80_RECEIPT_ATTACHMENT_REQUIRED: "请上传并绑定当前任务的真实办理回执附件",
    T80_RECEIPT_ATTACHMENT_NOT_FOUND: "回执附件不存在、未处理完成或不属于当前任务及经办人",
    T80_RECEIPT_ATTACHMENT_SECURITY_SCAN_REQUIRED: "回执附件尚未通过受信安全检查，已停止绑定或复核",
    T80_RECEIPT_ATTACHMENT_INSPECTION_REQUIRED: "请由当前复核人下载并查阅全部回执附件后再提交复核",
    T80_RECEIPT_EVIDENCE_NOT_FOUND: "回执证据不存在或不属于当前任务",
    T80_RECEIPT_EVIDENCE_INVALID: "回执证据不完整、未受信或未形成有效结果",
    T80_RECEIPT_EVIDENCE_TIME_INVALID: "回执证据时间无效或晚于当前受信操作时间",
    T80_RECEIPT_EVIDENCE_PERIOD_MISMATCH: "回执证据所属期与当前任务不一致",
    T80_RECEIPT_AUTHORIZATION_MISMATCH: "办理回执与当前外部授权不一致",
    T80_RECEIPT_REVIEW_REJECTION_UNSUPPORTED: "T80 回执不能在此入口直接驳回，请通过受控异常处置流程处理",
    T80_RECEIPT_SELF_REVIEW_FORBIDDEN: "当前账号没有确认办理回执的权限",
    T80_WORKFLOW_ACTOR_ROLE_FORBIDDEN: "当前账号不能承担该标准工作流角色",
    T80_STANDARD_WORKFLOW_TRANSITION_REQUIRED: "T80 任务必须通过标准工作流状态机办理",
  };
  return messages[code] || "人工办理操作未完成，请核对任务状态后重试";
}

function manualExecutionHttpStatus(code) {
  if ([
    "MANUAL_EXECUTION_TASK_NOT_FOUND",
    "MANUAL_EXECUTION_EVIDENCE_NOT_FOUND",
  ].includes(code)) return 404;
  if ([
    "PERMISSION_DENIED",
    "MANUAL_EXECUTION_SELF_REVIEW_FORBIDDEN",
    "T80_RECEIPT_SELF_REVIEW_FORBIDDEN",
    "T80_WORKFLOW_ACTOR_ROLE_FORBIDDEN",
    "T80_OWNER_REQUIRED",
  ].includes(code)) return 403;
  if ([
    "MANUAL_EXECUTION_VERSION_CONFLICT",
    "MANUAL_EXECUTION_APPROVAL_REQUIRED",
    "MANUAL_EXECUTION_STATE_INVALID",
    "MANUAL_EXECUTION_RECEIPT_REQUIRED",
    "MANUAL_EXECUTION_ALREADY_REVIEWED",
    "MANUAL_EXECUTION_IDEMPOTENCY_CONFLICT",
    "T80_WORKFLOW_EXECUTION_VERSION_CONFLICT",
    "T80_IDEMPOTENCY_KEY_REUSE_CONFLICT",
    "T80_EXTERNAL_AUTHORIZATION_CONFLICT",
    "T80_EXTERNAL_AUTHORIZATION_EXPIRED",
    "T80_RECEIPT_CONFLICT",
    "T80_RECEIPT_REVIEW_CONFLICT",
    "T80_RECEIPT_ATTACHMENT_NOT_FOUND",
    "T80_RECEIPT_ATTACHMENT_SECURITY_SCAN_REQUIRED",
    "T80_RECEIPT_ATTACHMENT_INSPECTION_REQUIRED",
    "T80_RECEIPT_EVIDENCE_NOT_FOUND",
    "T80_RECEIPT_EVIDENCE_CONFLICT",
    "T80_RECEIPT_EVIDENCE_INVALID",
    "T80_RECEIPT_EVIDENCE_TIME_INVALID",
    "T80_RECEIPT_EVIDENCE_PERIOD_MISMATCH",
    "T80_RECEIPT_EVIDENCE_STATUS_CONFLICT",
    "T80_RECEIPT_AUTHORIZATION_MISMATCH",
    "T80_RECEIPT_REVIEW_REJECTION_UNSUPPORTED",
    "T80_PROTECTED_ACTION_STATUS_CONFLICT",
    "T80_CONFIGURATION_SNAPSHOT_REQUIRED",
    "T80_WORKFLOW_VERSION_NOT_SUPPORTED",
    "T80_AGENT_CONFIG_VERSION_NOT_SUPPORTED",
    "T80_PLATFORM_TEMPLATE_VERSION_NOT_SUPPORTED",
    "T80_WORKFLOW_VERSION_MISMATCH",
    "T80_AGENT_CONFIG_VERSION_MISMATCH",
    "T80_TASK_EXECUTION_SNAPSHOT_MISMATCH",
    "T80_STANDARD_WORKFLOW_TRANSITION_REQUIRED",
  ].includes(code)) return 409;
  if ([
    "MANUAL_EXECUTION_VERSION_REQUIRED",
    "MANUAL_EXECUTION_IDEMPOTENCY_REQUIRED",
    "MANUAL_EXECUTION_REVIEW_DECISION_INVALID",
    "EXECUTION_EVIDENCE_RECEIPT_INCOMPLETE",
    "EXECUTION_EVIDENCE_RECEIPT_INVALID",
    "T80_RECEIPT_LEGAL_EFFECT_ATTESTATION_REQUIRED",
    "T80_RECEIPT_BUSINESS_RESULT_INVALID",
    "T80_RECEIPT_ATTACHMENT_REQUIRED",
    "T80_REVIEW_REQUIRED",
    "T80_EXTERNAL_AUTHORIZATION_REQUIRED",
    "T80_ACCOUNTING_SERVICE_WRITE_REQUIRED",
    "T80_RECEIPT_NOT_REQUIRED",
    "T80_RECEIPT_REQUIRED",
    "T80_RECEIPT_ID_REQUIRED",
    "T80_RECEIPT_REVIEW_REQUIRED",
    "T80_WORKFLOW_ROLE_NOT_ALLOWED",
    "T80_INDEPENDENT_REVIEW_ROLE_REQUIRED",
  ].includes(code)) return 400;
  return null;
}

async function handlePostgresTenantCreditApi(req, res, url, body) {
  if (storage.driver !== "postgres" || req.method !== "POST") return false;
  const actions = {
    "/api/org/credits/summary": "summary",
    "/api/org/credits/ledger": "ledger",
    "/api/org/credits/user-limit": "setUserLimit",
    "/api/workbench/credits/me": "me",
  };
  const action = actions[url.pathname];
  if (!action) return false;
  try {
    const service = await getPostgresTenantCreditService();
    sendJson(
      res,
      200,
      await service[action](requestAuthCredential(req), body),
    );
  } catch (error) {
    const code = error.code || "T81_CREDIT_REQUEST_FAILED";
    const status = error.httpStatus || t81CreditHttpStatus(code) || 500;
    sendJson(res, status, {
      error: status >= 500 ? "INTERNAL_ERROR" : code,
      message: status >= 500
        ? "系统处理失败，请稍后重试"
        : t81CreditErrorMessage(code),
    });
  }
  return true;
}

async function getPostgresTenantCreditService() {
  if (postgresTenantCreditService) return postgresTenantCreditService;
  postgresTenantCreditService = new PostgresTenantCreditService(
    await storage.platform(),
    await getPostgresAuthService(),
  );
  return postgresTenantCreditService;
}

async function handlePostgresPlatformApi(req, res, url, body) {
  if (storage.driver !== "postgres" || req.method !== "POST") return false;
  if (url.pathname === "/api/platform/demo-data/reset") {
    sendJson(res, 404, { error: "NOT_FOUND", message: "接口不存在" });
    return true;
  }
  if (url.pathname === "/api/platform/model-health/probe") {
    try {
      const service = await getPostgresPlatformService();
      await service.authorize(requestAuthCredential(req));
      sendJson(res, 200, { ok: true, probe: await getCachedModelProbe(true) });
    } catch (error) {
      sendJson(res, error.httpStatus || 400, {
        error: error.code || "MODEL_PROBE_FAILED",
        message: "模型连通检查失败",
      });
    }
    return true;
  }
  const actions = {
    "/api/platform/tenants/list": "listTenants",
    "/api/platform/plans/list": "listPlans",
    "/api/platform/credits/summary": "creditSummary",
    "/api/platform/credits/ledger": "creditLedger",
    "/api/platform/provider-costs/list": "providerCosts",
    "/api/platform/tenants/upsert": "upsertTenant",
    "/api/platform/branding/get": "getBranding",
    "/api/platform/agent-configs/list": "listAgentConfigs",
    "/api/platform/billing/summary": "billingSummary",
    "/api/platform/imports/connectors": "listImportConnectors",
    "/api/platform/imports/list": "listImports",
    "/api/platform/audit/list": "listAudits",
    "/api/platform/agents/quality": "agentQuality",
    "/api/platform/professional-quality": "professionalQuality",
    "/api/platform/entry-mappings/list": "listEntryMappings",
    "/api/platform/policies/get": "getPolicies",
    "/api/platform/policies/upsert": "upsertPolicies",
    "/api/platform/model-cost/summary": "modelCostSummary",
    "/api/platform/model-cost/rules/upsert": "upsertModelCostRules",
    "/api/platform/model-cost/rules/submit": "submitModelCostRule",
    "/api/platform/model-cost/rules/review": "reviewModelCostRule",
    "/api/platform/model-cost/rules/rollback": "rollbackModelCostRule",
    "/api/platform/branding/assets/upload": "uploadBrandingAsset",
    "/api/platform/inspections/start": "startInspection",
    "/api/platform/inspections/get": "getInspection",
    "/api/platform/inspections/end": "endInspection",
    "/api/platform/tenants/status": "setTenantStatus",
    "/api/platform/plans/upsert": "upsertPlan",
    "/api/platform/credits/activate": "activateCredits",
    "/api/platform/credits/disable": "disableCredits",
    "/api/platform/credits/top-up": "topUpCredits",
    "/api/platform/credits/top-up/reverse": "reverseTopUpCredits",
    "/api/platform/credits/reverse": "reverseCredits",
    "/api/platform/credits/unknown/resolve": "resolveUnknownCredits",
    "/api/platform/tenants/bind-plan": "bindPlan",
    "/api/platform/branding/upsert": "upsertBranding",
    "/api/platform/agent-configs/update": "updateAgentConfig",
    "/api/platform/billing/invoices/upsert": "upsertBilling",
    "/api/platform/imports/create": "createImport",
    "/api/platform/service-templates/list": "listServiceTemplates",
    "/api/platform/service-templates/create": "createServiceTemplate",
    "/api/platform/service-templates/import": "importServiceTemplates",
    "/api/platform/service-templates/save-draft": "saveServiceTemplateDraft",
    "/api/platform/service-templates/validate": "validateServiceTemplate",
    "/api/platform/service-templates/test": "testServiceTemplate",
    "/api/platform/service-templates/publish": "publishServiceTemplate",
    "/api/platform/service-templates/rollback": "rollbackServiceTemplate",
    "/api/platform/global-knowledge/list": "listGlobalKnowledge",
    "/api/platform/global-knowledge/drafts": "createGlobalKnowledge",
    "/api/platform/global-knowledge/initialize-v1": "initializeGlobalKnowledgeV1",
    "/api/platform/global-knowledge/update": "updateGlobalKnowledge",
    "/api/platform/global-knowledge/new-version": "startGlobalKnowledgeNewVersion",
    "/api/platform/global-knowledge/submit": "submitGlobalKnowledge",
    "/api/platform/global-knowledge/professional-review": "professionallyReviewGlobalKnowledge",
    "/api/platform/global-knowledge/independent-review": "independentlyReviewGlobalKnowledge",
    "/api/platform/global-knowledge/publish": "publishGlobalKnowledge",
    "/api/platform/global-knowledge/rollback": "rollbackGlobalKnowledge",
    "/api/platform/policy-updates/list": "listPolicyUpdates",
    "/api/platform/suppliers/list": "listSuppliers",
    "/api/platform/suppliers/upsert": "upsertSupplier",
    "/api/platform/suppliers/costs/record": "recordSupplierCost",
    "/api/platform/external-governance/list": "listExternalGovernance",
    "/api/platform/external-governance/admissions/save-draft": "saveExternalAdmissionDraft",
    "/api/platform/external-governance/admissions/validate": "validateExternalAdmission",
    "/api/platform/external-governance/admissions/submit": "submitExternalAdmission",
    "/api/platform/external-governance/admissions/publish": "publishExternalAdmission",
    "/api/platform/external-governance/admissions/transition": "transitionExternalAdmission",
    "/api/platform/external-governance/pilots/save-draft": "saveExternalPilotDraft",
    "/api/platform/external-governance/pilots/submit": "submitExternalPilot",
    "/api/platform/external-governance/pilots/publish": "publishExternalPilot",
    "/api/platform/external-governance/pilots/rollback": "rollbackExternalPilot",
    "/api/platform/external-governance/policies/save-draft": "savePolicyPackageDraft",
    "/api/platform/external-governance/policies/submit": "submitPolicyPackage",
    "/api/platform/external-governance/policies/publish": "publishPolicyPackage",
    "/api/platform/external-governance/distributions/start": "distributePolicyPackage",
    "/api/platform/external-governance/distributions/retry": "retryPolicyDistribution",
    "/api/platform/external-governance/distributions/rollback": "rollbackPolicyDistribution",
    "/api/platform/announcements/list": "listAnnouncements",
    "/api/platform/announcements/save-draft": "saveAnnouncementDraft",
    "/api/platform/announcements/submit": "submitAnnouncement",
    "/api/platform/announcements/publish": "publishAnnouncement",
    "/api/platform/announcements/withdraw": "withdrawAnnouncement",
    "/api/platform/rollouts/list": "listRollouts",
    "/api/platform/rollouts/save-draft": "saveRolloutDraft",
    "/api/platform/rollouts/validate": "validateRollout",
    "/api/platform/rollouts/submit": "submitRollout",
    "/api/platform/rollouts/publish": "publishRollout",
    "/api/platform/rollouts/rollback": "rollbackRollout",
    "/api/platform/operations/pending": "operationsPending",
    "/api/platform/task-state-pilot/report": "taskStatePilotReport",
    "/api/platform/task-state-pilot/rehearse": "taskStatePilotRehearse",
  };
  const action = actions[url.pathname];
  if (!action) return false;
  try {
    const service = await getPostgresPlatformService();
    const serviceInput = ["upsertTenant", "setTenantStatus"].includes(action)
      ? {
          ...body,
          traceId: String(req.headers["x-trace-id"] || "").slice(0, 120),
        }
      : body;
    sendJson(
      res,
      200,
      await service[action](requestAuthCredential(req), serviceInput),
    );
  } catch (error) {
    const code = error.code || "PLATFORM_READ_FAILED";
    const isGlobalKnowledgeRequest = url.pathname.startsWith("/api/platform/global-knowledge/");
    const globalKnowledgeStatus = isGlobalKnowledgeRequest
      ? platformGlobalKnowledgeHttpStatus(code)
      : null;
    const t81Status = t81CreditHttpStatus(code);
    const status = error.httpStatus
      || globalKnowledgeStatus
      || t81Status
      || (isGlobalKnowledgeRequest
        ? 500
        : ["ANNOUNCEMENT_SELF_PUBLISH_FORBIDDEN", "ROLLOUT_SELF_PUBLISH_FORBIDDEN", "EXTERNAL_ADMISSION_SELF_APPROVAL_FORBIDDEN", "EXTERNAL_PILOT_SELF_APPROVAL_FORBIDDEN", "POLICY_PACKAGE_SELF_APPROVAL_FORBIDDEN"].includes(code)
          ? 403
          : code.endsWith("_VERSION_CONFLICT") || code === "STORE_VERSION_CONFLICT" ? 409 : 400);
    const responseCode = status >= 500 ? "INTERNAL_ERROR" : code;
    sendJson(res, status, {
      error: responseCode,
      message: status >= 500
        ? "系统处理失败，请稍后重试"
        : t81Status
          ? t81CreditErrorMessage(code)
          : launchQuotaMessage(code) || platformGovernanceErrorMessage(code),
    });
  }
  return true;
}

function platformGovernanceErrorMessage(code) {
  const messages = {
    PERMISSION_DENIED: "仅平台超级管理员可以访问",
    PLATFORM_PERMISSION_DENIED: "仅平台超级管理员可以访问",
    ANNOUNCEMENT_SELF_PUBLISH_FORBIDDEN: "公告编辑人与发布人必须相互独立",
    ROLLOUT_SELF_PUBLISH_FORBIDDEN: "灰度编辑人与发布人必须相互独立",
    ANNOUNCEMENT_VERSION_CONFLICT: "公告已更新，请刷新后重试",
    ROLLOUT_VERSION_CONFLICT: "灰度计划已更新，请刷新后重试",
    SUPPLIER_CAPABILITY_NOT_AVAILABLE: "外部服务尚未完成生产验证，不能正式启用",
    SUPPLIER_SECRET_FIELD_FORBIDDEN: "供应商治理记录不能保存密钥、令牌、密码或凭据",
    EXTERNAL_SECRET_FIELD_FORBIDDEN: "外部服务治理记录不能保存密钥、令牌、密码、私钥或凭据",
    EXTERNAL_ADMISSION_SELF_APPROVAL_FORBIDDEN: "外部服务准入必须由独立审批人确认",
    EXTERNAL_PILOT_SELF_APPROVAL_FORBIDDEN: "灰度范围必须由独立审批人确认",
    POLICY_PACKAGE_SELF_APPROVAL_FORBIDDEN: "政策包必须由独立审批人发布",
    EXTERNAL_ADMISSION_VERSION_CONFLICT: "准入资料已更新，请刷新后重试",
    EXTERNAL_PILOT_VERSION_CONFLICT: "灰度计划已更新，请刷新后重试",
    POLICY_PACKAGE_VERSION_CONFLICT: "政策包已更新，请刷新后重试",
    TASK_STATE_PILOT_ORGANIZATION_REQUIRED: "请选择试点机构",
    TASK_STATE_PILOT_ORGANIZATION_NOT_FOUND: "试点机构不存在或已删除",
    TASK_STATE_PILOT_CAPABILITY_REQUIRED: "请选择业务辅助能力",
    TASK_STATE_PILOT_CAPABILITY_NOT_ALLOWED: "所选业务辅助能力不在固定目录中",
    TASK_STATE_PILOT_PLATFORM_ORGANIZATION_FORBIDDEN: "平台机构不能作为内部试点机构",
    TASK_STATE_PILOT_TENANT_CAPABILITY_CONFLICT: "该机构已有其他 V2 试点能力，请先回滚原试点",
    STORE_VERSION_CONFLICT: "平台配置已由其他人员更新，请刷新后重试",
  };
  return messages[code] || "平台治理操作未完成，请检查内容后重试";
}

async function getPostgresPlatformService() {
  if (postgresPlatformService) return postgresPlatformService;
  postgresPlatformService = new PostgresPlatformService(
    await storage.platform(),
    await getPostgresAuthService(),
  );
  return postgresPlatformService;
}

function businessCaseErrorMessage(code) {
  const messages = {
    UNAUTHORIZED: "登录已失效，请重新登录",
    PASSWORD_CHANGE_REQUIRED: "首次登录必须修改密码后才能继续",
    BUSINESS_CASE_CUSTOMER_REQUIRED: "仅企业客户可以确认或提交异议",
    BUSINESS_CASE_NOT_FOUND: "业务事项不存在或无权访问",
    BUSINESS_CASE_RECEIPT_NOT_APPROVED: "回执尚未审核通过，暂不能确认",
    BUSINESS_CASE_CONFIRMATION_STATE_INVALID: "当前业务状态不能确认或提交异议",
    BUSINESS_CASE_DISPUTE_REASON_REQUIRED: "请填写异议原因",
    STORE_VERSION_CONFLICT: "业务事项已更新，请刷新后重试",
  };
  return messages[code] || "业务事项操作未完成，请刷新后重试";
}

async function handlePostgresAuthApi(req, res, url, body) {
  if (storage.driver !== "postgres" || req.method !== "POST") return false;
  const authPaths = new Set([
    "/api/auth/login",
    "/api/auth/logout",
    "/api/auth/change-password",
    "/api/auth/mfa/setup",
    "/api/auth/mfa/enable",
    "/api/auth/mfa/verify",
  ]);
  if (!authPaths.has(url.pathname)) return false;
  const service = await getPostgresAuthService();
  const credential = requestAuthCredential(req);
  let result;
  if (url.pathname === "/api/auth/login") {
    result = await service.login({
      username: body.username,
      password: body.password,
      attemptKeys: buildLoginAttemptKeys({
        remoteAddress: req.socket.remoteAddress,
        username: body.username,
        secret: process.env.LOGIN_RATE_LIMIT_SECRET || process.env.TOKEN_SECRET || process.env.JWT_SECRET,
      }),
    });
  } else if (url.pathname === "/api/auth/logout") {
    result = await service.logout(credential);
    clearAuthCookie(res);
  } else if (url.pathname === "/api/auth/change-password") {
    result = await service.changePassword(credential, body);
  } else if (url.pathname === "/api/auth/mfa/setup") {
    result = await service.setupMfa(credential);
  } else if (url.pathname === "/api/auth/mfa/enable") {
    result = await service.enableMfa(credential, body);
  } else {
    result = await service.verifyMfaLogin(body);
  }
  if (result.ok && result.user?.token)
    setAuthCookie(res, result.user.token, result.user.tokenExpiresAt);
  const status = nativeAuthStatus(result);
  sendJson(res, status, result);
  return true;
}

async function getPostgresAuthService() {
  if (postgresAuthService) return postgresAuthService;
  const tokenSecret = process.env.TOKEN_SECRET || process.env.JWT_SECRET;
  if (!tokenSecret) {
    const error = new Error("TOKEN_SECRET_REQUIRED");
    error.code = "TOKEN_SECRET_REQUIRED";
    throw error;
  }
  postgresAuthService = new PostgresAuthService(await storage.identity(), {
    tokenSecret,
  });
  return postgresAuthService;
}

function nativeAuthStatus(result) {
  if (result?.ok) return 200;
  if (result?.error === "LOGIN_RATE_LIMITED") return 429;
  if (["UNAUTHORIZED", "MFA_CHALLENGE_INVALID"].includes(result?.error))
    return 401;
  if (result?.error === "PASSWORD_CHANGE_REQUIRED") return 403;
  return 400;
}

async function handlePostgresAccountManagementApi(req, res, url, body) {
  if (storage.driver !== "postgres" || req.method !== "POST") return false;
  const actions = {
    "/api/customers": "createCustomer",
    "/api/operators": "createOperator",
    "/api/managed-accounts/list": "listManagedAccounts",
    "/api/managed-accounts/reset-password": "resetManagedPassword",
  };
  const action = actions[url.pathname];
  if (!action) return false;
  try {
    const service = await getPostgresAccountManagementService();
    const serviceInput = {
      ...body,
      requestId: String(req.headers["x-request-id"] || "").slice(0, 120),
      traceId: String(req.headers["x-trace-id"] || "").slice(0, 120),
    };
    sendJson(
      res,
      200,
      await service[action](requestAuthCredential(req), serviceInput),
    );
  } catch (error) {
    sendJson(res, error.httpStatus || 400, {
      error: error.code || "ACCOUNT_MANAGEMENT_FAILED",
      message:
        launchQuotaMessage(error.code) || accountManagementErrorMessage(error.code),
    });
  }
  return true;
}

async function getPostgresAccountManagementService() {
  if (postgresAccountManagementService) return postgresAccountManagementService;
  postgresAccountManagementService = new PostgresAccountManagementService(
    await storage.accountManagement(),
    await getPostgresAuthService(),
  );
  return postgresAccountManagementService;
}

async function handlePostgresOrganizationImportApi(req, res, url, body) {
  if (storage.driver !== "postgres" || req.method !== "POST") return false;
  const actions = {
    "/api/org/imports/connectors": "connectors",
    "/api/org/imports/preflight": "preflight",
    "/api/org/imports/commit": "commit",
    "/api/org/imports/list": "list",
    "/api/org/imports/create": "legacyCreate",
  };
  const action = actions[url.pathname];
  if (!action) return false;
  try {
    const service = await getPostgresOrganizationImportService();
    const input = {
      ...body,
      traceId: String(req.headers["x-trace-id"] || "").slice(0, 120),
    };
    sendJson(
      res,
      200,
      await service[action](requestAuthCredential(req), input),
    );
  } catch (error) {
    sendJson(res, error.httpStatus || 400, {
      error: error.code || "ORGANIZATION_IMPORT_FAILED",
      message: organizationImportErrorMessage(error.code),
      ...(error.details ? { details: error.details } : {}),
    });
  }
  return true;
}

async function getPostgresOrganizationImportService() {
  if (postgresOrganizationImportService) return postgresOrganizationImportService;
  postgresOrganizationImportService = new PostgresOrganizationImportService(
    await storage.accountManagement(),
    await getPostgresAuthService(),
  );
  return postgresOrganizationImportService;
}

function organizationImportErrorMessage(code) {
  const messages = {
    UNAUTHORIZED: "登录已失效，请重新登录",
    PERMISSION_DENIED: "仅机构负责人或机构管理员可以批量导入客户",
    IMPORT_TYPE_NOT_SUPPORTED: "当前仅支持批量导入企业客户",
    IMPORT_PREFLIGHT_REQUIRED: "请先预检导入内容，再确认提交",
    IMPORT_CONFIRMATION_REQUIRED: "请输入“确认导入”后再提交",
    IMPORT_IDEMPOTENCY_KEY_INVALID: "导入请求标识无效，请刷新后重试",
    IMPORT_PREFLIGHT_FAILED: "导入内容校验未通过，请先修正错误",
    IMPORT_PREFLIGHT_STALE: "导入内容已变化，请重新预检",
    IMPORT_IDEMPOTENCY_CONFLICT: "同一导入请求标识对应的内容不一致，请刷新后重试",
    IMPORT_DUPLICATE_CONFLICT: "登录账号或企业名称已存在，请重新预检",
    SERVICE_OWNER_NOT_FOUND: "负责人不存在、已停用或不在当前机构",
  };
  return messages[code] || launchQuotaMessage(code) || "批量导入未完成，请检查后重试";
}

function accountManagementErrorMessage(code) {
  const messages = {
    UNAUTHORIZED: "登录已失效，请重新登录",
    PERMISSION_DENIED: "仅机构管理员可以管理客户和团队账号",
    PASSWORD_CHANGE_REQUIRED: "首次登录必须修改密码后才能继续",
    PASSWORD_POLICY_INVALID: "密码长度或复杂度不符合要求",
    CUSTOMER_FIELDS_REQUIRED: "请填写登录账号、联系人和企业名称",
    OPERATOR_FIELDS_REQUIRED: "请填写登录账号和姓名",
    SERVICE_OWNER_NOT_FOUND: "负责人不存在或不在当前机构",
    ORGANIZATION_REQUIRED: "请选择需要管理的机构",
  };
  return messages[code] || "账号创建未完成，请检查输入后重试";
}

async function handlePostgresWecomCallback(req, res, url) {
  if (storage.driver !== "postgres") return false;
  const connectionId = decodeURIComponent(url.pathname.replace("/api/wecom/callback/", ""));
  if (!connectionId) return false;
  try {
    const service = await getPostgresWecomCallbackService();
    if (req.method === "GET") {
      const echo = await service.verify(connectionId, url.searchParams);
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "content-length": Buffer.byteLength(echo) });
      res.end(echo);
      return true;
    }
    const result = await service.process(connectionId, await readRawBody(req), url.searchParams);
    res.writeHead(200, { "content-type": "application/xml; charset=utf-8", "cache-control": "no-store" });
    res.end(result.responseBody || "success");
  } catch (error) {
    sendJson(res, error.httpStatus || 400, { error: error.code || "WECOM_CALLBACK_FAILED", message: wecomControlErrorMessage(error.code) });
  }
  return true;
}

async function getPostgresWecomCallbackService() {
  if (postgresWecomCallbackService) return postgresWecomCallbackService;
  postgresWecomCallbackService = new PostgresWecomCallbackService({
    repository: await storage.wecom(),
    credentialStore: createWecomCredentialStore(),
    replayRepository: await storage.imWebhookReplay(),
  });
  return postgresWecomCallbackService;
}

async function handlePostgresWecomControlApi(req, res, url, body) {
  if (storage.driver !== "postgres" || req.method !== "POST") return false;
  const actions = {
    "/api/agency/wecom/connections/list": "listConnections",
    "/api/agency/wecom/connections/create": "createConnection",
    "/api/agency/wecom/connections/test": "testConnection",
    "/api/agency/wecom/routes/upsert": "upsertRoute",
  };
  const action = actions[url.pathname];
  if (!action) return false;
  try {
    const service = await getPostgresWecomControlService();
    sendJson(res, 200, await service[action](requestAuthCredential(req), {
      ...body,
      requestId: String(req.headers["x-request-id"] || "").slice(0, 120),
    }));
  } catch (error) {
    sendJson(res, error.httpStatus || 400, {
      error: error.code || "WECOM_OPERATION_FAILED",
      message: wecomControlErrorMessage(error.code),
    });
  }
  return true;
}

async function getPostgresWecomControlService() {
  if (postgresWecomControlService) return postgresWecomControlService;
  postgresWecomControlService = new PostgresWecomControlService(
    await storage.wecom(),
    await getPostgresAuthService(),
    createWecomCredentialStore(),
  );
  return postgresWecomControlService;
}

function wecomControlErrorMessage(code) {
  const messages = {
    UNAUTHORIZED: "登录已失效，请重新登录",
    PERMISSION_DENIED: "仅机构管理员可以管理企业微信连接",
    WECOM_CONNECTION_NOT_FOUND: "企业微信连接不存在或不属于当前机构",
    WECOM_CREDENTIAL_UNAVAILABLE: "连接密钥不可用，请重新配置",
    WECOM_CUSTOMER_SCOPE_DENIED: "所选客户不属于当前机构",
    WECOM_PROVIDER_UNAVAILABLE: "企业微信暂时无法连接，请稍后重试",
    WECOM_CONNECTION_NOT_ENABLED: "该企业微信连接尚未启用",
    WECOM_ROUTE_NOT_ENABLED: "该企业微信入口尚未绑定或启用",
    WECOM_LIVE_ACTIVATION_REQUIRES_ACCEPTANCE: "企业微信真实消息验收完成前不能启用业务处理",
  };
  return messages[code] || "企业微信操作未完成，请检查配置后重试";
}

async function handlePostgresLifecycleApi(req, res, url, body) {
  if (storage.driver !== "postgres" || req.method !== "POST") return false;
  const actions = {
    "/api/lifecycle/accounts/list": "listAccounts",
    "/api/lifecycle/accounts/transition": "transitionAccount",
    "/api/lifecycle/responsibilities/list": "listResponsibilityTransfers",
    "/api/lifecycle/responsibilities/create": "createResponsibilityTransfer",
    "/api/lifecycle/responsibilities/action": "actOnResponsibilityTransfer",
    "/api/lifecycle/organizations/get": "getOrganizationLifecycle",
    "/api/lifecycle/organizations/transition": "transitionOrganization",
    "/api/lifecycle/exports/request": "requestDataExport",
    "/api/lifecycle/exports/list": "listDataExports",
    "/api/lifecycle/exports/review": "reviewDataExport",
    "/api/lifecycle/exports/download": "downloadDataExport",
    "/api/lifecycle/cleanup/list": "listCleanupJobs",
    "/api/lifecycle/cleanup/run": "runCleanup",
    "/api/lifecycle/cleanup/retry": "retryCleanup",
  };
  const action = actions[url.pathname];
  if (!action) return false;
  try {
    const service = await getPostgresLifecycleService();
    sendJson(
      res,
      200,
      await service[action](requestAuthCredential(req), {
        ...body,
        traceId: String(req.headers["x-trace-id"] || "").slice(0, 120),
      }),
    );
  } catch (error) {
    sendJson(res, error.httpStatus || 400, {
      error: error.code || "LIFECYCLE_OPERATION_FAILED",
      message: lifecycleErrorMessage(error.code),
      impact: error.impact,
    });
  }
  return true;
}

async function getPostgresLifecycleService() {
  if (postgresLifecycleService) return postgresLifecycleService;
  postgresLifecycleService = new PostgresLifecycleService(
    await storage.lifecycle(),
    await getPostgresAuthService(),
  );
  return postgresLifecycleService;
}

function lifecycleErrorMessage(code) {
  const messages = {
    UNAUTHORIZED: "登录已失效，请重新登录",
    PERMISSION_DENIED: "当前账号没有执行该操作的权限",
    ACCOUNT_NOT_FOUND: "账号不存在或不在当前机构",
    ACCOUNT_LIFECYCLE_PROTECTED: "机构主管理员和平台账号不能在此处关停或删除",
    ACCOUNT_LIFECYCLE_REASON_REQUIRED: "请填写账号状态变更原因",
    ACCOUNT_LIFECYCLE_TRANSITION_INVALID: "当前账号状态不能执行该操作",
    ACCOUNT_LIFECYCLE_VERSION_CONFLICT: "账号状态已更新，请刷新后重试",
    ACCOUNT_RESPONSIBILITIES_REMAIN: "该账号仍有当前责任，请先完成责任转移",
    TRANSFER_ACCOUNT_NOT_FOUND: "原负责人或接收人不存在",
    TRANSFER_TARGET_NOT_ACTIVE: "接收账号不是正常状态",
    TRANSFER_TARGET_ROLE_INVALID: "接收账号不具备财税服务权限",
    TRANSFER_INDEPENDENT_REVIEW_REQUIRED: "高风险责任转移需要有权限的负责人再次确认",
    TRANSFER_VERSION_CONFLICT: "责任转移批次已更新，请刷新后重试",
    ORGANIZATION_REQUIRED: "请选择机构",
    ORGANIZATION_NOT_FOUND: "机构不存在",
    PROTECTED_ORGANIZATION_LIFECYCLE: "平台超级管理员所属机构不能冻结或删除",
    ORGANIZATION_LIFECYCLE_REASON_REQUIRED: "请填写机构状态变更原因",
    ORGANIZATION_LIFECYCLE_TRANSITION_INVALID: "机构必须按正常、冻结、待删除的顺序流转",
    ORGANIZATION_LIFECYCLE_VERSION_CONFLICT: "机构状态已更新，请刷新后重试",
    ORGANIZATION_WRITE_FROZEN: "机构已冻结，当前业务写入被阻止",
    EXPORT_PURPOSE_REQUIRED: "请填写导出用途",
    EXPORT_SCOPE_INVALID: "导出范围不受支持",
    EXPORT_INDEPENDENT_REVIEW_REQUIRED: "敏感导出必须由独立人员审批",
    SENSITIVE_EXPORT_STORAGE_NOT_AVAILABLE: "敏感或大规模导出所需的安全存储尚未接入",
    EXPORT_ENCRYPTION_KEY_REQUIRED: "导出加密能力未配置",
    EXPORT_ARTIFACT_EXPIRED: "导出文件已过期，请重新申请",
    EXPORT_DIGEST_MISMATCH: "导出文件完整性校验失败",
    CLEANUP_RETRY_NOT_ALLOWED: "只有失败的清理任务可以重试",
  };
  return messages[code] || "账号与数据生命周期操作未完成，请刷新后重试";
}

async function handlePostgresOrgOperationsApi(req, res, url, body) {
  if (storage.driver !== "postgres" || req.method !== "POST") return false;
  const actions = {
    "/api/org/operations/overview": "overview",
    "/api/agent-evaluation/metrics": "agentMetrics",
    "/api/org/customers/assignment/update": "assignOwner",
    "/api/org/customers/service/update": "updateService",
    "/api/org/customers/billing/update": "updateBilling",
    "/api/org/customers/lifecycle/transition": "transitionLifecycle",
    "/api/org/customers/exceptions/action": "actOnException",
  };
  const action = actions[url.pathname];
  if (!action) return false;
  const service = await getPostgresOrgOperationsService();
  try {
    const result = await service[action](requestAuthCredential(req), body);
    sendJson(res, 200, result);
  } catch (error) {
    const status =
      error.httpStatus || (error.code === "STORE_VERSION_CONFLICT" ? 409 : 400);
    sendJson(res, status, {
      error: error.code || "ORG_OPERATIONS_FAILED",
      message: orgOperationsMessage(error.code),
    });
  }
  return true;
}

async function getPostgresOrgOperationsService() {
  if (postgresOrgOperationsService) return postgresOrgOperationsService;
  postgresOrgOperationsService = new PostgresOrgOperationsService(
    await storage.orgOperations(),
    await getPostgresAuthService(),
  );
  return postgresOrgOperationsService;
}

function orgOperationsMessage(code) {
  const messages = {
    UNAUTHORIZED: "登录已失效，请重新登录",
    PERMISSION_DENIED: "当前账号无权管理机构客户",
    PASSWORD_CHANGE_REQUIRED: "首次登录必须修改密码后才能继续",
    STORE_VERSION_CONFLICT: "数据已更新，请刷新后重试",
    ENTERPRISE_NOT_FOUND: "客户不存在或无权访问",
    SERVICE_OWNER_NOT_FOUND: "负责人不存在或不可分配",
    SERVICE_COLLABORATOR_NOT_FOUND: "协作人员不存在或不可分配",
    CUSTOMER_LIFECYCLE_TRANSITION_INVALID: "客户当前阶段不能进入所选阶段",
    CUSTOMER_SERVICE_OWNER_REQUIRED: "服务启动前必须确认负责人",
    CUSTOMER_CONFIRMATIONS_INCOMPLETE: "服务启动前必须完成合同、收费、税务、授权和责任人确认",
    CUSTOMER_HANDOVER_INCOMPLETE: "必需交接资料尚未核验完成",
    SERVICE_EXCEPTION_NOT_FOUND: "异常事项不存在",
    SERVICE_EXCEPTION_TRANSITION_INVALID: "异常事项当前状态不允许该操作",
    SERVICE_EXCEPTION_INDEPENDENT_REVIEW_REQUIRED: "异常经办人不能复查自己的处理结果",
    SERVICE_EXCEPTION_REVIEW_ROLE_REQUIRED: "重大异常只能由复核人员或机构管理员复查",
    SERVICE_EXCEPTION_REVIEW_REQUIRED: "重大异常必须确认处理结果后才能关闭",
    SERVICE_EXCEPTION_OWNER_NOT_FOUND: "异常负责人不存在或不可分配",
    SERVICE_EXCEPTION_ASSIGN_ROLE_REQUIRED: "只有机构管理员可以分配异常负责人",
    SERVICE_EXCEPTION_OWNER_ACTION_REQUIRED: "只有异常负责人或机构管理员可以提交处理结果",
    SERVICE_EXCEPTION_EVIDENCE_REQUIRED: "登记、提交处理结果或重新打开异常时必须提供证据",
  };
  return messages[code] || "操作未完成，请检查输入后重试";
}

async function handlePostgresTicketApi(req, res, url, body) {
  if (storage.driver !== "postgres" || req.method !== "POST") return false;
  const actions = {
    "/api/tickets/list": "list",
    "/api/tickets/assign": "assign",
    "/api/tickets/transition": "transition",
    "/api/tickets/reply": "reply",
  };
  const action = actions[url.pathname];
  if (!action) return false;
  try {
    const service = await getPostgresTicketService();
    const credential = requestAuthCredential(req);
    if (action === "list") {
      await sendCoalescedPostgresRead(res, credential, url, body, () =>
        service[action](credential, body),
      );
    } else {
      sendJson(res, 200, await service[action](credential, body));
    }
  } catch (error) {
    const status =
      error.httpStatus || (error.code === "STORE_VERSION_CONFLICT" ? 409 : 400);
    sendJson(res, status, {
      error: error.code || "TICKET_LIST_FAILED",
      message: ticketErrorMessage(error.code),
    });
  }
  return true;
}

function ticketErrorMessage(code) {
  const messages = {
    UNAUTHORIZED: "登录已失效，请重新登录",
    PASSWORD_CHANGE_REQUIRED: "首次登录必须修改密码后才能继续",
    PERMISSION_DENIED: "当前账号无权执行该工单操作",
    STORE_VERSION_CONFLICT: "工单已更新，请刷新后重试",
    TICKET_NOT_FOUND: "工单不存在或无权访问",
    ASSIGNEE_NOT_FOUND: "负责人不存在",
    ASSIGNEE_SCOPE_DENIED: "负责人无权处理该客户",
    TICKET_ASSIGNEE_REQUIRED: "仅当前负责人可以处理该工单",
    TICKET_NOT_REPLYABLE: "当前状态不能回复客户",
    TICKET_CONVERSATION_NOT_FOUND: "客户会话不存在",
    ILLEGAL_TICKET_TRANSITION: "当前工单状态不能执行该操作",
  };
  return messages[code] || "工单操作未完成，请刷新后重试";
}

async function getPostgresTicketService() {
  if (postgresTicketService) return postgresTicketService;
  postgresTicketService = new PostgresTicketService(
    await storage.tickets(),
    await getPostgresAuthService(),
  );
  return postgresTicketService;
}

function resolveTaskOsSession(store, actor, body) {
  const context = buildTrustedAccessContext(store, actor);
  if (!context) return null;
  if (body.sessionId) {
    return (store.sessions || []).find((session) => {
      return (
        session.id === body.sessionId &&
        session.organizationId === context.organizationId &&
        canAccessEnterprise(store, context, session.enterpriseId) &&
        (actor.role !== "customer" || session.customerUserId === actor.id)
      );
    });
  }
  return (store.sessions || []).find((session) => {
    return (
      session.organizationId === context.organizationId &&
      canAccessEnterprise(store, context, session.enterpriseId) &&
      (actor.role !== "customer" || session.customerUserId === actor.id)
    );
  });
}

async function uploadAggregateT80ExecutionReceiptAttachment(
  store,
  actor,
  body,
) {
  const purpose = String(body.purpose || "").trim();
  const taskId = String(body.taskId || "").trim();
  const idempotencyKey = String(body.idempotencyKey || "").trim();
  if (purpose !== "execution_receipt") {
    throw taskOsMutationError("ATTACHMENT_PURPOSE_INVALID", 400);
  }
  if (!taskId || !idempotencyKey) {
    throw taskOsMutationError("ATTACHMENT_EXECUTION_CONTEXT_REQUIRED", 400);
  }
  const context = body.accessContext;
  const task = (store.taxTasks || []).find((item) => {
    return item.id === taskId
      && item.organizationId === context.organizationId
      && context.allowedEnterpriseIds.includes(item.enterpriseId)
      && item.t80Execution;
  });
  if (!task) throw taskOsMutationError("ATTACHMENT_TASK_NOT_FOUND", 404);
  if (!isT80ExecutionReceiptUploadReady(task, actor.id)) {
    throw taskOsMutationError("ATTACHMENT_TASK_STATE_INVALID", 409);
  }

  const session = ensureAggregateT80ExecutionReceiptSession(store, actor, task);
  const attachmentContext = {
    ...context,
    sessionId: session.id,
    enterpriseId: task.enterpriseId,
  };
  const attachmentId = deriveChatAttachmentId(attachmentContext, {
    ...body,
    purpose,
  });
  const inspected = inspectChatAttachmentPayload(body);
  store.chatAttachments = Array.isArray(store.chatAttachments)
    ? store.chatAttachments
    : [];
  const existing = store.chatAttachments.find(
    (item) => item.id === attachmentId,
  );
  if (existing) {
    const matches = existing.organizationId === task.organizationId
      && existing.enterpriseId === task.enterpriseId
      && existing.conversationId === session.id
      && existing.uploadedBy === actor.id
      && existing.contentSha256 === inspected.contentSha256
      && existing.mimeType === inspected.mimeType
      && existing.size === inspected.size
      && existing.purpose === purpose
      && existing.taskId === task.id;
    if (!matches) {
      throw taskOsMutationError("ATTACHMENT_IDEMPOTENCY_CONFLICT", 409);
    }
    return {
      result: {
        ok: true,
        replayed: true,
        sessionId: session.id,
        response: "办理回执附件已保存，等待提交复核。",
        intent: purpose,
        taskId: task.id,
        attachment: publicChatAttachment(existing),
        bookkeeping: null,
      },
      pendingAttachmentCommit: null,
    };
  }

  let attachment;
  try {
    attachment = await saveChatAttachment(attachmentContext, {
      ...body,
      purpose,
      attachmentId,
    });
  } catch (error) {
    if (error?.code === "EEXIST") {
      throw taskOsMutationError("STORE_VERSION_CONFLICT", 409);
    }
    throw error;
  }
  let attachmentFact;
  try {
    attachmentFact = recordAggregateAttachmentFact(
      store,
      actor,
      session,
      {
        ...attachment,
        purpose,
        taskId: task.id,
        processingStatus: "processed",
      },
      body,
    );
  } catch (error) {
    await deleteChatAttachmentFile(attachment).catch((rollbackError) => {
      reportAsyncFailure("attachment_fact_rollback_failed", rollbackError, {
        requestId: body.requestId,
        traceId: body.traceId,
        attachmentId: attachment.id,
      });
    });
    throw error;
  }
  return {
    result: {
      ok: true,
      replayed: false,
      sessionId: session.id,
      response: "办理回执附件已保存，等待提交复核。",
      intent: purpose,
      taskId: task.id,
      attachment: publicChatAttachment(attachmentFact),
      bookkeeping: null,
    },
    pendingAttachmentCommit: attachmentFact,
  };
}

async function rollbackAggregateAttachmentCommit(attachment) {
  let latest = null;
  try {
    latest = await readStore();
  } catch (error) {
    reportAsyncFailure("attachment_commit_reconciliation_failed", error, {
      attachmentId: attachment.id,
    });
    return false;
  }
  const committed = (latest.chatAttachments || []).find(
    (item) => item.id === attachment.id,
  );
  if (committed
    && committed.organizationId === attachment.organizationId
    && committed.enterpriseId === attachment.enterpriseId
    && committed.conversationId === attachment.conversationId
    && committed.uploadedBy === attachment.uploadedBy
    && committed.storageKey === attachment.storageKey
    && committed.contentSha256 === attachment.contentSha256) {
    return false;
  }
  await deleteChatAttachmentFile(attachment);
  return true;
}

function ensureAggregateT80ExecutionReceiptSession(store, actor, task) {
  const digest = crypto.createHash("sha256").update(JSON.stringify({
    organizationId: task.organizationId,
    enterpriseId: task.enterpriseId,
    taskId: task.id,
  })).digest("hex").slice(0, 40);
  const sessionId = `session_t80_receipt_${digest}`;
  const existing = (store.sessions || []).find((item) => {
    return item.id === sessionId
      && item.organizationId === task.organizationId
      && item.enterpriseId === task.enterpriseId;
  });
  if (existing) return existing;
  const timestamp = new Date().toISOString();
  const session = {
    id: sessionId,
    tenantId: task.organizationId,
    organizationId: task.organizationId,
    enterpriseId: task.enterpriseId,
    customerUserId: actor.id,
    customer: {
      name: actor.displayName || actor.name || "T80 回执经办人",
      company: actor.company || "",
    },
    currentIntent: "execution_receipt",
    workflowState: "T80 回执证据上传",
    messages: [],
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  store.sessions = Array.isArray(store.sessions) ? store.sessions : [];
  store.sessions.unshift(session);
  return session;
}

function recordAggregateAttachmentFact(
  store,
  actor,
  session,
  attachment,
  request = {},
) {
  store.chatAttachments = Array.isArray(store.chatAttachments)
    ? store.chatAttachments
    : [];
  const existing = store.chatAttachments.find(
    (item) => item.id === attachment.id,
  );
  if (existing) return existing;
  const fact = {
    ...attachment,
    organizationId: session.organizationId,
    enterpriseId: session.enterpriseId,
    conversationId: session.id,
    uploadedBy: actor.id,
    purpose: attachment.purpose || "customer_material",
    taskId: attachment.taskId || null,
    idempotencyKey: String(request.idempotencyKey || "").trim() || null,
    processingStatus: attachment.processingStatus || "processed",
  };
  store.chatAttachments.unshift(fact);
  appendAuthorizationAudit(store, {
    context: {
      ...request.accessContext,
      sessionId: session.id,
    },
    enterpriseId: session.enterpriseId,
    action: "attachment:uploaded",
    resourceType: "attachment",
    resourceId: fact.id,
    result: "success",
    details: {
      traceId: request.traceId || request.requestId || null,
      purpose: fact.purpose,
      taskId: fact.taskId,
      processingStatus: fact.processingStatus,
      storageVersionIdBase64: encodeAttachmentStorageVersionIdForAudit(
        fact.storageVersionId,
      ),
      securityScan: fact.securityScan || null,
    },
  });
  return fact;
}

function businessCaseCustomerConfirmId(pathname) {
  const match = pathname.match(
    /^\/api\/business-cases\/([^/]+)\/customer-confirm$/,
  );
  return match ? decodeURIComponent(match[1]) : "";
}

function businessCaseCustomerDisputeId(pathname) {
  const match = pathname.match(
    /^\/api\/business-cases\/([^/]+)\/customer-dispute$/,
  );
  return match ? decodeURIComponent(match[1]) : "";
}

function attachBusinessCaseResult(store, result) {
  const businessCaseId = result?.businessObject?.payload?.businessCaseId;
  if (!businessCaseId) return result;
  result.businessCase =
    (store.businessCases || []).find((item) => item.id === businessCaseId) ||
    null;
  return result;
}

function resolveEnterpriseForActor(store, actor, body) {
  const context = body.accessContext || buildTrustedAccessContext(store, actor);
  if (!context) return null;
  const requestedId =
    body.enterpriseId ||
    new URLSearchParams(body.query || "").get?.("enterpriseId");
  const enterprises = (store.enterprises || []).filter((enterprise) => {
    return (
      enterprise.organizationId === context.organizationId &&
      canAccessEnterprise(store, context, enterprise.id) &&
      (actor.role !== "customer" ||
        (store.sessions || []).some((session) => {
          return (
            session.enterpriseId === enterprise.id &&
            session.customerUserId === actor.id
          );
        }))
    );
  });
  if (requestedId)
    return (
      enterprises.find((enterprise) => enterprise.id === requestedId) || null
    );
  return enterprises[0] || null;
}

function buildEnterpriseStatusContract(store, context, enterprise) {
  const tasks = scopedEnterpriseTasks(store, enterprise);
  const alerts = scopedEnterpriseAlerts(store, enterprise);
  const pendingTasks = tasks.filter((task) => !isTaskCompleted(task));
  return {
    ok: true,
    enterprise: {
      id: enterprise.id,
      name: enterprise.name,
      tenantId: enterprise.organizationId,
      onboardingStatus: enterprise.onboardingStatus || "WAIT_OPERATOR",
    },
    status: {
      system: alerts.length ? "risk" : "normal",
      riskLevel: riskLevelForEnterprise(tasks, alerts),
      pendingTasks: pendingTasks.length,
      openRisks: alerts.length,
      tenantIsolated: enterprise.organizationId === context.organizationId,
    },
  };
}

function buildEnterpriseMetricsContract(store, context, enterprise) {
  const tasks = scopedEnterpriseTasks(store, enterprise);
  const alerts = scopedEnterpriseAlerts(store, enterprise);
  const completedInvoices = (store.invoices || []).filter((invoice) => {
    return (
      invoice.enterpriseId === enterprise.id &&
      ["completed", "succeeded", "done"].includes(invoice.status)
    );
  });
  const amountCents = completedInvoices.reduce((sum, invoice) => {
    return (
      sum +
      Number(
        invoice.amountCents ||
          invoice.totalAmountCents ||
          invoice.payload?.amountCents ||
          0,
      )
    );
  }, 0);
  const executions = (store.businessExecutionAttempts || []).filter((item) => {
    return (
      item.enterpriseId === enterprise.id &&
      ["succeeded", "completed"].includes(item.status)
    );
  });
  const pendingTasks = tasks.filter((task) => !isTaskCompleted(task)).length;
  const healthScore = Math.max(
    0,
    Math.min(
      100,
      96 -
        alerts.length * 8 -
        tasks.filter((task) => task.type === "risk" && !isTaskCompleted(task))
          .length *
          12 -
        Math.min(pendingTasks, 5) * 3,
    ),
  );
  return {
    ok: true,
    tenantId: context.organizationId,
    enterpriseId: enterprise.id,
    source: "completed_tasks_execution_results_risk_outputs",
    metrics: {
      healthScore,
      invoiceAmountCents: amountCents,
      taxRateText:
        executions.find((item) => item.result?.taxRateText)?.result
          .taxRateText || null,
      costStructureText:
        executions.find((item) => item.result?.costStructureText)?.result
          .costStructureText || null,
      profitMarginText:
        executions.find((item) => item.result?.profitMarginText)?.result
          .profitMarginText || null,
      completedTasks: tasks.filter((task) => isTaskCompleted(task)).length,
      pendingTasks,
      openRisks: alerts.length,
      riskLevel: riskLevelForEnterprise(tasks, alerts),
    },
  };
}

function scopedEnterpriseTasks(store, enterprise) {
  return (store.taxTasks || []).filter((task) => {
    return (
      task.organizationId === enterprise.organizationId &&
      task.enterpriseId === enterprise.id
    );
  });
}

function scopedEnterpriseAlerts(store, enterprise) {
  return (store.businessAlerts || []).filter((alert) => {
    return (
      alert.organizationId === enterprise.organizationId &&
      alert.enterpriseId === enterprise.id &&
      alert.status === "open"
    );
  });
}

const BUSINESS_TASK_APPROVED_STATUS = "approved_pending_manual_execution";
const BUSINESS_TASK_MANUAL_EXECUTING_STATUS = "manual_executing";
const BUSINESS_TASK_COMPLETED_STATUS = "completed_with_evidence";

function isEnterpriseOnboardingTask(task = {}) {
  return task.source === "enterprise_onboarding";
}

function isTaskCompleted(task = {}) {
  return (
    task.status === BUSINESS_TASK_COMPLETED_STATUS || task.status === "done"
  );
}

function riskLevelForEnterprise(tasks, alerts) {
  if (
    alerts.some((alert) =>
      ["critical", "high"].includes(alert.level || alert.severity),
    )
  )
    return "high";
  if (
    alerts.length ||
    tasks.some((task) => task.type === "risk" && !isTaskCompleted(task))
  )
    return "medium";
  return "low";
}

function toTaskOsContract(task, store) {
  if (!task) return null;
  const enterprise = (store.enterprises || []).find(
    (item) => item.id === task.enterpriseId,
  );
  return {
    id: task.id,
    type:
      task.type === "tax" &&
      /做账|凭证|流水/.test(`${task.title} ${task.summary}`)
        ? "accounting"
        : task.type,
    status: taskOsStatus(task),
    tenantId: task.organizationId,
    enterpriseId: task.enterpriseId,
    enterpriseName: enterprise?.name || "",
    payload: {
      title: task.title,
      source: task.source,
      sourceMessage: task.sourceMessage,
      statusLabel: task.statusLabel,
    },
    aiSummary: task.summary || "",
    riskLevel:
      task.type === "risk"
        ? "high"
        : task.type === "invoice" || task.type === "tax"
          ? "medium"
          : "low",
  };
}

function taskOsStatus(task) {
  if (task.status === "processing") return "collecting";
  if (task.status === BUSINESS_TASK_APPROVED_STATUS)
    return BUSINESS_TASK_APPROVED_STATUS;
  if (task.status === BUSINESS_TASK_MANUAL_EXECUTING_STATUS)
    return BUSINESS_TASK_MANUAL_EXECUTING_STATUS;
  if (task.status === "receipt_uploaded") return "receipt_uploaded";
  if (task.status === "receipt_reviewing") return "receipt_reviewing";
  if (task.status === BUSINESS_TASK_COMPLETED_STATUS)
    return BUSINESS_TASK_COMPLETED_STATUS;
  if (task.status === "done")
    return isEnterpriseOnboardingTask(task) ? "done" : "legacy_confirmed";
  return "created";
}

function taskOsMutationError(code, httpStatus) {
  const error = new Error(code);
  error.code = code;
  error.httpStatus = httpStatus;
  return error;
}

function runTaskOsApprovalAction(store, context, payload) {
  const task = findScopedTask(store, context, payload.taskId);
  if (!task)
    return {
      ok: false,
      error: "TASK_NOT_FOUND",
      message: "任务不存在或无权访问",
    };
  if (task.t80Execution) {
    throw taskOsMutationError("T80_STANDARD_WORKFLOW_TRANSITION_REQUIRED", 409);
  }
  assertOptionalTaskVersion(task, payload.version);
  const action = String(payload.action || "").trim();
  if (!["collect", "approve"].includes(action)) {
    return {
      ok: false,
      error: "APPROVAL_ACTION_INVALID",
      message: "仅支持 collect 或 approve",
    };
  }
  if (!["created", "processing", "pending"].includes(task.status)) {
    return {
      ok: false,
      error: "TASK_ACTION_STATE_INVALID",
      message: "当前任务状态不能重复收集或审批",
    };
  }
  assertTaskStateV2Ready(task);
  if (isTaskStateV2(task) && action === "approve") {
    throw taskOsMutationError("TASK_STATE_V2_ACTION_UNSUPPORTED", 409);
  }
  const before = {
    status: task.status,
    statusLabel: task.statusLabel,
    reviewedBy: task.reviewedBy,
  };
  if (action === "collect") {
    applyTaskActionStateV2(
      store,
      task,
      context,
      payload,
      "prepare_materials",
    );
    task.status = "processing";
    task.statusLabel = "资料收集中";
  } else {
    task.status = isEnterpriseOnboardingTask(task)
      ? "done"
      : BUSINESS_TASK_APPROVED_STATUS;
    task.statusLabel = isEnterpriseOnboardingTask(task)
      ? "已确认"
      : "已审批，等待人工办理";
    task.reviewedAt = new Date().toISOString();
  }
  task.reviewedBy = context.actorUserId;
  task.updatedAt = new Date().toISOString();
  task.version = Number(task.version || 1) + 1;
  appendTaskOsEvent(
    store,
    task,
    context,
    action === "collect" ? "approval_collecting" : "approval_approved",
    before,
  );
  appendAuthorizationAudit(store, {
    context,
    enterpriseId: task.enterpriseId,
    action: `approval:${action}`,
    resourceType: "task",
    resourceId: task.id,
    result: "success",
    details: {
      approvalType: payload.approvalType || "finance",
      beforeStatus: before.status,
      afterStatus: task.status,
      comment: payload.comment || "",
    },
  });
  if (action === "approve" && isEnterpriseOnboardingTask(task)) {
    syncEnterpriseConfirmationAfterTaskApproval(store, task, context);
  }
  return { ok: true, task: toTaskOsContract(task, store), rawTask: task };
}

function syncEnterpriseConfirmationAfterTaskApproval(store, task, context) {
  const enterprise = (store.enterprises || []).find((item) => {
    return (
      item.id === task.enterpriseId &&
      item.organizationId === task.organizationId
    );
  });
  if (!enterprise || enterprise.onboardingStatus === "CONFIRMED") return;
  const remaining = (store.taxTasks || []).filter((item) => {
    return (
      item.organizationId === task.organizationId &&
      item.enterpriseId === task.enterpriseId &&
      item.status !== "done"
    );
  });
  if (remaining.length) return;
  const previous = enterprise.onboardingStatus || "WAIT_OPERATOR";
  enterprise.onboardingStatus = "CONFIRMED";
  enterprise.updatedAt = new Date().toISOString();
  store.onboardingEvents = Array.isArray(store.onboardingEvents)
    ? store.onboardingEvents
    : [];
  store.onboardingEvents.unshift({
    id: `onboarding_event_${crypto.randomUUID()}`,
    organizationId: enterprise.organizationId,
    enterpriseId: enterprise.id,
    actorUserId: context.actorUserId,
    fromState: previous,
    toState: "CONFIRMED",
    createdAt: enterprise.updatedAt,
  });
}

async function runTaskOsExecution(store, context, payload) {
  const task = findScopedTask(store, context, payload.taskId);
  if (!task)
    return {
      ok: false,
      error: "TASK_NOT_FOUND",
      message: "任务不存在或无权访问",
    };
  if (task.t80Execution) {
    throw taskOsMutationError("T80_STANDARD_WORKFLOW_TRANSITION_REQUIRED", 409);
  }
  if (task.status !== BUSINESS_TASK_APPROVED_STATUS) {
    appendAuthorizationAudit(store, {
      context,
      enterpriseId: task.enterpriseId,
      action: "execution:blocked_without_approval",
      resourceType: "task",
      resourceId: task.id,
      details: { currentStatus: task.status },
    });
    return {
      ok: false,
      error: "TASK_APPROVAL_REQUIRED",
      message: "所有人工办理必须先完成审批",
      task: toTaskOsContract(task, store),
    };
  }
  const before = { status: task.status, statusLabel: task.statusLabel };
  task.status = BUSINESS_TASK_MANUAL_EXECUTING_STATUS;
  task.statusLabel = "人工办理中，等待回执上传";
  task.reviewedBy = context.actorUserId;
  task.reviewedAt = new Date().toISOString();
  task.updatedAt = task.reviewedAt;
  task.version = Number(task.version || 1) + 1;
  appendTaskOsEvent(store, task, context, "manual_execution_started", before);
  appendAuthorizationAudit(store, {
    context,
    enterpriseId: task.enterpriseId,
    action: "execution:manual_started",
    resourceType: "task",
    resourceId: task.id,
    result: "success",
    details: {
      externalApiCalled: false,
      operation: payload.operation || "manual_external_execution",
    },
  });
  return {
    ok: true,
    task: toTaskOsContract(task, store),
    status: BUSINESS_TASK_MANUAL_EXECUTING_STATUS,
    message: "已进入人工办理中，完成外部系统操作后需上传回执并复核",
  };
}

function findScopedTask(store, context, taskId) {
  return (store.taxTasks || []).find((item) => {
    return (
      item.id === taskId &&
      item.organizationId === context?.organizationId &&
      context.allowedEnterpriseIds.includes(item.enterpriseId)
    );
  });
}

function appendTaskOsEvent(store, task, context, action, before) {
  store.taxTaskEvents = Array.isArray(store.taxTaskEvents)
    ? store.taxTaskEvents
    : [];
  const eventAction =
    action === "approval_approved" || action === "execution_succeeded"
      ? "confirmed"
      : "updated";
  store.taxTaskEvents.unshift({
    id: `tax_task_event_${crypto.randomUUID()}`,
    taxTaskId: task.id,
    organizationId: task.organizationId,
    enterpriseId: task.enterpriseId,
    actorUserId: context.actorUserId,
    action: eventAction,
    before,
    after: {
      title: task.title,
      summary: task.summary,
      status: task.status,
      statusLabel: task.statusLabel,
      taskOsAction: action,
    },
    createdAt: new Date().toISOString(),
  });
}

function getRequestActor(req, store) {
  return validateAuthToken(store, null, requestAuthCredential(req));
}

function getRequestAuthSession(req, store) {
  return validateAuthSession(store, null, requestAuthCredential(req));
}

function requestAuthCredential(req) {
  const authorization = String(req.headers.authorization || "").trim();
  if (authorization) return authorization;
  return readCookie(req, authCookieName);
}

async function authenticateAdmissionCredential(credential) {
  if (!credential) return null;
  if (storage.driver === "postgres") {
    return (await getPostgresAuthService()).authenticate(credential);
  }
  const store = await readStore();
  return validateAuthSession(store, null, credential);
}

function hasAdmissionPermission(actor, permission, route) {
  const roles = Array.isArray(actor?.roles) ? actor.roles : [];
  if (permission === APPROVAL_REVIEW_PERMISSION) {
    return roles.some((role) =>
      ["system_admin", "organization_admin", "reviewer"].includes(role),
    );
  }
  if (route?.pathname?.startsWith("/api/accounting/") && roles.includes("system_admin")) {
    return false;
  }
  return Array.isArray(actor?.permissions) && actor.permissions.includes(permission);
}

function createRequestAbortScope(req, res) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  const close = () => {
    if (!req.complete && !res.writableEnded) abort();
  };
  if (req.aborted) abort();
  req.once("aborted", abort);
  req.once("close", close);
  return {
    signal: controller.signal,
    cleanup() {
      req.off("aborted", abort);
      req.off("close", close);
    },
  };
}

function readCookie(req, name) {
  const cookieHeader = String(req.headers.cookie || "");
  for (const part of cookieHeader.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0) continue;
    const key = part.slice(0, separator).trim();
    if (key !== name) continue;
    return decodeURIComponent(part.slice(separator + 1).trim());
  }
  return "";
}

function setAuthCookie(res, token, expiresAt) {
  const secure = isProductionReadinessRequired(process.env) ? "; Secure" : "";
  const expires = expiresAt
    ? `; Expires=${new Date(expiresAt).toUTCString()}`
    : "";
  res.setHeader(
    "set-cookie",
    `${authCookieName}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict${secure}${expires}`,
  );
}

function clearAuthCookie(res) {
  const secure = isProductionReadinessRequired(process.env) ? "; Secure" : "";
  res.setHeader(
    "set-cookie",
    `${authCookieName}=; Path=/; HttpOnly; SameSite=Strict${secure}; Max-Age=0`,
  );
}

function requireAuthenticated(
  res,
  req,
  store,
  body,
  {
    allowPasswordChangePending = false,
    allowMfaEnrollmentPending = false,
  } = {},
) {
  const actor = getRequestActor(req, store);
  if (
    !allowPasswordChangePending &&
    rejectPasswordChangeRequired(res, req, store, actor, "business_request")
  ) {
    return null;
  }
  if (
    !allowMfaEnrollmentPending &&
    rejectMfaEnrollmentRequired(res, req, store, actor, "business_request")
  ) {
    return null;
  }
  const context = withRequestContext(
    buildTrustedAccessContext(store, actor),
    req,
  );
  if (actor && hasSessionAccess(store, actor, body.sessionId)) {
    body.actorId = actor.id;
    body.tenantId = actor.tenantId;
    body.organizationId = context.organizationId;
    body.roles = context.roles;
    body.isAdmin =
      context.roles.includes("system_admin") ||
      context.roles.includes("organization_admin");
    body.enterpriseId = body.sessionId
      ? store.sessions.find((item) => item.id === body.sessionId)?.enterpriseId
      : body.enterpriseId;
    body.accessContext = context;
    return actor;
  }
  if (actor) {
    appendAuthorizationAudit(store, {
      context,
      enterpriseId: body.enterpriseId || null,
      action: "authorization:denied",
      resourceType: "business_request",
      resourceId: body.sessionId || body.id || null,
      details: { reason: "RESOURCE_SCOPE_DENIED" },
    });
    void writeStore(store).catch((error) => reportAsyncFailure(
      "audit_persistence_failed",
      error,
      { requestId: context.requestId, traceId: context.traceId },
    ));
    sendJson(res, 403, {
      error: "FORBIDDEN",
      message: "当前账号无权访问该业务资源",
    });
    return null;
  }
  sendJson(res, 401, {
    error: "UNAUTHORIZED",
    message: "登录已失效，请重新登录",
  });
  return null;
}

function requirePermission(res, req, store, body, requiredPermissions) {
  const actor = getRequestActor(req, store);
  if (
    rejectPasswordChangeRequired(
      res,
      req,
      store,
      actor,
      "permission_protected_request",
    )
  )
    return null;
  if (
    rejectMfaEnrollmentRequired(
      res,
      req,
      store,
      actor,
      "permission_protected_request",
    )
  )
    return null;
  const context = withRequestContext(
    buildTrustedAccessContext(store, actor),
    req,
  );
  const permissions = Array.isArray(requiredPermissions)
    ? requiredPermissions
    : [requiredPermissions];
  if (
    actor &&
    permissions.some((permission) => hasPermission(context, permission)) &&
    hasSessionAccess(store, actor, body.sessionId)
  ) {
    applyTrustedRequestBody(body, actor, context, store);
    return actor;
  }
  appendAuthorizationAudit(store, {
    context,
    enterpriseId: body.enterpriseId || null,
    action: "authorization:permission_denied",
    resourceType: "permission_protected_request",
    resourceId: body.sessionId || body.id || null,
    details: { requiredPermissions: permissions },
  });
  incrementMetric("permission_denial_total");
  void writeStore(store).catch((error) => reportAsyncFailure(
    "audit_persistence_failed",
    error,
    { requestId: context.requestId, traceId: context.traceId },
  ));
  sendJson(res, actor ? 403 : 401, {
    error: actor ? "PERMISSION_DENIED" : "UNAUTHORIZED",
    message: actor ? "当前账号缺少执行该操作的权限" : "登录已失效，请重新登录",
  });
  return null;
}

function requireManualExecutionMutationPermission(res, req, store, body) {
  const task = (store.taxTasks || []).find((item) => item.id === body.taskId);
  const requiredPermissions = task?.t80Execution
    ? [PERMISSIONS.EXECUTION_MANAGE, PERMISSIONS.STANDARD_WORKFLOW_TRANSITION]
    : PERMISSIONS.EXECUTION_MANAGE;
  return requirePermission(res, req, store, body, requiredPermissions);
}

function requireOperationalAlertManager(res, req, store, body) {
  const actor = getRequestActor(req, store);
  if (
    rejectPasswordChangeRequired(
      res,
      req,
      store,
      actor,
      "operational_alert_request",
    )
  )
    return null;
  if (
    rejectMfaEnrollmentRequired(
      res,
      req,
      store,
      actor,
      "operational_alert_request",
    )
  )
    return null;
  const context = withRequestContext(
    buildTrustedAccessContext(store, actor),
    req,
  );
  const canManageAlerts =
    context?.roles?.includes("system_admin") ||
    hasPermission(context, PERMISSIONS.ALERT_MANAGE);
  if (
    actor &&
    canManageAlerts &&
    hasSessionAccess(store, actor, body.sessionId)
  ) {
    applyTrustedRequestBody(body, actor, context, store);
    return actor;
  }
  appendAuthorizationAudit(store, {
    context,
    action: "authorization:operational_alert_denied",
    resourceType: "operational_alert",
    resourceId: body.alertId || null,
    details: { requiredPermission: PERMISSIONS.ALERT_MANAGE },
  });
  incrementMetric("permission_denial_total");
  void writeStore(store).catch((error) => reportAsyncFailure(
    "audit_persistence_failed",
    error,
    { requestId: context.requestId, traceId: context.traceId },
  ));
  sendJson(res, actor ? 403 : 401, {
    error: actor ? "PERMISSION_DENIED" : "UNAUTHORIZED",
    message: actor ? "当前账号无权处置运行告警" : "登录已失效，请重新登录",
  });
  return null;
}

function requirePlatformAdmin(res, req, store, body) {
  const authenticated = getRequestAuthSession(req, store);
  const actor = authenticated?.actor || null;
  if (rejectPasswordChangeRequired(res, req, store, actor, "platform_request"))
    return null;
  if (authenticated?.session?.authenticationLevel === "mfa_pending") {
    sendJson(res, 401, {
      error: "MFA_REQUIRED",
      message: "请输入双重验证码后继续",
    });
    return null;
  }
  if (rejectMfaEnrollmentRequired(res, req, store, actor, "platform_request"))
    return null;
  const context = withRequestContext(
    buildTrustedAccessContext(store, actor, authenticated?.session?.id || null),
    req,
  );
  if (actor && context?.roles?.includes("system_admin")) {
    body.actorId = actor.id;
    body.tenantId = actor.tenantId;
    body.roles = context.roles;
    body.permissions = context.permissions;
    body.accessContext = context;
    body.isPlatformAdmin = true;
    return actor;
  }
  appendAuthorizationAudit(store, {
    context,
    action: "authorization:platform_permission_denied",
    resourceType: "platform_request",
    resourceId: body.organizationId || body.planId || body.id || null,
    details: { requiredRole: "system_admin" },
  });
  incrementMetric("permission_denial_total");
  void writeStore(store).catch((error) => reportAsyncFailure(
    "audit_persistence_failed",
    error,
    { requestId: context.requestId, traceId: context.traceId },
  ));
  sendJson(res, actor ? 403 : 401, {
    error: actor ? "PLATFORM_PERMISSION_DENIED" : "UNAUTHORIZED",
    message: actor ? "仅平台超级管理员可访问该接口" : "登录已失效，请重新登录",
  });
  return null;
}

function canViewWorkbenchCredits(actor, context) {
  if (actor?.role === "customer") return false;
  const allowed = new Set([
    "organization_owner",
    "organization_admin",
    "client_service",
    "accounting_operator",
    "invoice_operator",
    "finance_operator",
    "reviewer",
  ]);
  return (context?.roles || []).some((role) => allowed.has(role));
}

function ensureT81PeriodIfActive(store, context, input = {}) {
  const organizationId = String(
    input.organizationId || context?.organizationId || "",
  ).trim();
  const binding = (store.tenantPlanBindings || []).find(
    (item) => item.organizationId === organizationId,
  );
  if (binding?.billingStatus !== "active") return null;
  return ensureCurrentCreditPeriod(store, context, input);
}

function rejectPasswordChangeRequired(res, req, store, actor, resourceType) {
  return false;
}

function rejectMfaEnrollmentRequired(res, req, store, actor, resourceType) {
  return false;
}

function applyTrustedRequestBody(body, actor, context, store) {
  body.actorId = actor.id;
  body.tenantId = actor.tenantId;
  body.organizationId = context.organizationId;
  body.roles = context.roles;
  body.permissions = context.permissions;
  body.isAdmin =
    context.roles.includes("system_admin") ||
    context.roles.includes("organization_admin");
  body.enterpriseId = body.sessionId
    ? store.sessions.find((item) => item.id === body.sessionId)?.enterpriseId
    : body.enterpriseId;
  body.accessContext = context;
}

function withRequestContext(context, req) {
  if (!context) return null;
  return {
    ...context,
    requestId: String(req.headers["x-request-id"] || crypto.randomUUID()).slice(
      0,
      120,
    ),
    traceId: String(
      req.headers["x-trace-id"] ||
        req.headers["x-request-id"] ||
        crypto.randomUUID(),
    ).slice(0, 120),
    ipAddress: String(req.socket.remoteAddress || "").slice(0, 120),
    userAgent: String(req.headers["user-agent"] || "").slice(0, 300),
  };
}

function enrichNewAuditLogs(store, existingIds, context, req) {
  const metadata = context || {
    requestId: String(req.headers["x-request-id"] || crypto.randomUUID()).slice(
      0,
      120,
    ),
    ipAddress: String(req.socket.remoteAddress || "").slice(0, 120),
    userAgent: String(req.headers["user-agent"] || "").slice(0, 300),
    sessionId: null,
  };
  for (const log of store.auditLogs || []) {
    if (existingIds.has(log.id)) continue;
    log.requestId = log.requestId || metadata.requestId;
    log.ipAddress = log.ipAddress || metadata.ipAddress;
    log.userAgent = log.userAgent || metadata.userAgent;
    log.sessionId = log.sessionId || metadata.sessionId || null;
  }
}

function hasSessionAccess(store, actor, sessionId) {
  if (!sessionId) return true;
  const session = store.sessions.find((item) => item.id === sessionId);
  if (!session) return false;
  const context = buildTrustedAccessContext(store, actor);
  return (
    session.organizationId === context?.organizationId &&
    canAccessEnterprise(store, context, session.enterpriseId) &&
    (actor.role !== "customer" || session.customerUserId === actor.id)
  );
}

function requireInvoiceAccess(res, store, body) {
  if (!body.id) return true;
  const actor = getActor(store, body.actorId);
  const context = buildTrustedAccessContext(store, actor);
  const invoice = store.invoices.find((item) => item.id === body.id);
  const allowed =
    !invoice ||
    (actor &&
      invoice.organizationId === context?.organizationId &&
      canAccessEnterprise(store, context, invoice.enterpriseId) &&
      (actor.role !== "customer" || invoice.customerUserId === actor.id));
  if (allowed) return true;
  sendJson(res, 403, {
    error: "FORBIDDEN",
    message: "当前账号无权访问该开票记录",
  });
  return false;
}

function getLoginAttemptKey(req, username) {
  return crypto
    .createHash("sha256")
    .update(
      `${req.socket.remoteAddress || "local"}:${String(username || "")
        .trim()
        .toLowerCase()}`,
    )
    .digest("hex");
}

function isLoginRateLimited(store, key) {
  store.authLoginAttempts = Array.isArray(store.authLoginAttempts)
    ? store.authLoginAttempts
    : [];
  const record = store.authLoginAttempts.find(
    (attempt) => attempt.keyHash === key,
  );
  if (!record) return false;
  if (Date.now() - new Date(record.startedAt).getTime() > loginWindowMs) {
    store.authLoginAttempts = store.authLoginAttempts.filter(
      (attempt) => attempt.keyHash !== key,
    );
    return false;
  }
  return (
    Number(record.failureCount || 0) >= maxLoginAttempts &&
    new Date(record.lockedUntil || 0).getTime() > Date.now()
  );
}

function recordLoginAttempt(store, key, succeeded) {
  store.authLoginAttempts = Array.isArray(store.authLoginAttempts)
    ? store.authLoginAttempts
    : [];
  const current = store.authLoginAttempts.find(
    (attempt) => attempt.keyHash === key,
  );
  if (succeeded) {
    store.authLoginAttempts = store.authLoginAttempts.filter(
      (attempt) => attempt.keyHash !== key,
    );
    return { locked: false, unlocked: Boolean(current) };
  }
  const timestamp = new Date();
  if (
    !current ||
    timestamp.getTime() - new Date(current.startedAt).getTime() > loginWindowMs
  ) {
    store.authLoginAttempts = store.authLoginAttempts.filter(
      (attempt) => attempt.keyHash !== key,
    );
    store.authLoginAttempts.push({
      keyHash: key,
      failureCount: 1,
      startedAt: timestamp.toISOString(),
      lockedUntil: null,
      updatedAt: timestamp.toISOString(),
    });
    return { locked: false, unlocked: false };
  }
  current.failureCount = Number(current.failureCount || 0) + 1;
  current.updatedAt = timestamp.toISOString();
  if (current.failureCount >= maxLoginAttempts) {
    current.lockedUntil = new Date(
      timestamp.getTime() + loginWindowMs,
    ).toISOString();
    return { locked: true, unlocked: false };
  }
  return { locked: false, unlocked: false };
}

async function handleHttpRequest(req, res) {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const requestId = normalizeCorrelationId(req.headers["x-request-id"]) || crypto.randomUUID();
  const traceId = normalizeCorrelationId(req.headers["x-trace-id"]) || requestId;
  const operationsTraceProbe = req.headers["x-operations-trace-probe"] === "1";
  req.headers["x-request-id"] = requestId;
  req.headers["x-trace-id"] = traceId;
  res.setHeader("x-request-id", requestId);
  res.setHeader("x-trace-id", traceId);
  incrementMetric("request_total");
  try {
    if (req.method === "GET" && url.pathname === "/health") {
      sendJson(res, 200, {
        status: "ok",
        service: "zhangling-ai",
      });
      return;
    }
    if (req.method === "GET" && url.pathname === "/health/live") {
      sendJson(res, 200, { ok: true, status: "live" });
      return;
    }
    if (req.method === "GET" && url.pathname === "/health/ready") {
      try {
        const readiness = await evaluateRuntimeReadiness();
        updateReadinessStatus(readiness.status);
        if (operationsTraceProbe) {
          structuredLog("operations_trace_probe", {
            requestId,
            traceId,
            operation: "GET /health/ready",
            resultStatus: readiness.status,
          });
        }
        sendJson(res, readiness.ok ? 200 : 503, {
          ok: readiness.ok,
          status: readiness.status,
          checkedAt: readiness.checkedAt,
          summary: readiness.summary,
          checks: readiness.checks,
        });
      } catch {
        incrementMetric("database_error_total");
        updateReadinessStatus("not_ready");
        const readiness = evaluateProductionReadiness({
          env: process.env,
          storageHealth: { ok: false, driver: storage.driver },
          modelProbe: null,
        });
        sendJson(res, 503, {
          ok: false,
          status: "not_ready",
          checkedAt: readiness.checkedAt,
          summary: readiness.summary,
          checks: readiness.checks,
        });
      }
      return;
    }
    const csrfCheck = validateCookieMutationOrigin(req, process.env);
    if (!csrfCheck.ok) {
      incrementMetric("permission_denial_total");
      structuredLog("csrf_origin_denied", {
        requestId,
        traceId,
        operation: `${req.method} ${url.pathname}`,
        resultStatus: csrfCheck.error,
        errorSummary: csrfCheck.error,
      });
      sendJson(res, 403, {
        error: csrfCheck.error,
        message: "请求来源校验失败，请刷新页面后重试",
      });
      return;
    }
    const requestAbort = createRequestAbortScope(req, res);
    try {
      const validatedSyntheticLane = resolveCapacityValidationLane({
        method: req.method,
        pathname: url.pathname,
        token: req.headers["x-capacity-validation-token"],
        lane: req.headers["x-capacity-validation-lane"],
        remoteAddress: req.socket.remoteAddress,
      }, process.env);
      await requestAdmission.run(
        {
          method: req.method,
          pathname: url.pathname,
          credential: requestAuthCredential(req),
          signal: requestAbort.signal,
          routeTemplate: url.pathname,
          traceId,
          validatedSyntheticLane,
        },
        () => runSqliteAggregateMutation(req, async () => {
    if (req.method === "POST" && [
      "/internal/capacity/hold",
      "/internal/capacity/status",
    ].includes(url.pathname)) {
      const synthetic = await handleCapacityValidationRoute({
        method: req.method,
        pathname: url.pathname,
        token: req.headers["x-capacity-validation-token"],
        remoteAddress: req.socket.remoteAddress,
        body: await readBody(req),
      }, process.env);
      if (!synthetic) {
        sendJson(res, 404, { error: "NOT_FOUND" });
        return;
      }
      sendJson(res, synthetic.status, synthetic.body);
      return;
    }
    if (url.pathname.startsWith("/api/wecom/callback/") && ["GET", "POST"].includes(req.method)) {
      if (await handlePostgresWecomCallback(req, res, url)) return;
    }
    if (req.method === "GET" && url.pathname === "/api/wecom/callback") {
      const echo = verifyWecomUrl(url.searchParams, process.env);
      res.writeHead(200, {
        "content-type": "text/plain; charset=utf-8",
        "x-content-type-options": "nosniff",
        "cache-control": "no-store",
        "content-length": Buffer.byteLength(echo),
      });
      res.end(echo);
      return;
    }
    if (
      req.method === "GET" &&
      url.pathname.startsWith("/api/platform/branding/assets/")
    ) {
      const asset = await readBrandingAssetFromUrl(url.pathname);
      if (!asset.ok) {
        sendJson(res, asset.status || 404, {
          error: asset.error || "BRAND_ASSET_NOT_FOUND",
        });
        return;
      }
      res.writeHead(200, {
        "content-type": asset.mimeType,
        "x-content-type-options": "nosniff",
        "content-security-policy":
          "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox",
        "cache-control": "public, max-age=3600",
        "content-length": asset.buffer.length,
      });
      res.end(asset.buffer);
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/wecom/callback") {
      if (storage.driver === "postgres") {
        sendJson(res, 503, { error: "CHANNEL_NOT_ENABLED", message: "企业微信渠道尚未启用，请使用网页工作空间。" });
        return;
      }
      const rawBody = await readRawBody(req);
      const store = await readStore();
      const result = await processWecomCallback({
        store,
        rawBody,
        query: url.searchParams,
        env: process.env,
        orchestrate: orchestrateTaxAIMessage,
        fallbackHandler: (currentStore, context, message) => {
          return handleChatMessage(currentStore, {
            actorId: context.actorUserId,
            sessionId: context.sessionId,
            enterpriseId: context.enterpriseId,
            message,
            accessContext: context,
          });
        },
      });
      await writeStore(store);
      res.writeHead(200, {
        "content-type": "application/xml; charset=utf-8",
        "x-content-type-options": "nosniff",
        "cache-control": "no-store",
        "transfer-encoding": "chunked",
      });
      res.write(result.responseBody);
      res.end();
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/feishu/callback") {
      if (storage.driver === "postgres") {
        sendJson(res, 503, { error: "CHANNEL_NOT_ENABLED", message: "飞书渠道尚未启用，请使用网页工作空间。" });
        return;
      }
      const rawBody = await readRawBody(req);
      const store = await readStore();
      const result = await processFeishuCallback({
        store,
        rawBody,
        env: process.env,
        orchestrate: orchestrateTaxAIMessage,
        fallbackHandler: (currentStore, context, message) => {
          return handleChatMessage(currentStore, {
            actorId: context.actorUserId,
            sessionId: context.sessionId,
            enterpriseId: context.enterpriseId,
            message,
            accessContext: context,
          });
        },
      });
      await writeStore(store);
      sendJson(res, 200, result.responseBody);
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/dingtalk/callback") {
      if (storage.driver === "postgres") {
        sendJson(res, 503, { error: "CHANNEL_NOT_ENABLED", message: "钉钉渠道尚未启用，请使用网页工作空间。" });
        return;
      }
      const rawBody = await readRawBody(req);
      const store = await readStore();
      const result = await processDingtalkCallback({
        store,
        rawBody,
        headers: req.headers,
        query: url.searchParams,
        env: process.env,
        orchestrate: orchestrateTaxAIMessage,
        fallbackHandler: (currentStore, context, message) => {
          return handleChatMessage(currentStore, {
            actorId: context.actorUserId,
            sessionId: context.sessionId,
            enterpriseId: context.enterpriseId,
            message,
            accessContext: context,
          });
        },
      });
      await writeStore(store);
      sendJson(res, 200, result.responseBody);
      return;
    }
    if (
      req.method === "POST" &&
      url.pathname === "/api/vendor-callbacks/invoice"
    ) {
      if (storage.driver === "postgres") {
        sendJson(res, 503, { error: "VENDOR_CALLBACK_NOT_ENABLED", message: "外部开票回调尚未启用。" });
        return;
      }
      const rawBody = await readRawBody(req);
      const store = await readStore();
      const result = await processInvoiceSandboxCallback(store, {
        rawBody,
        headers: req.headers,
        organizationId: String(req.headers["x-organization-id"] || ""),
        secretReference: process.env.INVOICE_CALLBACK_SECRET_REF,
      });
      await writeStore(store);
      sendJson(res, 202, {
        ok: result.ok,
        duplicate: result.duplicate,
        status: result.callback?.status || "duplicate",
      });
      return;
    }
    if (url.pathname.startsWith("/api/") || appOnlyPaths.has(url.pathname)) {
      await handleApi(req, res, url);
      return;
    }
    sendJson(res, 404, { error: "NOT_FOUND" });
        }),
      );
    } catch (error) {
      if (error instanceof CapacityBusyError || error?.code === "SYSTEM_CAPACITY_BUSY") {
        if (!res.destroyed && !res.headersSent) {
          writeCapacityBusyResponse(res, error, {
            retryAfterSeconds: requestAdmission.retryAfterSeconds,
            traceId,
          });
        }
        return;
      }
      throw error;
    } finally {
      requestAbort.cleanup();
    }
  } catch (error) {
    incrementMetric("request_failure_total");
    const internalErrorCode = String(error.code || error.message || "UNCLASSIFIED_ERROR").slice(0, 160);
    if (/TIMEOUT|TIMED_OUT/i.test(internalErrorCode)) incrementMetric("api_timeout_total");
    if (/POOL|CONNECTION.*TIMEOUT|TOO MANY CLIENTS/i.test(internalErrorCode)) {
      incrementMetric("database_pool_exhaustion_total");
    }
    if (/POSTGRES|DATABASE|SQL|CONNECTION/i.test(internalErrorCode)) {
      incrementMetric("database_error_total");
    }
    const clientErrors = new Set([
      "INVALID_JSON_BODY",
      "INVALID_BUSINESS_TYPE",
      "INVALID_APPROVAL_STATE",
      "INVALID_BUSINESS_ID",
      "INVALID_IDEMPOTENCY_KEY",
      "INVALID_TAXPAYER_IDENTIFIER",
      "INVALID_EMAIL",
      "INVALID_MONEY",
      "INVALID_TAX_RATE",
      "INVALID_INVOICE_ITEMS",
      "INVOICE_ITEMS_REQUIRED",
      "INVOICE_VALIDATION_FAILED",
      "FIELD_TOO_LONG",
      "INVALID_PAGE",
      "INVALID_PAGE_SIZE",
      "INVALID_SORT_FIELD",
      "INVALID_SORT_DIRECTION",
      "INVALID_CONFIDENCE",
      "DECLARATION_TYPE_INVALID",
      "DECLARATION_PERIOD_INVALID",
      "DECLARATION_INPUT_TOO_LARGE",
      "MEMORY_KEY_INVALID",
      "MEMORY_VALUE_REQUIRED",
      "REQUIRED_IDEMPOTENCY_KEY",
      "ALERT_ACTION_INVALID",
      "ALERT_COMMENT_REQUIRED",
      "ALERT_ASSIGNEE_SCOPE_DENIED",
      "ALERT_ASSIGNEE_UNCHANGED",
      "PROVIDER_CONFIGURATION_UNSAFE",
      "PRODUCTION_MODE_FORBIDDEN",
      "P4_SINGLE_PROVIDER_SCOPE_REQUIRED",
      "CALLBACK_CONTENT_TYPE_INVALID",
      "CALLBACK_SIGNATURE_REQUIRED",
      "CALLBACK_TIMESTAMP_INVALID",
      "CALLBACK_NONCE_INVALID",
      "CALLBACK_SIGNATURE_INVALID",
      "CALLBACK_JSON_INVALID",
      "CALLBACK_SCOPE_MISMATCH",
      "RECONCILIATION_OUTCOME_INVALID",
      "RECONCILIATION_STATE_INVALID",
      "ONBOARDING_MESSAGE_REQUIRED",
      "ATTACHMENT_TYPE_NOT_ALLOWED",
      "ATTACHMENT_PURPOSE_INVALID",
      "ATTACHMENT_EXECUTION_CONTEXT_REQUIRED",
      "ATTACHMENT_EXTENSION_MISMATCH",
      "ATTACHMENT_IDEMPOTENCY_KEY_INVALID",
      "ATTACHMENT_SIZE_INVALID",
      "ATTACHMENT_CONTENT_INVALID",
      "AGENT_NOT_FOUND",
      "AGENT_PLAN_NOT_ALLOWED",
      "TAX_TASK_TITLE_REQUIRED",
      "TAX_TASK_SUMMARY_REQUIRED",
      "TAX_TASK_ACTION_INVALID",
      "PLATFORM_TENANT_STATUS_INVALID",
      "PLATFORM_BILLING_STATUS_INVALID",
      "PLATFORM_AGENT_MODEL_INVALID",
      "PLATFORM_IMPORT_CONNECTOR_INVALID",
      "PLATFORM_IMPORT_TYPE_INVALID",
      "PLATFORM_PAGE_SIZE_INVALID",
      "PLATFORM_INSPECTION_REASON_REQUIRED",
      "PLATFORM_INSPECTION_REASON_INVALID",
      "PLATFORM_INSPECTION_TARGET_INVALID",
      "PLATFORM_INSPECTION_ENTERPRISE_REQUIRED",
      "PLATFORM_INSPECTION_SESSION_INVALID",
      "ENTRY_MAPPING_PLATFORM_INVALID",
      "ENTRY_MAPPING_EXTERNAL_TENANT_REQUIRED",
      "ENTRY_MAPPING_CHANNEL_REQUIRED",
      "FEISHU_INVALID_JSON",
      "FEISHU_DECRYPT_JSON_INVALID",
      "FEISHU_TOKEN_INVALID",
      "FEISHU_ROUTE_TENANT_MISMATCH",
      "FEISHU_CONTEXT_DENIED",
      "FEISHU_COMPANY_ACCESS_DENIED",
      "FEISHU_ENCRYPT_KEY_MISSING",
      "FEISHU_DECRYPT_FAILED",
      "DINGTALK_INVALID_JSON",
      "DINGTALK_SIGNATURE_REQUIRED",
      "DINGTALK_SIGNATURE_INVALID",
      "DINGTALK_CALLBACK_SECRET_MISSING",
      "DINGTALK_ROUTE_TENANT_MISMATCH",
      "DINGTALK_CONTEXT_DENIED",
      "DINGTALK_COMPANY_ACCESS_DENIED",
      "BRAND_ASSET_TYPE_NOT_ALLOWED",
      "BRAND_ASSET_SIZE_INVALID",
      "BRAND_ASSET_CONTENT_INVALID",
      "BRAND_ASSET_PATH_INVALID",
      "MANUAL_EXECUTION_IDEMPOTENCY_REQUIRED",
      "MANUAL_EXECUTION_VERSION_REQUIRED",
      "MANUAL_EXECUTION_REVIEW_DECISION_INVALID",
      "INVOICE_SUPPLEMENT_REVIEW_DECISION_INVALID",
      "INVOICE_SUPPLEMENT_REJECTION_REASON_REQUIRED",
      "BUSINESS_CASE_STATUS_INVALID",
      "BUSINESS_CASE_DISPUTE_REASON_REQUIRED",
      "EXECUTION_EVIDENCE_RECEIPT_INCOMPLETE",
      "EXECUTION_EVIDENCE_RECEIPT_INVALID",
      "ACCOUNTING_API_NOT_FOUND",
      "REQUIRED_ENTERPRISE_ID",
      "REQUIRED_ACCOUNT_BOOK_ID",
      "REQUIRED_VOUCHER_DRAFT_ID",
      "REQUIRED_IDEMPOTENCY_KEY",
      "REQUIRED_FILING_PREPARATION_ID",
      "INVALID_PERIOD",
      "INVALID_DATE",
      "INVALID_EXPORT_FORMAT",
      "VOUCHER_DRAFT_NOT_BALANCED",
      "VOUCHER_DRAFT_NOT_APPROVED",
      "VOUCHER_DRAFT_NOT_PENDING_REVIEW",
      "AGENT_ACCOUNTING_FACT_WRITE_FORBIDDEN",
      "COLLABORATOR_USER_IDS_INVALID",
      "COLLABORATOR_USER_ID_REQUIRED",
      "MATERIAL_CHECKLIST_INVALID",
      "MATERIAL_CODE_REQUIRED",
      "MATERIAL_CODE_DUPLICATE",
      "MATERIAL_LABEL_REQUIRED",
      "MATERIAL_STATUS_REQUIRED",
      "MATERIAL_STATUS_INVALID",
      "MATERIAL_DUE_AT_INVALID",
      "MATERIAL_UPDATED_AT_INVALID",
      "SERVICE_EXCEPTION_EVIDENCE_REQUIRED",
      "SERVICE_OWNER_CANNOT_BE_COLLABORATOR",
      "SERVICE_PERIOD_REQUIRED",
      "SERVICE_PERIOD_INVALID",
      "SERVICE_PERIOD_RANGE_INVALID",
      "SERVICE_PERIOD_START_INVALID",
      "SERVICE_PERIOD_END_INVALID",
      "SERVICE_CONTRACT_INVALID",
      "SERVICE_CONTRACT_STATUS_REQUIRED",
      "SERVICE_CONTRACT_STATUS_INVALID",
      "SERVICE_CONTRACT_ID_REQUIRED",
      "SERVICE_CONTRACT_START_INVALID",
      "SERVICE_CONTRACT_END_INVALID",
      "SERVICE_CONTRACT_AMOUNT_CENTS",
      "SERVICE_CONTRACT_RENEWAL_DUE_INVALID",
      "BILLING_CYCLE_REQUIRED",
      "BILLING_CYCLE_INVALID",
      "RECEIVABLE_INVALID",
      "RECEIVABLE_STATUS_REQUIRED",
      "RECEIVABLE_STATUS_INVALID",
      "RECEIVABLE_ID_REQUIRED",
      "RECEIVABLE_PERIOD_REQUIRED",
      "RECEIVABLE_AMOUNT_CENTS",
      "RECEIVABLE_PAID_CENTS",
      "RECEIVABLE_DUE_AT_INVALID",
      "PAYMENT_INVALID",
      "PAYMENT_ID_REQUIRED",
      "PAYMENT_RECEIVABLE_ID_REQUIRED",
      "PAYMENT_AMOUNT_CENTS",
      "PAYMENT_PAID_AT_INVALID",
      "PAYMENT_RECEIVABLE_NOT_FOUND",
      "PAYMENT_EXCEEDS_RECEIVABLE",
      "COMMAND_NOT_APPROVED",
      "TICKET_REPLY_REQUIRED",
      "SUPPLIER_SECRET_FIELD_FORBIDDEN",
      "SUPPLIER_CAPABILITY_NOT_ALLOWED",
      "SUPPLIER_STAGE_NOT_ALLOWED",
      "SUPPLIER_CAPABILITY_NOT_AVAILABLE",
      "INVALID_PERIOD_MONTH",
      "INVALID_AMOUNT",
      "ANNOUNCEMENT_AUDIENCE_NOT_ALLOWED",
      "ANNOUNCEMENT_AUDIENCE_REQUIRED",
      "ANNOUNCEMENT_ORGANIZATION_NOT_FOUND",
      "ANNOUNCEMENT_CATEGORY_NOT_ALLOWED",
      "ROLLOUT_FEATURE_NOT_ALLOWED",
      "ROLLOUT_AUDIENCE_NOT_ALLOWED",
      "ROLLOUT_AUDIENCE_REQUIRED",
      "ROLLOUT_ORGANIZATION_NOT_FOUND",
      "TASK_STATE_PILOT_ORGANIZATION_REQUIRED",
      "TASK_STATE_PILOT_ORGANIZATION_NOT_FOUND",
      "TASK_STATE_PILOT_CAPABILITY_REQUIRED",
      "TASK_STATE_PILOT_CAPABILITY_NOT_ALLOWED",
      "FIELD_TOO_LONG",
    ]);
    const notFoundErrors = new Set([
      "APPROVAL_NOT_FOUND",
      "RESOURCE_NOT_FOUND",
      "INVOICE_NOT_FOUND",
      "INVOICE_SUPPLEMENT_ATTACHMENT_NOT_FOUND",
      "TICKET_NOT_FOUND",
      "TICKET_CONVERSATION_NOT_FOUND",
      "ASSIGNEE_NOT_FOUND",
      "KNOWLEDGE_NOT_FOUND",
      "DECLARATION_NOT_FOUND",
      "CALCULATION_NOT_FOUND",
      "MEMORY_NOT_FOUND",
      "ALERT_NOT_FOUND",
      "EXECUTION_NOT_FOUND",
      "CALLBACK_BUSINESS_NOT_FOUND",
      "TAX_TASK_NOT_FOUND",
      "MANUAL_EXECUTION_TASK_NOT_FOUND",
      "MANUAL_EXECUTION_EVIDENCE_NOT_FOUND",
      "BUSINESS_CASE_NOT_FOUND",
      "PLATFORM_TENANT_NOT_FOUND",
      "PLATFORM_PLAN_NOT_FOUND",
      "PLATFORM_AGENT_NOT_FOUND",
      "PLATFORM_SERVICE_TEMPLATE_NOT_FOUND",
      "PLATFORM_INSPECTION_NOT_FOUND",
      "ENTRY_MAPPING_ENTERPRISE_NOT_FOUND",
      "ENTRY_MAPPING_SESSION_NOT_FOUND",
      "ENTRY_MAPPING_CUSTOMER_NOT_FOUND",
      "FEISHU_ROUTE_NOT_FOUND",
      "FEISHU_TENANT_NOT_FOUND",
      "FEISHU_COMPANY_NOT_FOUND",
      "FEISHU_SESSION_NOT_FOUND",
      "FEISHU_ACTOR_NOT_FOUND",
      "DINGTALK_ROUTE_NOT_FOUND",
      "DINGTALK_TENANT_NOT_FOUND",
      "DINGTALK_COMPANY_NOT_FOUND",
      "DINGTALK_SESSION_NOT_FOUND",
      "DINGTALK_ACTOR_NOT_FOUND",
      "BRAND_ASSET_NOT_FOUND",
      "ENTERPRISE_NOT_FOUND",
      "ACCOUNT_BOOK_NOT_FOUND",
      "VOUCHER_DRAFT_NOT_FOUND",
      "SERVICE_OWNER_NOT_FOUND",
      "SERVICE_COLLABORATOR_NOT_FOUND",
      "FINANCIAL_STATEMENT_NOT_FOUND",
      "FILING_PREPARATION_NOT_FOUND",
      "BUSINESS_COMMAND_NOT_FOUND",
      "SUPPLIER_NOT_FOUND",
      "ANNOUNCEMENT_NOT_FOUND",
      "ROLLOUT_NOT_FOUND",
    ]);
    const conflictErrors = new Set([
      "APPROVAL_VERSION_CONFLICT",
      "ILLEGAL_APPROVAL_TRANSITION",
      "STORE_VERSION_CONFLICT",
      "INVOICE_VERSION_CONFLICT",
      "ILLEGAL_INVOICE_TRANSITION",
      "INVOICE_NOT_EDITABLE",
      "INVOICE_SUPPLEMENT_NOT_ALLOWED",
      "INVOICE_SUPPLEMENT_REVIEW_NOT_ALLOWED",
      "INVOICE_SUPPLEMENT_REVIEW_VERSION_CONFLICT",
      "INVOICE_SUPPLEMENT_ATTACHMENTS_REQUIRED",
      "INVOICE_SUPPLEMENT_ATTACHMENTS_UNREVIEWED",
      "INVOICE_SUPPLEMENT_REPLACEMENT_NOT_ALLOWED",
      "INVOICE_RETURN_NOT_ALLOWED",
      "INVOICE_REVIEW_NOT_ALLOWED",
      "INVOICE_NOT_APPROVED",
      "DUPLICATE_EXECUTION_BLOCKED",
      "INVOICE_RETRY_NOT_ALLOWED",
      "TICKET_VERSION_CONFLICT",
      "ILLEGAL_TICKET_TRANSITION",
      "TICKET_ASSIGNEE_REQUIRED",
      "TICKET_NOT_REPLYABLE",
      "ASSIGNEE_SCOPE_DENIED",
      "KNOWLEDGE_VERSION_CONFLICT",
      "KNOWLEDGE_NOT_EDITABLE",
      "KNOWLEDGE_PUBLISH_NOT_ALLOWED",
      "ANNOUNCEMENT_VERSION_CONFLICT",
      "ANNOUNCEMENT_NOT_EDITABLE",
      "ANNOUNCEMENT_SUBMIT_NOT_ALLOWED",
      "ANNOUNCEMENT_PUBLISH_NOT_ALLOWED",
      "ANNOUNCEMENT_WITHDRAW_NOT_ALLOWED",
      "ROLLOUT_VERSION_CONFLICT",
      "ROLLOUT_NOT_EDITABLE",
      "ROLLOUT_SUBMIT_NOT_ALLOWED",
      "ROLLOUT_PUBLISH_NOT_ALLOWED",
      "ROLLOUT_ROLLBACK_NOT_ALLOWED",
      "DECLARATION_VERSION_CONFLICT",
      "DECLARATION_NOT_DRAFT",
      "DECLARATION_NOT_REVIEWABLE",
      "DECLARATION_NOT_APPROVED",
      "EXECUTION_IDEMPOTENCY_CONFLICT",
      "ILLEGAL_EXECUTION_TRANSITION",
      "EXECUTION_CANCEL_AFTER_CALL_FORBIDDEN",
      "ALERT_STATE_INVALID",
      "CALLBACK_REPLAY_DETECTED",
      "ENTERPRISE_CREDIT_CODE_CONFLICT",
      "TAX_TASK_TRANSITION_INVALID",
      "TAX_TASK_AUTHORIZATION_REQUIRED",
      "MANUAL_EXECUTION_APPROVAL_REQUIRED",
      "MANUAL_EXECUTION_STATE_INVALID",
      "MANUAL_EXECUTION_RECEIPT_REQUIRED",
      "MANUAL_EXECUTION_VERSION_CONFLICT",
      "MANUAL_EXECUTION_IDEMPOTENCY_CONFLICT",
      "MANUAL_EXECUTION_ALREADY_REVIEWED",
      "BUSINESS_CASE_TRANSITION_INVALID",
      "BUSINESS_CASE_RECEIPT_NOT_APPROVED",
      "BUSINESS_CASE_CONFIRMATION_STATE_INVALID",
      "PLATFORM_SYSTEM_ADMIN_TENANT_CANNOT_BE_DISABLED",
      "PLATFORM_INSPECTION_TARGET_DISABLED",
      "ACCOUNTING_VERSION_CONFLICT",
      "ACCOUNTING_PERIOD_CLOSED",
      "ORG_OPERATION_VERSION_CONFLICT",
      "VOUCHER_VERSION_CONFLICT",
      "VOUCHER_REVIEW_NOT_ALLOWED",
      "VOUCHER_DRAFT_NOT_EDITABLE",
      "VOUCHER_DRAFT_SELF_REVIEW_FORBIDDEN",
      "VOUCHER_ALREADY_POSTED",
      "T80_IDEMPOTENCY_KEY_REUSE_CONFLICT",
      "T80_ACCOUNTING_SERVICE_WRITE_CONFLICT",
      "T80_RETRY_LIMIT_EXCEEDED",
      "T80_WORKFLOW_EXECUTION_IDENTITY_IMMUTABLE",
      "T80_CONFIGURATION_SNAPSHOT_REQUIRED",
      "T80_WORKFLOW_VERSION_NOT_SUPPORTED",
      "T80_AGENT_CONFIG_VERSION_NOT_SUPPORTED",
      "T80_PLATFORM_TEMPLATE_VERSION_NOT_SUPPORTED",
      "T80_WORKFLOW_VERSION_MISMATCH",
      "T80_AGENT_CONFIG_VERSION_MISMATCH",
      "T80_TASK_EXECUTION_SNAPSHOT_MISMATCH",
      "T80_STANDARD_WORKFLOW_TRANSITION_REQUIRED",
      "ATTACHMENT_TASK_STATE_INVALID",
      "ATTACHMENT_IDEMPOTENCY_CONFLICT",
      "ATTACHMENT_NOT_READY",
      "TASK_TEMPORARILY_UNAVAILABLE",
    ]);
    const requestErrorCode = error.code || error.message;
    const accountingStatus = isAccountingServiceRoute(url.pathname)
      ? accountingHttpStatus(requestErrorCode)
      : null;
    const externalGovernanceSelfApprovalErrors = new Set([
      "EXTERNAL_ADMISSION_SELF_APPROVAL_FORBIDDEN",
      "EXTERNAL_PILOT_SELF_APPROVAL_FORBIDDEN",
      "POLICY_PACKAGE_SELF_APPROVAL_FORBIDDEN",
    ]);
    const platformGlobalKnowledgeStatus =
      url.pathname.startsWith("/api/platform/global-knowledge/")
        ? platformGlobalKnowledgeHttpStatus(requestErrorCode)
        : null;
    const isT80ConfigurationError =
      url.pathname.startsWith("/api/t80/configuration/")
      && String(requestErrorCode || "").startsWith("T80_");
    const isT80WorkflowRequest =
      url.pathname.startsWith("/api/t80/workflow-executions/");
    const t80WorkflowStatus = isT80WorkflowRequest
      ? t80WorkflowHttpStatus(requestErrorCode)
      : null;
    const isManualExecutionRequest =
      url.pathname.startsWith("/api/manual-executions/");
    const manualExecutionStatus = isManualExecutionRequest
      ? manualExecutionHttpStatus(requestErrorCode)
      : null;
    const t81CreditStatus = t81CreditHttpStatus(requestErrorCode);
    const statusCode =
      error.message === "REQUEST_BODY_TOO_LARGE"
        ? 413
        : externalGovernanceSelfApprovalErrors.has(requestErrorCode)
          ? 403
        : platformGlobalKnowledgeStatus !== null
          ? platformGlobalKnowledgeStatus
        : isT80WorkflowRequest
          ? (t80WorkflowStatus ?? 500)
        : isManualExecutionRequest
          ? (manualExecutionStatus ?? 500)
        : t81CreditStatus !== null
          ? t81CreditStatus
        : accountingStatus !== null
          ? accountingStatus
        : String(requestErrorCode || "").startsWith("REQUIRED_")
          ? 400
        : clientErrors.has(requestErrorCode)
          ? 400
          : !isT80ConfigurationError
              && (notFoundErrors.has(requestErrorCode)
                || String(requestErrorCode || "").endsWith("_NOT_FOUND"))
            ? 404
            : conflictErrors.has(requestErrorCode) || String(requestErrorCode || "").endsWith("_VERSION_CONFLICT")
              ? 409
              : isT80ConfigurationError
                ? 400
              : String(requestErrorCode || "").startsWith("EXTERNAL_") || String(requestErrorCode || "").startsWith("POLICY_PACKAGE_") || String(requestErrorCode || "").startsWith("POLICY_DISTRIBUTION_")
                ? 400
              : [
                    "PERMISSION_DENIED",
                    "AUDIT_SCOPE_DENIED",
                    "SELF_APPROVAL_FORBIDDEN",
                    "MANUAL_EXECUTION_SELF_REVIEW_FORBIDDEN",
                    "KNOWLEDGE_SELF_PUBLISH_FORBIDDEN",
                    "ANNOUNCEMENT_SELF_PUBLISH_FORBIDDEN",
                    "ROLLOUT_SELF_PUBLISH_FORBIDDEN",
                    "BUSINESS_CASE_CUSTOMER_REQUIRED",
                    "ORG_OPERATIONS_ADMIN_REQUIRED",
                    "T80_WORKFLOW_ACTOR_ROLE_FORBIDDEN",
                    "T80_ACCOUNTING_SERVICE_ACTOR_REQUIRED",
                  ].includes(requestErrorCode)
                ? 403
                : 500;
    const rawErrorCode = error.code || error.message;
    const errorCode =
      statusCode === 500
        ? "INTERNAL_ERROR"
        : isT80WorkflowRequest
          && rawErrorCode === "STORE_VERSION_CONFLICT"
          ? "T80_WORKFLOW_EXECUTION_VERSION_CONFLICT"
        : url.pathname.startsWith("/api/t80/configuration/")
          && rawErrorCode === "STORE_VERSION_CONFLICT"
          ? "T80_CONFIGURATION_VERSION_CONFLICT"
          : rawErrorCode;
    if (statusCode === 500) incrementMetric("internal_error_total");
    const publicErrorMessage = statusCode === 500
      ? "系统处理失败，请稍后重试"
      : errorCode === "TASK_TEMPORARILY_UNAVAILABLE"
        ? "当前服务暂不可用，请联系服务机构"
      : url.pathname.startsWith("/api/t80/configuration/")
        ? t80ConfigurationErrorMessage(errorCode)
        : url.pathname.startsWith("/api/t80/workflow-executions/")
          ? t80WorkflowErrorMessage(errorCode)
        : isManualExecutionRequest
          ? manualExecutionErrorMessage(errorCode)
        : String(errorCode || "").startsWith("T81_")
          ? t81CreditErrorMessage(errorCode)
        : errorCode;
    sendJson(res, statusCode, {
      error: errorCode,
      message: publicErrorMessage,
      ...(statusCode === 500 ? { traceId } : {}),
    });
    structuredLog("request_failed", {
      requestId,
      traceId,
      operation: `${req.method} ${url.pathname}`,
      resultStatus: errorCode,
      errorCode: internalErrorCode,
      errorSummary: String(error.message || internalErrorCode).slice(0, 1000),
      errorStack: statusCode === 500 ? String(error.stack || "").slice(0, 8000) : "",
    });
    void dispatchAlertsSafely(getRuntimeMetrics({}), { requestId, traceId });
  }
}

const server = http.createServer(handleHttpRequest);

function runSqliteAggregateMutation(req, operation) {
  return shouldSerializeSqliteAggregateMutation(req)
    ? runSqliteAggregateMutationOperation(operation)
    : operation();
}

function runSqliteAggregateMutationOperation(operation) {
  return storage.driver === "sqlite-structured"
    ? sqliteAggregateMutationSerializer.run(operation)
    : operation();
}

function shouldSerializeSqliteAggregateMutation(req) {
  if (storage.driver !== "sqlite-structured") return false;
  const method = String(req.method || "").toUpperCase();
  if (["POST", "PUT", "PATCH", "DELETE"].includes(method)) return true;
  if (method !== "GET") return false;
  const pathname = new URL(req.url || "/", "http://localhost").pathname;
  return pathname.startsWith("/api/sessions/")
    || (pathname.startsWith("/api/chat/attachments/")
      && pathname.endsWith("/content"));
}

const requestTimeoutMs = Math.max(5_000, Math.min(120_000, Number(process.env.API_REQUEST_TIMEOUT_MS || 65_000)));
server.requestTimeout = requestTimeoutMs;
server.headersTimeout = Math.min(60_000, requestTimeoutMs);
server.keepAliveTimeout = 5_000;
server.setTimeout(requestTimeoutMs, (socket) => {
  incrementMetric("api_timeout_total");
  structuredLog("api_socket_timeout", {
    operation: "http.request",
    resultStatus: "timed_out",
    errorCode: "API_SOCKET_TIMEOUT",
    errorSummary: "HTTP request exceeded the configured timeout",
  });
  socket.destroy();
});

enforceStartupReadinessGate();
startResourceSampler();

server.listen(port, host, async () => {
  structuredLog("service_started", {
    operation: "server.listen",
    resultStatus: "ready",
  });
  try {
    if (storage.driver !== "postgres") {
      await runSqliteAggregateMutationOperation(async () => {
        const store = await readStore();
        const recovered = recoverInterruptedExecutions(store);
        if (recovered.length) await writeStore(store);
      });
    }
  } catch (error) {
    incrementMetric("database_error_total");
    reportAsyncFailure("startup_recovery_failed", error);
  }
  if (isPolicyCollectionSchedulerEnabled(process.env)) {
    setTimeout(runPolicyMaintenance, 1500);
    setInterval(runPolicyMaintenance, policyMaintenanceIntervalMs);
  }
});

function enforceStartupReadinessGate() {
  if (!isProductionReadinessRequired(process.env)) return;
  const checks = runStartupSecurityChecks({}, process.env);
  const blockCodes = checks.issues
    .filter((item) => item.severity === "block")
    .map((item) => item.code);
  if (!blockCodes.length) return;
  structuredLog("startup_readiness_blocked", {
    operation: "startup.readiness",
    resultStatus: "blocked",
    errorSummary: blockCodes.join(","),
  });
  process.exit(1);
}

async function evaluateRuntimeReadiness(storageHealth = null) {
  const currentStorageHealth = storageHealth || await getStorageHealth();
  let modelProbe = null;
  if (isModelProbeRequiredForReadiness(process.env)) {
    try {
      modelProbe = await getCachedModelProbe();
    } catch {
      modelProbe = {
        ok: false,
        error: "MODEL_PROBE_FAILED",
        checkedAt: new Date().toISOString(),
      };
    }
  }
  return evaluateProductionReadiness({
    env: process.env,
    storageHealth: currentStorageHealth,
    modelProbe,
  });
}

function platformGovernanceContext(store, accessContext) {
  const report = getReadinessReport(store, {
    env: process.env,
    storageDriver: storage.driver,
  });
  const dependencies = [
    ...(report.dependencies?.critical || []),
    ...(report.dependencies?.optional || []),
  ];
  return {
    ...accessContext,
    capabilityStates: Object.fromEntries(
      dependencies.map((item) => [item.id, item.state]),
    ),
  };
}

function detailedReadinessResponse(readiness) {
  return {
    ok: readiness.ok,
    status: readiness.status,
    checkedAt: readiness.checkedAt,
    summary: readiness.summary,
    checks: readiness.checkList,
    dependencies: readiness.dependencies,
  };
}

async function getCachedModelProbe(force = false) {
  const cacheTtlMs = 5 * 60 * 1000;
  if (
    !force &&
    modelProbeCache &&
    Date.now() - modelProbeCache.cachedAt < cacheTtlMs
  ) {
    return modelProbeCache.result;
  }
  if (modelProbePending) return modelProbePending;
  modelProbePending = probeModelGateway()
    .then((result) => {
      if (!result?.ok) incrementMetric("ai_error_total");
      modelProbeCache = { result, cachedAt: Date.now() };
      return result;
    })
    .catch((error) => {
      incrementMetric("ai_error_total");
      throw error;
    })
    .finally(() => {
      modelProbePending = null;
    });
  return modelProbePending;
}

function publishRuntimeMetrics(store, context, req) {
  const metrics = getRuntimeMetrics(store, context);
  void dispatchAlertsSafely(metrics, {
    requestId: req.headers["x-request-id"],
    traceId: req.headers["x-trace-id"],
  });
  return metrics;
}

async function dispatchAlertsSafely(metrics, request = {}) {
  try {
    return await dispatchRuntimeAlerts(metrics, process.env, globalThis.fetch, {
      context: {
        requestId: request.requestId,
        traceId: request.traceId,
        taskId: request.taskId,
        organizationId: request.organizationId,
        enterpriseId: request.enterpriseId,
        actorUserId: request.actorUserId,
        responsibleUserId: request.responsibleUserId,
        sourceRequestId: request.sourceRequestId,
        clientEventId: request.clientEventId,
        errorFingerprint: request.errorFingerprint,
      },
    });
  } catch (error) {
    structuredLog("runtime_alert_dispatch_failed", {
      requestId: request.requestId,
      traceId: request.traceId,
      operation: "observability.alert_dispatch",
      resultStatus: "failed",
      errorCode: String(error.code || error.message || "ALERT_DISPATCH_FAILED"),
      errorSummary: String(error.message || "Alert dispatch failed"),
      errorStack: String(error.stack || ""),
    });
    return { sent: false, reason: "ALERT_DISPATCH_FAILED" };
  }
}

function reportAsyncFailure(event, error, context = {}) {
  incrementMetric("async_task_error_total");
  structuredLog(event, {
    ...context,
    operation: event,
    resultStatus: "failed",
    errorCode: String(error?.code || "ASYNC_TASK_FAILED"),
    errorSummary: String(error?.message || "Asynchronous operation failed"),
    errorStack: String(error?.stack || ""),
  });
  void dispatchAlertsSafely(getRuntimeMetrics({}), context);
}

for (const signal of ["SIGTERM", "SIGINT"]) {
  process.once(signal, () => {
    structuredLog("service_stopping", {
      operation: signal,
      resultStatus: "graceful_shutdown",
    });
    server.close(() => {
      storage.close();
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10000).unref();
  });
}

async function runPolicyMaintenance() {
  try {
    if (storage.driver === "postgres") {
      await runPostgresPolicyMaintenance(await storage.platform(), {
        env: process.env,
      });
      return;
    }
    if (storage.driver !== "sqlite-structured") return;
    await runSqliteAggregateMutationOperation(async () => {
      const store = await readStore();
      const searchReady =
        getReadinessReport(store).checks.find((item) => item.id === "search_api")
          ?.status === "pass";
      if (!searchReady) return;
      const pending = (store.policyUpdateTasks || []).filter(
        (task) => task.status === "pending_collection",
      );
      if (!pending.length) return;
      for (const task of pending) {
        const actor = store.users.find((user) => {
          if (user.tenantId !== task.tenantId) return false;
          const context = buildTrustedAccessContext(store, user);
          return hasPermission(context, PERMISSIONS.KNOWLEDGE_EDIT);
        });
        if (actor)
          await runPolicyUpdateCollection(store, {
            actorId: actor.id,
            taskId: task.id,
          });
      }
      await writeStore(store);
    });
  } catch (error) {
    reportAsyncFailure("policy_maintenance_failed", error);
  }
}

function sanitizeStorageHealth(health) {
  return {
    ok: Boolean(health?.ok),
    driver: health?.driver || storage.driver,
    pgvector:
      typeof health?.pgvector === "boolean" ? health.pgvector : undefined,
    migrationsReady:
      typeof health?.migrationsReady === "boolean"
        ? health.migrationsReady
        : undefined,
    error: health?.error,
  };
}

async function getStorageHealth() {
  try {
    return await storage.health();
  } catch (error) {
    return {
      ok: false,
      driver: storage.driver,
      error: error.code || "STORAGE_UNAVAILABLE",
    };
  }
}
