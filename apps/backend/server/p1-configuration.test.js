import test from 'node:test';
import assert from 'node:assert/strict';
import { createInitialStore, getActor, normalizeStore } from './logic.js';
import { PostgresConfigurationService } from './configuration/postgres-service.js';
import {
  listPlatformServiceTemplates,
  publishPlatformServiceTemplate,
  rollbackPlatformServiceTemplate,
  savePlatformServiceTemplateDraft,
  testPlatformServiceTemplate
} from './platform/service-templates.js';
import {
  createPlatformGlobalKnowledgeDraft,
  independentlyReviewPlatformGlobalKnowledge,
  listPlatformGlobalKnowledge,
  professionallyReviewPlatformGlobalKnowledge,
  publishPlatformGlobalKnowledge,
  submitPlatformGlobalKnowledgeForReview
} from './platform/global-knowledge.js';
import {
  createKnowledgeDraft,
  listKnowledgeForContext,
  publishKnowledgeEntry
} from './knowledge/workflow.js';

test('platform service templates support draft, safe test, publish and rollback without production calls', () => {
  const store = createInitialStore();
  const context = platformContext('platform_editor');
  assert.equal(listPlatformServiceTemplates(store, context).templates.length >= 16, true);

  const first = publishPlatformServiceTemplate(store, context, {
    templateId: 'invoice-agent',
    template: { objective: '开票办理只生成资料清单和草稿。' }
  });
  assert.equal(first.ok, true);
  assert.equal(first.template.status, 'published');

  savePlatformServiceTemplateDraft(store, context, {
    templateId: 'invoice-agent',
    template: { ...first.template, objective: '开票办理生成草稿并等待人工审核。' }
  });
  const safeTest = testPlatformServiceTemplate(store, context, {
    templateId: 'invoice-agent',
    template: { objective: '开票办理生成草稿并等待人工审核。' }
  });
  assert.equal(safeTest.ok, true);
  assert.equal(safeTest.productionCall, false);

  const second = publishPlatformServiceTemplate(store, context, {
    templateId: 'invoice-agent',
    template: { objective: '开票办理生成草稿并等待人工审核。' }
  });
  assert.equal(second.template.publishedVersion, 2);
  const rollback = rollbackPlatformServiceTemplate(store, context, { templateId: 'invoice-agent' });
  assert.equal(rollback.ok, true);
  assert.match(rollback.template.objective, /开票/);
});

test('platform service templates bind service type to a versioned read-only standard objective', () => {
  const store = createInitialStore();
  const context = platformContext('platform_editor');
  const result = savePlatformServiceTemplateDraft(store, context, {
    templateId: 'invoice-agent',
    template: { objective: '调用方不应能覆盖的自由输入' }
  });

  assert.equal(result.template.serviceType, 'invoice');
  assert.match(result.template.objectiveVersion, /^service-objective-v\d+$/);
  assert.notEqual(result.template.objective, '调用方不应能覆盖的自由输入');
  assert.match(result.template.objective, /开票/);
});

test('platform global knowledge is forced to global scope and editor cannot self-publish', () => {
  const store = createInitialStore();
  const editor = platformContext('platform_editor');
  const professionalReviewer = platformContext('platform_professional_reviewer');
  const publisher = platformContext('platform_publisher');
  const created = createPlatformGlobalKnowledgeDraft(store, editor, {
    ...platformKnowledgePayload(),
    title: '全国通用公开政策'
  });
  assert.equal(created.entry.scope, 'global');
  assert.throws(
    () => professionallyReviewPlatformGlobalKnowledge(store, editor, {
      entryId: created.entry.id,
      version: submitPlatformGlobalKnowledgeForReview(store, editor, {
        entryId: created.entry.id,
        version: created.entry.version
      }).entry.version,
      approved: true,
      comment: '作者不能审核。'
    }),
    /KNOWLEDGE_SELF_REVIEW_FORBIDDEN/
  );
  const submitted = listPlatformGlobalKnowledge(store, editor).items[0];
  const professional = professionallyReviewPlatformGlobalKnowledge(store, professionalReviewer, {
    entryId: created.entry.id,
    version: submitted.version,
    approved: true,
    comment: '专业审核通过。'
  }).entry;
  const independent = independentlyReviewPlatformGlobalKnowledge(store, publisher, {
    entryId: created.entry.id,
    version: professional.version,
    approved: true,
    comment: '独立复核通过。'
  }).entry;
  const published = publishPlatformGlobalKnowledge(store, publisher, {
    entryId: created.entry.id,
    version: independent.version
  });
  assert.equal(published.entry.status, 'published');
  assert.equal(listPlatformGlobalKnowledge(store, publisher).total, 1);
  const tenantReader = {
    organizationId: store.organizations[0].id,
    actorUserId: 'tenant_reader',
    permissions: ['conversation.read'],
    allowedEnterpriseIds: []
  };
  assert.equal(
    listKnowledgeForContext(store, tenantReader, { scope: 'global' }).items[0].id,
    created.entry.id
  );
});

