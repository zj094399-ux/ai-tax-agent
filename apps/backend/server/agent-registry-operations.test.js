import test from 'node:test';
import assert from 'node:assert/strict';
import { createInitialStore } from './logic.js';
import { buildTrustedAccessContext } from './security/access-context.js';
import {
  BUSINESS_CAPABILITIES,
  CANONICAL_AGENT_TYPES,
  FIXED_AGENTS,
  listBusinessCapabilities,
  listFixedAgents,
  normalizeAgentType
} from './agents/fixed-agent-registry.js';
import { getPlatformAgentQuality, listEntryMappings } from './platform/admin.js';
import { normalizeEntryProtocol } from './entry-gateway/index.js';

test('fixed registry exposes exactly eight canonical finance agents', () => {
  assert.equal(FIXED_AGENTS.length, 8);
  assert.deepEqual(FIXED_AGENTS.map((agent) => agent.name), [
    '智能客服 Agent',
    '开票 Agent',
    '做账 Agent',
    '申报 Agent',
    '风险 Agent',
    '财务管理 Agent',
    '客户维护 Agent',
    '审核辅助 Agent'
  ]);
  assert.deepEqual(FIXED_AGENTS.map((agent) => agent.type), [...CANONICAL_AGENT_TYPES]);
  assert.equal(new Set(FIXED_AGENTS.map((agent) => agent.type)).size, 8);
});

test('legacy agent types resolve to canonical registry entries without creating duplicates', () => {
  assert.equal(normalizeAgentType('collection'), 'finance_management');
  assert.equal(normalizeAgentType('customer_success'), 'customer_maintenance');
  assert.equal(normalizeAgentType('supervisor'), 'review_assistant');
  assert.equal(normalizeAgentType('customer'), 'customer');
  const store = createInitialStore();
  const admin = store.users.find((user) => user.roles?.includes('organization_admin'));
  const listed = listFixedAgents(store, buildTrustedAccessContext(store, admin));
  assert.equal(listed.length, 8);
  assert.equal(listed.find((agent) => agent.type === 'finance_management').name, '财务管理 Agent');
});

test('an existing inactive or invalid plan binding fails closed for every fixed agent', () => {
  const store = createInitialStore();
  const admin = store.users.find((user) => user.roles?.includes('organization_admin'));
  const context = buildTrustedAccessContext(store, admin);
  store.platformPlans = [{ id: 'plan_disabled', status: 'disabled', enabledAgentIds: FIXED_AGENTS.map((item) => item.id) }];
  store.tenantPlanBindings = [{
    id: 'binding_inactive',
    organizationId: context.organizationId,
    planId: 'plan_disabled',
    status: 'paused'
  }];

  const listed = listFixedAgents(store, context);
  assert.equal(listed.every((agent) => agent.allowedByPlan === false), true);
  assert.equal(listed.every((agent) => agent.enabled === false), true);
});

