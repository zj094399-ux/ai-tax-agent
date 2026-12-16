import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  attachT80TaskConfigurationSnapshot,
  initializeT80TenantConfiguration,
  listT80TenantConfiguration,
  publishT80TenantConfiguration,
  saveT80TenantConfigurationDraft
} from './t80/standard-configuration.js';
import {
  bindTrustedPlatformGlobalKnowledge,
  resolveTrustedKnowledgeVersionsForContext
} from './knowledge/workflow.js';
import {
  createKnowledgeSource,
  publishKnowledgeSourceVersion
} from './knowledge-os/service.js';
import { PostgresAgentOrchestrationService } from './agent-orchestration/postgres-service.js';
import { orchestrateTaxAIMessage } from './ai/tax-ai-orchestrator.js';
import { PostgresConsultationService } from './consultation/postgres-service.js';
import { PostgresConfigurationService } from './configuration/postgres-service.js';
import { PostgresTaskOsRepository } from './repositories/postgres-task-os-repository.js';
import { buildTrustedAccessContext } from './security/access-context.js';

function freezeKnowledgeClock(t) {
  t.mock.timers.enable({
    apis: ['Date'],
    now: Date.parse('2026-07-30T12:00:00.000Z')
  });
}

test('T80 snapshots consume bound T79 global knowledge and reject serialized global forgery', (t) => {
  freezeKnowledgeClock(t);
  const store = t80Store();
  const context = tenantContext();
  const trusted = t79GlobalProjection('trusted_t79_global');
  const forged = {
    ...t79GlobalProjection('forged_serialized_global'),
    trustedPlatformProjection: true
  };
  store.knowledgeBase = [forged];
  bindTrustedPlatformGlobalKnowledge(store, [trusted]);

  initializeT80TenantConfiguration(
    store,
    context.organizationId,
    context.actorUserId,
    { now: '2026-07-30T00:00:00.000Z' }
  );
  const task = t80Task('task_trusted_t79');
  attachT80TaskConfigurationSnapshot(store, context, task, {
    workflowId: 'customer_acceptance_handover',
    agentId: 'customer-agent',
    now: task.createdAt
  });

  assert.deepEqual(task.configurationSnapshot.knowledgeVersionIds, [
    trusted.knowledgeVersionId
  ]);
  assert.equal(
    task.configurationSnapshot.knowledgeVersionIds.includes(
      forged.knowledgeVersionId
    ),
    false
  );
  assert.equal(JSON.stringify(store).includes(trusted.id), false);
});

test('T80 resolves published Knowledge OS source/version selections and isolates tenant and enterprise', (t) => {
  freezeKnowledgeClock(t);
  const store = t80Store();
  const context = tenantContext({
    allowedEnterpriseIds: ['enterprise_a', 'enterprise_b']
  });
  const editor = {
    ...context,
    actorUserId: 'knowledge_editor',
    permissions: ['knowledge.edit']
  };
  const publisher = {
    ...context,
    actorUserId: 'knowledge_publisher',
    permissions: ['knowledge.publish']
  };
  const valid = publishKnowledgeOs(store, editor, publisher, {
    enterpriseId: 'enterprise_a',
    title: '甲企业客户接入 SOP'
  });
  const otherEnterprise = publishKnowledgeOs(store, editor, publisher, {
    enterpriseId: 'enterprise_b',
    title: '乙企业客户接入 SOP'
  });
  const otherTenant = manuallyPublishedKnowledgeOs({
    organizationId: 'org_t80_b',
    enterpriseId: 'enterprise_other',
    suffix: 'other_tenant'
  });
  store.knowledgeSources.push(otherTenant.source);
  store.knowledgeSourceVersions.push(otherTenant.version);

  const inherited = initializeT80TenantConfiguration(
    store,
    context.organizationId,
    context.actorUserId,
    { now: '2026-07-30T00:00:00.000Z' }
  );
  const draft = saveT80TenantConfigurationDraft(store, context, {
    expectedVersion: inherited.version,
    agentOverrides: {
      'customer-agent': {
        organizationKnowledgeIds: [
          valid.source.knowledgeSourceId,
          valid.version.knowledgeVersionId,
          otherEnterprise.source.knowledgeSourceId
        ],
        callQuota: 10
      }
    }
  });
  publishT80TenantConfiguration(store, context, {
    expectedVersion: draft.configuration.version,
    reason: '发布真实 Knowledge OS 绑定'
  });

  const task = t80Task('task_knowledge_os');
  attachT80TaskConfigurationSnapshot(store, context, task, {
    workflowId: 'customer_acceptance_handover',
    agentId: 'customer-agent',
    now: task.createdAt
  });
  assert.deepEqual(task.configurationSnapshot.knowledgeVersionIds, [
    valid.version.knowledgeVersionId
  ]);
  assert.equal(
    task.configurationSnapshot.knowledgeVersionIds.includes(
      valid.source.knowledgeSourceId
    ),
    false,
    'only immutable version ids may enter the task snapshot'
  );
  assert.equal(
    task.configurationSnapshot.knowledgeVersionIds.includes(
      otherEnterprise.version.knowledgeVersionId
    ),
    false
  );

  const current = listT80TenantConfiguration(store, context);
  assert.throws(() => saveT80TenantConfigurationDraft(store, context, {
    expectedVersion: current.version,
    agentOverrides: {
      'customer-agent': {
        organizationKnowledgeIds: [otherTenant.source.knowledgeSourceId]
      }
    }
  }), /T80_AGENT_KNOWLEDGE_NOT_AVAILABLE/);
});