test('P1 platform templates and global knowledge survive persisted store normalization', () => {
  const store = createInitialStore();
  const editor = platformContext('platform_editor');
  publishPlatformServiceTemplate(store, editor, {
    templateId: 'customer-agent',
    template: { objective: '客户服务只生成建议并等待人工审核。' }
  });
  createPlatformGlobalKnowledgeDraft(store, editor, {
    ...platformKnowledgePayload(),
    title: '全国公开办税口径'
  });

  const restored = normalizeStore(structuredClone(store));
  const template = listPlatformServiceTemplates(restored, editor).templates
    .find((item) => item.id === 'customer-agent');
  assert.equal(template.status, 'published');
  assert.equal(listPlatformGlobalKnowledge(restored, editor).total, 1);
});

test('tenant knowledge can be published by one authorized institution administrator', () => {
  const store = createInitialStore();
  const organizationId = store.organizations[0].id;
  const editor = {
    organizationId,
    actorUserId: 'editor_user',
    permissions: ['knowledge.edit'],
    allowedEnterpriseIds: []
  };
  const created = createKnowledgeDraft(store, editor, {
    title: '机构服务口径',
    answer: '仅用于机构内部服务。',
    source: '机构制度',
    scope: 'tenant'
  });
  const published = publishKnowledgeEntry(store, { ...editor, permissions: ['knowledge.publish'] }, {
    entryId: created.entry.id,
    version: 1
  }).entry;
  assert.equal(published.status, 'published');
  assert.equal(published.publishedBy, editor.actorUserId);
});

test('Postgres configuration service persists work rules in application settings without schema changes', async () => {
  const store = createInitialStore();
  const actor = getActor(store, 'user_admin');
  const repository = {
    persisted: 0,
    latest: null,
    async loadControlPlane() {
      return structuredClone(store);
    },
    async persistControlPlane(_before, after) {
      this.persisted += 1;
      this.latest = structuredClone(after);
    },
    async appendAudits() {}
  };
  const authService = {
    async authenticate() {
      return {
        actor,
        session: { id: 'session_admin', authenticationLevel: 'full' }
      };
    }
  };
  const service = new PostgresConfigurationService(repository, authService);
  const listed = await service.execute('token', 'listWorkflows', {});
  assert.equal(listed.workflows.length, 8);
  await service.execute('token', 'saveWorkflowDraft', {
    agentId: 'customer-agent',
    workflow: { roleDefinition: '只生成客户服务建议并转人工审核。' }
  });
  assert.equal(repository.persisted, 1);
  assert.equal(
    repository.latest.settings.agentWorkflows[actor.organizationId]['customer-agent'].status,
    'draft'
  );
});

test('Postgres configuration service lists repository-published platform knowledge through the trusted server channel', async () => {
  const store = createInitialStore();
  const actor = getActor(store, 'user_admin');
  const trusted = publishedPlatformProjection('platform_configuration_knowledge');
  const repository = {
    persisted: 0,
    platformLoads: 0,
    async loadControlPlane() {
      const loaded = structuredClone(store);
      loaded.settings.platformOps.globalKnowledge = [];
      loaded.knowledgeBase = [];
      return loaded;
    },
    async loadPlatformGlobalKnowledge() {
      this.platformLoads += 1;
      return [trusted];
    },
    async persistControlPlane() {
      this.persisted += 1;
    },
    async appendAudits() {}
  };
  const service = new PostgresConfigurationService(repository, {
    async authenticate() {
      return {
        actor,
        session: { id: 'session_admin', authenticationLevel: 'full' }
      };
    }
  });

  const result = await service.execute('token', 'listKnowledge', { scope: 'global' });

  assert.equal(repository.platformLoads, 1);
  assert.equal(repository.persisted, 0);
  assert.equal(result.items.some((entry) => entry.id === trusted.id), true);
  assert.equal(result.items.find((entry) => entry.id === trusted.id)?.knowledgeVersionId, trusted.knowledgeVersionId);
});