test('V2 business catalog exposes nine human-accountable capabilities without changing fixed agent ids', () => {
  assert.deepEqual(BUSINESS_CAPABILITIES.map((capability) => capability.id), [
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
  assert.deepEqual(BUSINESS_CAPABILITIES.map((capability) => capability.name), [
    '客户服务',
    '资料管理',
    '做账准备',
    '开票办理',
    '申报准备',
    '审核中心',
    '风险监控',
    '服务协调',
    '收费管理'
  ]);
  assert.equal(BUSINESS_CAPABILITIES.every((capability) => capability.responsibilityMode === 'human_accountable'), true);
  assert.equal(BUSINESS_CAPABILITIES.every((capability) => capability.aiCanBeResponsibleParty === false), true);
  assert.deepEqual(FIXED_AGENTS.map((agent) => agent.id), [
    'customer-agent',
    'invoice-agent',
    'bookkeeping-agent',
    'tax-filing-agent',
    'risk-agent',
    'collection-agent',
    'customer-success-agent',
    'tax-supervisor-agent'
  ]);
});

test('V2 catalog keeps material management separate from fee management and exposes safe availability', () => {
  const store = createInitialStore();
  const admin = store.users.find((user) => user.roles?.includes('organization_admin'));
  const context = buildTrustedAccessContext(store, admin);
  const capabilities = listBusinessCapabilities(store, context);
  const materials = capabilities.find((capability) => capability.id === 'material_management');
  const fees = capabilities.find((capability) => capability.id === 'fee_management');
  assert.deepEqual(materials.linkedAgentIds, []);
  assert.deepEqual(fees.linkedAgentIds, ['collection-agent']);
  assert.equal(materials.availability, 'manual_available');
  assert.equal(materials.aiEnabled, false);
  assert.equal(fees.availability, 'manual_available');
  assert.equal(fees.responsibleRoles.includes('finance_operator'), true);
  assert.equal(fees.allowedDataDomains.includes('customer_official_accounting'), false);
});

test('fixed agents expose their V2 business capability without taking human responsibility', () => {
  const store = createInitialStore();
  const listed = listFixedAgents(store);
  const collection = listed.find((agent) => agent.id === 'collection-agent');
  const supervisor = listed.find((agent) => agent.id === 'tax-supervisor-agent');
  assert.equal(collection.businessCapabilityId, 'fee_management');
  assert.equal(collection.businessCapabilityName, '收费管理');
  assert.equal(supervisor.businessCapabilityId, 'review_center');
  assert.equal(supervisor.businessCapabilityName, '审核中心');
  assert.equal(listed.every((agent) => agent.aiCanBeResponsibleParty === false), true);
});

test('a capability is safely disabled when the tenant has no eligible human role', () => {
  const store = createInitialStore();
  const admin = store.users.find((user) => user.roles?.includes('organization_admin'));
  const context = buildTrustedAccessContext(store, admin);
  store.users = store.users.map((user) => {
    if (user.organizationId !== context.organizationId) return user;
    return { ...user, roles: ['enterprise_user'] };
  });
  const capabilities = listBusinessCapabilities(store, context);
  const review = capabilities.find((capability) => capability.id === 'review_center');
  assert.equal(review.hasResponsibleHuman, false);
  assert.equal(review.availability, 'safely_disabled');
  assert.deepEqual(review.unavailableReasons, ['responsible_role_missing']);
});

test('platform agent quality aggregates evaluation facts without customer details', () => {
  const store = createInitialStore();
  store.agentRunEvaluations = [
    evaluation('run_1', 'collection', 'adopted', 1200),
    evaluation('run_2', 'finance_management', 'failed', 2800),
    evaluation('run_3', 'bookkeeping', 'modified', 2000)
  ];
  const result = getPlatformAgentQuality(store, {
    organizationId: 'tenant_demo',
    actorUserId: 'user_platform_admin',
    roles: ['system_admin']
  });
  const finance = result.agents.find((agent) => agent.agentType === 'finance_management');
  assert.equal(finance.totalRuns, 2);
  assert.equal(finance.adopted, 1);
  assert.equal(finance.failed, 1);
  assert.equal(finance.successRateBasisPoints, 5000);
  assert.equal(finance.averageDurationMs, 2000);
  assert.equal(finance.p95DurationMs, 2800);
  assert.equal(JSON.stringify(result).includes('enterprise_demo'), false);
});

test('IM attachments stay pending download until archived and channel status exposes that fact', () => {
  const store = createInitialStore();
  const protocol = normalizeEntryProtocol({
    source: 'feishu',
    organizationId: 'tenant_demo',
    enterpriseId: 'enterprise_demo',
    actorUserId: 'user_customer_yunfan',
    messageType: 'file',
    attachments: [{ id: 'file_key_001', name: '7月发票.pdf', mimeType: 'file' }]
  }, {
    organizationId: 'tenant_demo',
    enterpriseId: 'enterprise_demo',
    actorUserId: 'user_customer_yunfan'
  });
  assert.equal(protocol.attachments[0].status, 'pending_download');
  store.settings.platformOps.entryMappings = [{
    id: 'mapping_feishu_001',
    platform: 'feishu',
    externalTenantId: 'app_001',
    channelId: 'chat_001',
    organizationId: 'tenant_demo',
    enterpriseId: 'enterprise_demo',
    sessionId: store.sessions[0].id,
    customerUserId: 'user_customer_yunfan',
    status: 'active',
    createdAt: '2026-07-11T08:00:00.000Z',
    updatedAt: '2026-07-11T08:00:00.000Z'
  }];
  store.taxTasks.unshift({
    id: 'tax_task_feishu_file',
    organizationId: 'tenant_demo',
    enterpriseId: 'enterprise_demo',
    source: 'feishu',
    payload: { attachments: protocol.attachments },
    createdAt: '2026-07-11T08:30:00.000Z',
    updatedAt: '2026-07-11T08:30:00.000Z'
  });
  const listed = listEntryMappings(store, {
    organizationId: 'tenant_demo',
    actorUserId: 'user_platform_admin',
    roles: ['system_admin']
  }, { platform: 'feishu' });
  assert.equal(listed.mappings[0].connectionStatus, 'active');
  assert.equal(listed.mappings[0].lastSuccessfulCallbackAt, '2026-07-11T08:30:00.000Z');
  assert.equal(listed.mappings[0].attachmentStatus, 'pending_download');
  assert.equal(listed.mappings[0].mappingCompleteness, 1);
});

function evaluation(id, agentType, outcome, durationMs) {
  return {
    agentRunId: id,
    organizationId: 'tenant_demo',
    enterpriseId: 'enterprise_demo',
    agentType,
    outcome,
    metrics: { durationMs },
    createdAt: '2026-07-11T08:00:00.000Z'
  };
}
