import { buildTrustedAccessContext, hasPermission, PERMISSIONS } from '../security/access-context.js';
import {
  getSearchStatus,
  testSearchForContext
} from '../integrations/search-service.js';
import {
  listAgentInvocations,
  listBusinessCapabilities,
  listFixedAgents,
  updateFixedAgent
} from '../agents/fixed-agent-registry.js';
import {
  listAgentWorkflows,
  publishAgentWorkflow,
  rollbackAgentWorkflow,
  saveAgentWorkflowDraft,
  testAgentWorkflow,
  validateAgentWorkflow
} from '../agents/workflow-studio.js';
import {
  bindTrustedPlatformGlobalKnowledge,
  createKnowledgeDraft,
  listKnowledgeForContext,
  publishKnowledgeEntry,
  updateKnowledgeDraft
} from '../knowledge/workflow.js';
import {
  collectPolicyCandidate,
  listPolicyGovernance,
  reviewPolicyCandidate
} from '../policy-governance/service.js';
import {
  listProfessionalGovernance,
  publishAnnualTaskTemplate,
  publishIndustryKnowledgePack,
  publishInstitutionSop,
  publishRiskCase,
  recordProfessionalFeedback,
  saveAnnualTaskTemplateDraft,
  saveIndustryKnowledgePackDraft,
  saveInstitutionSopDraft,
  saveRiskCaseDraft,
  submitAnnualTaskTemplate,
  submitIndustryKnowledgePack,
  submitInstitutionSop,
  submitRiskCase,
  validateInstitutionSop
} from '../professional-governance/service.js';
import {
  listT80TenantConfiguration,
  publishT80TenantConfiguration,
  rollbackT80TenantConfiguration,
  saveT80TenantConfigurationDraft
} from '../t80/standard-configuration.js';

const T80_CONFIGURATION_WRITE_ACTIONS = new Set([
  'saveT80ConfigurationDraft',
  'publishT80Configuration',
  'rollbackT80Configuration'
]);
const T80_CONFIGURATION_ACTIONS = new Set([
  'listT80Configuration',
  ...T80_CONFIGURATION_WRITE_ACTIONS
]);

export class PostgresConfigurationService {
  constructor(repository, authService) {
    this.repository = repository;
    this.authService = authService;
  }

