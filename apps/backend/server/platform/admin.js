import crypto from 'node:crypto';
import { FIXED_AGENTS, normalizeAgentType } from '../agents/fixed-agent-registry.js';
import { appendAuthorizationAudit } from '../security/access-context.js';
import { createTenantAdminForOrganization, validateUserPassword } from '../logic.js';
import {
  brandAssetUrlFromRef,
  saveBrandingAsset
} from './branding-assets.js';
import {
  initializeT80TenantConfiguration,
  STANDARD_WORKFLOW_DEFINITIONS_V1
} from '../t80/standard-configuration.js';

const AGENT_IDS = new Set(FIXED_AGENTS.map((agent) => agent.id));
const DEFAULT_T81_AGENT_IDS = Object.freeze(FIXED_AGENTS.map((agent) => agent.id));
const DEFAULT_T81_WORKFLOW_IDS = Object.freeze(
  STANDARD_WORKFLOW_DEFINITIONS_V1.map((workflow) => workflow.id)
);
const DEFAULT_T81_KNOWLEDGE_COLLECTION_IDS = Object.freeze([
  'platform-common-knowledge-v1'
]);
const T81_WORKFLOW_IDS = new Set(DEFAULT_T81_WORKFLOW_IDS);
const T81_KNOWLEDGE_COLLECTION_IDS = new Set(DEFAULT_T81_KNOWLEDGE_COLLECTION_IDS);
const FORMAL_PLAN_TIER_CREDITS = new Map([
  ['Plus', 1000],
  ['Pro', 5000],
  ['Pro Max', 10000]
]);
const GLOBAL_POLICY_DEFINITIONS = Object.freeze([
  Object.freeze({
    key: 'highRiskHumanHandoff',
    title: '高风险一律转人工',
    description: '开票、申报、缴款、税负异常等高风险动作不自动对外执行。',
    defaultEnabled: true,
    locked: true
  }),
  Object.freeze({
    key: 'manualApprovalRequired',
    title: '关键动作需人工授权',
    description: '申报、缴款、开票、过账等关键动作必须人工审批。',
    defaultEnabled: true,
    locked: true
  }),
  Object.freeze({
    key: 'groundedAnswerRequired',
    title: '答复必须有依据',
    description: '智能体答复必须引用知识库、规则或任务上下文依据。',
    defaultEnabled: true,
    locked: false
  }),
  Object.freeze({
    key: 'sandboxExecution',
    title: '灰度沙箱模式',
    description: '外部执行保持沙箱或人工授权通道，不直连真实税局/开票动作。',
    defaultEnabled: true,
    locked: false
  }),
  Object.freeze({
    key: 'modelRouting',
    title: '全局模型路由',
    description: '按任务风险、复杂度和成本策略选择模型。',
    defaultEnabled: true,
    locked: false
  })
]);
const CONNECTORS = Object.freeze([
  Object.freeze({
    id: 'yunzhangfang',
    name: '云帐房',
    status: 'reserved',
    supportedImportTypes: ['customers', 'opening_balances', 'accounts', 'vouchers']
  }),
  Object.freeze({
    id: 'yiqiying',
    name: '亿企赢',
    status: 'reserved',
    supportedImportTypes: ['customers', 'opening_balances', 'accounts', 'vouchers']
  }),
  Object.freeze({
    id: 'manual_file',
    name: '统一文件导入',
    status: 'available',
    supportedImportTypes: ['customers', 'opening_balances', 'accounts', 'vouchers']
  })
]);
const PAGE_SIZE_OPTIONS = Object.freeze([10, 20, 50, 100, 200, 500]);
const DEFAULT_MODEL_NAMES = Object.freeze(['deepseek-v4-flash', 'deepseek-v3', 'deepseek-r1']);

const now = () => new Date().toISOString();
const newId = (prefix) => `${prefix}_${crypto.randomUUID()}`;

export function listPlatformTenants(store, context, payload = {}) {
  auditPlatformRead(store, context, 'platform:tenants:list', 'organization', payload.organizationId || null);
  const organizationId = String(payload.organizationId || '').trim();
  const tenants = activeOrganizations(store)
    .filter((organization) => !organizationId || organization.id === organizationId)
    .map((organization) => buildTenantDTO(store, organization));
  return {
    ok: true,
    tenants,
    usage: summarizeTenantUsage(store)
  };
}

export function upsertPlatformTenant(store, context, payload = {}, options = {}) {
  const requestedId = String(payload.organizationId || payload.id || '').trim();
  const adminUsername = String(payload.adminUsername || '').trim();
  if (adminUsername && (store.users || []).some((user) => user.username === adminUsername)) {
    return { ok: false, error: '登录账号已存在' };
  }
  const adminInitialPassword = String(payload.adminInitialPassword || '').trim();
  if (adminInitialPassword) {
    const validation = validateUserPassword(adminInitialPassword);
    if (!validation.ok) return { ...validation, error: validation.error.replace(/^新密码/, '密码') };
  }
  const timestamp = now();
  let organization = requestedId
    ? (store.organizations || []).find((item) => item.id === requestedId)
    : null;
  if (!organization) {
    organization = {
      id: requestedId || newId('org'),
      name: safeText(payload.name || payload.organizationName || '新代账机构', 120),
      status: normalizeTenantStatus(payload.status || 'active'),
      createdAt: timestamp,
      updatedAt: timestamp
    };
    store.organizations = Array.isArray(store.organizations) ? store.organizations : [];
    store.organizations.push(organization);
  } else {
    const nextStatus = normalizeTenantStatus(payload.status || organization.status);
    assertSystemAdminOrganizationCanStayActive(store, organization, nextStatus);
    organization.name = safeText(payload.name || payload.organizationName || organization.name, 120);
    organization.status = nextStatus;
    organization.deletedAt = null;
    organization.updatedAt = timestamp;
  }
  initializePlatformTenantT80Configuration(
    store,
    context,
    organization.id,
    timestamp,
    options
  );
  if (payload.planId) bindPlanToTenant(store, context, {
    organizationId: organization.id,
    planId: payload.planId,
    renewalAt: payload.renewalAt
  });
  auditPlatformMutation(store, context, 'platform:tenant:upsert', 'organization', organization.id, {
    status: organization.status,
    planId: payload.planId || null
  });
  let adminResult = null;
  if (adminUsername) {
    adminResult = createTenantAdminForOrganization(store, {
      actorId: context.actorUserId,
      accessContext: context,
      organizationId: organization.id,
      username: adminUsername,
      name: payload.adminName,
      initialPassword: adminInitialPassword
    });
    if (adminResult.ok === false) return adminResult;
  }
  return {
    ok: true,
    tenant: buildTenantDTO(store, organization),
    ...(adminResult ? {
      adminUser: adminResult.admin,
      ...(!adminInitialPassword ? {
        tempPassword: adminResult.tempPassword,
        initialPassword: adminResult.initialPassword
      } : {})
    } : {})
  };
}

function initializePlatformTenantT80Configuration(
  store,
  context,
  organizationId,
  initializedAt,
  options
) {
  if (options.deferT80TenantSettingsInitialization !== true) {
    initializeT80TenantConfiguration(store, organizationId, context.actorUserId, {
      now: initializedAt
    });
    return;
  }
  store.t80TenantSettingsInitializations = Array.isArray(store.t80TenantSettingsInitializations)
    ? store.t80TenantSettingsInitializations
    : [];
  if (store.t80TenantSettingsInitializations.some(
    (item) => item.organizationId === organizationId
  )) return;
  const targetStore = { settings: {}, auditLogs: [] };
  initializeT80TenantConfiguration(targetStore, organizationId, context.actorUserId, {
    now: initializedAt
  });
  store.t80TenantSettingsInitializations.push({
    organizationId,
    tenantConfiguration: structuredClone(
      targetStore.settings.t80.tenants[organizationId]
    ),
    auditLogs: structuredClone(targetStore.auditLogs)
  });
}

export function setPlatformTenantStatus(store, context, payload = {}) {
  const organization = findOrganization(store, payload.organizationId);
  const nextStatus = normalizeTenantStatus(payload.status);
  assertSystemAdminOrganizationCanStayActive(store, organization, nextStatus);
  organization.status = nextStatus;
  organization.updatedAt = now();
  auditPlatformMutation(store, context, 'platform:tenant:status_updated', 'organization', organization.id, {
    status: organization.status
  });
  return { ok: true, tenant: buildTenantDTO(store, organization) };
}

export function listPlans(store, context) {
  auditPlatformRead(store, context, 'platform:plans:list', 'plan');
  return { ok: true, plans: (store.platformPlans || []).map(planDTO) };
}

