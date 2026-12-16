import test from 'node:test';
import assert from 'node:assert/strict';
import { createInitialStore, getActor } from './logic.js';
import { buildTrustedAccessContext } from './security/access-context.js';
import {
  listAgentWorkflows,
  publishAgentWorkflow,
  rollbackAgentWorkflow,
  saveAgentWorkflowDraft,
  testAgentWorkflow,
  validateAgentWorkflow
} from './agents/workflow-studio.js';
import {
  listFixedAgents,
  updateFixedAgent
} from './agents/fixed-agent-registry.js';
import { matchIntentFromPublishedWorkflows } from './ai/tax-ai-orchestrator.js';

test('Agent Workflow Studio covers all eight agents and persists draft settings', () => {
  const store = createInitialStore();
  const context = buildTrustedAccessContext(store, getActor(store, 'user_admin'));
  const workflows = listAgentWorkflows(store, context);

  assert.equal(workflows.length, 8);
  assert.equal(workflows.every((workflow) => workflow.auditFields.includes('tenantId')), true);

  const saved = saveAgentWorkflowDraft(store, context, {
    agentId: 'invoice-agent',
    workflow: {
      roleDefinition: '开票 Agent 只生成开票草稿和审核建议。',
      triggerIntents: ['invoice', 'group_invoice'],
      inputFields: ['tenantId', 'enterpriseId', 'message'],
      workflowSteps: ['识别开票需求', '校验资料', '生成草稿', '人工审核'],
      toolPermissions: ['Task OS', 'Invoice Sandbox', 'Audit Log'],
      reviewRules: ['正式开票必须人工审核'],
      outputTemplate: '输出草稿、风险和下一步',
      auditFields: ['agentId', 'tenantId', 'enterpriseId', 'taskId'],
      fallbackPolicy: '异常转人工',
      modelPipeline: 'r1_then_v3',
      requiresHumanReview: true
    }
  });

  assert.equal(saved.ok, true);
  assert.equal(store.settings.agentWorkflows[context.organizationId]['invoice-agent'].status, 'draft');
  assert.equal(store.auditLogs[0].action, 'agent_workflow:draft_saved');
});

test('Agent Workflow Studio validates, test-runs, publishes, and rolls back without production calls', () => {
  const store = createInitialStore();
  const context = buildTrustedAccessContext(store, getActor(store, 'user_admin'));
  const workflow = {
    roleDefinition: '申报 Agent 只生成申报草稿和风险提示。',
    triggerIntents: ['tax', 'tax_filing'],
    inputFields: ['tenantId', 'enterpriseId', 'period', 'attachments'],
    workflowSteps: ['读取资料', '生成申报草稿', '风险核查', '人工审核'],
    toolPermissions: ['Task OS', 'Tax Sandbox', 'Audit Log'],
    reviewRules: ['正式申报必须人工审核和授权'],
    outputTemplate: '输出状态、资料清单、风险、下一步',
    auditFields: ['agentId', 'tenantId', 'enterpriseId', 'taskId', 'model'],
    fallbackPolicy: '缺少资料或接口异常时人工接管',
    modelPipeline: 'r1',
    requiresHumanReview: true
  };

  assert.equal(validateAgentWorkflow(store, context, { agentId: 'tax-filing-agent', workflow }).ok, true);
  const testRun = testAgentWorkflow(store, context, {
    agentId: 'tax-filing-agent',
    workflow,
    sampleInput: '客户询问本季度增值税申报资料是否齐全'
  });
  assert.equal(testRun.ok, true);
  assert.equal(testRun.productionCall, false);
  assert.equal(testRun.result.productionCall, false);

  const firstPublish = publishAgentWorkflow(store, context, { agentId: 'tax-filing-agent', workflow });
  assert.equal(firstPublish.ok, true);
  assert.equal(firstPublish.workflow.status, 'published');

  const secondPublish = publishAgentWorkflow(store, context, {
    agentId: 'tax-filing-agent',
    workflow: { ...workflow, outputTemplate: '更新后的输出模板' }
  });
  assert.equal(secondPublish.workflow.publishedVersion, 2);
  assert.equal(Boolean(secondPublish.workflow.previousPublished), true);

  const rollback = rollbackAgentWorkflow(store, context, { agentId: 'tax-filing-agent' });
  assert.equal(rollback.ok, true);
  assert.equal(rollback.workflow.outputTemplate, '输出状态、资料清单、风险、下一步');
  assert.equal(store.auditLogs.some((log) => log.action === 'agent_workflow:rolled_back'), true);
});

