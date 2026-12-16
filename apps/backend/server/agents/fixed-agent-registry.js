import crypto from 'node:crypto';
import { readT80ServiceReadiness } from '../t80/standard-configuration.js';

export const CANONICAL_AGENT_TYPES = Object.freeze([
  'customer',
  'invoice',
  'bookkeeping',
  'tax',
  'risk',
  'finance_management',
  'customer_maintenance',
  'review_assistant'
]);

const LEGACY_AGENT_TYPE_MAP = Object.freeze({
  collection: 'finance_management',
  customer_success: 'customer_maintenance',
  supervisor: 'review_assistant'
});

export const BUSINESS_CAPABILITY_AVAILABILITY = Object.freeze([
  'manual_available',
  'restricted_trial',
  'safely_disabled',
  'not_open'
]);

const defineBusinessCapability = (definition) => Object.freeze({
  ...definition,
  responsibleRoles: Object.freeze([...definition.responsibleRoles]),
  allowedAiOutputs: Object.freeze([...definition.allowedAiOutputs]),
  allowedDataDomains: Object.freeze([...definition.allowedDataDomains]),
  linkedAgentIds: Object.freeze([...definition.linkedAgentIds]),
  responsibilityMode: 'human_accountable',
  aiCanBeResponsibleParty: false,
  formalActionRequiresHuman: true
});

export const BUSINESS_CAPABILITIES = Object.freeze([
  defineBusinessCapability({
    id: 'customer_service',
    name: '客户服务',
    description: '客户需求收集、进度查询、回复草稿和人工转接。',
    riskLevel: 'low',
    defaultAvailability: 'manual_available',
    responsibleRoles: ['client_service', 'finance_operator', 'organization_admin'],
    allowedAiOutputs: ['suggestion', 'draft', 'missing_information', 'manual_handoff'],
    allowedDataDomains: ['authorized_customer_profile', 'conversation', 'service_task'],
    linkedAgentIds: ['customer-agent']
  }),
  defineBusinessCapability({
    id: 'material_management',
    name: '资料管理',
    description: '客户交接、周期资料清单、缺失资料跟踪和归档准备。',
    riskLevel: 'medium',
    defaultAvailability: 'manual_available',
    responsibleRoles: ['client_service', 'accounting_operator', 'finance_operator', 'organization_admin'],
    allowedAiOutputs: ['suggestion', 'draft', 'missing_information', 'risk_notice'],
    allowedDataDomains: ['authorized_document_metadata', 'material_handover', 'service_task'],
    linkedAgentIds: []
  }),
  defineBusinessCapability({
    id: 'bookkeeping_preparation',
    name: '做账准备',
    description: '资料整理、凭证草稿、科目建议和账务风险提示。',
    riskLevel: 'high',
    defaultAvailability: 'restricted_trial',
    responsibleRoles: ['accounting_operator', 'finance_operator', 'reviewer', 'organization_admin'],
    allowedAiOutputs: ['suggestion', 'draft', 'missing_information', 'risk_notice', 'pending_review'],
    allowedDataDomains: ['authorized_source_document', 'accounting_draft', 'accounting_reference'],
    linkedAgentIds: ['bookkeeping-agent']
  }),
  defineBusinessCapability({
    id: 'invoice_processing',
    name: '开票办理',
    description: '开票申请核对、开票草稿、授权检查和人工办理衔接。',
    riskLevel: 'high',
    defaultAvailability: 'restricted_trial',
    responsibleRoles: ['invoice_operator', 'reviewer', 'organization_admin'],
    allowedAiOutputs: ['suggestion', 'draft', 'missing_information', 'risk_notice', 'pending_review'],
    allowedDataDomains: ['authorized_invoice_request', 'invoice_draft', 'invoice_evidence'],
    linkedAgentIds: ['invoice-agent']
  }),
  defineBusinessCapability({
    id: 'filing_preparation',
    name: '申报准备',
    description: '申报材料准备、申报草稿、差异说明和风险提示。',
    riskLevel: 'high',
    defaultAvailability: 'restricted_trial',
    responsibleRoles: ['accounting_operator', 'finance_operator', 'reviewer', 'organization_admin'],
    allowedAiOutputs: ['suggestion', 'draft', 'missing_information', 'risk_notice', 'pending_review'],
    allowedDataDomains: ['authorized_filing_source', 'filing_draft', 'filing_evidence'],
    linkedAgentIds: ['tax-filing-agent']
  }),
  defineBusinessCapability({
    id: 'review_center',
    name: '审核中心',
    description: '依据整理、差异检查、风险提示和人工审核工作区。',
    riskLevel: 'high',
    defaultAvailability: 'manual_available',
    responsibleRoles: ['reviewer', 'organization_admin'],
    allowedAiOutputs: ['suggestion', 'risk_notice', 'missing_information', 'pending_review'],
    allowedDataDomains: ['authorized_review_material', 'review_record', 'audit_reference'],
    linkedAgentIds: ['tax-supervisor-agent']
  }),
  defineBusinessCapability({
    id: 'risk_monitoring',
    name: '风险监控',
    description: '跨流程风险识别、证据汇总、升级建议和人工处置跟踪。',
    riskLevel: 'high',
    defaultAvailability: 'manual_available',
    responsibleRoles: ['finance_operator', 'reviewer', 'organization_admin'],
    allowedAiOutputs: ['suggestion', 'risk_notice', 'missing_information', 'manual_handoff'],
    allowedDataDomains: ['authorized_risk_signal', 'service_task', 'review_record'],
    linkedAgentIds: ['risk-agent']
  }),
  defineBusinessCapability({
    id: 'service_coordination',
    name: '服务协调',
    description: '跨岗位任务协调、客户沟通、服务升级和续费风险提醒。',
    riskLevel: 'medium',
    defaultAvailability: 'manual_available',
    responsibleRoles: ['client_service', 'finance_operator', 'organization_admin'],
    allowedAiOutputs: ['suggestion', 'draft', 'risk_notice', 'manual_handoff'],
    allowedDataDomains: ['authorized_customer_profile', 'service_task', 'service_contract_summary'],
    linkedAgentIds: ['customer-success-agent']
  }),
  defineBusinessCapability({
    id: 'fee_management',
    name: '收费管理',
    description: '代理记账机构服务合同、应收、收款核对和催款建议。',
    riskLevel: 'medium',
    defaultAvailability: 'manual_available',
    responsibleRoles: ['finance_operator', 'organization_admin'],
    allowedAiOutputs: ['suggestion', 'draft', 'missing_information', 'risk_notice'],
    allowedDataDomains: ['agency_service_contract', 'agency_receivable', 'agency_payment'],
    linkedAgentIds: ['collection-agent']
  })
]);