export function upsertPlan(store, context, payload = {}) {
  const timestamp = now();
  const planId = String(payload.planId || payload.id || '').trim() || newId('plan');
  const organizationId = String(payload.organizationId || '').trim();
  const organization = organizationId ? findOrganization(store, organizationId) : null;
  const requestedName = safeText(payload.name || '', 80);
  const formalTierCredits = organization ? FORMAL_PLAN_TIER_CREDITS.get(requestedName) : null;
  if (organization && !formalTierCredits) throw codedError('T81_PLAN_TIER_INVALID');
  if (organization && Number(payload.cycleCredits) !== formalTierCredits) {
    throw codedError('T81_PLAN_TIER_CREDITS_INVALID');
  }
  store.platformPlans = Array.isArray(store.platformPlans) ? store.platformPlans : [];
  let plan = store.platformPlans.find((item) => item.id === planId);
  const rawEnabledAgentIds = normalizeStringArray(
    payload.enabledAgentIds
      ?? payload.enabledAgents
      ?? plan?.enabledAgentIds
      ?? DEFAULT_T81_AGENT_IDS
  );
  const enabledAgentIds = normalizeAgentIds(rawEnabledAgentIds);
  const workflowIds = normalizeStringArray(
    payload.workflowIds ?? plan?.workflowIds ?? DEFAULT_T81_WORKFLOW_IDS
  );
  const knowledgeCollectionIds = normalizeStringArray(
    payload.knowledgeCollectionIds
      ?? plan?.knowledgeCollectionIds
      ?? DEFAULT_T81_KNOWLEDGE_COLLECTION_IDS
  );
  const nextStatus = ['active', 'disabled'].includes(payload.status)
    ? payload.status
    : (plan?.status || 'active');
  if (
    rawEnabledAgentIds.some((agentId) => !AGENT_IDS.has(agentId))
    || (nextStatus === 'active' && !enabledAgentIds.length)
  ) {
    throw codedError('T81_PLAN_AGENT_ENTITLEMENTS_INVALID');
  }
  if (!workflowIds.length || workflowIds.some((workflowId) => !T81_WORKFLOW_IDS.has(workflowId))) {
    throw codedError('T81_PLAN_WORKFLOW_ENTITLEMENTS_INVALID');
  }
  if (
    !knowledgeCollectionIds.length
    || knowledgeCollectionIds.some((collectionId) => !T81_KNOWLEDGE_COLLECTION_IDS.has(collectionId))
  ) {
    throw codedError('T81_PLAN_KNOWLEDGE_ENTITLEMENTS_INVALID');
  }
  if (!plan) {
    plan = { id: planId, createdAt: timestamp, createdBy: context.actorUserId };
    store.platformPlans.push(plan);
  }
  Object.assign(plan, {
    name: requestedName || plan.name || '未命名套餐',
    target: organization
      ? organization.name
      : safeText(payload.target || payload.applicableTo || plan.target || '', 160),
    enabledAgentIds,
    workflowIds,
    knowledgeCollectionIds,
    customerLimit: normalizeNonNegativeInteger(payload.customerLimit ?? payload.customerQuota ?? plan.customerLimit ?? 0),
    monthlyPriceCents: normalizeNonNegativeInteger(payload.monthlyPriceCents ?? plan.monthlyPriceCents ?? 0),
    aiCallQuotaMonthly: organization
      ? formalTierCredits
      : normalizeNonNegativeInteger(payload.aiCallQuotaMonthly ?? payload.aiCallQuota ?? plan.aiCallQuotaMonthly ?? 0),
    cycleCredits: organization
      ? formalTierCredits
      : normalizeT81PositiveInteger(payload.cycleCredits ?? plan.cycleCredits ?? 1000, 'T81_PLAN_CYCLE_CREDITS_INVALID'),
    cycleRollover: payload.cycleRollover === undefined
      ? Boolean(plan.cycleRollover)
      : payload.cycleRollover === true,
    staffLimit: normalizeNonNegativeInteger(payload.staffLimit ?? plan.staffLimit ?? 0),
    enterpriseLimit: normalizeNonNegativeInteger(payload.enterpriseLimit ?? plan.enterpriseLimit ?? payload.customerLimit ?? plan.customerLimit ?? 0),
    currency: safeText(payload.currency || plan.currency || 'CNY', 12),
    billingCycle: safeText(payload.billingCycle || plan.billingCycle || 'monthly', 24),
    status: nextStatus,
    updatedAt: timestamp,
    updatedBy: context.actorUserId
  });
  auditPlatformMutation(store, context, 'platform:plan:upsert', 'plan', plan.id, {
    enabledAgentCount: plan.enabledAgentIds.length,
    workflowCount: plan.workflowIds.length,
    knowledgeCollectionCount: plan.knowledgeCollectionIds.length,
    monthlyPriceCents: plan.monthlyPriceCents,
    aiCallQuotaMonthly: plan.aiCallQuotaMonthly,
    cycleCredits: plan.cycleCredits,
    cycleRollover: plan.cycleRollover,
    staffLimit: plan.staffLimit,
    enterpriseLimit: plan.enterpriseLimit
  });
  const tenant = organization && plan.status === 'active'
    ? bindPlanToTenant(store, context, {
      organizationId: organization.id,
      planId: plan.id,
      status: 'active'
    }).tenant
    : organization ? buildTenantDTO(store, organization) : undefined;
  return { ok: true, plan: planDTO(plan), ...(tenant ? { tenant } : {}) };
}

export function bindPlanToTenant(store, context, payload = {}) {
  const organization = findOrganization(store, payload.organizationId);
  const plan = findPlan(store, payload.planId);
  store.tenantPlanBindings = Array.isArray(store.tenantPlanBindings) ? store.tenantPlanBindings : [];
  let binding = store.tenantPlanBindings.find((item) => item.organizationId === organization.id);
  const timestamp = now();
  if (!binding) {
    binding = {
      id: newId('tenant_plan'),
      organizationId: organization.id,
      startedAt: payload.startedAt || timestamp,
      createdAt: timestamp
    };
    store.tenantPlanBindings.push(binding);
  }
  Object.assign(binding, {
    planId: plan.id,
    status: ['active', 'paused', 'cancelled'].includes(payload.status) ? payload.status : 'active',
    renewalAt: payload.renewalAt || binding.renewalAt || null,
    updatedAt: timestamp,
    updatedBy: context.actorUserId
  });
  seedTenantAgentConfigsFromPlan(store, context, organization.id, plan);
  auditPlatformMutation(store, context, 'platform:tenant:plan_bound', 'organization', organization.id, {
    planId: plan.id,
    enabledAgentCount: plan.enabledAgentIds.length
  });
  return { ok: true, tenant: buildTenantDTO(store, organization) };
}

export function getTenantBranding(store, context, payload = {}) {
  const organization = findOrganization(store, payload.organizationId);
  auditPlatformRead(store, context, 'platform:branding:get', 'tenant_branding', organization.id);
  return {
    ok: true,
    branding: brandingDTO(store, organization.id)
  };
}

export function upsertTenantBranding(store, context, payload = {}) {
  const organization = findOrganization(store, payload.organizationId);
  store.tenantBranding = Array.isArray(store.tenantBranding) ? store.tenantBranding : [];
  let branding = store.tenantBranding.find((item) => item.organizationId === organization.id);
  const timestamp = now();
  if (!branding) {
    branding = {
      id: newId('branding'),
      organizationId: organization.id,
      createdAt: timestamp
    };
    store.tenantBranding.push(branding);
  }
  Object.assign(branding, {
    botName: safeText(payload.botName || payload.robotName || branding.botName || '帐灵财税助手', 60),
    logoAssetRef: maskableRef(payload.logoAssetRef || payload.logoUrl || branding.logoAssetRef || ''),
    themeColor: normalizeColor(payload.themeColor || branding.themeColor || '#2563EB'),
    welcomeMessage: safeText(payload.welcomeMessage || branding.welcomeMessage || '', 240),
    updatedAt: timestamp,
    updatedBy: context.actorUserId
  });
  auditPlatformMutation(store, context, 'platform:branding:upsert', 'tenant_branding', organization.id, {
    botName: branding.botName,
    hasLogo: Boolean(branding.logoAssetRef)
  });
  return { ok: true, branding: brandingDTO(store, organization.id) };
}

export async function uploadTenantBrandingAsset(store, context, payload = {}) {
  const organization = findOrganization(store, payload.organizationId);
  const asset = await saveBrandingAsset({
    ...payload,
    organizationId: organization.id
  });
  auditPlatformMutation(store, context, 'platform:branding_asset:upload', 'tenant_branding_asset', organization.id, {
    mimeType: asset.mimeType,
    size: asset.size
  });
  return { ok: true, asset };
}

export function listTenantAgentConfigs(store, context, payload = {}) {
  const organizationId = String(payload.organizationId || '').trim();
  if (organizationId) findOrganization(store, organizationId);
  auditPlatformRead(store, context, 'platform:agent_configs:list', 'tenant_agent_config', organizationId || null);
  const organizations = activeOrganizations(store).filter((organization) => !organizationId || organization.id === organizationId);
  return {
    ok: true,
    tenants: organizations.map((organization) => ({
      organizationId: organization.id,
      organizationName: organization.name,
      agents: agentConfigDTOs(store, organization.id)
    }))
  };
}

export function listEntryMappings(store, context, payload = {}) {
  const platform = payload.platform ? normalizeEntryPlatform(payload.platform) : '';
  const organizationId = String(payload.organizationId || '').trim();
  if (organizationId) findOrganization(store, organizationId);
  auditPlatformRead(store, context, 'platform:entry_mappings:list', 'entry_mapping', platform || null);
  const mappings = ensureEntryMappings(store)
    .filter((item) => !platform || item.platform === platform)
    .filter((item) => !organizationId || item.organizationId === organizationId)
    .map((item) => entryMappingDTO(item, store));
  return { ok: true, mappings };
}