test('Knowledge OS resolver rejects inactive, mismatched, stale and non-separated published versions', () => {
  const base = manuallyPublishedKnowledgeOs({
    organizationId: 'org_t80_a',
    enterpriseId: 'enterprise_a',
    suffix: 'governance_filters'
  });
  const cases = [
    {
      name: 'cross tenant',
      source: { organizationId: 'org_t80_b', tenantId: 'org_t80_b' },
      version: { organizationId: 'org_t80_b', tenantId: 'org_t80_b' }
    },
    {
      name: 'cross enterprise',
      source: { enterpriseId: 'enterprise_b' },
      version: { enterpriseId: 'enterprise_b' }
    },
    {
      name: 'capability mismatch',
      version: { allowedCapabilityIds: ['invoice_processing'] }
    },
    {
      name: 'source identity mismatch',
      version: { knowledgeSourceId: 'knowledge_source_forged_binding' }
    },
    {
      name: 'scope mismatch',
      version: { scope: 'tenant' }
    },
    {
      name: 'future effective date',
      version: { effectiveFrom: '2027-01-01T00:00:00.000Z' }
    },
    {
      name: 'invalid effective date',
      version: { effectiveFrom: 'not-a-date' }
    },
    {
      name: 'expired version',
      version: { expiresAt: '2026-01-01T00:00:00.000Z' }
    },
    {
      name: 'invalid expiry date',
      version: { expiresAt: 'not-a-date' }
    },
    {
      name: 'self publication',
      version: { publishedBy: base.version.createdBy }
    },
    {
      name: 'missing human confirmation',
      version: { humanConfirmationRequired: [] }
    },
    {
      name: 'inactive published version',
      source: { publishedVersionId: 'knowledge_version_replaced' }
    }
  ];

  for (const fixture of cases) {
    const source = { ...structuredClone(base.source), ...(fixture.source || {}) };
    const version = {
      ...structuredClone(base.version),
      ...(fixture.version || {})
    };
    const resolved = resolveTrustedKnowledgeVersionsForContext({
      knowledgeBase: [],
      knowledgeSources: [source],
      knowledgeSourceVersions: [version]
    }, {
      organizationId: 'org_t80_a',
      enterpriseId: 'enterprise_a',
      capabilityId: 'customer_service',
      asOf: '2026-07-30T12:00:00.000Z',
      selectedKnowledgeIds: [
        base.source.knowledgeSourceId,
        base.version.knowledgeVersionId
      ]
    });
    assert.deepEqual(resolved, [], fixture.name);
  }
});

test('PostgreSQL Agent and consultation services bind trusted global knowledge without serializing it', async (t) => {
  freezeKnowledgeClock(t);
  for (const serviceKind of ['agent', 'consultation']) {
    const trusted = t79GlobalProjection(`trusted_${serviceKind}_global`);
    const store = orchestrationStoreWithPublishedT80Configuration(trusted);
    const writes = [];
    const taskRepository = {
      globalLoads: 0,
      async loadOrchestrationStore() {
        return structuredClone(store);
      },
      async loadConsultationStore() {
        return structuredClone(store);
      },
      async loadPlatformGlobalKnowledge() {
        this.globalLoads += 1;
        return [structuredClone(trusted)];
      },
      async persistOrchestration(before, after) {
        writes.push({ before, after });
      }
    };
    const orchestrator = async (state, context) => {
      const task = {
        ...t80Task(`task_pg_${serviceKind}`),
        organizationId: context.organizationId,
        enterpriseId: context.enterpriseId
      };
      attachT80TaskConfigurationSnapshot(state, context, task, {
        workflowId: 'customer_acceptance_handover',
        agentId: 'customer-agent',
        now: task.createdAt
      });
      state.taxTasks.push(task);
      return {
        ok: true,
        intent: serviceKind === 'consultation' ? 'consultation' : 'human',
        task
      };
    };
    const service = serviceKind === 'agent'
      ? new PostgresAgentOrchestrationService(
          taskRepository,
          orchestrationAuth(),
          orchestrator
        )
      : new PostgresConsultationService(
          {},
          taskRepository,
          orchestrationAuth(),
          async () => ({ ok: true }),
          () => null,
          orchestrator
        );

    const result = await service.run('token', {
      sessionId: 'conversation_a',
      message: '创建客户接入人工任务'
    });

    assert.deepEqual(result.task.configurationSnapshot.knowledgeVersionIds, [
      trusted.knowledgeVersionId
    ]);
    assert.equal(taskRepository.globalLoads, 1);
    assert.equal(writes.length, 1);
    assert.equal(
      JSON.stringify(writes[0].before).includes(trusted.title),
      false
    );
    assert.equal(
      JSON.stringify(writes[0].after).includes(trusted.title),
      false,
      'trusted global entries stay in the WeakMap projection, not persistence'
    );
  }
});