const BUSINESS_CAPABILITY_BY_ID = new Map(
  BUSINESS_CAPABILITIES.map((capability) => [capability.id, capability])
);

const AGENT_BUSINESS_CAPABILITY_MAP = new Map(
  BUSINESS_CAPABILITIES.flatMap((capability) => {
    return capability.linkedAgentIds.map((agentId) => [agentId, capability.id]);
  })
);

export const FIXED_AGENTS = Object.freeze([
  Object.freeze({
    id: 'customer-agent',
    name: '智能客服 Agent',
    type: 'customer',
    capabilities: ['意图识别', '财税咨询', '资料引导', '人工转接'],
    trigger: 'chat',
    outputType: 'message',
    permission: 'auto'
  }),
  Object.freeze({
    id: 'invoice-agent',
    name: '开票 Agent',
    type: 'invoice',
    capabilities: ['群触发', '税局预填', '截图确认', '企业授权', '提交税局'],
    trigger: 'chat',
    outputType: 'task',
    permission: 'manual_review'
  }),
  Object.freeze({
    id: 'bookkeeping-agent',
    name: '做账 Agent',
    type: 'bookkeeping',
    capabilities: ['OCR归集', '发票数据', '银行流水', '凭证草稿', '科目账', '财务报表'],
    trigger: 'chat_or_group',
    outputType: 'task',
    permission: 'manual_review'
  }),
  Object.freeze({
    id: 'tax-filing-agent',
    name: '申报 Agent',
    type: 'tax',
    capabilities: ['增值税申报', '附加税申报', '企业所得税申报', '个税预留', '社保公积金预留'],
    trigger: 'chat_or_group',
    outputType: 'task',
    permission: 'manual_review'
  }),
  Object.freeze({
    id: 'risk-agent',
    name: '风险 Agent',
    type: 'risk',
    capabilities: ['税负异常', '发票异常', '稽查风险', '复核任务生成'],
    trigger: 'chat_or_group',
    outputType: 'task',
    permission: 'manual_review'
  }),
  Object.freeze({
    id: 'collection-agent',
    name: '财务管理 Agent',
    type: 'finance_management',
    legacyTypes: ['collection'],
    capabilities: ['服务合同', '应收管理', '收款核对', '催款建议'],
    trigger: 'chat_or_group',
    outputType: 'task',
    permission: 'manual_review'
  }),
  Object.freeze({
    id: 'customer-success-agent',
    name: '客户维护 Agent',
    type: 'customer_maintenance',
    legacyTypes: ['customer_success'],
    capabilities: ['客户使用引导', '活跃提升', '留存管理', '流失风险提示'],
    trigger: 'chat_or_group',
    outputType: 'task',
    permission: 'manual_review'
  }),
  Object.freeze({
    id: 'tax-supervisor-agent',
    name: '审核辅助 Agent',
    type: 'review_assistant',
    legacyTypes: ['supervisor'],
    capabilities: ['审核依据整理', '冲突发现', '风险提示', '复核建议'],
    trigger: 'work_os',
    outputType: 'task',
    permission: 'manual_review'
  })
]);