export function getPlatformAgentQuality(store, context, payload = {}) {
  const organizationId = String(payload.organizationId || '').trim();
  if (organizationId) findOrganization(store, organizationId);
  auditPlatformRead(store, context, 'platform:agent_quality:list', 'agent_run_evaluation', organizationId || null);
  const runs = (store.agentRunEvaluations || []).filter((run) => {
    return !organizationId || run.organizationId === organizationId;
  });
  const agents = FIXED_AGENTS.map((definition) => {
    const agentRuns = runs.filter((run) => normalizeAgentType(run.agentType) === definition.type);
    const totalRuns = agentRuns.length;
    const count = (outcome) => agentRuns.filter((run) => run.outcome === outcome).length;
    const adopted = count('adopted');
    const modified = count('modified');
    const rejected = count('rejected');
    const handoff = count('handoff');
    const failed = count('failed');
    const durations = agentRuns.map((run) => Number(run.metrics?.durationMs || 0)).sort((left, right) => left - right);
    const durationMs = durations.reduce((total, duration) => total + duration, 0);
    return {
      agentId: definition.id,
      agentType: definition.type,
      name: definition.name,
      totalRuns,
      succeeded: Math.max(0, totalRuns - failed),
      failed,
      adopted,
      modified,
      rejected,
      handoff,
      successRateBasisPoints: ratioBasisPoints(totalRuns - failed, totalRuns),
      failureRateBasisPoints: ratioBasisPoints(failed, totalRuns),
      adoptionRateBasisPoints: ratioBasisPoints(adopted, totalRuns),
      modificationRateBasisPoints: ratioBasisPoints(modified, totalRuns),
      rejectionRateBasisPoints: ratioBasisPoints(rejected, totalRuns),
      handoffRateBasisPoints: ratioBasisPoints(handoff, totalRuns),
      averageDurationMs: totalRuns ? Math.round(durationMs / totalRuns) : 0,
      p95DurationMs: percentile(durations, 0.95)
    };
  });
  const organizations = activeOrganizations(store)
    .filter((organization) => !organizationId || organization.id === organizationId)
    .map((organization) => {
      const organizationRuns = runs.filter((run) => run.organizationId === organization.id);
      const failed = organizationRuns.filter((run) => run.outcome === 'failed').length;
      return {
        organizationId: organization.id,
        organizationName: organization.name,
        totalRuns: organizationRuns.length,
        failed,
        successRateBasisPoints: ratioBasisPoints(organizationRuns.length - failed, organizationRuns.length)
      };
    });
  return { ok: true, totalRuns: runs.length, agents, organizations };
}

function percentile(sortedValues, quantile) {
  if (!sortedValues.length) return 0;
  const index = Math.max(0, Math.ceil(sortedValues.length * quantile) - 1);
  return sortedValues[index];
}

export function upsertEntryMapping(store, context, payload = {}) {
  const organization = findOrganization(store, payload.organizationId);
  const enterprise = findEnterprise(store, organization.id, payload.enterpriseId);
  const session = findSession(store, organization.id, enterprise.id, payload.sessionId);
  const customer = findCustomerUser(store, organization.id, payload.customerUserId || session.customerUserId);
  const platform = normalizeEntryPlatform(payload.platform);
  const externalTenantId = safeText(payload.externalTenantId || payload.appId || payload.corpId || '', 160);
  const channelId = safeText(payload.channelId || payload.chatId || payload.conversationId || '', 180);
  if (!externalTenantId) throw codedError('ENTRY_MAPPING_EXTERNAL_TENANT_REQUIRED');
  if (!channelId) throw codedError('ENTRY_MAPPING_CHANNEL_REQUIRED');
  const mappings = ensureEntryMappings(store);
  const mappingId = safeText(payload.mappingId || payload.id || '', 120)
    || `entry_mapping_${platform}_${crypto.createHash('sha256').update(`${externalTenantId}:${channelId}`).digest('hex').slice(0, 16)}`;
  let mapping = mappings.find((item) => item.id === mappingId);
  if (!mapping) {
    mapping = { id: mappingId, createdAt: now(), createdBy: context.actorUserId };
    mappings.push(mapping);
  }
  Object.assign(mapping, {
    platform,
    externalTenantId,
    channelId,
    organizationId: organization.id,
    enterpriseId: enterprise.id,
    sessionId: session.id,
    customerUserId: customer.id,
    status: payload.status === 'disabled' ? 'disabled' : 'active',
    note: safeText(payload.note || mapping.note || '', 240),
    updatedAt: now(),
    updatedBy: context.actorUserId
  });
  auditPlatformMutation(store, context, 'platform:entry_mapping:upsert', 'entry_mapping', mapping.id, {
    platform,
    organizationId: organization.id,
    enterpriseId: enterprise.id,
    channelId: maskSecretLike(channelId)
  });
  return { ok: true, mapping: entryMappingDTO(mapping) };
}

export function updateTenantAgentConfig(store, context, payload = {}) {
  const organization = findOrganization(store, payload.organizationId);
  const agentId = String(payload.agentId || '').trim();
  if (!AGENT_IDS.has(agentId)) throw codedError('PLATFORM_AGENT_NOT_FOUND');
  const plan = tenantPlan(store, organization.id);
  const allowedByPlan = !plan || (plan.enabledAgentIds || []).includes(agentId);
  if (payload.enabled !== false && !allowedByPlan) throw codedError('AGENT_PLAN_NOT_ALLOWED');
  store.tenantAgentConfigs = Array.isArray(store.tenantAgentConfigs) ? store.tenantAgentConfigs : [];
  let config = store.tenantAgentConfigs.find((item) => {
    return item.organizationId === organization.id && item.agentId === agentId;
  });
  const definition = FIXED_AGENTS.find((agent) => agent.id === agentId);
  const timestamp = now();
  if (!config) {
    config = {
      id: newId('agent_cfg'),
      organizationId: organization.id,
      agentId,
      createdAt: timestamp
    };
    store.tenantAgentConfigs.push(config);
  }
  const previousKnowledgeBaseIds = [...(config.knowledgeBaseIds || [])];
  const nextKnowledgeBaseIds = normalizeStringArray(payload.knowledgeBaseIds || payload.knowledgeBases || config.knowledgeBaseIds || []);
  const knowledgeBaseChanged = !sameStringSet(previousKnowledgeBaseIds, nextKnowledgeBaseIds);
  Object.assign(config, {
    enabled: payload.enabled !== false,
    model: normalizeModel(payload.model || payload.modelId || config.model || defaultModelForAgent(definition)),
    workflow: safeText(payload.workflow || config.workflow || '', 500),
    knowledgeBaseIds: nextKnowledgeBaseIds,
    updatedAt: timestamp,
    updatedBy: context.actorUserId
  });
  if (knowledgeBaseChanged) {
    config.knowledgeBaseReindexRequired = true;
    config.knowledgeBaseReindexReason = 'knowledge_base_binding_changed';
    config.knowledgeBaseReindexAt = timestamp;
  }
  syncLegacyAgentRuntime(store, config, context);
  auditPlatformMutation(store, context, 'platform:agent_config:update', 'tenant_agent_config', `${organization.id}:${agentId}`, {
    enabled: config.enabled,
    model: config.model,
    knowledgeBaseCount: config.knowledgeBaseIds.length,
    knowledgeBaseReindexRequired: Boolean(config.knowledgeBaseReindexRequired)
  });
  return { ok: true, agent: agentConfigDTO(store, organization.id, definition) };
}

export function getPlatformPolicies(store, context) {
  auditPlatformRead(store, context, 'platform:policies:get', 'platform_policy');
  return { ok: true, policies: platformPoliciesDTO(store) };
}

export function upsertPlatformPolicies(store, context, payload = {}) {
  const timestamp = now();
  const settings = ensurePlatformPolicySettings(store);
  const nextPolicies = payload.globalPolicies && typeof payload.globalPolicies === 'object'
    ? payload.globalPolicies
    : {};
  for (const definition of GLOBAL_POLICY_DEFINITIONS) {
    const incoming = nextPolicies[definition.key] || {};
    settings.globalPolicies[definition.key] = {
      enabled: definition.locked ? true : incoming.enabled !== false,
      locked: definition.locked,
      updatedAt: timestamp,
      updatedBy: context.actorUserId
    };
  }

  if (Array.isArray(payload.aiConstitutionRules)) {
    settings.aiConstitutionRules = normalizeAiConstitutionRules(settings.aiConstitutionRules, payload.aiConstitutionRules, context, timestamp);
  }
  auditPlatformMutation(store, context, 'platform:policies:upsert', 'platform_policy', 'global', {
    policyCount: GLOBAL_POLICY_DEFINITIONS.length,
    aiConstitutionRuleCount: settings.aiConstitutionRules.length
  });
  return { ok: true, policies: platformPoliciesDTO(store) };
}

export function getBillingSummary(store, context, payload = {}) {
  const period = String(payload.periodMonth || payload.period || now().slice(0, 7)).slice(0, 7);
  auditPlatformRead(store, context, 'platform:billing:summary', 'platform_billing', period);
  const invoices = billingInvoicesForPeriod(store, period);
  const mrrCents = activeOrganizations(store).reduce((sum, organization) => {
    const plan = tenantPlan(store, organization.id);
    return sum + Number(plan?.monthlyPriceCents || 0);
  }, 0);
  const paidCents = invoices
    .filter((invoice) => invoice.status === 'paid')
    .reduce((sum, invoice) => sum + Number(invoice.amountCents || 0), 0);
  const billedCents = invoices.reduce((sum, invoice) => sum + Number(invoice.amountCents || 0), 0);
  return {
    ok: true,
    periodMonth: period,
    summary: {
      mrrCents,
      billedCents,
      paidCents,
      collectionRate: billedCents ? Number((paidCents / billedCents).toFixed(4)) : 1,
      renewalWarnings: renewalWarnings(store).length
    },
    invoices: invoices.map((invoice) => billingInvoiceDTO(store, invoice)),
    renewalWarnings: renewalWarnings(store)
  };
}