test('PostgreSQL T80 configuration list binds trusted global knowledge and reports the real budget gate', async (t) => {
  freezeKnowledgeClock(t);
  const trusted = t79GlobalProjection('trusted_configuration_global');
  const store = orchestrationStoreWithPublishedT80Configuration(trusted);
  let globalLoads = 0;
  const repository = {
    async loadControlPlane(organizationId) {
      assert.equal(organizationId, 'org_t80_a');
      return structuredClone(store);
    },
    async loadPlatformGlobalKnowledge() {
      globalLoads += 1;
      return [structuredClone(trusted)];
    },
    async appendAudits() {},
    async persistControlPlane() {
      throw new Error('list must not persist an existing configuration');
    }
  };
  const service = new PostgresConfigurationService(
    repository,
    configurationAuth()
  );

  const result = await service.execute(
    'token',
    'listT80Configuration'
  );
  const customerAgent = result.configuration.agents.find(
    (agent) => agent.id === 'customer-agent'
  );

  assert.deepEqual(customerAgent.knowledgeVersionIds, [
    trusted.knowledgeVersionId
  ]);
  assert.equal(customerAgent.callQuota, 10);
  assert.equal(customerAgent.supplierBudgetCents, 0);
  assert.equal(
    customerAgent.readiness,
    'safely_disabled_pending_supplier_budget'
  );
  assert.equal(globalLoads, 1);
});

test('T80 derives one authoritative readiness state from knowledge, quota and supplier budget', async () => {
  const module = await import('./t80/standard-configuration.js');
  const derive = module.deriveT80AgentReadiness;
  assert.equal(derive({
    knowledgeVersionIds: [],
    callQuota: 10,
    supplierBudgetCents: 10
  }), 'safely_disabled_pending_published_knowledge');
  assert.equal(derive({
    knowledgeVersionIds: ['knowledge_version_a'],
    callQuota: 0,
    supplierBudgetCents: 10
  }), 'safely_disabled_pending_call_quota');
  assert.equal(derive({
    knowledgeVersionIds: ['knowledge_version_a'],
    callQuota: 10,
    supplierBudgetCents: 0
  }), 'safely_disabled_pending_supplier_budget');
  assert.equal(derive({
    knowledgeVersionIds: ['knowledge_version_a'],
    callQuota: 10,
    supplierBudgetCents: 10
  }), 'available_for_safe_preparation');
});

test('OpenAPI freezes the four T80 readiness states and supplier budget field', () => {
  const source = fs.readFileSync(
    new URL('../../../packages/api-contract/openapi.yaml', import.meta.url),
    'utf8'
  );
  assert.match(source, /T80AgentConfiguration:/);
  assert.match(
    source,
    /readiness:[\s\S]*available_for_safe_preparation[\s\S]*safely_disabled_pending_published_knowledge[\s\S]*safely_disabled_pending_call_quota[\s\S]*safely_disabled_pending_supplier_budget/
  );
  assert.match(source, /supplierBudgetCents:/);
});