  async execute(token, action, input = {}) {
    const authenticated = await this.authService.authenticate(token);
    const actor = authenticated?.actor;
    if (!actor || authenticated?.session?.authenticationLevel !== 'full') throw coded('UNAUTHORIZED', 401);
    if (actor.mustChangePassword) throw coded('PASSWORD_CHANGE_REQUIRED', 403);

    const store = await this.repository.loadControlPlane(actor.organizationId);
    store.authSessions = [authenticated.session];
    store.settings = store.settings && typeof store.settings === 'object' ? store.settings : {};
    store.knowledgeBase = Array.isArray(store.settings.knowledgeBase) ? store.settings.knowledgeBase : [];
    const before = structuredClone(store);
    if (action === 'listAgents' || action === 'updateAgent') {
      hydrateTenantAgentRuntime(store, actor.organizationId);
    }
    if (action === 'listAgents' || action === 'listKnowledge' || T80_CONFIGURATION_ACTIONS.has(action)) {
      const globalKnowledge = typeof this.repository.loadPlatformGlobalKnowledge === 'function'
        ? await this.repository.loadPlatformGlobalKnowledge()
        : [];
      bindTrustedPlatformGlobalKnowledge(store, globalKnowledge);
    }
    const context = buildTrustedAccessContext(store, actor);
    if (!context) throw coded('UNAUTHORIZED', 401);
    context.sessionId = authenticated.session.id;
    let result;

    if (action === 'listAgents') {
      requireContextPermission(context, PERMISSIONS.AUDIT_READ);
      result = {
        ok: true,
        agents: listFixedAgents(store, context),
        businessCapabilities: listBusinessCapabilities(store, context),
        invocations: listAgentInvocations(store, context, input.limit)
      };
    } else if (action === 'updateAgent') {
      requireContextPermission(context, PERMISSIONS.ROLE_MANAGE);
      result = updateFixedAgent(store, context, { ...input, permission: 'manual_review' });
      syncTenantAgentConfig(store, actor.organizationId, result.agent, actor.id);
      store.settings = structuredClone(before.settings || {});
    } else if (action === 'listWorkflows') {
      result = { ok: true, workflows: listAgentWorkflows(store, context) };
    } else if (action === 'saveWorkflowDraft') {
      result = saveAgentWorkflowDraft(store, context, input);
    } else if (action === 'validateWorkflow') {
      result = validateAgentWorkflow(store, context, input);
    } else if (action === 'testWorkflow') {
      result = testAgentWorkflow(store, context, input);
    } else if (action === 'publishWorkflow') {
      result = publishAgentWorkflow(store, context, input);
    } else if (action === 'rollbackWorkflow') {
      result = rollbackAgentWorkflow(store, context, input);
    } else if (action === 'listKnowledge') {
      result = { ok: true, ...listKnowledgeForContext(store, context, input) };
    } else if (action === 'createKnowledge') {
      result = createKnowledgeDraft(store, context, input);
    } else if (action === 'updateKnowledge') {
      result = updateKnowledgeDraft(store, context, input);
    } else if (action === 'publishKnowledge') {
      result = publishKnowledgeEntry(store, context, input);
    } else if (action === 'listPolicyUpdates') {
      result = listPolicyGovernance(store, context);
    } else if (action === 'runPolicyUpdate') {
      result = await collectPolicyCandidate(store, context, input);
    } else if (action === 'reviewPolicyUpdate') {
      result = reviewPolicyCandidate(store, context, input);
    } else if (action === 'listProfessionalGovernance') {
      result = listProfessionalGovernance(store, context, input);
    } else if (action === 'saveIndustryKnowledgePack') {
      result = saveIndustryKnowledgePackDraft(store, context, input);
    } else if (action === 'submitIndustryKnowledgePack') {
      result = submitIndustryKnowledgePack(store, context, input);
    } else if (action === 'publishIndustryKnowledgePack') {
      result = publishIndustryKnowledgePack(store, context, input);
    } else if (action === 'saveAnnualTaskTemplate') {
      result = saveAnnualTaskTemplateDraft(store, context, input);
    } else if (action === 'submitAnnualTaskTemplate') {
      result = submitAnnualTaskTemplate(store, context, input);
    } else if (action === 'publishAnnualTaskTemplate') {
      result = publishAnnualTaskTemplate(store, context, input);
    } else if (action === 'saveInstitutionSop') {
      result = saveInstitutionSopDraft(store, context, input);
    } else if (action === 'validateInstitutionSop') {
      result = validateInstitutionSop(store, context, input);
    } else if (action === 'submitInstitutionSop') {
      result = submitInstitutionSop(store, context, input);
    } else if (action === 'publishInstitutionSop') {
      result = publishInstitutionSop(store, context, input);
    } else if (action === 'saveRiskCase') {
      result = saveRiskCaseDraft(store, context, input);
    } else if (action === 'submitRiskCase') {
      result = submitRiskCase(store, context, input);
    } else if (action === 'publishRiskCase') {
      result = publishRiskCase(store, context, input);
    } else if (action === 'recordProfessionalFeedback') {
      result = recordProfessionalFeedback(store, context, input);
    } else if (action === 'listT80Configuration') {
      requireContextPermission(context, PERMISSIONS.AUDIT_READ);
      result = {
        ok: true,
        configuration: listT80TenantConfiguration(store, context)
      };
    } else if (action === 'saveT80ConfigurationDraft') {
      requireContextPermission(context, PERMISSIONS.ROLE_MANAGE);
      result = saveT80TenantConfigurationDraft(store, context, input);
    } else if (action === 'publishT80Configuration') {
      requireContextPermission(context, PERMISSIONS.ROLE_MANAGE);
      result = publishT80TenantConfiguration(store, context, input);
    } else if (action === 'rollbackT80Configuration') {
      requireContextPermission(context, PERMISSIONS.ROLE_MANAGE);
      result = rollbackT80TenantConfiguration(store, context, input);
    } else if (action === 'getSearchIntegrationStatus') {
      requireContextPermission(context, PERMISSIONS.PROVIDER_CONFIG_MANAGE);
      result = getSearchStatus(store.settings);
    } else if (action === 'testSearchIntegration') {
      requireContextPermission(context, PERMISSIONS.PROVIDER_CONFIG_MANAGE);
      result = await testSearchForContext(store, context, input);
    } else {
      throw coded('CONFIGURATION_ACTION_NOT_FOUND', 404);
    }

    const mutation = ![
      'listAgents',
      'listWorkflows',
      'listKnowledge',
      'listPolicyUpdates',
      'listProfessionalGovernance',
      'listT80Configuration',
      'validateInstitutionSop',
      'getSearchIntegrationStatus'
    ].includes(action);
    const t80Initialization = action === 'listT80Configuration'
      && JSON.stringify(before.settings || {}) !== JSON.stringify(store.settings || {});
    if (mutation || t80Initialization) {
      if (action !== 'updateAgent') store.settings.knowledgeBase = store.knowledgeBase;
      store.settingsOwnerOrganizationId = actor.organizationId;
      store.settingsUpdatedBy = actor.id;
      try {
        await this.repository.persistControlPlane(before, store);
      } catch (error) {
        if (
          T80_CONFIGURATION_WRITE_ACTIONS.has(action)
          && error?.code === 'STORE_VERSION_CONFLICT'
        ) {
          throw coded('T80_CONFIGURATION_VERSION_CONFLICT', 409);
        }
        throw error;
      }
    } else {
      await this.repository.appendAudits(store.auditLogs || []);
    }
    return result;
  }
}