export function listFixedAgents(store, context) {
  const runtime = tenantRuntimeMap(store, context?.organizationId);
  const allowedAgentIds = enabledAgentIdsForPlan(store, context?.organizationId);
  return FIXED_AGENTS.map((agent) => {
    const businessCapabilityId = AGENT_BUSINESS_CAPABILITY_MAP.get(agent.id);
    const businessCapability = BUSINESS_CAPABILITY_BY_ID.get(businessCapabilityId);
    return {
      ...agent,
      businessCapabilityId,
      businessCapabilityName: businessCapability?.name || '',
      responsibilityMode: 'human_accountable',
      aiCanBeResponsibleParty: false,
      allowedByPlan: !allowedAgentIds || allowedAgentIds.has(agent.id),
      enabled: (!allowedAgentIds || allowedAgentIds.has(agent.id)) && runtime[agent.id]?.enabled !== false,
      permission: runtime[agent.id]?.permission || agent.permission
    };
  });
}

export function listBusinessCapabilities(store, context) {
  const listedAgents = listFixedAgents(store, context);
  const readinessByCapability = readT80ServiceReadiness(store, context);
  const agentById = new Map(listedAgents.map((agent) => [agent.id, agent]));
  return BUSINESS_CAPABILITIES.map((capability) => {
    const linkedAgents = capability.linkedAgentIds
      .map((agentId) => agentById.get(agentId))
      .filter(Boolean);
    const allowedByPlan = linkedAgents.length === 0 || linkedAgents.some((agent) => agent.allowedByPlan);
    const aiEnabled = linkedAgents.some((agent) => agent.enabled);
    const hasResponsibleHuman = tenantHasResponsibleHuman(store, context, capability.responsibleRoles);
    const unavailableReasons = [];
    if (!allowedByPlan) unavailableReasons.push('plan_not_allowed');
    if (!hasResponsibleHuman) unavailableReasons.push('responsible_role_missing');
    if (linkedAgents.length > 0 && !aiEnabled && allowedByPlan) unavailableReasons.push('agent_disabled');
    let availability = capability.defaultAvailability;
    if (!allowedByPlan) availability = 'not_open';
    else if (!hasResponsibleHuman || (linkedAgents.length > 0 && !aiEnabled)) availability = 'safely_disabled';
    return {
      ...capability,
      allowedByPlan,
      aiEnabled,
      hasResponsibleHuman,
      aiReadiness: linkedAgents.length ? readinessByCapability[capability.id] || 'unknown' : 'manual_only',
      availability,
      unavailableReasons
    };
  });
}

function tenantHasResponsibleHuman(store, context, responsibleRoles) {
  if (!context?.organizationId) return true;
  return (store.users || []).some((user) => {
    if (user.organizationId !== context.organizationId || user.deletedAt || user.status === 'disabled') {
      return false;
    }
    const roles = Array.isArray(user.roles) ? user.roles : [user.role].filter(Boolean);
    return roles.some((role) => responsibleRoles.includes(role));
  });
}

export function getAgentForIntent(store, intent, context) {
  const type = normalizeAgentType(intent === 'consultation' ? 'customer' : intent);
  return listFixedAgents(store, context).find((agent) => agent.type === type) || null;
}

export function normalizeAgentType(value) {
  const type = String(value || '').trim();
  return LEGACY_AGENT_TYPE_MAP[type] || type;
}

