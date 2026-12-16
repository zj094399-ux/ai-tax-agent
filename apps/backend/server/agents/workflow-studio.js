import crypto from 'node:crypto';
import { FIXED_AGENTS } from './fixed-agent-registry.js';

const defaultStatus = 'draft';

export function listAgentWorkflows(store, context) {
  const organizationId = context?.organizationId;
  const saved = tenantWorkflowMap(store, organizationId);
  return FIXED_AGENTS.map((agent) => normalizeWorkflow(agent, saved[agent.id]));
}

export function saveAgentWorkflowDraft(store, context, payload = {}) {
  const agent = requireAgent(payload.agentId);
  const organizationId = context.organizationId;
  const draft = normalizeWorkflow(agent, {
    ...getWorkflowRuntime(store, organizationId, agent.id),
    ...payload.workflow,
    agentId: agent.id,
    status: 'draft',
    draftVersion: Number(getWorkflowRuntime(store, organizationId, agent.id)?.draftVersion || 0) + 1,
    updatedAt: now(),
    updatedBy: context.actorUserId
  });
  writeWorkflow(store, organizationId, agent.id, draft);
  appendWorkflowAudit(store, context, agent, 'agent_workflow:draft_saved', {
    draftVersion: draft.draftVersion,
    status: draft.status
  });
  return { ok: true, workflow: draft };
}

export function validateAgentWorkflow(store, context, payload = {}) {
  const agent = requireAgent(payload.agentId);
  const workflow = normalizeWorkflow(agent, {
    ...getWorkflowRuntime(store, context.organizationId, agent.id),
    ...payload.workflow,
    agentId: agent.id
  });
  const issues = workflowValidationIssues(workflow);
  appendWorkflowAudit(store, context, agent, 'agent_workflow:validated', {
    ok: issues.length === 0,
    issueCount: issues.length
  });
  return { ok: issues.length === 0, workflow, issues };
}

export function testAgentWorkflow(store, context, payload = {}) {
  const agent = requireAgent(payload.agentId);
  const workflow = normalizeWorkflow(agent, {
    ...getWorkflowRuntime(store, context.organizationId, agent.id),
    ...payload.workflow,
    agentId: agent.id
  });
  const issues = workflowValidationIssues(workflow);
  if (issues.length) {
    appendWorkflowAudit(store, context, agent, 'agent_workflow:test_failed', {
      issueCount: issues.length,
      productionCall: false
    });
    return { ok: false, workflow, issues, productionCall: false };
  }
  const sampleInput = String(payload.sampleInput || '').trim() || sampleInputForAgent(agent);
  const result = {
    status: agent.permission === 'manual_review' ? '待人工审核' : '建议',
    taskTitle: `${agent.name}测试任务`,
    sampleInput,
    nextStep: '生成 Task OS 草稿，不调用生产税务、消息或模型接口。',
    productionCall: false
  };
  appendWorkflowAudit(store, context, agent, 'agent_workflow:test_run', {
    sampleInputLength: sampleInput.length,
    productionCall: false,
    status: result.status
  });
  return { ok: true, workflow, result, productionCall: false };
}

export function publishAgentWorkflow(store, context, payload = {}) {
  const agent = requireAgent(payload.agentId);
  const organizationId = context.organizationId;
  const workflow = normalizeWorkflow(agent, {
    ...getWorkflowRuntime(store, organizationId, agent.id),
    ...payload.workflow,
    agentId: agent.id
  });
  const issues = workflowValidationIssues(workflow);
  if (issues.length) return { ok: false, workflow, issues };
  const previous = getWorkflowRuntime(store, organizationId, agent.id);
  const published = normalizeWorkflow(agent, {
    ...workflow,
    status: 'published',
    publishedVersion: Number(previous?.publishedVersion || 0) + 1,
    publishedAt: now(),
    publishedBy: context.actorUserId,
    previousPublished: previous?.status === 'published' || previous?.publishedVersion
      ? compactPublishedWorkflow(previous)
      : previous?.previousPublished || null
  });
  writeWorkflow(store, organizationId, agent.id, published);
  appendWorkflowAudit(store, context, agent, 'agent_workflow:published', {
    publishedVersion: published.publishedVersion,
    requiresHumanReview: published.requiresHumanReview
  });
  return { ok: true, workflow: published };
}

