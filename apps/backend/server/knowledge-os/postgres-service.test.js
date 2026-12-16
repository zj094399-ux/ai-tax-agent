import test from 'node:test';
import assert from 'node:assert/strict';
import { PostgresKnowledgeGovernanceService } from './postgres-service.js';

test('PostgreSQL knowledge governance service uses authenticated tenant scope and supports single-person publishing', async () => {
  const store = fixtureStore();
  const repository = new MemoryRepository(store);
  const service = new PostgresKnowledgeGovernanceService(repository, new AuthService());

  const created = await service.execute('editor-token', 'create', {
    sourceType: 'organization_sop',
    category: '月结规范',
    title: '资料催收标准',
    summary: '收到银行流水、发票和回单后，由会计确认资料完整性。',
    allowedCapabilityIds: ['customer_service']
  });
  assert.equal(created.source.organizationId, 'tenant_a');
  assert.equal(repository.persisted.length, 1);

  const published = await service.execute('editor-token', 'publish', {
    knowledgeSourceId: created.source.knowledgeSourceId,
    expectedLatestVersionNo: 1
  });
  assert.equal(published.source.status, 'published');
  assert.equal(published.version.publishedBy, 'user_editor');
  const listed = await service.execute('publisher-token', 'list');
  assert.equal(listed.total, 1);
  assert.equal(listed.sources[0].versions[0].status, 'published');
});

test('PostgreSQL knowledge governance service never lets an operator write another enterprise knowledge source', async () => {
  const store = fixtureStore();
  const service = new PostgresKnowledgeGovernanceService(new MemoryRepository(store), new AuthService());
  await assert.rejects(
    () => service.execute('operator-token', 'create', {
      sourceType: 'customer_profile',
      enterpriseId: 'enterprise_b',
      category: '客户资料',
      title: '越权客户资料',
      summary: '不应允许创建。'
    }),
    /ENTERPRISE_NOT_FOUND/
  );
});

test('PostgreSQL knowledge governance service denies list access without an explicit read permission', async () => {
  const store = fixtureStore();
  store.knowledgeSources.push({
    knowledgeSourceId: 'source_internal',
    organizationId: 'tenant_a',
    enterpriseId: '',
    status: 'published',
    title: '机构内部制度'
  });
  const service = new PostgresKnowledgeGovernanceService(new MemoryRepository(store), new AuthService());
  await assert.rejects(
    () => service.execute('no-read-token', 'list', {}),
    /PERMISSION_DENIED/
  );
});

class MemoryRepository {
  constructor(store) {
    this.store = store;
    this.persisted = [];
  }
  async loadStore() { return this.store; }
  async persist(before, after, context) {
    this.persisted.push({ before, after, context });
  }
}

class AuthService {
  async authenticate(token) {
    const actors = {
      'editor-token': actor('user_editor', ['knowledge.edit', 'knowledge.publish']),
      'publisher-token': actor('user_publisher', ['knowledge.publish', 'conversation.read']),
      'operator-token': actor('user_operator', ['knowledge.edit']),
      'no-read-token': actor('user_no_read', ['audit.read'])
    };
    const current = actors[token];
    return current ? { actor: current, session: { id: `session_${current.id}`, authenticationLevel: 'full' } } : null;
  }
}

function fixtureStore() {
  return {
    organizations: [{ id: 'tenant_a', status: 'active' }],
    enterprises: [
      { id: 'enterprise_a', organizationId: 'tenant_a', status: 'active' },
      { id: 'enterprise_b', organizationId: 'tenant_a', status: 'active' }
    ],
    userEnterpriseAccess: [
      { organizationId: 'tenant_a', userId: 'user_editor', enterpriseId: 'enterprise_a' },
      { organizationId: 'tenant_a', userId: 'user_publisher', enterpriseId: 'enterprise_a' },
      { organizationId: 'tenant_a', userId: 'user_operator', enterpriseId: 'enterprise_a' },
      { organizationId: 'tenant_a', userId: 'user_no_read', enterpriseId: 'enterprise_a' }
    ],
    knowledgeSources: [],
    knowledgeSourceVersions: [],
    knowledgeReferences: [],
    auditLogs: []
  };
}

function actor(id, permissions) {
  return {
    id,
    organizationId: 'tenant_a',
    status: 'active',
    roles: ['finance_operator'],
    permissions,
    mustChangePassword: false
  };
}