export function upsertBillingInvoice(store, context, payload = {}) {
  const organization = findOrganization(store, payload.organizationId);
  const timestamp = now();
  store.platformBillingRecords = Array.isArray(store.platformBillingRecords) ? store.platformBillingRecords : [];
  const invoiceId = String(payload.invoiceId || payload.id || '').trim() || newId('platform_bill');
  let invoice = store.platformBillingRecords.find((item) => item.id === invoiceId);
  if (!invoice) {
    invoice = { id: invoiceId, organizationId: organization.id, createdAt: timestamp };
    store.platformBillingRecords.push(invoice);
  }
  const plan = payload.planId ? findPlan(store, payload.planId) : tenantPlan(store, organization.id);
  Object.assign(invoice, {
    organizationId: organization.id,
    planId: plan?.id || '',
    periodMonth: String(payload.periodMonth || now().slice(0, 7)).slice(0, 7),
    amountCents: normalizeNonNegativeInteger(payload.amountCents ?? plan?.monthlyPriceCents ?? invoice.amountCents ?? 0),
    currency: safeText(payload.currency || invoice.currency || 'CNY', 12),
    status: normalizeInvoiceStatus(payload.status || invoice.status || 'pending'),
    dueDate: payload.dueDate || invoice.dueDate || null,
    paidAt: payload.paidAt || (payload.status === 'paid' ? timestamp : invoice.paidAt || null),
    updatedAt: timestamp,
    updatedBy: context.actorUserId
  });
  auditPlatformMutation(store, context, 'platform:billing:upsert', 'platform_billing', invoice.id, {
    organizationId: organization.id,
    amountCents: invoice.amountCents,
    status: invoice.status
  });
  return { ok: true, invoice: billingInvoiceDTO(store, invoice) };
}

export function getModelCostSummary(store, context, payload = {}) {
  const period = String(payload.periodMonth || payload.period || now().slice(0, 7)).slice(0, 7);
  auditPlatformRead(store, context, 'platform:model_cost:summary', 'model_cost', period);
  const events = (store.efficiencyEvents || []).filter((event) => {
    return event.eventType === 'ai_cost' && String(event.occurredAt || '').startsWith(period);
  });
  const costRules = ensureModelCostRules(store);
  const ruleByModel = new Map(costRules
    .filter((rule) => isModelCostRuleEffective(rule, now()))
    .map((rule) => [rule.model, rule]));
  const byTenant = new Map();
  const byModel = new Map();
  for (const event of events) {
    const tenantId = event.organizationId || event.tenantId || 'unknown';
    const modelName = event.aiModel || event.model || 'unknown';
    const provider = event.aiProvider || event.provider || 'unknown';
    const modelKey = `${provider}:${modelName}`;
    const cost = calculatedCostCents(event, ruleByModel.get(modelName));
    addUsage(byTenant, tenantId, event, cost);
    addUsage(byModel, modelKey, event, cost);
  }
  return {
    ok: true,
    periodMonth: period,
    summary: usageSummary(events, ruleByModel),
    tenants: [...byTenant.entries()].map(([organizationId, usage]) => ({
      organizationId,
      organizationName: findOrganizationName(store, organizationId),
      ...usage
    })),
    models: [...byModel.entries()].map(([model, usage]) => ({ model, ...usage })),
    configuredModels: configuredModelNames(store),
    costRules
  };
}

export function upsertModelCostRules(store, context, payload = {}) {
  const settings = ensurePlatformOps(store);
  const timestamp = now();
  const incoming = Array.isArray(payload.rules) ? payload.rules : [payload.rule || payload];
  const current = ensureModelCostRules(store);
  const saved = [];
  for (const input of incoming.slice(0, 50)) {
    const existing = input?.id ? current.find((rule) => rule.id === input.id) : null;
    if (existing && existing.status !== 'draft') throw codedError('MODEL_COST_RULE_NOT_EDITABLE');
    if (existing && input.version !== undefined && Number(input.version) !== existing.version) {
      throw codedError('MODEL_COST_RULE_VERSION_CONFLICT');
    }
    const normalized = normalizeModelCostRule(input, context, timestamp, current);
    if (!normalized) continue;
    if (existing) {
      current[current.indexOf(existing)] = { ...normalized, id: existing.id, version: existing.version };
      saved.push(current[current.indexOf(existing)]);
    } else {
      current.push(normalized);
      saved.push(normalized);
    }
  }
  settings.modelCostRules = current.slice(-200);
  auditPlatformMutation(store, context, 'platform:model_cost_rules:upsert', 'model_cost_rule', 'global', {
    ruleCount: saved.length,
    ruleIds: saved.map((rule) => rule.id)
  });
  return { ok: true, rules: ensureModelCostRules(store), saved };
}

export function submitModelCostRule(store, context, payload = {}) {
  const rule = findModelCostRule(store, payload.ruleId);
  assertRuleVersion(rule, payload.version);
  if (rule.status !== 'draft') throw codedError('MODEL_COST_RULE_NOT_SUBMITTABLE');
  rule.status = 'pending_review';
  rule.submittedBy = context.actorUserId;
  rule.submittedAt = now();
  rule.updatedAt = rule.submittedAt;
  auditPlatformMutation(store, context, 'platform:model_cost_rule:submit', 'model_cost_rule', rule.id, {
    version: rule.version
  });
  return { ok: true, rule };
}

export function reviewModelCostRule(store, context, payload = {}) {
  const rule = findModelCostRule(store, payload.ruleId);
  assertRuleVersion(rule, payload.version);
  if (rule.status !== 'pending_review') throw codedError('MODEL_COST_RULE_NOT_REVIEWABLE');
  if ([rule.createdBy, rule.submittedBy].includes(context.actorUserId)) {
    throw codedError('MODEL_COST_RULE_SELF_REVIEW_FORBIDDEN');
  }
  const decision = payload.decision === 'reject' ? 'reject' : 'approve';
  const timestamp = now();
  rule.reviewedBy = context.actorUserId;
  rule.reviewedAt = timestamp;
  rule.reviewComment = String(payload.comment || '').trim().slice(0, 500);
  rule.status = decision === 'approve' ? 'published' : 'rejected';
  rule.updatedAt = timestamp;
  if (decision === 'approve') {
    for (const candidate of ensureModelCostRules(store)) {
      if (candidate.id !== rule.id && candidate.ruleKey === rule.ruleKey && candidate.status === 'published') {
        candidate.status = 'superseded';
        if (!candidate.effectiveTo || Date.parse(candidate.effectiveTo) > Date.parse(rule.effectiveFrom)) {
          candidate.effectiveTo = rule.effectiveFrom;
        }
        candidate.updatedAt = timestamp;
      }
    }
  }
  auditPlatformMutation(store, context, `platform:model_cost_rule:${decision}`, 'model_cost_rule', rule.id, {
    version: rule.version
  });
  return { ok: true, rule, rules: ensureModelCostRules(store) };
}

export function rollbackModelCostRule(store, context, payload = {}) {
  const source = findModelCostRule(store, payload.ruleId);
  if (!['published', 'superseded'].includes(source.status)) throw codedError('MODEL_COST_RULE_ROLLBACK_SOURCE_INVALID');
  const current = ensureModelCostRules(store);
  const timestamp = now();
  const nextVersion = nextModelCostVersion(current, source.ruleKey);
  const rollback = {
    ...source,
    id: `model_cost_${safeRuleKey(source.ruleKey)}_v${nextVersion}_${crypto.randomUUID().slice(0, 8)}`,
    version: nextVersion,
    status: 'pending_review',
    effectiveFrom: timestamp,
    effectiveAt: timestamp,
    effectiveTo: null,
    rollbackOfVersion: source.version,
    createdBy: context.actorUserId,
    submittedBy: context.actorUserId,
    reviewedBy: '',
    reviewComment: '',
    createdAt: timestamp,
    submittedAt: timestamp,
    reviewedAt: null,
    updatedAt: timestamp
  };
  current.push(rollback);
  ensurePlatformOps(store).modelCostRules = current.slice(-200);
  auditPlatformMutation(store, context, 'platform:model_cost_rule:rollback_requested', 'model_cost_rule', rollback.id, {
    rollbackOfVersion: source.version
  });
  return { ok: true, rule: rollback };
}

export function listImportConnectors(store, context) {
  auditPlatformRead(store, context, 'platform:imports:connectors', 'import_connector');
  return { ok: true, connectors: CONNECTORS };
}

export function listImportJobs(store, context, payload = {}) {
  const organizationId = String(payload.organizationId || '').trim();
  if (organizationId) findOrganization(store, organizationId);
  auditPlatformRead(store, context, 'platform:imports:list', 'data_import_job', organizationId || null);
  const paging = pagingOptions(payload);
  const jobs = (store.platformImportJobs || [])
    .filter((job) => !organizationId || job.organizationId === organizationId)
    .map((job) => importJobDTO(store, job));
  const page = paginate(jobs, paging);
  return {
    ok: true,
    jobs: page.items,
    total: page.total,
    page: page.page,
    pageSize: page.pageSize,
    detail: jobDetailDTO(store, jobs, payload.jobId || payload.detailId)
  };
}

