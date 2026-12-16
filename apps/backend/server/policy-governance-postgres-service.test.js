import test from 'node:test';
import assert from 'node:assert/strict';
import { PostgresConfigurationService } from './configuration/postgres-service.js';

test('postgres configuration service persists tenant policy tasks and denies finance operator publication', async () => {
  const repository = new MemoryRepository();
  const admin = service(repository, actor('admin', ['organization_admin']));
  const listed = await admin.execute('token', 'listPolicyUpdates', {});
  assert.equal(listed.ok, true);
  assert.equal(listed.tasks.length, 3);
  assert.equal(repository.persisted, 0);
  assert.equal(repository.audits.length, 1);

  const collected = await admin.execute('token', 'runPolicyUpdate', {
    taskId: listed.tasks[0].id,
    version: listed.tasks[0].version
  });
  assert.equal(collected.ok, false);
  assert.equal(collected.task.status, 'collection_failed');
  assert.equal(repository.persisted, 1);
  assert.equal(repository.state.settings.policyGovernance.tasks.length, 3);

  const finance = service(repository, actor('finance', ['finance_operator']));
  await assert.rejects(
    () => finance.execute('token', 'reviewPolicyUpdate', {
      taskId: collected.task.id,
      version: collected.task.version,
      action: 'reject',
      reviewNote: '无权发布'
    }),
    (error) => error.code === 'PERMISSION_DENIED'
  );
});

function service(repository, authenticatedActor) {
  return new PostgresConfigurationService(repository, {
    async authenticate() {
      return {
        actor: authenticatedActor,
        session: { id: `session_${authenticatedActor.id}`, authenticationLevel: 'full' }
      };
    }
  });
}
function actor(id, roles) {
  return {
    id,
    organizationId: 'org_policy',
    tenantId: 'org_policy',
    status: 'active',
    roles,
    mustChangePassword: false
  };
}
class MemoryRepository {
  constructor() {
    this.persisted = 0;
    this.audits = [];
    this.state = {
      organizations: [{ id: 'org_policy', status: 'active' }],
      enterprises: [],
      users: [],
      userEnterpriseAccess: [],
      settings: {},
      settingsVersion: 1,
      auditLogs: []
    };
  }
  async loadControlPlane() {
    return structuredClone(this.state);
  }
  async persistControlPlane(_before, after) {
    this.persisted += 1;
    this.state = structuredClone(after);
  }
  async appendAudits(rows) {
    this.audits.push(...structuredClone(rows));
  }
}