test('PostgreSQL orchestration loader reads only current tenant knowledge entries and Knowledge OS records', async () => {
  const queries = [];
  const governed = manuallyPublishedKnowledgeOs({
    organizationId: 'org_t80_a',
    enterpriseId: 'enterprise_a',
    suffix: 'postgres_loader'
  });
  const repository = new PostgresTaskOsRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    if (/FROM conversations conversation/.test(text)) {
      return {
        rows: [{
          id: 'conversation_a',
          organization_id: 'org_t80_a',
          enterprise_id: 'enterprise_a',
          created_by: 'customer_a',
          customer_user_id: 'customer_a',
          created_at: '2026-07-30T00:00:00.000Z',
          updated_at: '2026-07-30T00:00:00.000Z'
        }]
      };
    }
    if (/FROM organizations/.test(text)) {
      return {
        rows: [{
          id: 'org_t80_a',
          name: '测试机构',
          status: 'active'
        }]
      };
    }
    if (/FROM enterprises/.test(text)) {
      return {
        rows: [{
          id: 'enterprise_a',
          organization_id: 'org_t80_a',
          name: '测试企业',
          status: 'active'
        }]
      };
    }
    if (/FROM users u/.test(text)) {
      return {
        rows: [{
          id: 'service_a',
          organization_id: 'org_t80_a',
          display_name: '测试服务人员',
          status: 'active',
          legacy_role: 'service',
          roles: ['finance_operator'],
          permissions: ['conversation.write']
        }]
      };
    }
    if (/FROM user_enterprise_access/.test(text)) {
      return {
        rows: [{
          id: 'access_a',
          organization_id: 'org_t80_a',
          enterprise_id: 'enterprise_a',
          user_id: 'service_a'
        }]
      };
    }
    if (/FROM application_settings/.test(text)) {
      return { rows: [{ settings: {} }] };
    }
    if (/FROM knowledge_entries/.test(text)) {
      return {
        rows: [{
          id: 'tenant_knowledge_entry',
          organization_id: 'org_t80_a',
          enterprise_id: 'enterprise_a',
          title: '租户知识',
          status: 'published',
          version: 1,
          scope: 'tenant',
          metadata: {}
        }]
      };
    }
    if (/FROM formal_service_records/.test(text)) {
      return {
        rows: [
          {
            collection_key: 'knowledgeSources',
            payload_json: governed.source
          },
          {
            collection_key: 'knowledgeSourceVersions',
            payload_json: governed.version
          }
        ]
      };
    }
    return { rows: [] };
  }));

  const store = await repository.loadOrchestrationStore({
    actorId: 'service_a',
    organizationId: 'org_t80_a',
    role: 'service',
    roles: ['finance_operator'],
    permissions: ['conversation.write']
  }, 'conversation_a');

  assert.deepEqual(
    store.knowledgeBase.map((entry) => entry.id),
    ['tenant_knowledge_entry']
  );
  assert.deepEqual(
    store.knowledgeSources.map((source) => source.knowledgeSourceId),
    [governed.source.knowledgeSourceId]
  );
  assert.deepEqual(
    store.knowledgeSourceVersions.map((version) => version.knowledgeVersionId),
    [governed.version.knowledgeVersionId]
  );
  const knowledgeEntryQuery = queries.find(
    ({ text }) => /FROM knowledge_entries/.test(text)
  );
  assert.match(knowledgeEntryQuery.text, /knowledge\.organization_id=\$1/);
  assert.doesNotMatch(knowledgeEntryQuery.text, /profile\.scope='global'/);
  const knowledgeOsQuery = queries.find(
    ({ text }) => /FROM formal_service_records/.test(text)
  );
  assert.deepEqual(knowledgeOsQuery.values, [
    'org_t80_a',
    ['knowledgeSources', 'knowledgeSourceVersions'],
    'enterprise_a'
  ]);
});

