import test from 'node:test';
import assert from 'node:assert/strict';
import { createInitialStore, getActor } from './logic.js';
import { PostgresConfigurationService } from './configuration/postgres-service.js';

test('PostgreSQL configuration service exposes safe search status and persists rejected tests with audit', async () => {
  const previousExecution = process.env.SEARCH_EXECUTION_ENABLED;
  process.env.SEARCH_EXECUTION_ENABLED = 'false';
  const store = createInitialStore();
  const repository = memoryRepository(store);
  const service = new PostgresConfigurationService(
    repository,
    authService(getActor(store, 'user_admin'))
  );

  try {
    const status = await service.execute('token', 'getSearchIntegrationStatus');
    assert.equal(status.ok, true);
    assert.equal(status.state, 'disabled');
    assert.equal(status.executionEnabled, false);
    assert.equal(JSON.stringify(status).includes('apiKey'), false);

    const rejected = await service.execute('token', 'testSearchIntegration', {
      query: '查询手机号 13800138000 的政策记录'
    });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.error, 'SEARCH_TEST_QUERY_SENSITIVE');
    assert.equal(repository.persisted, 1);
    assert.equal(
      repository.latest.auditLogs.some((item) => item.action === 'integration:search_test_rejected'),
      true
    );
  } finally {
    restoreEnv('SEARCH_EXECUTION_ENABLED', previousExecution);
  }
});

test('PostgreSQL configuration service denies search governance to a finance operator', async () => {
  const store = createInitialStore();
  const repository = memoryRepository(store);
  const service = new PostgresConfigurationService(
    repository,
    authService(getActor(store, 'user_service'))
  );

  await assert.rejects(
    () => service.execute('token', 'getSearchIntegrationStatus'),
    (error) => error?.code === 'PERMISSION_DENIED' && error?.httpStatus === 403
  );
  assert.equal(repository.persisted, 0);
});

function memoryRepository(store) {
  return {
    latest: structuredClone(store),
    persisted: 0,
    async loadControlPlane() {
      return structuredClone(this.latest);
    },
    async persistControlPlane(_before, after) {
      this.persisted += 1;
      this.latest = structuredClone(after);
    },
    async appendAudits() {}
  };
}

function authService(actor) {
  return {
    async authenticate() {
      return {
        actor,
        session: { id: `session_${actor.id}`, authenticationLevel: 'full' }
      };
    }
  };
}

function restoreEnv(name, value) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
