import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  attachKnowledgeReferencesToAIArtifact,
  buildKnowledgeGroundingContext,
  createKnowledgeSource,
  createKnowledgeSourceVersion,
  deprecateKnowledgeSource,
  publishKnowledgeSourceVersion,
  recordKnowledgeReferences,
  rollbackKnowledgeSourceVersion
} from './knowledge-os/service.js';
import { createAIArtifact } from './ai-artifacts/store.js';
import { createStoreStorage } from './storage.js';
import { createInitialStore, normalizeStore } from './logic.js';

test('Knowledge OS creates business knowledge sources with immutable versions', () => {
  const { store, editor, publisher } = fixture();
  const sourceTypes = [
    'tax_policy',
    'organization_sop',
    'customer_profile',
    'historical_voucher',
    'risk_case',
    'historical_communication'
  ];

  const created = sourceTypes.map((sourceType) => createKnowledgeSource(store, editor, {
    sourceType,
    scope: ['customer_profile', 'historical_voucher', 'historical_communication'].includes(sourceType) ? 'enterprise' : 'tenant',
    enterpriseId: ['customer_profile', 'historical_voucher', 'historical_communication'].includes(sourceType) ? 'enterprise_a' : '',
    accountBookId: sourceType === 'historical_voucher' ? 'book_a' : '',
    category: `category_${sourceType}`,
    title: `${sourceType} 知识`,
    summary: `${sourceType} 只用于 P7-03-08 测试。`,
    sourceUri: 'internal://knowledge-fixture',
    versionLabel: 'v1',
    effectiveFrom: '2026-01-01T00:00:00.000Z',
    allowedCapabilityIds: capabilityForSourceType(sourceType)
  }));

  assert.deepEqual(created.map((item) => item.source.sourceType), sourceTypes);
  assert.equal(store.knowledgeSources.length, 6);
  assert.equal(store.knowledgeSourceVersions.length, 6);
  assert.equal(store.auditLogs.filter((log) => log.action === 'knowledge_os:source_created').length, 6);

  const first = created[0];
  const published = publishKnowledgeSourceVersion(store, publisher, {
    knowledgeSourceId: first.source.knowledgeSourceId,
    knowledgeVersionId: first.version.knowledgeVersionId,
    expectedLatestVersionNo: 1
  });
  const revised = createKnowledgeSourceVersion(store, editor, {
    knowledgeSourceId: first.source.knowledgeSourceId,
    expectedLatestVersionNo: 1,
    title: '税务政策知识 V2',
    summary: '新版本仍为草稿，不能替代已发布知识。',
    versionLabel: 'v2'
  });

  assert.equal(published.source.status, 'published');
  assert.equal(published.version.status, 'published');
  assert.equal(revised.version.versionNo, 2);
  assert.equal(revised.version.status, 'draft');
  assert.equal(published.source.publishedVersionId, published.version.knowledgeVersionId);
  assert.equal(published.source.currentVersionId, published.version.knowledgeVersionId);
});

test('Knowledge OS enforces tenant and enterprise boundaries for private knowledge', () => {
  const { store, editor, publisher, otherTenantReader, blockedReader } = fixture();
  const privateKnowledge = createKnowledgeSource(store, editor, {
    sourceType: 'customer_profile',
    enterpriseId: 'enterprise_a',
    category: '客户资料',
    title: '甲客户开票习惯',
    summary: '客户要求发票备注固定项目名称。',
    versionLabel: 'v1',
    allowedCapabilityIds: ['customer_service']
  });
  publishKnowledgeSourceVersion(store, publisher, {
    knowledgeSourceId: privateKnowledge.source.knowledgeSourceId,
    expectedLatestVersionNo: 1
  });
  assert.throws(() => createKnowledgeSource(store, editor, {
    sourceType: 'risk_case',
    scope: 'global',
    category: '风险案例',
    title: '机构不得发布全局风险案例',
    summary: '机构知识只能在本机构范围内使用。',
    allowedCapabilityIds: ['risk_monitoring'],
    versionLabel: 'v1'
  }), /KNOWLEDGE_GLOBAL_SCOPE_FORBIDDEN/);

  assert.throws(() => buildKnowledgeGroundingContext(store, otherTenantReader, {
    capabilityId: 'customer_service',
    sourceRefs: [{ knowledgeSourceId: privateKnowledge.source.knowledgeSourceId }]
  }), /KNOWLEDGE_SOURCE_NOT_FOUND/);
  assert.throws(() => buildKnowledgeGroundingContext(store, blockedReader, {
    enterpriseId: 'enterprise_a',
    capabilityId: 'customer_service',
    sourceRefs: [{ knowledgeSourceId: privateKnowledge.source.knowledgeSourceId }]
  }), /ENTERPRISE_NOT_FOUND/);
});