test('PostgreSQL consultation service default orchestrator snapshots only the selected enterprise Knowledge OS version', async (t) => {
  freezeKnowledgeClock(t);
  const valid = manuallyPublishedKnowledgeOs({
    organizationId: 'org_t80_a',
    enterpriseId: 'enterprise_a',
    suffix: 'consultation_valid'
  });
  const otherEnterprise = manuallyPublishedKnowledgeOs({
    organizationId: 'org_t80_a',
    enterpriseId: 'enterprise_b',
    suffix: 'consultation_other_enterprise'
  });
  const serializedGlobalKnowledgeOs = manuallyPublishedKnowledgeOs({
    organizationId: 'org_t80_a',
    enterpriseId: '',
    suffix: 'consultation_serialized_global'
  });
  serializedGlobalKnowledgeOs.source.scope = 'global';
  serializedGlobalKnowledgeOs.version.scope = 'global';
  const tenantScopeWithEnterprise = manuallyPublishedKnowledgeOs({
    organizationId: 'org_t80_a',
    enterpriseId: 'enterprise_a',
    suffix: 'consultation_malformed_tenant_scope'
  });
  tenantScopeWithEnterprise.source.scope = 'tenant';
  tenantScopeWithEnterprise.version.scope = 'tenant';
  const enterpriseScopeWithoutEnterprise = manuallyPublishedKnowledgeOs({
    organizationId: 'org_t80_a',
    enterpriseId: '',
    suffix: 'consultation_malformed_enterprise_scope'
  });
  enterpriseScopeWithoutEnterprise.source.scope = 'enterprise';
  enterpriseScopeWithoutEnterprise.version.scope = 'enterprise';
  const settings = publishedT80SettingsForKnowledge([
    valid,
    otherEnterprise
  ]);
  const forgedGlobal = t79GlobalProjection(
    'forged_serialized_consultation_global'
  );
  settings.platformOps = {
    ...(settings.platformOps || {}),
    globalKnowledge: [forgedGlobal]
  };
  const queries = [];
  const repository = new PostgresTaskOsRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    if (/FROM conversations conversation/.test(text)) {
      return {
        rows: [{
          id: 'conversation_a',
          organization_id: 'org_t80_a',
          enterprise_id: 'enterprise_a',
          created_by: 'customer_a',
          customer_user_id: 'customer_a',
          created_at: '2026-07-30T00:00:00.000Z',
          updated_at: '2026-07-30T00:00:00.000Z'
        }]
      };
    }
    if (/consultation_scope/.test(text)) {
      return {
        rows: [{
          organization: {
            id: 'org_t80_a',
            name: '测试机构',
            status: 'active'
          },
          enterprise: {
            id: 'enterprise_a',
            organization_id: 'org_t80_a',
            name: '甲企业',
            status: 'active',
            onboarding_status: 'CONFIRMED'
          },
          actor: {
            id: 'service_a',
            organization_id: 'org_t80_a',
            display_name: '服务人员',
            status: 'active',
            legacy_role: 'service',
            roles: ['finance_operator'],
            permissions: ['conversation.write']
          },
          access_rows: [{
            id: 'access_a',
            organization_id: 'org_t80_a',
            enterprise_id: 'enterprise_a',
            user_id: 'service_a'
          }],
          application_settings: settings,
          memory_row: null,
          plan_binding: null,
          platform_plan: null,
          agent_configs: []
        }]
      };
    }
    if (/FROM formal_service_records/.test(text)) {
      return {
        rows: [
          {
            collection_key: 'knowledgeSources',
            payload_json: valid.source
          },
          {
            collection_key: 'knowledgeSourceVersions',
            payload_json: valid.version
          },
          {
            collection_key: 'knowledgeSources',
            payload_json: otherEnterprise.source
          },
          {
            collection_key: 'knowledgeSourceVersions',
            payload_json: otherEnterprise.version
          },
          {
            collection_key: 'knowledgeSources',
            payload_json: serializedGlobalKnowledgeOs.source
          },
          {
            collection_key: 'knowledgeSourceVersions',
            payload_json: serializedGlobalKnowledgeOs.version
          },
          {
            collection_key: 'knowledgeSources',
            payload_json: tenantScopeWithEnterprise.source
          },
          {
            collection_key: 'knowledgeSourceVersions',
            payload_json: tenantScopeWithEnterprise.version
          },
          {
            collection_key: 'knowledgeSources',
            payload_json: enterpriseScopeWithoutEnterprise.source
          },
          {
            collection_key: 'knowledgeSourceVersions',
            payload_json: enterpriseScopeWithoutEnterprise.version
          }
        ]
      };
    }
    return { rows: [] };
  }));
  const writes = [];
  repository.loadPlatformGlobalKnowledge = async () => [];
  repository.persistOrchestration = async (before, after) => {
    writes.push({ before, after });
  };
  const service = new PostgresConsultationService(
    {},
    repository,
    orchestrationAuth(),
    async () => ({
      ok: true,
      intent: 'consultation',
      response: '已记录咨询。',
      requiresHumanReview: true
    }),
    () => null
  );

  const result = await service.run('token', {
    sessionId: 'conversation_a',
    message: '请建立客户接入人工任务'
  });

  assert.deepEqual(result.task.configurationSnapshot.knowledgeVersionIds, [
    valid.version.knowledgeVersionId
  ]);
  assert.equal(
    result.task.configurationSnapshot.knowledgeVersionIds.includes(
      otherEnterprise.version.knowledgeVersionId
    ),
    false
  );
  assert.equal(
    result.task.configurationSnapshot.knowledgeVersionIds.includes(
      forgedGlobal.knowledgeVersionId
    ),
    false
  );
  const knowledgeQuery = queries.find(
    ({ text }) => /FROM formal_service_records/.test(text)
  );
  assert.deepEqual(knowledgeQuery.values, [
    'org_t80_a',
    ['knowledgeSources', 'knowledgeSourceVersions'],
    'enterprise_a'
  ]);
  const legacyKnowledgeQuery = queries.find(
    ({ text }) => /FROM knowledge_entries/.test(text)
  );
  assert.match(
    legacyKnowledgeQuery.text,
    /knowledge\.organization_id=\$1/
  );
  assert.doesNotMatch(
    legacyKnowledgeQuery.text,
    /profile\.scope='global'/
  );
  assert.equal(writes.length, 1);
  assert.deepEqual(
    writes[0].after.knowledgeSources.map(
      (source) => source.knowledgeSourceId
    ),
    [valid.source.knowledgeSourceId],
    'the loader must not serialize cross-enterprise or global Knowledge OS rows'
  );
  assert.deepEqual(
    writes[0].after.knowledgeSourceVersions.map(
      (version) => version.knowledgeVersionId
    ),
    [valid.version.knowledgeVersionId]
  );
});

