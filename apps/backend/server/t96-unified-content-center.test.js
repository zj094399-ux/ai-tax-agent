import test from 'node:test';
import assert from 'node:assert/strict';
import { createInitialStore } from './logic.js';
import {
  createPlatformServiceTemplate,
  importPlatformServiceTemplates,
  listPlatformServiceTemplates
} from './platform/service-templates.js';
import {
  createKnowledgeSource,
  publishKnowledgeSourceVersion
} from './knowledge-os/service.js';
import { PostgresPlatformService } from './platform/postgres-service.js';

const platformContext = {
  organizationId: 'platform',
  actorUserId: 'platform_editor',
  permissions: ['platform.manage'],
  allowedEnterpriseIds: []
};

test('platform provides the complete first batch of plain-language agency service flows', () => {
  const result = listPlatformServiceTemplates(createInitialStore(), platformContext);
  const names = result.templates.map((item) => item.name);
  assert.equal(result.templates.length >= 16, true);
  for (const name of [
    '新客户承接',
    '月度资料归集',
    '发票申请与开具',
    '月度记账与结账',
    '增值税及附加申报',
    '税费缴纳与回执',
    '会计档案归档与移交'
  ]) assert.equal(names.includes(name), true, `missing service flow: ${name}`);
});

test('platform can create and import a service flow without allowing a caller to replace the standard objective', () => {
  const store = createInitialStore();
  const created = createPlatformServiceTemplate(store, platformContext, {
    baseTemplateId: 'invoice-agent',
    name: '餐饮业开票服务',
    template: { objective: '调用方覆盖目标', serviceType: 'invoice' }
  }).template;
  assert.equal(created.name, '餐饮业开票服务');
  assert.notEqual(created.objective, '调用方覆盖目标');
  assert.equal(created.status, 'draft');

  const imported = importPlatformServiceTemplates(store, platformContext, {
    items: [{
      baseTemplateId: 'bookkeeping-agent',
      name: '小规模纳税人月度记账',
      template: { serviceType: 'bookkeeping', steps: ['收集资料', '生成草稿', '负责人确认'] }
    }]
  });
  assert.equal(imported.created.length, 1);
  assert.equal(listPlatformServiceTemplates(store, platformContext).templates.some(
    (item) => item.name === '小规模纳税人月度记账'
  ), true);
});

test('one authorized institution administrator can publish its own pricing contract process and service knowledge', () => {
  const store = createInitialStore();
  const organizationId = store.organizations[0].id;
  const context = {
    organizationId,
    actorUserId: 'single_owner',
    permissions: ['knowledge.edit', 'knowledge.publish'],
    allowedEnterpriseIds: store.enterprises
      .filter((item) => item.organizationId === organizationId)
      .map((item) => item.id)
  };

  for (const sourceType of ['service_pricing', 'contract_template', 'service_process', 'service_knowledge']) {
    const created = createKnowledgeSource(store, context, {
      sourceType,
      scope: 'tenant',
      category: sourceType,
      title: `${sourceType}示例`,
      summary: '机构确认后的自有服务内容。',
      sourceUri: 'institution://confirmed-content',
      allowedCapabilityIds: ['customer_service']
    });
    const published = publishKnowledgeSourceVersion(store, context, {
      knowledgeSourceId: created.source.knowledgeSourceId,
      knowledgeVersionId: created.version.knowledgeVersionId,
      expectedLatestVersionNo: 1
    });
    assert.equal(published.version.publishedBy, context.actorUserId);
    assert.equal(published.source.status, 'published');
  }
});

test('platform operator can view monthly collection records without receiving tenant-wide knowledge permissions', async () => {
  const organizationId = 'platform_org';
  const actor = { id: 'platform_admin', organizationId, roles: ['system_admin'], permissions: [] };
  const store = {
    organizations: [{ id: organizationId, name: '平台运营', status: 'active' }],
    users: [actor],
    settings: {},
    settingsVersion: null,
    auditLogs: []
  };
  const repository = {
    persisted: null,
    async loadControlPlane() { return structuredClone(store); },
    async persistControlPlane(before, after) { this.persisted = { before, after }; },
    async appendAudits() {}
  };
  const service = new PostgresPlatformService(repository, {
    async authenticate() {
      return { actor, session: { id: 'session_platform', authenticationLevel: 'full' } };
    }
  });
  const result = await service.listPolicyUpdates('token', {});
  assert.equal(result.tasks.length, 3);
  assert.equal(result.capabilities.canCollect, true);
  assert.equal(result.capabilities.canPublish, false);
  assert.ok(repository.persisted);
});