export function rollbackAgentWorkflow(store, context, payload = {}) {
  const agent = requireAgent(payload.agentId);
  const organizationId = context.organizationId;
  const current = getWorkflowRuntime(store, organizationId, agent.id);
  const previous = current?.previousPublished;
  if (!previous) {
    return { ok: false, error: 'NO_PREVIOUS_VERSION', message: '暂无可回滚的已发布版本' };
  }
  const workflow = normalizeWorkflow(agent, {
    ...previous,
    status: 'published',
    rolledBackAt: now(),
    rolledBackBy: context.actorUserId,
    previousPublished: compactPublishedWorkflow(current)
  });
  writeWorkflow(store, organizationId, agent.id, workflow);
  appendWorkflowAudit(store, context, agent, 'agent_workflow:rolled_back', {
    publishedVersion: workflow.publishedVersion
  });
  return { ok: true, workflow };
}

function normalizeWorkflow(agent, workflow = {}) {
  const defaults = defaultWorkflow(agent);
  const steps = toLines(workflow.workflowSteps || workflow.steps || defaults.workflowSteps);
  const intents = toLines(workflow.triggerIntents || defaults.triggerIntents);
  const tools = toLines(workflow.toolPermissions || defaults.toolPermissions);
  const auditFields = toLines(workflow.auditFields || defaults.auditFields);
  return {
    ...defaults,
    ...workflow,
    agentId: agent.id,
    agentName: agent.name,
    agentType: agent.type,
    roleDefinition: String(workflow.roleDefinition || defaults.roleDefinition).trim(),
    triggerIntents: intents,
    inputFields: toLines(workflow.inputFields || defaults.inputFields),
    workflowSteps: steps,
    toolPermissions: tools,
    reviewRules: toLines(workflow.reviewRules || defaults.reviewRules),
    outputTemplate: String(workflow.outputTemplate || defaults.outputTemplate).trim(),
    auditFields,
    fallbackPolicy: String(workflow.fallbackPolicy || defaults.fallbackPolicy).trim(),
    modelPipeline: String(workflow.modelPipeline || defaults.modelPipeline).trim(),
    requiresHumanReview: workflow.requiresHumanReview !== false && agent.permission === 'manual_review',
    status: workflow.status || defaultStatus
  };
}

function defaultWorkflow(agent) {
  return {
    agentId: agent.id,
    agentName: agent.name,
    agentType: agent.type,
    status: 'draft',
    roleDefinition: `${agent.name}只生成建议、草稿、风险提示、资料清单或 Task OS 任务依据。`,
    triggerIntents: [agent.type, agent.trigger],
    inputFields: ['tenantId', 'enterpriseId', 'sessionId', 'message', 'attachments'],
    workflowSteps: defaultSteps(agent),
    toolPermissions: defaultTools(agent),
    reviewRules: [
      '正式开票、入账、申报、外部提交必须人工审核和授权。',
      '高风险、资料缺失、模型不确定时进入人工接管。'
    ],
    outputTemplate: '输出状态、任务摘要、所需资料、风险提示、下一步动作。',
    auditFields: ['agentId', 'tenantId', 'enterpriseId', 'taskId', 'model', 'pipeline', 'latencyMs', 'result'],
    fallbackPolicy: '模型、工具或外部接口不可用时创建人工协助任务，不伪装成功。',
    modelPipeline: defaultModelPipeline(agent),
    requiresHumanReview: agent.permission === 'manual_review'
  };
}

function defaultSteps(agent) {
  if (agent.type === 'customer') return ['识别意图', '补齐资料', '生成 Task OS 草稿', '回写客户进度'];
  if (agent.type === 'invoice') return ['解析开票需求', '校验抬头税号金额', '生成开票草稿', '人工审核', '授权执行'];
  if (agent.type === 'bookkeeping') return ['OCR 归集', '流水/票据匹配', '生成凭证草稿', '人工复核', '归档'];
  if (agent.type === 'tax') return ['读取申报资料', '计算申报草稿', '风险核查', '人工审核', '授权提交'];
  return ['识别任务', '生成建议', '风险判断', '人工复核', '结果回写'];
}

function defaultTools(agent) {
  const common = ['Task OS', 'Audit Log', 'Model Gateway'];
  if (agent.type === 'invoice') return [...common, 'Invoice Sandbox'];
  if (agent.type === 'bookkeeping') return [...common, 'OCR', 'Voucher Draft'];
  if (agent.type === 'tax') return [...common, 'Tax Sandbox'];
  if (agent.type === 'customer') return [...common, 'Knowledge Search'];
  return common;
}