test('PostgreSQL-loaded real onboarding fallback snapshots only selected enterprise Knowledge OS', async (t) => {
  freezeKnowledgeClock(t);
  const valid = manuallyPublishedKnowledgeOs({
    organizationId: 'org_t80_a',
    enterpriseId: 'enterprise_a',
    suffix: 'onboarding_invoice_valid',
    capabilityId: 'invoice_processing'
  });
  const otherEnterprise = manuallyPublishedKnowledgeOs({
    organizationId: 'org_t80_a',
    enterpriseId: 'enterprise_b',
    suffix: 'onboarding_invoice_other_enterprise',
    capabilityId: 'invoice_processing'
  });
  const serializedGlobalKnowledgeOs = manuallyPublishedKnowledgeOs({
    organizationId: 'org_t80_a',
    enterpriseId: '',
    suffix: 'onboarding_invoice_serialized_global',
    capabilityId: 'invoice_processing'
  });
  serializedGlobalKnowledgeOs.source.scope = 'global';
  serializedGlobalKnowledgeOs.version.scope = 'global';
  const settings = publishedT80SettingsForKnowledge(
    [valid, otherEnterprise],
    { agentId: 'invoice-agent' }
  );
  const queries = [];
  const repository = new PostgresTaskOsRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    if (/FROM conversations conversation/.test(text)) {
      return {
        rows: [{
          id: 'conversation_a',
          organization_id: 'org_t80_a',
          enterprise_id: 'enterprise_a',
          created_by: 'customer_a',
          customer_user_id: 'customer_a',
          created_at: '2026-07-30T00:00:00.000Z',
          updated_at: '2026-07-30T00:00:00.000Z'
        }]
      };
    }
    if (/consultation_scope/.test(text)) {
      return {
        rows: [{
          organization: {
            id: 'org_t80_a',
            name: '测试机构',
            status: 'active'
          },
          enterprise: {
            id: 'enterprise_a',
            organization_id: 'org_t80_a',
            name: '待接入企业',
            status: 'active',
            onboarding_status: 'INIT'
          },
          actor: {
            id: 'service_a',
            organization_id: 'org_t80_a',
            display_name: '服务人员',
            status: 'active',
            legacy_role: 'service',
            roles: ['finance_operator'],
            permissions: ['conversation.write']
          },
          access_rows: [{
            id: 'access_a',
            organization_id: 'org_t80_a',
            enterprise_id: 'enterprise_a',
            user_id: 'service_a'
          }],
          application_settings: settings,
          memory_row: null,
          plan_binding: null,
          platform_plan: null,
          agent_configs: []
        }]
      };
    }
    if (/FROM formal_service_records/.test(text)) {
      return {
        rows: [
          {
            collection_key: 'knowledgeSources',
            payload_json: valid.source
          },
          {
            collection_key: 'knowledgeSourceVersions',
            payload_json: valid.version
          },
          {
            collection_key: 'knowledgeSources',
            payload_json: otherEnterprise.source
          },
          {
            collection_key: 'knowledgeSourceVersions',
            payload_json: otherEnterprise.version
          },
          {
            collection_key: 'knowledgeSources',
            payload_json: serializedGlobalKnowledgeOs.source
          },
          {
            collection_key: 'knowledgeSourceVersions',
            payload_json: serializedGlobalKnowledgeOs.version
          }
        ]
      };
    }
    return { rows: [] };
  }));

  const store = await repository.loadConsultationStore({
    actorId: 'service_a',
    organizationId: 'org_t80_a',
    role: 'service',
    roles: ['finance_operator'],
    permissions: ['conversation.write']
  }, 'conversation_a');
  const context = buildTrustedAccessContext(
    store,
    store.users[0],
    'auth_session_a'
  );
  context.sessionId = 'conversation_a';
  context.enterpriseId = 'enterprise_a';
  let fallbackCalls = 0;
  const fallback = async () => {
    fallbackCalls += 1;
    return { ok: true, intent: 'consultation' };
  };

  await orchestrateTaxAIMessage(
    store,
    context,
    '杭州甲企业有限公司',
    fallback
  );
  await orchestrateTaxAIMessage(
    store,
    context,
    '小规模，服务业，已有代账公司',
    fallback
  );

  const onboardingTasks = store.taxTasks.filter(
    (task) => task.source === 'enterprise_onboarding'
  );
  const invoiceTask = onboardingTasks.find((task) => task.type === 'invoice');
  assert.equal(fallbackCalls, 0);
  assert.equal(onboardingTasks.length, 3);
  assert.deepEqual(
    invoiceTask.configurationSnapshot.knowledgeVersionIds,
    [valid.version.knowledgeVersionId]
  );
  assert.deepEqual(
    invoiceTask.t80Execution.configurationSnapshot.knowledgeVersionIds,
    [valid.version.knowledgeVersionId]
  );
  assert.deepEqual(
    store.knowledgeSources.map((source) => source.knowledgeSourceId),
    [valid.source.knowledgeSourceId]
  );
  assert.deepEqual(
    store.knowledgeSourceVersions.map(
      (version) => version.knowledgeVersionId
    ),
    [valid.version.knowledgeVersionId]
  );
  const knowledgeQuery = queries.find(
    ({ text }) => /FROM formal_service_records/.test(text)
  );
  assert.deepEqual(knowledgeQuery.values, [
    'org_t80_a',
    ['knowledgeSources', 'knowledgeSourceVersions'],
    'enterprise_a'
  ]);
});

