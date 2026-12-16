import crypto from "node:crypto";
import { FIXED_AGENTS } from "../agents/fixed-agent-registry.js";
import {
  listPlatformTenants,
  listPlans,
  upsertPlatformTenant,
  upsertPlan,
  setPlatformTenantStatus,
  bindPlanToTenant,
  getTenantBranding,
  upsertTenantBranding,
  uploadTenantBrandingAsset,
  listTenantAgentConfigs,
  updateTenantAgentConfig,
  listEntryMappings,
  upsertEntryMapping,
  getPlatformPolicies,
  upsertPlatformPolicies,
  getBillingSummary,
  upsertBillingInvoice,
  getModelCostSummary,
  upsertModelCostRules,
  submitModelCostRule,
  reviewModelCostRule,
  rollbackModelCostRule,
  listImportConnectors,
  listImportJobs,
  createImportJob,
} from "./admin.js";
import { startPlatformInspection,getPlatformInspection,endPlatformInspection } from "./inspection.js";
import { deleteBrandingAssetByRef } from "./branding-assets.js";
import {
  createPlatformServiceTemplate,
  importPlatformServiceTemplates,
  listPlatformServiceTemplates,
  publishPlatformServiceTemplate,
  rollbackPlatformServiceTemplate,
  savePlatformServiceTemplateDraft,
  testPlatformServiceTemplate,
  validatePlatformServiceTemplate,
} from "./service-templates.js";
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
} from "./global-knowledge.js";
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
} from "./operations-governance.js";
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
} from "./external-governance.js";
import { getExternalCapabilityStatuses } from "../providers/external-capabilities.js";
import { listPolicyGovernance } from "../policy-governance/service.js";
import {
  buildTaskStatePilotReportFromFacts,
  runTaskStatePilotSafetyRehearsal,
  safeTaskStatePilotAuditDetails,
} from "./task-state-pilot.js";
import {
  activateTenantCreditBilling,
  disableTenantCreditBilling,
  ensureCurrentCreditPeriod,
  getTenantCreditSummary,
  listProviderCosts,
  listTenantCreditLedger,
  listTenantUserCreditUsage,
  reverseConsumedRootTaskCredit,
  reverseTopUpCreditBatch,
  transitionRootTaskCredit,
  topUpTenantCredits,
} from "../billing/credits.js";
export class PostgresPlatformService {
  constructor(repository, authService) {
    this.repository = repository;
    this.authService = authService;
  }
  async listTenants(token, input) {
    return this.read(token, input, listPlatformTenants);
  }
  async listPlans(token, input) {
    return this.read(token, input, listPlans);
  }
  async getBranding(token, input) {
    return this.read(token, input, getTenantBranding);
  }
  async listAgentConfigs(token, input) {
    return this.read(token, input, listTenantAgentConfigs);
  }
  async billingSummary(token, input) {
    return this.read(token, input, getBillingSummary);
  }
  async listImportConnectors(token, input) {
    return this.read(token, input, listImportConnectors);
  }
  async listImports(token, input) {
    return this.read(token, input, listImportJobs);
  }
  async listEntryMappings(token, input) {
    return this.read(token, input, listEntryMappings);
  }
  async getPolicies(token, input) {
    return this.read(token, input, getPlatformPolicies);
  }
  async modelCostSummary(token, input) {
    return this.read(token, input, getModelCostSummary);
  }
  async listAudits(token, input = {}) {
    const authenticated = await this.authorize(token);
    const result = await this.repository.listAudits(input);
    await this.repository.appendAudits([
      {
        id: `audit_${crypto.randomUUID()}`,
        organizationId: authenticated.actor.organizationId,
        actorUserId: authenticated.actor.id,
        sessionId: authenticated.session.id,
        action: "platform:audit:list",
        resourceType: "audit_log",
        resourceId: null,
        result: "success",
        details: { page: result.page, pageSize: result.pageSize },
        createdAt: new Date().toISOString(),
      },
    ]);
    return { ok: true, ...result };
  }
  async agentQuality(token, input = {}) {
    const authenticated = await this.authorize(token);
    const aggregate = await this.repository.agentQuality(input);
    const byType = new Map(
      aggregate.agents.map((item) => [item.agentType, item]),
    );
    const agents = FIXED_AGENTS.map((definition) => {
      const item = byType.get(definition.type) || {
        agentType: definition.type,
        totalRuns: 0,
        adopted: 0,
        modified: 0,
        rejected: 0,
        handoff: 0,
        failed: 0,
        averageDurationMs: 0,
        p95DurationMs: 0,
      };
      return {
        agentId: definition.id,
        name: definition.name,
        ...item,
        succeeded: Math.max(0, item.totalRuns - item.failed),
        successRateBasisPoints: ratio(
          item.totalRuns - item.failed,
          item.totalRuns,
        ),
        failureRateBasisPoints: ratio(item.failed, item.totalRuns),
        adoptionRateBasisPoints: ratio(item.adopted, item.totalRuns),
        modificationRateBasisPoints: ratio(item.modified, item.totalRuns),
        rejectionRateBasisPoints: ratio(item.rejected, item.totalRuns),
        handoffRateBasisPoints: ratio(item.handoff, item.totalRuns),
      };
    });
    await this.repository.appendAudits([
      {
        id: `audit_${crypto.randomUUID()}`,
        organizationId: authenticated.actor.organizationId,
        actorUserId: authenticated.actor.id,
        sessionId: authenticated.session.id,
        action: "platform:agent_quality:list",
        resourceType: "agent_run_evaluation",
        resourceId: input.organizationId || null,
        result: "success",
        details: { totalRuns: aggregate.totalRuns },
        createdAt: new Date().toISOString(),
      },
    ]);
    return {
      ok: true,
      totalRuns: aggregate.totalRuns,
      agents,
      organizations: aggregate.organizations,
    };
  }
  async professionalQuality(token, input = {}) {
    const authenticated = await this.authorize(token);
    const items = await this.repository.professionalQuality(input);
    const organizationCount = items.length;
    const organizationsWithData = items.filter((item) => item.dataAvailable).length;
    const knowledge = items.reduce((summary, item) => {
      const expired = Math.max(0, Number(item.expiredKnowledgeVersions || 0));
      const published = Math.max(0, Number(item.publishedKnowledgeVersions || 0));
      const unpublished = Math.max(
        0,
        Number(item.totalKnowledgeSources || 0) - Number(item.publishedKnowledgeSources || 0),
      );
      summary.current += Math.max(0, published - expired);
      summary.expired += expired;
      summary.unpublished += unpublished;
      summary.total += Math.max(0, Number(item.totalKnowledgeSources || 0));
      return summary;
    }, { total: 0, current: 0, expired: 0, unpublished: 0 });
    const feedbackTotal = items.reduce(
      (sum, item) => sum + Math.max(0, Number(item.feedbackCount || 0)),
      0,
    );
    await this.repository.appendAudits([{
      id: `audit_${crypto.randomUUID()}`,
      organizationId: authenticated.actor.organizationId,
      actorUserId: authenticated.actor.id,
      sessionId: authenticated.session.id,
      action: "platform:professional_quality:list",
      resourceType: "professional_quality_aggregate",
      resourceId: input.organizationId || null,
      result: "success",
      details: {
        organizationCount,
        dataAvailableCount: organizationsWithData,
      },
      createdAt: new Date().toISOString(),
    }]);
    return {
      ok: true,
      dataAvailable: organizationsWithData > 0,
      organizationCount,
      organizationsWithData,
      knowledge,
      feedback: {
        total: feedbackTotal,
        adopted: 0,
        modified: 0,
        rejected: 0,
        provenWrong: 0,
      },
      message: organizationsWithData > 0
        ? "仅展示机构级脱敏聚合数据。"
        : "暂无可统计的专业质量数据",
      privacy: {
        aggregateOnly: true,
        customerAccountingIncluded: false,
        sensitiveIdentifiersIncluded: false,
        chatRawIncluded: false,
      },
    };
  }
  async upsertTenant(token, input) {
    return this.mutate(token, input, (store, context, payload) => (
      upsertPlatformTenant(store, context, payload, {
        deferT80TenantSettingsInitialization: true,
      })
    ));
  }
  async upsertPlan(token, input) {
    return this.mutate(token, input, (store, context, payload) => {
      const organizationId = String(payload.organizationId || "").trim();
      const previousBinding = organizationId
        ? structuredClone((store.tenantPlanBindings || []).find((item) => item.organizationId === organizationId) || null)
        : null;
      const result = upsertPlan(store, context, payload);
      if (organizationId && result.plan.status === "active") {
        const currentBinding = (store.tenantPlanBindings || []).find((item) => item.organizationId === organizationId);
        const needsActivation = previousBinding?.planId !== result.plan.id
          || previousBinding?.billingStatus !== "active";
        if (needsActivation) {
          const activation = activateTenantCreditBilling(store, context, {
            organizationId,
            planId: result.plan.id,
            billingEffectiveAt: payload.billingEffectiveAt || new Date().toISOString(),
            timeZone: payload.timeZone || "Asia/Shanghai",
          });
          result.binding = activation.binding;
        } else {
          result.binding = structuredClone(currentBinding);
        }
        ensureCurrentCreditPeriod(store, context, { organizationId });
      }
      return result;
    });
  }
  async setTenantStatus(token, input) {
    return this.mutate(token, input, setPlatformTenantStatus);
  }
  async bindPlan(token, input) {
    return this.mutate(token, input, (store, context, payload) => {
      const previousBinding = structuredClone((store.tenantPlanBindings || []).find(
        (item) => item.organizationId === String(payload.organizationId || "").trim()
      ) || null);
      const result = bindPlanToTenant(store, context, payload);
      if (payload.activateCredits === true) {
        const needsActivation = previousBinding?.planId !== String(payload.planId || "").trim()
          || previousBinding?.billingStatus !== "active";
        if (needsActivation) {
          const activation = activateTenantCreditBilling(store, context, {
            organizationId: payload.organizationId,
            planId: payload.planId,
            billingEffectiveAt: payload.billingEffectiveAt || new Date().toISOString(),
            timeZone: payload.timeZone || "Asia/Shanghai",
          });
          result.binding = activation.binding;
        }
        ensureCurrentCreditPeriod(store, context, { organizationId: payload.organizationId });
      }
      return result;
    });
  }
  async activateCredits(token, input) {
    return this.mutate(token, input, (store, context, payload) => {
      const result = activateTenantCreditBilling(store, context, payload);
      ensureCurrentCreditPeriod(store, context, {
        organizationId: payload.organizationId,
      });
      return result;
    });
  }
  async disableCredits(token, input) {
    return this.mutate(token, input, disableTenantCreditBilling);
  }
  async topUpCredits(token, input) {
    return this.mutate(token, input, topUpTenantCredits);
  }
  async reverseTopUpCredits(token, input) {
    return this.mutate(token, input, reverseTopUpCreditBatch);
  }
  async reverseCredits(token, input) {
    return this.mutate(token, input, reverseConsumedRootTaskCredit);
  }
  async resolveUnknownCredits(token, input) {
    return this.mutate(token, input, (store, context, payload) => (
      transitionRootTaskCredit(store, context, {
        ...payload,
        toStatus: payload.resolution,
        manualResolution: true,
      })
    ));
  }
  async creditSummary(token, input) {
    return this.mutate(token, input, (store, context, payload) => {
      const binding = (store.tenantPlanBindings || []).find(
        (item) => item.organizationId === payload.organizationId,
      );
      if (binding?.billingStatus === "active") {
        ensureCurrentCreditPeriod(store, context, {
          organizationId: payload.organizationId,
        });
      }
      return {
        ...getTenantCreditSummary(store, context, payload),
        userLimits: listTenantUserCreditUsage(store, context, payload),
      };
    });
  }
  async creditLedger(token, input) {
    return this.read(token, input, (store, context, payload) => ({
      ok: true,
      organizationId: payload.organizationId,
      items: listTenantCreditLedger(store, context, payload),
    }));
  }
  async providerCosts(token, input) {
    return this.read(token, input, (store, context, payload) => ({
      ok: true,
      organizationId: payload.organizationId,
      items: listProviderCosts(store, context, payload),
    }));
  }
  async upsertBranding(token, input) {
    return this.mutate(token, input, upsertTenantBranding);
  }
  async uploadBrandingAsset(token,input){const authenticated=await this.authorize(token);const actor=authenticated.actor;const store=await this.repository.loadControlPlane(actor.organizationId);const context={actorUserId:actor.id,organizationId:actor.organizationId,roles:actor.roles,permissions:actor.permissions||[],sessionId:authenticated.session.id};let result;try{result=await uploadTenantBrandingAsset(store,context,input||{});await this.repository.appendAudits(store.auditLogs||[]);return result;}catch(error){if(result?.asset?.logoAssetRef)await deleteBrandingAssetByRef(result.asset.logoAssetRef);throw error;}}
  async updateAgentConfig(token, input) {
    return this.mutate(token, input, updateTenantAgentConfig);
  }
  async upsertBilling(token, input) {
    return this.mutate(token, input, upsertBillingInvoice);
  }
  async createImport(token, input) {
    return this.mutate(token, input, createImportJob);
  }
  async upsertEntryMapping(token, input) {
    return this.mutate(token, input, upsertEntryMapping);
  }
  async upsertPolicies(token, input) {
    return this.mutate(token, input, upsertPlatformPolicies);
  }
  async upsertModelCostRules(token, input) {
    return this.mutate(token, input, upsertModelCostRules);
  }
  async submitModelCostRule(token, input) {
    return this.mutate(token, input, submitModelCostRule);
  }
  async reviewModelCostRule(token, input) {
    return this.mutate(token, input, reviewModelCostRule);
  }
  async rollbackModelCostRule(token, input) {
    return this.mutate(token, input, rollbackModelCostRule);
  }
  async listServiceTemplates(token, input) {
    return this.read(token, input, listPlatformServiceTemplates);
  }
  async createServiceTemplate(token, input) {
    return this.mutate(token, input, createPlatformServiceTemplate);
  }
  async importServiceTemplates(token, input) {
    return this.mutate(token, input, importPlatformServiceTemplates);
  }
  async saveServiceTemplateDraft(token, input) {
    return this.mutate(token, input, savePlatformServiceTemplateDraft);
  }
  async validateServiceTemplate(token, input) {
    return this.read(token, input, validatePlatformServiceTemplate);
  }
  async testServiceTemplate(token, input) {
    return this.read(token, input, testPlatformServiceTemplate);
  }
  async publishServiceTemplate(token, input) {
    return this.mutate(token, input, publishPlatformServiceTemplate);
  }
  async rollbackServiceTemplate(token, input) {
    return this.mutate(token, input, rollbackPlatformServiceTemplate);
  }
  async listGlobalKnowledge(token, input) {
    return this.read(token, input, listPlatformGlobalKnowledge);
  }
  async listPolicyUpdates(token, input) {
    return this.mutate(token, input, (store, context) => listPolicyGovernance(store, {
      ...context,
      permissions: [...new Set([...(context.permissions || []), 'knowledge.edit'])],
    }));
  }
  async createGlobalKnowledge(token, input) {
    return this.mutate(token, input, createPlatformGlobalKnowledgeDraft);
  }
  async initializeGlobalKnowledgeV1(token) {
    return this.mutate(token, {}, initializePlatformCommonKnowledgeV1Drafts);
  }
  async updateGlobalKnowledge(token, input) {
    return this.mutate(token, input, updatePlatformGlobalKnowledgeDraft);
  }
  async startGlobalKnowledgeNewVersion(token, input) {
    return this.mutate(token, input, startPlatformGlobalKnowledgeNewVersion);
  }
  async submitGlobalKnowledge(token, input) {
    return this.mutate(token, input, submitPlatformGlobalKnowledgeForReview);
  }
  async professionallyReviewGlobalKnowledge(token, input) {
    return this.mutate(token, input, professionallyReviewPlatformGlobalKnowledge);
  }
  async independentlyReviewGlobalKnowledge(token, input) {
    return this.mutate(token, input, independentlyReviewPlatformGlobalKnowledge);
  }
  async publishGlobalKnowledge(token, input) {
    return this.mutate(token, input, publishPlatformGlobalKnowledge);
  }
  async rollbackGlobalKnowledge(token, input) {
    return this.mutate(token, input, rollbackPlatformGlobalKnowledge);
  }
  async listSuppliers(token, input) {
    return this.read(token, input, listPlatformSuppliers);
  }
  async upsertSupplier(token, input) {
    return this.mutate(token, input, upsertPlatformSupplier);
  }
  async recordSupplierCost(token, input) {
    return this.mutate(token, input, recordPlatformSupplierCost);
  }
  async listExternalGovernance(token, input) { return this.read(token, input, listExternalGovernance); }
  async saveExternalAdmissionDraft(token, input) { return this.mutate(token, input, saveExternalAdmissionDraft); }
  async validateExternalAdmission(token, input) { return this.read(token, input, validateExternalAdmission); }
  async submitExternalAdmission(token, input) { return this.mutate(token, input, submitExternalAdmission); }
  async publishExternalAdmission(token, input) { return this.mutate(token, input, publishExternalAdmission); }
  async transitionExternalAdmission(token, input) { return this.mutate(token, input, transitionExternalAdmission); }
  async saveExternalPilotDraft(token, input) { return this.mutate(token, input, saveExternalPilotDraft); }
  async submitExternalPilot(token, input) { return this.mutate(token, input, submitExternalPilot); }
  async publishExternalPilot(token, input) { return this.mutate(token, input, publishExternalPilot); }
  async rollbackExternalPilot(token, input) { return this.mutate(token, input, rollbackExternalPilot); }
  async savePolicyPackageDraft(token, input) { return this.mutate(token, input, savePolicyPackageDraft); }
  async submitPolicyPackage(token, input) { return this.mutate(token, input, submitPolicyPackage); }
  async publishPolicyPackage(token, input) { return this.mutate(token, input, publishPolicyPackage); }
  async distributePolicyPackage(token, input) { return this.mutate(token, input, distributePolicyPackage); }
  async retryPolicyDistribution(token, input) { return this.mutate(token, input, retryPolicyDistribution); }
  async rollbackPolicyDistribution(token, input) { return this.mutate(token, input, rollbackPolicyDistribution); }
  async listAnnouncements(token, input) {
    return this.read(token, input, listPlatformAnnouncements);
  }
  async saveAnnouncementDraft(token, input) {
    return this.mutate(token, input, savePlatformAnnouncementDraft);
  }
  async submitAnnouncement(token, input) {
    return this.mutate(token, input, submitPlatformAnnouncement);
  }
  async publishAnnouncement(token, input) {
    return this.mutate(token, input, publishPlatformAnnouncement);
  }
  async withdrawAnnouncement(token, input) {
    return this.mutate(token, input, withdrawPlatformAnnouncement);
  }
  async listRollouts(token, input) {
    return this.read(token, input, listPlatformRollouts);
  }
  async saveRolloutDraft(token, input) {
    return this.mutate(token, input, savePlatformRolloutDraft);
  }
  async validateRollout(token, input) {
    return this.read(token, input, validatePlatformRollout);
  }
  async submitRollout(token, input) {
    return this.mutate(token, input, submitPlatformRollout);
  }
  async publishRollout(token, input) {
    return this.mutate(token, input, publishPlatformRollout);
  }
  async rollbackRollout(token, input) {
    return this.mutate(token, input, rollbackPlatformRollout);
  }
  async operationsPending(token, input) {
    return this.read(token, input, listPlatformOperationsPending);
  }
  async taskStatePilotReport(token, input = {}) {
    const authenticated = await this.authorize(token);
    const actor = authenticated.actor;
    const facts = await this.repository.taskStatePilotFacts({
      ...input,
      settingsOrganizationId: actor.organizationId,
    });
    const context = this.context(authenticated);
    const report = buildTaskStatePilotReportFromFacts(facts, context, input);
    await this.appendTaskStatePilotAudit(authenticated, "platform:task_state_pilot:report", report);
    return report;
  }
  async taskStatePilotRehearse(token, input = {}) {
    const authenticated = await this.authorize(token);
    const actor = authenticated.actor;
    const facts = await this.repository.taskStatePilotFacts({
      ...input,
      settingsOrganizationId: actor.organizationId,
    });
    const context = this.context(authenticated);
    const report = buildTaskStatePilotReportFromFacts(facts, context, input);
    const result = {
      ...runTaskStatePilotSafetyRehearsal({}, context, input),
      scope: report.scope,
      comparisonReady: report.readyForInternalRehearsal,
    };
    await this.appendTaskStatePilotAudit(authenticated, "platform:task_state_pilot:rehearse", result);
    return result;
  }
  async startInspection(token,input){return this.inspectionMutation(token,input,startPlatformInspection);}
  async getInspection(token,input){return this.inspectionRead(token,input,getPlatformInspection);}
  async endInspection(token,input){return this.inspectionMutation(token,input,endPlatformInspection);}
  async authorize(token) {
    const authenticated = await this.authService.authenticate(token);
    const actor = authenticated?.actor;
    if (!actor || authenticated?.session?.authenticationLevel !== "full")
      throw coded("UNAUTHORIZED", 401);
    if (actor.mustChangePassword) throw coded("PASSWORD_CHANGE_REQUIRED", 403);
    if (!(actor.roles || []).includes("system_admin"))
      throw coded("PLATFORM_PERMISSION_DENIED", 403);
    return authenticated;
  }
  async read(token, input, operation) {
    const authenticated = await this.authorize(token);
    const actor = authenticated.actor;
    const store = await this.repository.loadControlPlane(actor.organizationId);
    store.authSessions = [authenticated.session];
    const context = {
      actorUserId: actor.id,
      organizationId: actor.organizationId,
      roles: actor.roles,
      permissions: actor.permissions || [],
      sessionId: authenticated.session.id,
      capabilityStates: capabilityStates(),
    };
    const result = await operation(store, context, input || {});
    await this.repository.appendAudits(store.auditLogs || []);
    return result;
  }
  async mutate(token, input, operation) {
    const authenticated = await this.authorize(token);
    const actor = authenticated.actor;
    const store = await this.repository.loadControlPlane(actor.organizationId);
    store.authSessions = [authenticated.session];
    store.settingsOwnerOrganizationId = actor.organizationId;
    store.settingsUpdatedBy = actor.id;
    const before = structuredClone(store);
    const context = {
      actorUserId: actor.id,
      organizationId: actor.organizationId,
      roles: actor.roles,
      permissions: actor.permissions || [],
      sessionId: authenticated.session.id,
      capabilityStates: capabilityStates(),
    };
    try {
      const result = await operation(store, context, input || {});
      await this.repository.persistControlPlane(before, store);
      return result;
    } catch (error) {
      const deniedAudits = (store.auditLogs || []).filter((item) => item.result === 'denied');
      if (deniedAudits.length) {
        await this.repository.appendAudits(deniedAudits);
      }
      if (String(error?.code || '').startsWith('LAUNCH_') && error?.quota) {
        await this.appendQuotaDeniedAudit(authenticated, error.quota, input?.traceId);
      }
      throw error;
    }
  }
  async appendQuotaDeniedAudit(authenticated, quota, traceId) {
    const time = new Date().toISOString();
    const resource = ['organization', 'customer_account', 'finance_user'].includes(quota.resource)
      ? quota.resource
      : 'unknown';
    const safeTraceId = /^[A-Za-z0-9._:-]{1,120}$/.test(String(traceId || ''))
      ? String(traceId)
      : '';
    await this.repository.appendAudits([{
      id: `audit_${crypto.randomUUID()}`,
      organizationId: authenticated.actor.organizationId,
      actorUserId: authenticated.actor.id,
      sessionId: authenticated.session.id,
      action: `launch_quota:${resource}_denied`,
      resourceType: 'launch_quota',
      resourceId: resource,
      result: 'denied',
      details: {
        resource,
        current: Number(quota.current),
        limit: Number(quota.limit),
        requested: Number(quota.requested),
        time,
        traceId: safeTraceId
      },
      createdAt: time
    }]);
  }
  async appendTaskStatePilotAudit(authenticated, action, report) {
    await this.repository.appendAudits([{
      id: `audit_${crypto.randomUUID()}`,
      organizationId: authenticated.actor.organizationId,
      actorUserId: authenticated.actor.id,
      sessionId: authenticated.session.id,
      action,
      resourceType: "task_state_pilot",
      resourceId: report.scope?.organizationId || null,
      result: "success",
      details: safeTaskStatePilotAuditDetails(report),
      createdAt: new Date().toISOString(),
    }]);
  }
  context(authenticated) {
    const actor = authenticated.actor;
    return {
      actorUserId: actor.id,
      organizationId: actor.organizationId,
      roles: actor.roles,
      permissions: actor.permissions || [],
      sessionId: authenticated.session.id,
      capabilityStates: capabilityStates(),
    };
  }
  async inspectionStore(authenticated,input){const actor=authenticated.actor;let store=await this.repository.loadControlPlane(actor.organizationId);const existing=(store.settings?.platformOps?.inspections||[]).find(item=>item.id===input.inspectionId);const organizationId=String(input.organizationId||existing?.organizationId||'');const enterpriseId=String(input.enterpriseId||existing?.enterpriseId||'');const targetProjection=String(input.targetProjection||existing?.targetProjection||'');if(organizationId)store=await this.repository.loadInspectionFacts(store,organizationId,enterpriseId,targetProjection);store.authSessions=[authenticated.session];store.settingsOwnerOrganizationId=actor.organizationId;store.settingsUpdatedBy=actor.id;return store;}
  async inspectionMutation(token,input,operation){const authenticated=await this.authorize(token);const store=await this.inspectionStore(authenticated,input||{});const before=structuredClone(store);const actor=authenticated.actor;const context={actorUserId:actor.id,organizationId:actor.organizationId,roles:actor.roles,permissions:actor.permissions||[],sessionId:authenticated.session.id};const result=operation(store,context,input||{});await this.repository.persistControlPlane(before,store);return result;}
  async inspectionRead(token,input,operation){const authenticated=await this.authorize(token);const store=await this.inspectionStore(authenticated,input||{});const actor=authenticated.actor;const context={actorUserId:actor.id,organizationId:actor.organizationId,roles:actor.roles,permissions:actor.permissions||[],sessionId:authenticated.session.id};const result=operation(store,context,input||{});await this.repository.appendAudits(store.auditLogs||[]);return result;}
}
function coded(code, httpStatus) {
  const e = new Error(code);
  e.code = code;
  e.httpStatus = httpStatus;
  return e;
}
function ratio(value, total) {
  return total ? Math.round((value / total) * 10000) : 0;
}
function capabilityStates() {
  return Object.fromEntries(
    getExternalCapabilityStatuses(process.env).map((item) => [item.capability, item.state]),
  );
}