export function listPlatformAuditLogs(store, context, payload = {}) {
  auditPlatformRead(store, context, 'platform:audit:list', 'audit_log');
  const paging = pagingOptions(payload);
  const action = String(payload.action || '').trim();
  const result = String(payload.result || '').trim();
  const logs = (store.auditLogs || [])
    .filter((log) => String(log.action || '').startsWith('platform:'))
    .filter((log) => !action || log.action === action)
    .filter((log) => !result || log.result === result)
    .sort((left, right) => String(right.createdAt || '').localeCompare(String(left.createdAt || '')))
    .map(platformAuditDTO);
  const page = paginate(logs, paging);
  return {
    ok: true,
    items: page.items,
    total: page.total,
    page: page.page,
    pageSize: page.pageSize,
    detail: logs.find((log) => log.id === String(payload.auditId || payload.detailId || '').trim()) || null
  };
}

export function createImportJob(store, context, payload = {}) {
  const organization = findOrganization(store, payload.organizationId);
  const connector = CONNECTORS.find((item) => item.id === String(payload.connector || payload.connectorId || 'manual_file'));
  if (!connector) throw codedError('PLATFORM_IMPORT_CONNECTOR_INVALID');
  const importType = String(payload.importType || '').trim();
  if (!connector.supportedImportTypes.includes(importType)) throw codedError('PLATFORM_IMPORT_TYPE_INVALID');
  if (connector.status === 'reserved') {
    appendPlatformAudit(store, context, 'platform:imports:reserved_connector_requested', 'import_connector', connector.id, 'success', {
      organizationId: organization.id,
      importType
    });
  }
  const job = {
    id: newId('import_job'),
    organizationId: organization.id,
    enterpriseId: payload.enterpriseId || null,
    connectorId: connector.id,
    importType,
    status: connector.status === 'available' ? 'queued' : 'reserved',
    source: safeText(payload.source || '', 120),
    payloadSummary: summarizeImportPayload(payload.payload || payload.summary || {}),
    createdBy: context.actorUserId,
    createdAt: now(),
    updatedAt: now()
  };
  store.platformImportJobs = Array.isArray(store.platformImportJobs) ? store.platformImportJobs : [];
  store.platformImportJobs.unshift(job);
  auditPlatformMutation(store, context, 'platform:imports:create', 'data_import_job', job.id, {
    organizationId: organization.id,
    connectorId: connector.id,
    importType,
    status: job.status
  });
  return { ok: true, job: importJobDTO(store, job), connector };
}

export function tenantBrandingFor(store, organizationId) {
  const branding = (store.tenantBranding || []).find((item) => item.organizationId === organizationId);
  return {
    organizationId,
    botName: branding?.botName || '帐灵财税助手',
    logoAssetUrl: brandAssetUrlFromRef(branding?.logoAssetRef),
    themeColor: branding?.themeColor || '#2563EB',
    welcomeMessage: branding?.welcomeMessage || '您好，我是帐灵财税助手，已收到您的消息。'
  };
}

function buildTenantDTO(store, organization) {
  const plan = tenantPlan(store, organization.id);
  const binding = tenantBinding(store, organization.id);
  const enterprises = (store.enterprises || []).filter((item) => item.organizationId === organization.id && !item.deletedAt);
  const users = (store.users || []).filter((item) => item.organizationId === organization.id && !item.deletedAt);
  const usageEvents = (store.efficiencyEvents || []).filter((item) => item.organizationId === organization.id || item.tenantId === organization.id);
  return {
    id: organization.id,
    organizationId: organization.id,
    name: organization.name,
    status: organization.status || 'active',
    lifecycleState: organization.lifecycleState || 'active',
    createdAt: organization.createdAt,
    updatedAt: organization.updatedAt,
    plan: plan ? planDTO(plan) : null,
    planBinding: binding || null,
    branding: brandingDTO(store, organization.id),
    usage: {
      customers: enterprises.length,
      accountants: users.filter((user) => user.role !== 'customer').length,
      aiEvents: usageEvents.length,
      aiCostCents: usageEvents.reduce((sum, event) => sum + Number(event.estimatedCostCents || 0), 0)
    },
    enterprises: enterprises.map((enterprise) => {
      const session = (store.sessions || []).find((item) => item.enterpriseId === enterprise.id && item.organizationId === organization.id);
      const customer = users.find((user) => user.enterpriseId === enterprise.id && user.role === 'customer');
      return {
        id: enterprise.id,
        organizationId: organization.id,
        name: enterprise.name,
        status: enterprise.status || 'active',
        sessionId: session?.id || null,
        customerUserId: session?.customerUserId || customer?.id || null
      };
    })
  };
}

function planDTO(plan) {
  return {
    id: plan.id,
    name: plan.name,
    target: plan.target,
    enabledAgentIds: [...(plan.enabledAgentIds || [])],
    workflowIds: [...(plan.workflowIds || [])],
    knowledgeCollectionIds: [...(plan.knowledgeCollectionIds || [])],
    customerLimit: Number(plan.customerLimit || 0),
    monthlyPriceCents: Number(plan.monthlyPriceCents || 0),
    aiCallQuotaMonthly: Number(plan.aiCallQuotaMonthly || 0),
    cycleCredits: Number(plan.cycleCredits || 1000),
    cycleRollover: plan.cycleRollover === true,
    staffLimit: Number(plan.staffLimit || 0),
    enterpriseLimit: Number(plan.enterpriseLimit ?? plan.customerLimit ?? 0),
    currency: plan.currency || 'CNY',
    billingCycle: plan.billingCycle || 'monthly',
    status: plan.status || 'active',
    createdAt: plan.createdAt,
    updatedAt: plan.updatedAt
  };
}

function brandingDTO(store, organizationId) {
  const branding = (store.tenantBranding || []).find((item) => item.organizationId === organizationId);
  return {
    organizationId,
    botName: branding?.botName || '帐灵财税助手',
    hasLogo: Boolean(branding?.logoAssetRef),
    logoAssetRefMasked: branding?.logoAssetRef ? maskSecretLike(branding.logoAssetRef) : '',
    logoAssetUrl: brandAssetUrlFromRef(branding?.logoAssetRef),
    themeColor: branding?.themeColor || '#2563EB',
    welcomeMessage: branding?.welcomeMessage || '',
    updatedAt: branding?.updatedAt || null
  };
}

function agentConfigDTOs(store, organizationId) {
  return FIXED_AGENTS.map((definition) => agentConfigDTO(store, organizationId, definition));
}

function agentConfigDTO(store, organizationId, definition) {
  const config = (store.tenantAgentConfigs || []).find((item) => {
    return item.organizationId === organizationId && item.agentId === definition.id;
  });
  const plan = tenantPlan(store, organizationId);
  const allowedByPlan = !plan || (plan.enabledAgentIds || []).includes(definition.id);
  return {
    id: config?.id || null,
    organizationId,
    agentId: definition.id,
    name: definition.name,
    type: definition.type,
    allowedByPlan,
    enabled: allowedByPlan && (config ? config.enabled !== false : true),
    model: config?.model || defaultModelForAgent(definition),
    workflow: config?.workflow || '',
    knowledgeBaseIds: [...(config?.knowledgeBaseIds || [])],
    knowledgeBaseReindexRequired: Boolean(config?.knowledgeBaseReindexRequired),
    knowledgeBaseReindexReason: config?.knowledgeBaseReindexReason || '',
    knowledgeBaseReindexAt: config?.knowledgeBaseReindexAt || null,
    updatedAt: config?.updatedAt || null
  };
}

function seedTenantAgentConfigsFromPlan(store, context, organizationId, plan) {
  for (const agent of FIXED_AGENTS) {
    updateTenantAgentConfig(store, context, {
      organizationId,
      agentId: agent.id,
      enabled: (plan.enabledAgentIds || []).includes(agent.id),
      model: defaultModelForAgent(agent),
      workflow: defaultWorkflowForAgent(agent),
      knowledgeBaseIds: []
    });
  }
}

function defaultModelForAgent(agent) {
  return ['tax', 'risk', 'review_assistant'].includes(agent?.type) ? 'deepseek-v3' : 'deepseek-v4-flash';
}

function defaultWorkflowForAgent(agent) {
  return {
    customer: '意图识别 -> 知识检索 -> grounded答复 -> 转人工',
    invoice: '信息收集 -> 规则校验 -> 生成开票任务(待授权)',
    bookkeeping: '票据OCR -> 科目归集 -> 生成凭证草稿(待复核)',
    tax: '自动取数 -> 税额计算 -> 生成申报表(待复核)',
    risk: '指标扫描 -> 风险识别 -> 预警登记',
    finance_management: '服务合同 -> 应收核对 -> 收款登记 -> 催款建议',
    customer_maintenance: '活跃监测 -> 流失预警 -> 关怀建议',
    review_assistant: '审核依据整理 -> 冲突发现 -> 风险提示 -> 复核建议'
  }[agent?.type] || '';
}

function syncLegacyAgentRuntime(store, config, context) {
  store.settings = store.settings || {};
  store.settings.agentRuntime = store.settings.agentRuntime || {};
  store.settings.agentRuntime[config.organizationId] = store.settings.agentRuntime[config.organizationId] || {};
  store.settings.agentRuntime[config.organizationId][config.agentId] = {
    enabled: config.enabled !== false,
    model: config.model,
    workflow: config.workflow,
    knowledgeBaseIds: config.knowledgeBaseIds,
    knowledgeBaseReindexRequired: Boolean(config.knowledgeBaseReindexRequired),
    updatedAt: config.updatedAt,
    updatedBy: context.actorUserId
  };
}