function hydrateTenantAgentRuntime(store, organizationId) {
  store.settings.agentRuntime = store.settings.agentRuntime && typeof store.settings.agentRuntime === 'object'
    ? store.settings.agentRuntime
    : {};
  const runtime = {
    ...(store.settings.agentRuntime[organizationId] || {})
  };
  for (const config of store.tenantAgentConfigs || []) {
    if (config.organizationId !== organizationId) continue;
    runtime[config.agentId] = {
      enabled: config.enabled !== false,
      permission: 'manual_review',
      updatedAt: config.updatedAt,
      updatedBy: config.updatedBy
    };
  }
  store.settings.agentRuntime[organizationId] = runtime;
}

function syncTenantAgentConfig(store, organizationId, agent, actorUserId) {
  store.tenantAgentConfigs = Array.isArray(store.tenantAgentConfigs) ? store.tenantAgentConfigs : [];
  const existing = store.tenantAgentConfigs.find(
    (item) => item.organizationId === organizationId && item.agentId === agent.id
  );
  const updatedAt = new Date().toISOString();
  const next = {
    id: existing?.id || `agent_config_${organizationId}_${agent.id}`,
    organizationId,
    agentId: agent.id,
    enabled: agent.enabled === true,
    model: existing?.model || '',
    workflow: existing?.workflow || '',
    knowledgeBaseIds: existing?.knowledgeBaseIds || [],
    createdAt: existing?.createdAt || updatedAt,
    updatedAt,
    updatedBy: actorUserId
  };
  if (existing) Object.assign(existing, next);
  else store.tenantAgentConfigs.push(next);
}

function requireContextPermission(context, permission) {
  if (!hasPermission(context, permission)) {
    throw coded('PERMISSION_DENIED', 403);
  }
}

function coded(code, httpStatus = 400) {
  const error = new Error(code);
  error.code = code;
  error.httpStatus = httpStatus;
  return error;
}