test('Postgres configuration service lists and updates tenant business capabilities natively', async () => {
  const store = createInitialStore();
  const actor = getActor(store, 'user_admin');
  const repository = {
    latest: null,
    async loadControlPlane() {
      return structuredClone(this.latest || store);
    },
    async persistControlPlane(_before, after) {
      this.latest = structuredClone(after);
    },
    async appendAudits() {}
  };
  const authService = {
    async authenticate() {
      return {
        actor,
        session: { id: 'session_admin', authenticationLevel: 'full' }
      };
    }
  };
  const service = new PostgresConfigurationService(repository, authService);

  const listed = await service.execute('token', 'listAgents', {});
  assert.equal(listed.agents.length, 8);
  assert.equal(listed.businessCapabilities.length, 9);

  const updated = await service.execute('token', 'updateAgent', {
    agentId: 'risk-agent',
    enabled: false,
    permission: 'manual_review'
  });
  assert.equal(updated.agent.enabled, false);
  assert.equal(repository.latest.tenantAgentConfigs.find(
    (item) => item.organizationId === actor.organizationId && item.agentId === 'risk-agent'
  )?.enabled, false);
  assert.equal(repository.latest.auditLogs.some((item) => item.action === 'agent:configuration_updated'), true);
  assert.deepEqual(repository.latest.settings, store.settings);
});

function platformContext(actorUserId) {
  return {
    organizationId: 'platform_org',
    actorUserId,
    sessionId: `session_${actorUserId}`
  };
}

function platformKnowledgePayload() {
  return {
    seedKey: 't79-v1:vat:taxpayer_confirmation',
    topicCode: 'taxpayer_confirmation',
    domain: 'vat',
    title: '全国通用公开政策',
    summary: '只在适用范围内引用现行官方规则。',
    answer: '办理前核对纳税人身份、业务类型、所属期间和现行规则，信息不足时转人工确认。',
    source: '中华人民共和国增值税法',
    sourceTitle: '中华人民共和国增值税法',
    sourceType: 'official_law',
    sourceUri: 'https://www.npc.gov.cn/npc/c2/c30834/202412/t20241225_442015.html',
    sourceLocator: '全国人民代表大会常务委员会，2024年12月25日发布',
    category: '财税政策',
    questionPatterns: ['增值税纳税人身份怎么确认', '办理前需要核对哪些增值税基础信息'],
    keywords: ['增值税', '纳税人', '人工确认'],
    requiredMaterials: ['纳税人身份信息', '所属期间资料'],
    allowedOutputs: ['核对清单', '来源摘要'],
    prohibitedActions: ['直接提交申报', '把推测写成事实'],
    regions: ['全国'],
    taxTypes: ['增值税'],
    industries: ['通用'],
    enterpriseTypes: ['通用'],
    accountingFrameworks: ['通用'],
    effectiveFrom: '2026-01-01T00:00:00.000Z',
    expiresAt: null,
    allowedCapabilityIds: ['customer_service'],
    humanConfirmationScenarios: ['信息不完整', '涉及正式申报'],
    riskLevel: 'medium',
    responsibleRole: '申报会计',
    handoffRole: '审核会计／质控',
    sourceStatus: 'verified_current',
    sourceCheckedAt: '2026-07-30T00:00:00.000Z',
    reviewDueAt: '2027-07-30T00:00:00.000Z',
    conflictPriority: '现行中央规则优先，地区规则仅在明确适用时覆盖。',
    missingFactResponse: '列出缺失资料并转人工，不生成最终结论。',
    changeSummary: '建立首版。'
  };
}

function publishedPlatformProjection(id) {
  const versionId = `${id}_version`;
  return {
    id,
    governanceVersion: 'T79-V1',
    scope: 'global',
    status: 'published',
    activePublishedVersionId: versionId,
    knowledgeVersionId: versionId,
    title: '平台已发布知识',
    summary: '供机构知识中心读取的正式平台知识。',
    answer: '平台知识必须通过三人治理并由服务端可信仓库投影。',
    source: '平台审核来源',
    sourceTitle: '平台审核来源',
    sourceUri: 'https://www.gov.cn/',
    sourceLocator: '配置服务可信投影测试',
    category: '安全边界',
    questionPatterns: ['平台知识怎样提供给机构', '机构如何读取平台知识'],
    keywords: ['平台知识', '机构继承', '可信投影'],
    regions: ['全国'],
    taxTypes: ['通用'],
    industries: ['通用'],
    enterpriseTypes: ['通用'],
    accountingFrameworks: ['通用'],
    allowedCapabilityIds: ['customer_service'],
    humanConfirmationRequired: true,
    humanConfirmationScenarios: ['涉及正式办理', '来源不明确'],
    professionalReview: { approved: true, reviewerUserId: 'professional' },
    independentReview: { approved: true, reviewerUserId: 'independent' },
    sourceStatus: 'verified_current',
    sourceCheckedAt: '2026-01-01T00:00:00.000Z',
    reviewDueAt: '2099-12-31T23:59:59.000Z',
    effectiveFrom: '2026-01-01T00:00:00.000Z',
    expiresAt: null
  };
}