function publishKnowledgeOs(store, editor, publisher, {
  enterpriseId,
  title
}) {
  const created = createKnowledgeSource(store, editor, {
    sourceType: 'organization_sop',
    scope: enterpriseId ? 'enterprise' : 'tenant',
    enterpriseId,
    category: '客户接入',
    title,
    summary: '由经办创建、独立发布，只用于 T80 可信知识解析测试。',
    sourceUri: 'internal://t80-trusted-knowledge-test',
    versionLabel: 'v1',
    effectiveFrom: '2026-01-01T00:00:00.000Z',
    expiresAt: '2027-01-01T00:00:00.000Z',
    allowedCapabilityIds: ['customer_service'],
    humanConfirmationRequired: ['涉及正式财税动作时由人工确认']
  });
  return publishKnowledgeSourceVersion(store, publisher, {
    knowledgeSourceId: created.source.knowledgeSourceId,
    knowledgeVersionId: created.version.knowledgeVersionId,
    expectedLatestVersionNo: 1
  });
}

function manuallyPublishedKnowledgeOs({
  organizationId,
  enterpriseId,
  suffix,
  capabilityId = 'customer_service'
}) {
  const sourceId = `knowledge_source_${suffix}`;
  const versionId = `knowledge_version_${suffix}`;
  const common = {
    tenantId: organizationId,
    organizationId,
    enterpriseId,
    scope: enterpriseId ? 'enterprise' : 'tenant',
    sourceType: 'organization_sop',
    status: 'published',
    allowedCapabilityIds: [capabilityId],
    humanConfirmationRequired: ['人工确认'],
    createdBy: `editor_${suffix}`,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-07-30T00:00:00.000Z'
  };
  return {
    source: {
      ...common,
      knowledgeSourceId: sourceId,
      publishedVersionId: versionId,
      currentVersionId: versionId
    },
    version: {
      ...common,
      knowledgeSourceId: sourceId,
      knowledgeVersionId: versionId,
      effectiveFrom: '2026-01-01T00:00:00.000Z',
      expiresAt: '2027-01-01T00:00:00.000Z',
      publishedBy: `publisher_${suffix}`,
      publishedAt: '2026-07-30T00:00:00.000Z'
    }
  };
}

function t79GlobalProjection(id) {
  const versionId = `${id}_version`;
  return {
    id,
    governanceVersion: 'T79-V1',
    scope: 'global',
    status: 'published',
    activePublishedVersionId: versionId,
    knowledgeVersionId: versionId,
    title: `可信平台知识 ${id}`,
    allowedCapabilityIds: ['customer_service'],
    humanConfirmationRequired: true,
    professionalReview: {
      approved: true,
      reviewerUserId: 'professional_reviewer'
    },
    independentReview: {
      approved: true,
      reviewerUserId: 'independent_reviewer'
    },
    effectiveFrom: '2026-01-01T00:00:00.000Z',
    expiresAt: '2027-01-01T00:00:00.000Z',
    sourceStatus: 'verified_current',
    sourceCheckedAt: '2026-07-29T00:00:00.000Z',
    reviewDueAt: '2027-01-01T00:00:00.000Z'
  };
}

function t80Store() {
  return {
    organizations: [
      { id: 'org_t80_a', status: 'active' },
      { id: 'org_t80_b', status: 'active' }
    ],
    enterprises: [
      {
        id: 'enterprise_a',
        organizationId: 'org_t80_a',
        status: 'active'
      },
      {
        id: 'enterprise_b',
        organizationId: 'org_t80_a',
        status: 'active'
      },
      {
        id: 'enterprise_other',
        organizationId: 'org_t80_b',
        status: 'active'
      }
    ],
    settings: {},
    knowledgeBase: [],
    knowledgeSources: [],
    knowledgeSourceVersions: [],
    auditLogs: []
  };
}

