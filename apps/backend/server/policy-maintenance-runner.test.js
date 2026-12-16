import test from 'node:test';
import assert from 'node:assert/strict';
import { runPostgresPolicyMaintenance } from './integrations/policy-maintenance-runner.js';

test('PostgreSQL policy maintenance collects platform tasks and persists them without auto publishing', async () => {
  const organizationId = 'platform_org';
  const actorId = 'platform_admin';
  const initial = {
    organizations: [{ id: organizationId, name: '平台运营', status: 'active' }],
    users: [{ id: actorId, organizationId, tenantId: organizationId, status: 'active', roles: ['system_admin'] }],
    settings: {},
    settingsVersion: null,
    auditLogs: []
  };
  const repository = {
    persisted: null,
    async loadControlPlane(requestedOrganizationId = '') {
      const value = structuredClone(initial);
      if (requestedOrganizationId) value.settingsOwnerOrganizationId = requestedOrganizationId;
      return value;
    },
    async persistControlPlane(before, after) {
      this.persisted = { before, after: structuredClone(after) };
    }
  };
  const result = await runPostgresPolicyMaintenance(repository, {
    env: { SEARCH_EXECUTION_ENABLED: 'false' }
  });

  assert.equal(result.ok, true);
  assert.equal(result.organizationId, organizationId);
  assert.equal(result.collected, 3);
  assert.equal(result.published, 0);
  assert.ok(repository.persisted);
  const tasks = repository.persisted.after.settings.policyGovernance.tasks;
  assert.equal(tasks.length, 3);
  assert.ok(tasks.every((item) => item.status === 'collection_failed'));
  assert.ok(tasks.every((item) => !item.publishedAt));
  assert.equal(repository.persisted.after.settingsOwnerOrganizationId, organizationId);
  assert.equal(repository.persisted.after.settingsUpdatedBy, actorId);
});

test('PostgreSQL policy maintenance fails closed when no active platform operator exists', async () => {
  const repository = {
    persisted: false,
    async loadControlPlane() {
      return { organizations: [], users: [], settings: {}, auditLogs: [] };
    },
    async persistControlPlane() { this.persisted = true; }
  };
  const result = await runPostgresPolicyMaintenance(repository, {});
  assert.deepEqual(result, { ok: false, reason: 'PLATFORM_POLICY_OPERATOR_NOT_FOUND' });
  assert.equal(repository.persisted, false);
});
