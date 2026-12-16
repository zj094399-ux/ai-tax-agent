import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { PostgresTenantCreditService } from './billing/postgres-service.js';
import {
  activateTenantCreditBilling,
  ensureCurrentCreditPeriod
} from './billing/credits.js';
import { createInitialStore } from './logic.js';

test('postgres tenant credit service persists period grants and trusts authenticated tenant scope', async () => {
  const store = activeCreditStore();
  const repository = memoryRepository(store);
  const service = new PostgresTenantCreditService(repository, authFor(store, 'user_admin'));

  const summary = await service.summary('token', { organizationId: 'tenant_demo' });
  assert.equal(summary.ok, true);
  assert.equal(summary.availableCredits, 1000);
  assert.deepEqual(summary.userLimits.map((item) => item.userId), [
    'user_admin',
    'user_service'
  ]);
  assert.equal(repository.persisted, 1);

  await assert.rejects(
    service.summary('token', { organizationId: 'tenant_other' }),
    (error) => error.code === 'T81_TENANT_SCOPE_DENIED'
  );
  assert.deepEqual(repository.loadedOrganizationIds, ['tenant_demo']);
});

test('postgres tenant credit service limits org mutations and workbench projection by role', async () => {
  const store = activeCreditStore();
  ensureCurrentCreditPeriod(store, platformContext(), {
    organizationId: 'tenant_demo',
    now: '2026-08-02T00:00:00.000Z'
  });
  const repository = memoryRepository(store);
  const adminService = new PostgresTenantCreditService(repository, authFor(store, 'user_admin'));
  const limit = await adminService.setUserLimit('token', {
    organizationId: 'tenant_demo',
    userId: 'user_service',
    limit: 7,
    now: '2026-08-02T00:00:01.000Z'
  });
  assert.equal(limit.userLimit.limit, 7);

  const staffService = new PostgresTenantCreditService(repository, authFor(store, 'user_service'));
  const me = await staffService.me('token', { organizationId: 'tenant_demo' });
  assert.deepEqual(me, {
    ok: true,
    organizationId: 'tenant_demo',
    userId: 'user_service',
    status: 'active',
    limit: 7,
    used: 0,
    remaining: 7
  });
  await assert.rejects(
    staffService.setUserLimit('token', { userId: 'user_service', limit: 9 }),
    (error) => error.code === 'T81_ORGANIZATION_ADMIN_REQUIRED'
  );

  const customerService = new PostgresTenantCreditService(repository, authFor(store, 'user_customer_yunfan'));
  await assert.rejects(
    customerService.me('token', {}),
    (error) => error.code === 'T81_USER_USAGE_ACCESS_DENIED'
  );
});

test('postgres tenant credit routes dispatch before the aggregate postgres rejection boundary', () => {
  const source = fs.readFileSync(new URL('./index.js', import.meta.url), 'utf8');
  const dispatch = source.indexOf('handlePostgresTenantCreditApi(req, res, url, body)');
  const fallback = source.indexOf('POSTGRES_ROUTE_NOT_MIGRATED', dispatch);
  assert.notEqual(dispatch, -1);
  assert.notEqual(fallback, -1);
  assert.equal(dispatch < fallback, true);
  assert.match(source, /"\/api\/org\/credits\/summary": "summary"/);
  assert.match(source, /"\/api\/workbench\/credits\/me": "me"/);
});

function activeCreditStore() {
  const store = createInitialStore();
  store.platformPlans.push({
    id: 'plan_t81_native',
    name: 'T81 PostgreSQL 套餐',
    status: 'active',
    cycleCredits: 1000,
    cycleRollover: false,
    staffLimit: 5,
    enterpriseLimit: 100,
    enabledAgentIds: ['invoice-agent', 'bookkeeping-agent'],
    workflowIds: ['invoice_application_review', 'bookkeeping_review_posting'],
    knowledgeCollectionIds: ['platform-common-knowledge-v1']
  });
  activateTenantCreditBilling(store, platformContext(), {
    organizationId: 'tenant_demo',
    planId: 'plan_t81_native',
    billingEffectiveAt: '2026-07-31T00:00:00.000Z',
    now: '2026-07-31T00:00:00.000Z'
  });
  return store;
}

function memoryRepository(initialStore) {
  return {
    store: structuredClone(initialStore),
    persisted: 0,
    loadedOrganizationIds: [],
    async loadTenantCredits(organizationId) {
      this.loadedOrganizationIds.push(organizationId);
      return structuredClone(this.store);
    },
    async persistTenantCredits(_before, after) {
      this.persisted += 1;
      this.store = structuredClone(after);
    }
  };
}

function authFor(store, userId) {
  return {
    async authenticate() {
      const actor = structuredClone(store.users.find((item) => item.id === userId));
      return { actor, session: { id: `session_${userId}`, authenticationLevel: 'full' } };
    }
  };
}

function platformContext() {
  return {
    actorUserId: 'user_platform_admin',
    organizationId: 'tenant_demo',
    roles: ['system_admin']
  };
}
