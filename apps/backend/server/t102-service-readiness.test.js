import test from 'node:test';
import assert from 'node:assert/strict';
import { createInitialStore } from './logic.js';
import { buildTrustedAccessContext } from './security/access-context.js';
import { listBusinessCapabilities } from './agents/fixed-agent-registry.js';

test('启用开关与知识就绪分开，不把无知识目录标为AI已就绪', () => {
  const store = createInitialStore();
  const actor = store.users.find((user) => user.roles?.includes('organization_admin'));
  const context = buildTrustedAccessContext(store, actor);
  const before = JSON.stringify(store.settings?.t80);
  const capability = listBusinessCapabilities(store, context).find((item) => item.id === 'customer_service');
  assert.equal(capability.aiReadiness, 'safely_disabled_pending_published_knowledge');
  assert.equal(JSON.stringify(store.settings?.t80), before, '读取目录不初始化配置或发布草稿');
});
test('无机构上下文不借用其他机构的服务就绪事实', () => {
  const store = createInitialStore();
  const capabilities = listBusinessCapabilities(store, {});
  assert.equal(capabilities.find((item) => item.id === 'customer_service').aiReadiness, 'unknown');
});

test('服务目录只读取生效配置，忽略未发布草稿', async () => {
  const { initializeT80TenantConfiguration } = await import('./t80/standard-configuration.js');
  const store = createInitialStore();
  const actor = store.users.find((user) => user.roles?.includes('organization_admin'));
  const context = buildTrustedAccessContext(store, actor);
  initializeT80TenantConfiguration(store, context.organizationId, actor.id);
  const before = listBusinessCapabilities(store, context).map((item) => item.aiReadiness);
  store.settings.t80.tenants[context.organizationId].draft = {
    platformWorkflowVersionId: 'unpublished-invalid-version',
    platformAgentConfigVersionId: 'unpublished-invalid-version'
  };
  assert.deepEqual(listBusinessCapabilities(store, context).map((item) => item.aiReadiness), before);
});

test('PostgreSQL服务目录读取可信平台知识，不能只看租户局部数据', async () => {
  const { PostgresConfigurationService } = await import('./configuration/postgres-service.js');
  const store = createInitialStore();
  const actor = store.users.find((user) => user.roles?.includes('organization_admin'));
  let platformReads = 0;
  const service = new PostgresConfigurationService({
    async loadControlPlane() { return store; },
    async appendAudits() {},
    async loadPlatformGlobalKnowledge() { platformReads += 1; return []; }
  }, { async authenticate() { return { actor, session: { id: 't102-readiness-session', authenticationLevel: 'full' } }; } });
  await service.execute('synthetic-local-token', 'listAgents');
  assert.equal(platformReads, 1);
});