test('Knowledge OS marks expired or unpublished knowledge as not usable for AI answers', () => {
  const { store, editor, publisher, reader } = fixture();
  const expired = createKnowledgeSource(store, editor, {
    sourceType: 'tax_policy',
    scope: 'tenant',
    category: '财税政策',
    title: '已过期政策',
    summary: '该政策仅用于验证过期判断。',
    versionLabel: '2025',
    allowedCapabilityIds: ['filing_preparation'],
    effectiveFrom: '2025-01-01T00:00:00.000Z',
    expiresAt: '2025-12-31T23:59:59.000Z'
  });
  publishKnowledgeSourceVersion(store, publisher, {
    knowledgeSourceId: expired.source.knowledgeSourceId,
    expectedLatestVersionNo: 1
  });
  const draftOnly = createKnowledgeSource(store, editor, {
    sourceType: 'organization_sop',
    category: '机构SOP',
    title: '未发布 SOP',
    summary: '草稿不得作为 AI 回答依据。',
    versionLabel: 'draft',
    allowedCapabilityIds: ['filing_preparation']
  });

  const grounding = buildKnowledgeGroundingContext(store, reader, {
    asOf: '2026-07-07T00:00:00.000Z',
    purpose: 'customer_answer',
    capabilityId: 'filing_preparation',
    sourceRefs: [
      { knowledgeSourceId: expired.source.knowledgeSourceId },
      { knowledgeSourceId: draftOnly.source.knowledgeSourceId }
    ]
  });

  assert.equal(grounding.handoffRequired, true);
  assert.equal(grounding.needsReview, true);
  assert.deepEqual(grounding.references.map((item) => item.status).sort(), ['expired', 'unpublished']);
  assert.equal(grounding.contextSnippets.length, 0);
});

test('Knowledge OS binds knowledge to a business capability and blocks unbound grounding', () => {
  const { store, editor, publisher, reader } = fixture();
  const unbound = createKnowledgeSource(store, editor, {
    sourceType: 'organization_sop',
    category: '未绑定制度',
    title: '不得发布的未绑定知识',
    summary: '没有指定使用能力时必须保持草稿。'
  });
  assert.throws(() => publishKnowledgeSourceVersion(store, publisher, {
    knowledgeSourceId: unbound.source.knowledgeSourceId,
    expectedLatestVersionNo: 1
  }), /KNOWLEDGE_CAPABILITY_BINDING_REQUIRED/);
  const source = createKnowledgeSource(store, editor, {
    sourceType: 'historical_voucher',
    enterpriseId: 'enterprise_a',
    category: '历史凭证',
    title: '做账参考',
    summary: '只允许做账准备使用。',
    allowedCapabilityIds: ['bookkeeping_preparation'],
    humanConfirmationRequired: ['会计确认科目', '审核人员确认']
  });
  assert.throws(() => createKnowledgeSource(store, editor, {
    sourceType: 'historical_voucher',
    enterpriseId: 'enterprise_a',
    category: '收费规则',
    title: '收费读取凭证',
    summary: '禁止收费管理读取客户正式账务。',
    allowedCapabilityIds: ['fee_management']
  }), /KNOWLEDGE_CAPABILITY_SOURCE_TYPE_MISMATCH/);
  publishKnowledgeSourceVersion(store, publisher, {
    knowledgeSourceId: source.source.knowledgeSourceId,
    expectedLatestVersionNo: 1
  });
  const blocked = buildKnowledgeGroundingContext(store, reader, {
    enterpriseId: 'enterprise_a',
    capabilityId: 'fee_management',
    sourceRefs: [{ knowledgeSourceId: source.source.knowledgeSourceId }]
  });
  assert.equal(blocked.handoffRequired, true);
  assert.equal(blocked.references[0].reason, 'KNOWLEDGE_CAPABILITY_NOT_BOUND');
  const missingCapability = buildKnowledgeGroundingContext(store, reader, {
    enterpriseId: 'enterprise_a',
    sourceRefs: [{ knowledgeSourceId: source.source.knowledgeSourceId }]
  });
  assert.equal(missingCapability.handoffRequired, true);
  assert.equal(missingCapability.references[0].reason, 'KNOWLEDGE_CAPABILITY_REQUIRED');
  const allowed = buildKnowledgeGroundingContext(store, reader, {
    enterpriseId: 'enterprise_a',
    capabilityId: 'bookkeeping_preparation',
    sourceRefs: [{ knowledgeSourceId: source.source.knowledgeSourceId }]
  });
  assert.equal(allowed.handoffRequired, false);
  assert.deepEqual(allowed.references[0].allowedCapabilityIds, ['bookkeeping_preparation']);
});