function platformPoliciesDTO(store) {
  const settings = ensurePlatformPolicySettings(store);
  return {
    globalPolicies: Object.fromEntries(GLOBAL_POLICY_DEFINITIONS.map((definition) => {
      const current = settings.globalPolicies[definition.key] || {};
      return [definition.key, {
        key: definition.key,
        title: definition.title,
        description: definition.description,
        enabled: definition.locked ? true : current.enabled !== false,
        locked: definition.locked,
        updatedAt: current.updatedAt || null
      }];
    })),
    aiConstitutionRules: [...settings.aiConstitutionRules]
      .sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')))
      .map((rule) => ({
        id: rule.id,
        title: rule.title,
        content: rule.content,
        version: Number(rule.version || 1),
        status: rule.status === 'disabled' ? 'disabled' : 'active',
        createdAt: rule.createdAt,
        updatedAt: rule.updatedAt
      }))
  };
}

function ensurePlatformOps(store) {
  store.settings = store.settings || {};
  store.settings.platformOps = store.settings.platformOps || {};
  return store.settings.platformOps;
}

function ensurePlatformPolicySettings(store) {
  const settings = ensurePlatformOps(store);
  settings.globalPolicies = settings.globalPolicies && typeof settings.globalPolicies === 'object'
    ? settings.globalPolicies
    : {};
  for (const definition of GLOBAL_POLICY_DEFINITIONS) {
    const current = settings.globalPolicies[definition.key] || {};
    settings.globalPolicies[definition.key] = {
      enabled: definition.locked ? true : current.enabled !== false,
      locked: definition.locked,
      updatedAt: current.updatedAt || null,
      updatedBy: current.updatedBy || ''
    };
  }
  settings.aiConstitutionRules = Array.isArray(settings.aiConstitutionRules)
    ? settings.aiConstitutionRules
    : [];
  return settings;
}

function ensureModelCostRules(store) {
  const settings = ensurePlatformOps(store);
  settings.modelCostRules = Array.isArray(settings.modelCostRules) ? settings.modelCostRules : [];
  settings.modelCostRules = settings.modelCostRules
    .map((rule) => normalizeStoredModelCostRule(rule))
    .filter(Boolean);
  return settings.modelCostRules;
}

function normalizeModelCostRule(item, context, timestamp, current = []) {
  const source = item && typeof item === 'object' ? item : {};
  const capabilityType = source.capabilityType === 'search' ? 'search' : 'model';
  const serviceSource = String(source.serviceKey || source.model || source.modelName || '').trim();
  if (!serviceSource) return null;
  const serviceKey = normalizeModel(serviceSource);
  if (!serviceKey) return null;
  const ruleKey = `${capabilityType}:${serviceKey}`;
  const version = source.id
    ? normalizePositiveInteger(source.version || 1)
    : nextModelCostVersion(current, ruleKey);
  const effectiveFrom = String(source.effectiveFrom || source.effectiveAt || timestamp).slice(0, 32);
  const effectiveTo = source.effectiveTo ? String(source.effectiveTo).slice(0, 32) : null;
  if (!Number.isFinite(Date.parse(effectiveFrom)) || (effectiveTo && !Number.isFinite(Date.parse(effectiveTo)))) {
    throw codedError('MODEL_COST_RULE_EFFECTIVE_PERIOD_INVALID');
  }
  if (effectiveTo && Date.parse(effectiveTo) <= Date.parse(effectiveFrom)) throw codedError('MODEL_COST_RULE_EFFECTIVE_PERIOD_INVALID');
  const currencyInput = String(source.currency || 'CNY').toUpperCase();
  if (!['CNY', 'USD'].includes(currencyInput)) throw codedError('MODEL_COST_RULE_CURRENCY_INVALID');
  const currency = currencyInput;
  const pricingUnit = capabilityType === 'search' ? 'per_1000_searches' : 'per_million_tokens';
  const sourceReference = String(source.sourceReference || source.source || '').trim().slice(0, 500);
  if (!sourceReference) throw codedError('MODEL_COST_RULE_SOURCE_REQUIRED');
  const cacheHitDiscountRatio = normalizeRatio(source.cacheHitDiscountRatio ?? source.cacheDiscountRatio ?? 0);
  return {
    id: String(source.id || '').trim() || `model_cost_${safeRuleKey(ruleKey)}_v${version}_${crypto.randomUUID().slice(0, 8)}`,
    ruleKey,
    capabilityType,
    serviceKey,
    model: capabilityType === 'model' ? serviceKey : '',
    currency,
    pricingUnit,
    inputPricePerMillionTokenCents: normalizeNonNegativeInteger(source.inputPricePerMillionTokenCents ?? source.inputPriceCents ?? 0),
    outputPricePerMillionTokenCents: normalizeNonNegativeInteger(source.outputPricePerMillionTokenCents ?? source.outputPriceCents ?? 0),
    unitPriceCents: normalizeNonNegativeInteger(source.unitPriceCents ?? 0),
    cacheHitDiscountRatio,
    effectiveFrom,
    effectiveTo,
    effectiveAt: effectiveFrom,
    sourceReference,
    version,
    status: 'draft',
    rollbackOfVersion: source.rollbackOfVersion ? normalizePositiveInteger(source.rollbackOfVersion) : null,
    createdAt: source.createdAt || timestamp,
    createdBy: source.createdBy || context?.actorUserId || '',
    submittedAt: source.submittedAt || null,
    submittedBy: source.submittedBy || '',
    reviewedAt: source.reviewedAt || null,
    reviewedBy: source.reviewedBy || '',
    reviewComment: String(source.reviewComment || '').slice(0, 500),
    updatedAt: timestamp,
    updatedBy: context?.actorUserId || source.updatedBy || ''
  };
}

function normalizeStoredModelCostRule(item) {
  const source = item && typeof item === 'object' ? item : {};
  const capabilityType = source.capabilityType === 'search' ? 'search' : 'model';
  const serviceKey = normalizeModel(source.serviceKey || source.model || source.modelName || '');
  if (!serviceKey) return null;
  const ruleKey = source.ruleKey || `${capabilityType}:${serviceKey}`;
  const legacyStatus = source.status === 'active' ? 'published' : source.status;
  return {
    ...source,
    ruleKey,
    capabilityType,
    serviceKey,
    model: capabilityType === 'model' ? serviceKey : '',
    currency: ['CNY', 'USD'].includes(source.currency) ? source.currency : 'CNY',
    pricingUnit: source.pricingUnit || (capabilityType === 'search' ? 'per_1000_searches' : 'per_million_tokens'),
    inputPricePerMillionTokenCents: normalizeNonNegativeInteger(source.inputPricePerMillionTokenCents || 0),
    outputPricePerMillionTokenCents: normalizeNonNegativeInteger(source.outputPricePerMillionTokenCents || 0),
    unitPriceCents: normalizeNonNegativeInteger(source.unitPriceCents || 0),
    cacheHitDiscountRatio: normalizeRatio(source.cacheHitDiscountRatio || 0),
    effectiveFrom: source.effectiveFrom || source.effectiveAt || source.updatedAt || now(),
    effectiveTo: source.effectiveTo || null,
    effectiveAt: source.effectiveFrom || source.effectiveAt || source.updatedAt || now(),
    sourceReference: source.sourceReference || source.source || '历史规则迁移',
    version: normalizePositiveInteger(source.version || 1),
    status: ['draft', 'pending_review', 'published', 'rejected', 'superseded'].includes(legacyStatus)
      ? legacyStatus
      : 'draft',
    createdAt: source.createdAt || source.updatedAt || now(),
    createdBy: source.createdBy || source.updatedBy || '',
    submittedAt: source.submittedAt || null,
    submittedBy: source.submittedBy || '',
    reviewedAt: source.reviewedAt || null,
    reviewedBy: source.reviewedBy || '',
    reviewComment: source.reviewComment || '',
    updatedAt: source.updatedAt || now(),
    updatedBy: source.updatedBy || ''
  };
}

function findModelCostRule(store, ruleId) {
  const rule = ensureModelCostRules(store).find((item) => item.id === String(ruleId || ''));
  if (!rule) throw codedError('MODEL_COST_RULE_NOT_FOUND');
  return rule;
}

function assertRuleVersion(rule, supplied) {
  if (Number(supplied) !== rule.version) throw codedError('MODEL_COST_RULE_VERSION_CONFLICT');
}

function nextModelCostVersion(rules, ruleKey) {
  return rules
    .filter((rule) => rule.ruleKey === ruleKey)
    .reduce((maximum, rule) => Math.max(maximum, Number(rule.version || 0)), 0) + 1;
}

function safeRuleKey(ruleKey) {
  return String(ruleKey).replace(/[^A-Za-z0-9]+/g, '_').slice(0, 80);
}

function normalizePositiveInteger(value) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) throw codedError('MODEL_COST_RULE_VERSION_INVALID');
  return parsed;
}

function normalizeAiConstitutionRules(existingRules, incomingRules, context, timestamp) {
  const existingById = new Map((existingRules || []).map((rule) => [rule.id, rule]));
  return incomingRules
    .map((item) => {
      const id = String(item.id || '').trim() || newId('ai_constitution');
      const existing = existingById.get(id);
      const title = safeText(item.title || existing?.title || '未命名规则', 80);
      const content = safeText(item.content || existing?.content || '', 4000);
      const status = item.status === 'disabled' ? 'disabled' : 'active';
      if (!content.trim()) return null;
      const changed = !existing
        || existing.title !== title
        || existing.content !== content
        || (existing.status || 'active') !== status;
      return {
        id,
        title,
        content,
        status,
        version: changed ? Number(existing?.version || 0) + 1 : Number(existing?.version || 1),
        createdAt: existing?.createdAt || timestamp,
        updatedAt: changed ? timestamp : existing?.updatedAt || timestamp,
        updatedBy: changed ? context.actorUserId : existing?.updatedBy || ''
      };
    })
    .filter(Boolean)
    .slice(0, 50);
}