export function updateFixedAgent(store, context, payload) {
  const definition = FIXED_AGENTS.find((agent) => agent.id === payload.agentId);
  if (!definition) throw codedError('AGENT_NOT_FOUND');
  const allowedAgentIds = enabledAgentIdsForPlan(store, context.organizationId);
  if (payload.enabled !== false && allowedAgentIds && !allowedAgentIds.has(definition.id)) {
    throw codedError('AGENT_PLAN_NOT_ALLOWED');
  }
  const permission = ['auto', 'manual_review'].includes(payload.permission)
    ? payload.permission
    : definition.permission;
  const runtime = tenantRuntimeMap(store, context.organizationId, { create: true });
  runtime[definition.id] = {
    enabled: payload.enabled !== false,
    permission,
    updatedAt: new Date().toISOString(),
    updatedBy: context.actorUserId
  };
  appendAgentAudit(store, context, definition, 'agent:configuration_updated', {
    enabled: payload.enabled !== false,
    permission
  });
  return { ok: true, agent: listFixedAgents(store, context).find((agent) => agent.id === definition.id) };
}

function enabledAgentIdsForPlan(store, organizationId) {
  if (!organizationId) return null;
  const binding = (store.tenantPlanBindings || []).find((item) => {
    return item.organizationId === organizationId;
  });
  if (!binding) return null;
  if (binding.status !== 'active') return new Set();
  const plan = (store.platformPlans || []).find((item) => item.id === binding.planId && item.status === 'active');
  if (!plan || !Array.isArray(plan.enabledAgentIds)) return new Set();
  return new Set(plan.enabledAgentIds);
}

// 按 organizationId(tenant)读取该租户的 agent runtime map。
// 配置按 tenant 隔离:store.settings.agentRuntime[organizationId][agentId]。
// 兼容旧版本平铺在 agentRuntime[agentId] 的扁平结构,首次访问时一次性搬迁。
function tenantRuntimeMap(store, organizationId, { create = false } = {}) {
  if (!organizationId) return {};
  store.settings = store.settings || {};
  const all = store.settings.agentRuntime || {};
  if (isLegacyFlatRuntime(all)) {
    const ownerId = legacyAgentConfigurationOwner(store);
    store.settings.agentRuntime = { [ownerId]: all };
  } else {
    store.settings.agentRuntime = all;
  }
  if (create && !store.settings.agentRuntime[organizationId]) {
    store.settings.agentRuntime[organizationId] = {};
  }
  return store.settings.agentRuntime[organizationId] || {};
}

function legacyAgentConfigurationOwner(store) {
  const configured = String(store.settings?.legacyAgentConfigurationOwnerId || '').trim();
  if (configured) return configured;
  const organizationIds = [...new Set((store.organizations || []).filter((item) => !item.deletedAt).map((item) => item.id))];
  if (organizationIds.length === 1) return organizationIds[0];
  throw codedError('AGENT_LEGACY_CONFIGURATION_OWNER_REQUIRED');
}

// 旧扁平结构的 value 是单个 runtime 配置(含 enabled/permission 字段);
// 新嵌套结构的 value 是 { [agentId]: 配置 } map(顶层无这些字段)。
function isLegacyFlatRuntime(map) {
  return Object.values(map || {}).some(
    (value) => value && typeof value === 'object' && ('enabled' in value || 'permission' in value)
  );
}

export function recordAgentInvocation(store, context, agent, details = {}) {
  if (!agent) return;
  appendAgentAudit(store, context, agent, 'agent:invoked', details);
}

export function listAgentInvocations(store, context, limit = 50) {
  return (store.auditLogs || [])
    .filter((item) => item.organizationId === context.organizationId && item.action === 'agent:invoked')
    .slice(0, Math.max(1, Math.min(100, Number(limit) || 50)))
    .map((item) => ({
      id: item.id,
      agentId: item.resourceId,
      enterpriseId: item.enterpriseId,
      sessionId: item.sessionId,
      details: item.details || {},
      createdAt: item.createdAt
    }));
}

function appendAgentAudit(store, context, agent, action, details) {
  store.auditLogs = Array.isArray(store.auditLogs) ? store.auditLogs : [];
  store.auditLogs.unshift({
    id: `audit_${crypto.randomUUID()}`,
    tenantId: context.organizationId,
    organizationId: context.organizationId,
    enterpriseId: context.enterpriseId || null,
    actorId: context.actorUserId,
    actorUserId: context.actorUserId,
    sessionId: context.sessionId || null,
    action,
    resourceType: 'agent',
    resourceId: agent.id,
    result: 'success',
    requestId: context.requestId || '',
    ipAddress: context.ipAddress || '',
    userAgent: context.userAgent || '',
    details: {
      agentType: agent.type,
      permission: agent.permission,
      ...details
    },
    createdAt: new Date().toISOString()
  });
}

function codedError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}