test('agent workflow 配置按 tenant 隔离,A 租户发布不污染 B 租户', () => {
  const store = createInitialStore();
  const ctxA = { organizationId: 'org_a', actorUserId: 'user_a' };
  const ctxB = { organizationId: 'org_b', actorUserId: 'user_b' };

  const published = publishAgentWorkflow(store, ctxA, {
    agentId: 'invoice-agent',
    workflow: { roleDefinition: 'A 租户专属开票口径' }
  });
  assert.equal(published.ok, true);

  // A 租户能看到自己已发布的配置
  const aInvoice = listAgentWorkflows(store, ctxA).find((item) => item.agentId === 'invoice-agent');
  assert.equal(aInvoice.status, 'published');
  assert.equal(aInvoice.roleDefinition, 'A 租户专属开票口径');

  // B 租户看不到 A 的配置,回退默认草稿
  const bInvoice = listAgentWorkflows(store, ctxB).find((item) => item.agentId === 'invoice-agent');
  assert.equal(bInvoice.status, 'draft');
  assert.notEqual(bInvoice.roleDefinition, 'A 租户专属开票口径');

  // 存储结构按 organizationId 分键,B 租户无独立条目
  assert.ok(store.settings.agentWorkflows.org_a['invoice-agent']);
  assert.equal(store.settings.agentWorkflows.org_b, undefined);
});

test('agent runtime 启停配置按 tenant 隔离', () => {
  const store = createInitialStore();
  const ctxA = { organizationId: 'org_a', actorUserId: 'user_a' };
  const ctxB = { organizationId: 'org_b', actorUserId: 'user_b' };

  updateFixedAgent(store, ctxA, { agentId: 'collection-agent', enabled: false });

  const aAgent = listFixedAgents(store, ctxA).find((agent) => agent.id === 'collection-agent');
  const bAgent = listFixedAgents(store, ctxB).find((agent) => agent.id === 'collection-agent');
  assert.equal(aAgent.enabled, false);
  assert.equal(bAgent.enabled, true);
});

test('legacy Agent configuration migrates to the declared owner instead of the first visiting tenant', () => {
  const store = createInitialStore();
  const ownerId = store.organizations[0].id;
  store.organizations.push({ id: 'org_b', name: 'B机构', status: 'active' });
  store.settings.legacyAgentConfigurationOwnerId = ownerId;
  store.settings.agentWorkflows = {
    'invoice-agent': {
      agentId: 'invoice-agent',
      status: 'published',
      roleDefinition: '历史开票配置'
    }
  };
  store.settings.agentRuntime = {
    'invoice-agent': {
      enabled: false,
      permission: 'manual_review'
    }
  };

  const visitor = { organizationId: 'org_b', actorUserId: 'user_b' };
  const owner = { organizationId: ownerId, actorUserId: 'user_owner' };
  const visitorWorkflow = listAgentWorkflows(store, visitor).find((item) => item.agentId === 'invoice-agent');
  const visitorAgent = listFixedAgents(store, visitor).find((item) => item.id === 'invoice-agent');
  const ownerWorkflow = listAgentWorkflows(store, owner).find((item) => item.agentId === 'invoice-agent');
  const ownerAgent = listFixedAgents(store, owner).find((item) => item.id === 'invoice-agent');

  assert.notEqual(visitorWorkflow.roleDefinition, '历史开票配置');
  assert.equal(visitorAgent.enabled, true);
  assert.equal(ownerWorkflow.roleDefinition, '历史开票配置');
  assert.equal(ownerAgent.enabled, false);
  assert.ok(store.settings.agentWorkflows[ownerId]['invoice-agent']);
  assert.ok(store.settings.agentRuntime[ownerId]['invoice-agent']);
});

test('已发布 workflow 的自定义触发词驱动意图路由,且按 tenant 隔离', () => {
  const store = createInitialStore();
  const ctxA = { organizationId: 'org_a', actorUserId: 'user_a' };

  // 配置前:该词不会被内置识别为 invoice 意图
  assert.equal(matchIntentFromPublishedWorkflows(store, ctxA, '帮我处理采购入库单'), null);

  publishAgentWorkflow(store, ctxA, {
    agentId: 'invoice-agent',
    workflow: { triggerIntents: ['采购入库', 'invoice'] }
  });

  // 配置后:命中自定义触发词,路由到 invoice
  assert.equal(matchIntentFromPublishedWorkflows(store, ctxA, '帮我处理采购入库单'), 'invoice');
  // 其它租户不受影响
  assert.equal(matchIntentFromPublishedWorkflows(store, { organizationId: 'org_b' }, '帮我处理采购入库单'), null);
});