test('Knowledge OS supports single-person publishing and preserves rollback and deprecation evidence', () => {
  const { store, editor, publisher } = fixture();
  const editorPublisher = context('tenant_a', 'user_editor_publisher', ['knowledge.edit', 'knowledge.publish'], ['enterprise_a']);
  const source = createKnowledgeSource(store, editorPublisher, {
    sourceType: 'organization_sop',
    category: '机构制度',
    title: '月结制度',
    summary: '第一版月结制度。',
    allowedCapabilityIds: ['customer_service']
  });
  const first = publishKnowledgeSourceVersion(store, editorPublisher, {
    knowledgeSourceId: source.source.knowledgeSourceId,
    expectedLatestVersionNo: 1
  });
  assert.equal(first.version.publishedBy, editorPublisher.actorUserId);
  const second = createKnowledgeSourceVersion(store, editor, {
    knowledgeSourceId: source.source.knowledgeSourceId,
    expectedLatestVersionNo: 1,
    summary: '第二版月结制度。'
  });
  const secondPublished = publishKnowledgeSourceVersion(store, publisher, {
    knowledgeSourceId: source.source.knowledgeSourceId,
    knowledgeVersionId: second.version.knowledgeVersionId,
    expectedLatestVersionNo: 2
  });
  const rolledBack = rollbackKnowledgeSourceVersion(store, publisher, {
    knowledgeSourceId: source.source.knowledgeSourceId,
    knowledgeVersionId: first.version.knowledgeVersionId,
    expectedLatestVersionNo: 2
  });
  assert.equal(secondPublished.version.status, 'superseded');
  assert.equal(rolledBack.version.versionNo, 1);
  assert.equal(rolledBack.source.publishedVersionId, first.version.knowledgeVersionId);
  const deprecated = deprecateKnowledgeSource(store, publisher, {
    knowledgeSourceId: source.source.knowledgeSourceId,
    expectedLatestVersionNo: 2,
    reason: '制度已由机构新制度替代。'
  });
  assert.equal(deprecated.source.status, 'deprecated');
  assert.equal(store.auditLogs.some((log) => log.action === 'knowledge_os:version_rolled_back'), true);
  assert.equal(store.auditLogs.some((log) => log.action === 'knowledge_os:source_deprecated'), true);
});

test('Knowledge OS links traceable references to AIArtifact without writing accounting facts', () => {
  const { store, editor, publisher, accountant } = fixture();
  const source = createKnowledgeSource(store, editor, {
    sourceType: 'historical_voucher',
    enterpriseId: 'enterprise_a',
    accountBookId: 'book_a',
    category: '历史凭证',
    title: '类似费用凭证',
    summary: '历史上同类费用计入管理费用，需人工复核。',
    versionLabel: 'case-001',
    allowedCapabilityIds: ['bookkeeping_preparation'],
    effectiveFrom: '2026-01-01T00:00:00.000Z'
  });
  publishKnowledgeSourceVersion(store, publisher, {
    knowledgeSourceId: source.source.knowledgeSourceId,
    expectedLatestVersionNo: 1
  });
  const artifact = createAIArtifact(store, accountant, {
    enterpriseId: 'enterprise_a',
    accountBookId: 'book_a',
    agentType: 'bookkeeping',
    outputType: 'voucher_draft',
    outputPayload: { voucherDraftId: 'voucher_draft_knowledge_001' },
    confidenceBasisPoints: 8800
  });

  const linked = attachKnowledgeReferencesToAIArtifact(store, accountant, {
    artifactId: artifact.artifactId,
    purpose: 'voucher_draft',
    capabilityId: 'bookkeeping_preparation',
    sourceRefs: [{ knowledgeSourceId: source.source.knowledgeSourceId }]
  });

  assert.equal(linked.grounding.handoffRequired, false);
  assert.equal(linked.artifact.outputPayload.knowledgeReferences.length, 1);
  assert.equal(linked.artifact.outputPayload.knowledgeReferences[0].knowledgeVersionId, source.version.knowledgeVersionId);
  assert.equal(linked.artifact.sourceRefs.some((ref) => ref.resourceType === 'knowledge_source_version'), true);
  assert.equal(store.knowledgeReferences.length, 1);
  assert.equal(store.auditLogs.some((log) => log.action === 'knowledge_os:ai_artifact_references_linked'), true);
  assert.equal(store.accounting?.voucherEntries?.length || 0, 0);
});