function billingInvoiceDTO(store, invoice) {
  return {
    id: invoice.id,
    organizationId: invoice.organizationId,
    organizationName: findOrganizationName(store, invoice.organizationId),
    planId: invoice.planId,
    planName: (store.platformPlans || []).find((plan) => plan.id === invoice.planId)?.name || '',
    periodMonth: invoice.periodMonth,
    amountCents: Number(invoice.amountCents || 0),
    currency: invoice.currency || 'CNY',
    status: invoice.status,
    dueDate: invoice.dueDate,
    paidAt: invoice.paidAt,
    createdAt: invoice.createdAt,
    updatedAt: invoice.updatedAt
  };
}

function importJobDTO(store, job) {
  return {
    id: job.id,
    organizationId: job.organizationId,
    organizationName: findOrganizationName(store, job.organizationId),
    enterpriseId: job.enterpriseId,
    connectorId: job.connectorId,
    importType: job.importType,
    status: job.status,
    source: job.source,
    payloadSummary: job.payloadSummary || {},
    createdAt: job.createdAt,
    updatedAt: job.updatedAt
  };
}

function billingInvoicesForPeriod(store, period) {
  const records = Array.isArray(store.platformBillingRecords) ? store.platformBillingRecords : [];
  const existing = records.filter((invoice) => invoice.periodMonth === period);
  if (existing.length) return existing;
  return activeOrganizations(store).map((organization) => {
    const plan = tenantPlan(store, organization.id);
    return {
      id: `virtual_${organization.id}_${period}`,
      organizationId: organization.id,
      planId: plan?.id || '',
      periodMonth: period,
      amountCents: Number(plan?.monthlyPriceCents || 0),
      currency: plan?.currency || 'CNY',
      status: plan?.monthlyPriceCents ? 'pending' : 'free',
      dueDate: null,
      paidAt: null,
      createdAt: null,
      updatedAt: null
    };
  });
}

function renewalWarnings(store) {
  const cutoff = Date.now() + 14 * 24 * 60 * 60 * 1000;
  return (store.tenantPlanBindings || [])
    .filter((binding) => binding.renewalAt && new Date(binding.renewalAt).getTime() <= cutoff)
    .map((binding) => ({
      organizationId: binding.organizationId,
      organizationName: findOrganizationName(store, binding.organizationId),
      planId: binding.planId,
      renewalAt: binding.renewalAt
    }));
}

function summarizeTenantUsage(store) {
  return activeOrganizations(store).map((organization) => ({
    organizationId: organization.id,
    organizationName: organization.name,
    customers: (store.enterprises || []).filter((item) => item.organizationId === organization.id && !item.deletedAt).length,
    aiCostCents: (store.efficiencyEvents || [])
      .filter((item) => item.organizationId === organization.id || item.tenantId === organization.id)
      .reduce((sum, item) => sum + Number(item.estimatedCostCents || 0), 0)
  }));
}

function usageSummary(events, ruleByModel = new Map()) {
  return events.reduce((summary, event) => {
    const cost = calculatedCostCents(event, ruleByModel.get(event.aiModel || event.model || 'unknown'));
    summary.callCount += 1;
    summary.promptTokens += Number(event.promptTokens || 0);
    summary.completionTokens += Number(event.completionTokens || 0);
    summary.totalTokens += Number(event.totalTokens || 0);
    summary.estimatedCostCents += cost;
    summary.recordedCostCents += Number(event.estimatedCostCents || 0);
    if (event.payload?.cacheHit) summary.cacheHits += 1;
    summary.cacheHitRate = summary.callCount ? Number((summary.cacheHits / summary.callCount).toFixed(4)) : 0;
    return summary;
  }, {
    callCount: 0,
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    estimatedCostCents: 0,
    recordedCostCents: 0,
    cacheHits: 0,
    cacheHitRate: 0
  });
}

function addUsage(map, key, event, calculatedCost) {
  const current = map.get(key) || {
    callCount: 0,
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    estimatedCostCents: 0,
    recordedCostCents: 0,
    cacheHits: 0,
    cacheHitRate: 0
  };
  current.callCount += 1;
  current.promptTokens += Number(event.promptTokens || 0);
  current.completionTokens += Number(event.completionTokens || 0);
  current.totalTokens += Number(event.totalTokens || 0);
  current.estimatedCostCents += Number(calculatedCost || 0);
  current.recordedCostCents += Number(event.estimatedCostCents || 0);
  if (event.payload?.cacheHit) current.cacheHits += 1;
  current.cacheHitRate = current.callCount ? Number((current.cacheHits / current.callCount).toFixed(4)) : 0;
  map.set(key, current);
}

function calculatedCostCents(event, rule) {
  if (!rule || !isModelCostRuleEffective(rule, event.occurredAt || now())) {
    return Number(event.estimatedCostCents || 0);
  }
  const input = Number(event.promptTokens || 0) * Number(rule.inputPricePerMillionTokenCents || 0) / 1000000;
  const output = Number(event.completionTokens || 0) * Number(rule.outputPricePerMillionTokenCents || 0) / 1000000;
  const discount = event.payload?.cacheHit ? (1 - Number(rule.cacheHitDiscountRatio || 0)) : 1;
  return Math.max(0, Math.round((input + output) * discount));
}

function isModelCostRuleEffective(rule, timestamp) {
  if (!['published', 'superseded'].includes(rule.status)) return false;
  const point = Date.parse(timestamp);
  const from = Date.parse(rule.effectiveFrom || rule.effectiveAt || '');
  const to = rule.effectiveTo ? Date.parse(rule.effectiveTo) : Number.POSITIVE_INFINITY;
  return Number.isFinite(point) && Number.isFinite(from) && point >= from && point < to;
}

function configuredModelNames(store) {
  return [...new Set([
    process.env.DEEPSEEK_MODEL,
    ...DEFAULT_MODEL_NAMES,
    ...(store.tenantAgentConfigs || []).map((config) => config.model),
    ...ensureModelCostRules(store).map((rule) => rule.model)
  ].map((item) => String(item || '').trim()).filter(Boolean))];
}

function pagingOptions(payload = {}) {
  const page = boundedInteger(payload.page || 1, 1, 100000, 'PLATFORM_PAGE');
  const pageSize = boundedInteger(payload.pageSize || 10, 1, 500, 'PLATFORM_PAGE_SIZE');
  if (!PAGE_SIZE_OPTIONS.includes(pageSize)) throw codedError('PLATFORM_PAGE_SIZE_INVALID');
  return { page, pageSize };
}

function paginate(items, { page, pageSize }) {
  const total = items.length;
  const offset = (page - 1) * pageSize;
  return { items: items.slice(offset, offset + pageSize), total, page, pageSize };
}

function boundedInteger(value, minimum, maximum, code) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < minimum || number > maximum) throw codedError(`${code}_INVALID`);
  return number;
}

function normalizeRatio(value) {
  const number = Number(value || 0);
  if (!Number.isFinite(number) || number < 0) return 0;
  if (number > 1) return 1;
  return Number(number.toFixed(4));
}

function platformAuditDTO(log) {
  const detail = parseAuditDetail(log.detail ?? log.details);
  return {
    id: log.id,
    createdAt: log.createdAt,
    actorUserId: log.actorUserId || log.actorId || '',
    organizationId: log.organizationId || log.tenantId || '',
    enterpriseId: log.enterpriseId || '',
    requestId: log.requestId || detail.requestId || '',
    action: log.action,
    actionType: platformActionType(log.action),
    resourceType: log.resourceType || '',
    resourceId: log.resourceId || '',
    result: log.result || '',
    beforeSummary: detail.beforeSummary || detail.before || null,
    afterSummary: detail.afterSummary || detail.after || null,
    detailSummary: detailSummary(detail),
    detail
  };
}