function defaultModelPipeline(agent) {
  if (['tax', 'bookkeeping', 'risk'].includes(agent.type)) return 'r1';
  if (agent.type === 'invoice') return 'r1_then_v3';
  return 'v3';
}

function workflowValidationIssues(workflow) {
  const issues = [];
  if (!workflow.roleDefinition) issues.push('缺少 Agent 职责定义');
  if (!workflow.triggerIntents.length) issues.push('至少配置一个触发意图');
  if (workflow.workflowSteps.length < 3) issues.push('工作流步骤至少 3 步');
  if (!workflow.reviewRules.length) issues.push('必须配置人工审核规则');
  if (!workflow.outputTemplate) issues.push('缺少输出模板');
  if (!workflow.auditFields.includes('tenantId') || !workflow.auditFields.includes('agentId')) {
    issues.push('审计字段必须包含 tenantId 和 agentId');
  }
  return issues;
}

function getWorkflowRuntime(store, organizationId, agentId) {
  return tenantWorkflowMap(store, organizationId)[agentId] || null;
}

function writeWorkflow(store, organizationId, agentId, workflow) {
  const map = tenantWorkflowMap(store, organizationId, { create: true });
  map[agentId] = workflow;
}

// 按 organizationId(tenant)读取该租户的 agent workflow map。
// 配置按 tenant 隔离:store.settings.agentWorkflows[organizationId][agentId]。
// 兼容旧版本把 workflow 直接平铺在 agentWorkflows[agentId] 的扁平结构,
// 首次访问时一次性搬迁到当前租户名下(MVP 单租户场景下安全)。
function tenantWorkflowMap(store, organizationId, { create = false } = {}) {
  if (!organizationId) return {};
  store.settings = store.settings || {};
  const all = store.settings.agentWorkflows || {};
  if (isLegacyFlatWorkflows(all)) {
    const ownerId = legacyAgentConfigurationOwner(store);
    store.settings.agentWorkflows = { [ownerId]: all };
  } else {
    store.settings.agentWorkflows = all;
  }
  if (create && !store.settings.agentWorkflows[organizationId]) {
    store.settings.agentWorkflows[organizationId] = {};
  }
  return store.settings.agentWorkflows[organizationId] || {};
}

function legacyAgentConfigurationOwner(store) {
  const configured = String(store.settings?.legacyAgentConfigurationOwnerId || '').trim();
  if (configured) return configured;
  const organizationIds = [...new Set((store.organizations || []).filter((item) => !item.deletedAt).map((item) => item.id))];
  if (organizationIds.length === 1) return organizationIds[0];
  throw codedError('AGENT_LEGACY_CONFIGURATION_OWNER_REQUIRED');
}

// 旧扁平结构的 value 是单个 workflow(含 agentId 字段);
// 新嵌套结构的 value 是 { [agentId]: workflow } map(顶层无 agentId 字段)。
function isLegacyFlatWorkflows(map) {
  return Object.values(map || {}).some(
    (value) => value && typeof value === 'object' && 'agentId' in value
  );
}

function compactPublishedWorkflow(workflow = {}) {
  return {
    ...workflow,
    previousPublished: null
  };
}

function requireAgent(agentId) {
  const agent = FIXED_AGENTS.find((item) => item.id === agentId);
  if (!agent) throw codedError('AGENT_NOT_FOUND');
  return agent;
}

function sampleInputForAgent(agent) {
  if (agent.type === 'invoice') return '客户在群内 @机器人：请给 A 公司开具 12000 元服务费发票。';
  if (agent.type === 'bookkeeping') return '客户上传本月银行流水和费用票据，需要生成凭证草稿。';
  if (agent.type === 'tax') return '客户询问本季度增值税申报资料是否齐全。';
  return '客户在服务群中询问当前任务进度并需要补充资料清单。';
}

function toLines(value) {
  if (Array.isArray(value)) return value.map((item) => String(item).trim()).filter(Boolean);
  return String(value || '')
    .split(/\r?\n|,/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function appendWorkflowAudit(store, context, agent, action, details = {}) {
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
    resourceType: 'agent_workflow',
    resourceId: agent.id,
    result: details.ok === false ? 'failed' : 'success',
    requestId: context.requestId || '',
    ipAddress: context.ipAddress || '',
    userAgent: context.userAgent || '',
    details: {
      agentType: agent.type,
      productionCall: false,
      ...details
    },
    createdAt: now()
  });
}

function now() {
  return new Date().toISOString();
}

function codedError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}