test('Knowledge OS sources, versions and references survive structured storage restart', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'knowledge-os-storage-'));
  const previousDriver = process.env.STORAGE_DRIVER;
  const previousPath = process.env.SQLITE_DATABASE_PATH;
  process.env.STORAGE_DRIVER = 'sqlite';
  process.env.SQLITE_DATABASE_PATH = path.join(tempDir, 'knowledge.sqlite');
  let storage;
  try {
    storage = createStoreStorage({ dataDir: tempDir });
    const store = createInitialStore();
    const organizationId = store.organizations[0].id;
    const enterpriseId = store.enterprises[0].id;
    const editor = context(organizationId, 'knowledge_editor', ['knowledge.edit'], [enterpriseId]);
    const publisher = context(organizationId, 'knowledge_publisher', ['knowledge.publish'], [enterpriseId]);
    const created = createKnowledgeSource(store, editor, {
      sourceType: 'organization_sop',
      category: '机构月结制度',
      title: '月结资料清单',
      summary: '每月收集银行流水、发票和回单后再进入会计处理。',
      allowedCapabilityIds: ['customer_service']
    });
    const published = publishKnowledgeSourceVersion(store, publisher, {
      knowledgeSourceId: created.source.knowledgeSourceId,
      expectedLatestVersionNo: 1
    });
    const grounding = recordKnowledgeReferences(store, {
      ...publisher,
      permissions: ['knowledge.publish', 'conversation.read']
    }, {
      purpose: 'knowledge_restart_test',
      capabilityId: 'customer_service',
      sourceRefs: [{ knowledgeSourceId: published.source.knowledgeSourceId }]
    });
    assert.equal(grounding.handoffRequired, false);
    await storage.write(store);
    storage.close();
    storage = createStoreStorage({ dataDir: tempDir });
    const reloaded = normalizeStore(await storage.read());
    assert.equal(reloaded.knowledgeSources.length, 1);
    assert.equal(reloaded.knowledgeSourceVersions.length, 1);
    assert.equal(reloaded.knowledgeSourceVersions[0].status, 'published');
    assert.equal(reloaded.knowledgeReferences.length, 1);
    assert.equal(reloaded.knowledgeReferences[0].purpose, 'knowledge_restart_test');
  } finally {
    storage?.close();
    if (previousDriver === undefined) delete process.env.STORAGE_DRIVER;
    else process.env.STORAGE_DRIVER = previousDriver;
    if (previousPath === undefined) delete process.env.SQLITE_DATABASE_PATH;
    else process.env.SQLITE_DATABASE_PATH = previousPath;
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

function capabilityForSourceType(sourceType) {
  return {
    tax_policy: ['filing_preparation'],
    organization_sop: ['customer_service'],
    customer_profile: ['customer_service'],
    historical_voucher: ['bookkeeping_preparation'],
    risk_case: ['risk_monitoring'],
    historical_communication: ['customer_service']
  }[sourceType];
}

function fixture() {
  const store = {
    organizations: [
      { id: 'tenant_a', status: 'active' },
      { id: 'tenant_b', status: 'active' }
    ],
    enterprises: [
      { id: 'enterprise_a', organizationId: 'tenant_a', status: 'active' },
      { id: 'enterprise_b', organizationId: 'tenant_b', status: 'active' }
    ],
    auditLogs: [],
    accounting: { voucherEntries: [] }
  };
  return {
    store,
    editor: context('tenant_a', 'user_editor', ['knowledge.edit'], ['enterprise_a']),
    publisher: context('tenant_a', 'user_publisher', ['knowledge.publish'], ['enterprise_a']),
    reader: context('tenant_a', 'user_reader', ['conversation.read'], ['enterprise_a']),
    accountant: context('tenant_a', 'user_accountant', ['conversation.read'], ['enterprise_a']),
    blockedReader: context('tenant_a', 'user_blocked', ['conversation.read'], []),
    otherTenantReader: context('tenant_b', 'user_other', ['conversation.read'], ['enterprise_b'])
  };
}

function context(organizationId, actorUserId, permissions, allowedEnterpriseIds) {
  return {
    organizationId,
    actorUserId,
    roles: [],
    permissions,
    allowedEnterpriseIds,
    requestId: `${actorUserId}_request`
  };
}