function parseAuditDetail(value) {
  try {
    const parsed = JSON.parse(String(value || '{}'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function detailSummary(detail) {
  return safeText(Object.entries(detail || {})
    .filter(([key]) => !['requestId'].includes(key))
    .map(([key, value]) => `${key}:${typeof value === 'object' ? JSON.stringify(value) : value}`)
    .join('; '), 400);
}

function platformActionType(action = '') {
  if (action.includes(':upsert') || action.includes(':update') || action.includes(':bound') || action.includes(':upload') || action.includes(':create')) return '配置变更';
  if (action.includes(':list') || action.includes(':get') || action.includes(':summary')) return '查询';
  return '平台操作';
}

function jobDetailDTO(store, jobs, jobId) {
  const id = String(jobId || '').trim();
  if (!id) return null;
  const job = jobs.find((item) => item.id === id);
  if (!job) return null;
  return {
    ...job,
    connectorName: CONNECTORS.find((connector) => connector.id === job.connectorId)?.name || job.connectorId,
    statusLabel: importStatusLabel(job.status)
  };
}

function importStatusLabel(status) {
  return {
    reserved: '即将支持',
    queued: '排队中',
    processing: '处理中',
    completed: '已完成',
    failed: '失败',
    cancelled: '已取消'
  }[status] || status;
}

function findOrganization(store, organizationId) {
  const id = String(organizationId || '').trim();
  const organization = (store.organizations || []).find((item) => item.id === id && !item.deletedAt);
  if (!organization) throw codedError('PLATFORM_TENANT_NOT_FOUND');
  return organization;
}

function findEnterprise(store, organizationId, enterpriseId) {
  const id = String(enterpriseId || '').trim();
  const enterprise = (store.enterprises || []).find((item) => {
    return item.id === id
      && item.organizationId === organizationId
      && item.status !== 'disabled'
      && !item.deletedAt;
  });
  if (!enterprise) throw codedError('ENTRY_MAPPING_ENTERPRISE_NOT_FOUND');
  return enterprise;
}

function findSession(store, organizationId, enterpriseId, sessionId) {
  const id = String(sessionId || '').trim();
  const session = (store.sessions || []).find((item) => {
    return item.id === id
      && item.organizationId === organizationId
      && item.enterpriseId === enterpriseId;
  });
  if (!session) throw codedError('ENTRY_MAPPING_SESSION_NOT_FOUND');
  return session;
}

function findCustomerUser(store, organizationId, customerUserId) {
  const id = String(customerUserId || '').trim();
  const customer = (store.users || []).find((item) => {
    return item.id === id
      && item.organizationId === organizationId
      && item.status !== 'disabled';
  });
  if (!customer) throw codedError('ENTRY_MAPPING_CUSTOMER_NOT_FOUND');
  return customer;
}

function ensureEntryMappings(store) {
  store.settings = store.settings && typeof store.settings === 'object' ? store.settings : {};
  store.settings.platformOps = store.settings.platformOps && typeof store.settings.platformOps === 'object'
    ? store.settings.platformOps
    : {};
  store.settings.platformOps.entryMappings = Array.isArray(store.settings.platformOps.entryMappings)
    ? store.settings.platformOps.entryMappings
    : [];
  return store.settings.platformOps.entryMappings;
}

function normalizeEntryPlatform(value) {
  const platform = String(value || '').trim();
  if (['enterprise_portal', 'wecom', 'feishu', 'dingtalk'].includes(platform)) return platform;
  throw codedError('ENTRY_MAPPING_PLATFORM_INVALID');
}

function entryMappingDTO(mapping, store) {
  const relatedTasks = (store?.taxTasks || []).filter((task) => {
    return task.organizationId === mapping.organizationId
      && task.enterpriseId === mapping.enterpriseId
      && normalizeEntryPlatformAlias(task.source) === mapping.platform;
  }).sort((left, right) => String(right.updatedAt || right.createdAt || '').localeCompare(String(left.updatedAt || left.createdAt || '')));
  const latestTask = relatedTasks[0] || null;
  const attachments = relatedTasks.flatMap((task) => Array.isArray(task.payload?.attachments) ? task.payload.attachments : []);
  const pendingAttachments = attachments.filter((attachment) => attachment.status === 'pending_download').length;
  const failedAudit = (store?.auditLogs || []).find((item) => {
    return item.organizationId === mapping.organizationId
      && item.enterpriseId === mapping.enterpriseId
      && item.result && item.result !== 'success'
      && String(item.action || '').includes(mapping.platform);
  });
  const requiredFields = ['platform', 'externalTenantId', 'channelId', 'organizationId', 'enterpriseId', 'sessionId', 'customerUserId'];
  const completedFields = requiredFields.filter((field) => Boolean(mapping[field])).length;
  return {
    id: mapping.id,
    platform: mapping.platform,
    externalTenantId: mapping.externalTenantId,
    channelId: mapping.channelId,
    organizationId: mapping.organizationId,
    enterpriseId: mapping.enterpriseId,
    sessionId: mapping.sessionId,
    customerUserId: mapping.customerUserId,
    status: mapping.status,
    note: mapping.note || '',
    createdAt: mapping.createdAt || null,
    createdBy: mapping.createdBy || '',
    updatedAt: mapping.updatedAt || null,
    updatedBy: mapping.updatedBy || '',
    connectionStatus: mapping.status === 'active' ? 'active' : 'disabled',
    lastSuccessfulCallbackAt: latestTask?.updatedAt || latestTask?.createdAt || null,
    lastError: failedAudit?.details?.errorCode || failedAudit?.action || '',
    mappingCompleteness: completedFields / requiredFields.length,
    attachmentStatus: pendingAttachments > 0
      ? 'pending_download'
      : attachments.length > 0
        ? 'archived'
        : 'none',
    pendingAttachmentCount: pendingAttachments
  };
}

function normalizeEntryPlatformAlias(value) {
  if (value === 'wechat_work') return 'wecom';
  return String(value || '');
}

function ratioBasisPoints(numerator, denominator) {
  return denominator > 0 ? Math.round((Math.max(0, numerator) / denominator) * 10000) : 0;
}

function assertSystemAdminOrganizationCanStayActive(store, organization, nextStatus) {
  if (nextStatus !== 'disabled') return;
  const hasSystemAdmin = (store.users || []).some((user) => {
    return (user.organizationId || user.tenantId) === organization.id
      && user.status !== 'disabled'
      && Array.isArray(user.roles)
      && user.roles.includes('system_admin');
  });
  if (hasSystemAdmin) throw codedError('PLATFORM_SYSTEM_ADMIN_TENANT_CANNOT_BE_DISABLED');
}

function findOrganizationName(store, organizationId) {
  return (store.organizations || []).find((item) => item.id === organizationId)?.name || '';
}

function findPlan(store, planId) {
  const id = String(planId || '').trim();
  const plan = (store.platformPlans || []).find((item) => item.id === id && item.status !== 'disabled');
  if (!plan) throw codedError('PLATFORM_PLAN_NOT_FOUND');
  return plan;
}

function activeOrganizations(store) {
  return (store.organizations || []).filter((organization) => !organization.deletedAt);
}

function tenantBinding(store, organizationId) {
  return (store.tenantPlanBindings || []).find((item) => {
    return item.organizationId === organizationId && item.status !== 'cancelled';
  });
}

function tenantPlan(store, organizationId) {
  const binding = tenantBinding(store, organizationId);
  return binding ? (store.platformPlans || []).find((plan) => plan.id === binding.planId) : null;
}

function normalizeAgentIds(values) {
  return normalizeStringArray(values).filter((agentId) => AGENT_IDS.has(agentId));
}

function normalizeStringArray(values) {
  if (!Array.isArray(values)) return [];
  return [...new Set(values.map((value) => String(value || '').trim()).filter(Boolean))].slice(0, 32);
}

function sameStringSet(left, right) {
  const a = [...left].sort();
  const b = [...right].sort();
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function normalizeNonNegativeInteger(value) {
  const number = Number(value || 0);
  if (!Number.isFinite(number) || number < 0) return 0;
  return Math.round(number);
}

function normalizeT81PositiveInteger(value, code) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1) throw codedError(code);
  return number;
}

function normalizeTenantStatus(value) {
  if (['active', 'disabled'].includes(value)) return value;
  throw codedError('PLATFORM_TENANT_STATUS_INVALID');
}

function normalizeInvoiceStatus(value) {
  if (['pending', 'paid', 'overdue', 'void', 'free'].includes(value)) return value;
  throw codedError('PLATFORM_BILLING_STATUS_INVALID');
}

function normalizeColor(value) {
  const color = String(value || '').trim();
  return /^#[0-9a-fA-F]{6}$/.test(color) ? color.toUpperCase() : '#2563EB';
}

function normalizeModel(value) {
  const model = String(value || '').trim();
  if (!/^[A-Za-z0-9._:-]{1,80}$/.test(model)) throw codedError('PLATFORM_AGENT_MODEL_INVALID');
  return model;
}

function maskableRef(value) {
  return safeText(value, 300);
}

function maskSecretLike(value) {
  const text = String(value || '');
  if (text.length <= 12) return text ? '[set]' : '';
  return `${text.slice(0, 6)}...${text.slice(-4)}`;
}

function safeText(value, max = 200) {
  return String(value || '')
    .replace(/("(?:password|token|apiKey|secret|cookie|authorization)"\s*:\s*)"[^"]*"/gi, '$1"[redacted]"')
    .replace(/\b(?:Bearer\s+)?[a-f0-9]{32,}\b/gi, '[redacted-token]')
    .slice(0, max);
}

function summarizeImportPayload(payload) {
  const source = payload && typeof payload === 'object' ? payload : {};
  return {
    customerCount: Array.isArray(source.customers) ? source.customers.length : Number(source.customerCount || 0),
    accountCount: Array.isArray(source.accounts) ? source.accounts.length : Number(source.accountCount || 0),
    voucherCount: Array.isArray(source.vouchers) ? source.vouchers.length : Number(source.voucherCount || 0),
    openingBalanceCount: Array.isArray(source.openingBalances) ? source.openingBalances.length : Number(source.openingBalanceCount || 0),
    containsRawFinancialData: Boolean(source.containsRawFinancialData)
  };
}

function auditPlatformRead(store, context, action, resourceType, resourceId = null) {
  appendPlatformAudit(store, context, action, resourceType, resourceId, 'success', {
    crossTenant: true,
    reason: 'platform_super_admin_read'
  });
}

function auditPlatformMutation(store, context, action, resourceType, resourceId = null, details = {}) {
  appendPlatformAudit(store, context, action, resourceType, resourceId, 'success', {
    crossTenant: true,
    ...details
  });
}

function appendPlatformAudit(store, context, action, resourceType, resourceId, result, details) {
  appendAuthorizationAudit(store, {
    context,
    action,
    resourceType,
    resourceId,
    result,
    details
  });
}

function codedError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}