function orchestrationStoreWithPublishedT80Configuration(trusted) {
  const store = {
    ...t80Store(),
    users: [{
      id: 'service_a',
      organizationId: 'org_t80_a',
      role: 'service',
      roles: ['finance_operator'],
      permissions: ['conversation.write'],
      status: 'active'
    }, {
      id: 'admin_a',
      organizationId: 'org_t80_a',
      role: 'admin',
      roles: ['organization_admin'],
      permissions: ['role.manage', 'audit.read'],
      status: 'active'
    }],
    userEnterpriseAccess: [{
      id: 'access_a',
      organizationId: 'org_t80_a',
      enterpriseId: 'enterprise_a',
      userId: 'service_a'
    }],
    sessions: [{
      id: 'conversation_a',
      organizationId: 'org_t80_a',
      enterpriseId: 'enterprise_a',
      customerUserId: 'customer_a',
      messages: []
    }],
    taxTasks: []
  };
  const admin = tenantContext();
  bindTrustedPlatformGlobalKnowledge(store, [trusted]);
  const inherited = initializeT80TenantConfiguration(
    store,
    admin.organizationId,
    admin.actorUserId,
    { now: '2026-07-30T00:00:00.000Z' }
  );
  const draft = saveT80TenantConfigurationDraft(store, admin, {
    expectedVersion: inherited.version,
    agentOverrides: {
      'customer-agent': {
        callQuota: 10
      }
    }
  });
  publishT80TenantConfiguration(store, admin, {
    expectedVersion: draft.configuration.version,
    reason: '启用可信知识下的调用额度'
  });
  return store;
}

function publishedT80SettingsForKnowledge(fixtures, {
  agentId = 'customer-agent'
} = {}) {
  const store = t80Store();
  store.knowledgeSources = fixtures.map(({ source }) => structuredClone(source));
  store.knowledgeSourceVersions = fixtures.map(
    ({ version }) => structuredClone(version)
  );
  const context = tenantContext({
    allowedEnterpriseIds: ['enterprise_a', 'enterprise_b']
  });
  const inherited = initializeT80TenantConfiguration(
    store,
    context.organizationId,
    context.actorUserId,
    { now: '2026-07-30T00:00:00.000Z' }
  );
  const draft = saveT80TenantConfigurationDraft(store, context, {
    expectedVersion: inherited.version,
    agentOverrides: {
      [agentId]: {
        organizationKnowledgeIds: fixtures.map(
          ({ source }) => source.knowledgeSourceId
        ),
        callQuota: 10
      }
    }
  });
  publishT80TenantConfiguration(store, context, {
    expectedVersion: draft.configuration.version,
    reason: `发布 ${agentId} Knowledge OS 绑定`
  });
  return structuredClone(store.settings);
}

function orchestrationAuth() {
  return {
    async authenticate() {
      return {
        actor: {
          id: 'service_a',
          organizationId: 'org_t80_a',
          role: 'service',
          roles: ['finance_operator'],
          permissions: ['conversation.write'],
          mustChangePassword: false
        },
        session: {
          id: 'auth_session_a',
          organizationId: 'org_t80_a',
          authenticationLevel: 'full'
        }
      };
    }
  };
}

function configurationAuth() {
  return {
    async authenticate() {
      return {
        actor: {
          id: 'admin_a',
          organizationId: 'org_t80_a',
          role: 'admin',
          roles: ['organization_admin'],
          permissions: ['role.manage', 'audit.read'],
          status: 'active',
          mustChangePassword: false
        },
        session: {
          id: 'auth_configuration_a',
          organizationId: 'org_t80_a',
          authenticationLevel: 'full'
        }
      };
    }
  };
}

function fakePool(handler) {
  const client = {
    async query(text, values) {
      if (
        /^(BEGIN|COMMIT|ROLLBACK)/.test(text)
        || /SELECT set_config/.test(text)
      ) return { rows: [], rowCount: 0 };
      return handler(text, values);
    },
    release() {}
  };
  return {
    async connect() {
      return client;
    }
  };
}

function tenantContext(overrides = {}) {
  return {
    organizationId: 'org_t80_a',
    actorUserId: 'admin_a',
    roles: ['organization_admin'],
    permissions: ['role.manage', 'audit.read'],
    allowedEnterpriseIds: ['enterprise_a'],
    ...overrides
  };
}

function t80Task(id) {
  return {
    id,
    organizationId: 'org_t80_a',
    enterpriseId: 'enterprise_a',
    type: 'consultation',
    createdAt: '2026-07-30T12:00:00.000Z'
  };
}
