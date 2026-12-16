import test from 'node:test';
import assert from 'node:assert/strict';
import { PostgresPlatformService } from './platform/postgres-service.js';

test('native PostgreSQL formal plan upsert binds the organization and activates its fixed cycle credits atomically', async () => {
  const repository = new FakeCreditRepository();
  const service = new PostgresPlatformService(repository, platformAuth());

  const result = await service.upsertPlan('token', {
    id: 'plan_pro',
    organizationId: 'org_a',
    name: 'Pro',
    cycleCredits: 5000,
    cycleRollover: false,
    staffLimit: 5,
    enterpriseLimit: 100,
    status: 'active',
    billingEffectiveAt: new Date(Date.now() - 60_000).toISOString(),
    timeZone: 'Asia/Shanghai'
  });

  assert.equal(result.plan.name, 'Pro');
  assert.equal(result.binding.organizationId, 'org_a');
  assert.equal(result.binding.planId, 'plan_pro');
  assert.equal(result.binding.billingStatus, 'active');
  assert.equal(repository.store.tenantCreditPeriods.length, 1);
  assert.equal(repository.store.tenantCreditBatches[0].grantedCredits, 5000);
  assert.equal(repository.persistCount, 1);
});

test('native PostgreSQL platform service exposes the T81 credit lifecycle without aggregate-store fallback', async () => {
  const repository = new FakeCreditRepository();
  const auth = {
    async authenticate() {
      return {
        actor: {
          id: 'platform_admin',
          organizationId: 'platform_org',
          roles: ['system_admin'],
          permissions: [],
          mustChangePassword: false
        },
        session: { id: 'session_platform', authenticationLevel: 'full' }
      };
    }
  };
  const service = new PostgresPlatformService(repository, auth);
  const effectiveAt = new Date(Date.now() - 60_000).toISOString();

  const activation = await service.activateCredits('token', {
    organizationId: 'org_a',
    planId: 'plan_default',
    billingEffectiveAt: effectiveAt,
    timeZone: 'Asia/Shanghai'
  });
  assert.equal(activation.binding.billingStatus, 'active');

  await service.topUpCredits('token', {
    organizationId: 'org_a',
    credits: 100,
    reason: 'native PG synthetic top-up',
    idempotencyKey: 't81:pg:topup'
  });
  const summary = await service.creditSummary('token', { organizationId: 'org_a' });
  assert.equal(summary.availableCredits, 1100);
  assert.equal(summary.planId, 'plan_default');
  assert.deepEqual(summary.userLimits, []);

  const ledger = await service.creditLedger('token', { organizationId: 'org_a' });
  assert.equal(ledger.items.filter((item) => item.action === 'cycle_granted').length, 1);
  assert.equal(ledger.items.filter((item) => item.action === 'top_up_granted').length, 1);
  assert.equal(repository.persistCount, 3);
});

test('platform-only unknown resolution persists consumed and released-safe outcomes with reasons', async () => {
  const repository = new FakeCreditRepository();
  repository.store.enterprises.push({ id: 'ent_a', organizationId: 'org_a', status: 'active' });
  repository.store.taxTasks = [{
    id: 'root_unknown_consumed',
    organizationId: 'org_a',
    enterpriseId: 'ent_a',
    status: 'created'
  }];
  repository.store.tenantCreditBatches.push(
    creditBatch('batch_unknown_consumed'),
    creditBatch('batch_unknown_released')
  );
  repository.store.tenantCreditReservations.push(
    unknownReservation('reservation_unknown_consumed', 'root_unknown_consumed', 'batch_unknown_consumed'),
    unknownReservation('reservation_unknown_released', 'root_unknown_released', 'batch_unknown_released')
  );
  const service = new PostgresPlatformService(repository, platformAuth());

  const consumed = await service.resolveUnknownCredits('token', {
    organizationId: 'org_a',
    rootTaskId: 'root_unknown_consumed',
    resolution: 'consumed',
    linkedTaskId: 'root_unknown_consumed',
    reason: '人工核对确认任务已创建'
  });
  assert.equal(consumed.reservation.status, 'consumed');
  assert.equal(consumed.reservation.reason, '人工核对确认任务已创建');

  const released = await service.resolveUnknownCredits('token', {
    organizationId: 'org_a',
    rootTaskId: 'root_unknown_released',
    resolution: 'released_safe',
    reason: '人工核对确认外部调用未发生'
  });
  assert.equal(released.reservation.status, 'released_safe');
  assert.equal(released.reservation.reason, '人工核对确认外部调用未发生');
  assert.deepEqual(
    repository.store.tenantCreditLedger.slice(-2).map((item) => item.action),
    ['consumed', 'released_safe']
  );
  assert.equal(repository.persistCount, 2);
});

test('T81 unknown resolution route and OpenAPI remain platform-scoped contracts', async () => {
  const serverSource = await import('node:fs/promises').then(({ readFile }) => (
    readFile(new URL('./index.js', import.meta.url), 'utf8')
  ));
  assert.match(serverSource, /"\/api\/platform\/credits\/unknown\/resolve":\s*"resolveUnknownCredits"/);
  assert.match(serverSource, /url\.pathname === "\/api\/platform\/credits\/unknown\/resolve"/);
});

function platformAuth() {
  return {
    async authenticate() {
      return {
        actor: {
          id: 'platform_admin',
          organizationId: 'platform_org',
          roles: ['system_admin'],
          permissions: [],
          mustChangePassword: false
        },
        session: { id: 'session_platform', authenticationLevel: 'full' }
      };
    }
  };
}

function creditBatch(id) {
  return {
    id,
    organizationId: 'org_a',
    periodId: null,
    source: 'top_up',
    idempotencyKey: `topup:${id}`,
    grantedCredits: 1,
    remainingCredits: 1,
    reservedCredits: 1,
    effectiveAt: '2026-08-01T00:00:00.000Z',
    expiresAt: '2099-12-31T23:59:59.000Z',
    createdAt: '2026-08-01T00:00:00.000Z',
    updatedAt: '2026-08-01T00:00:00.000Z'
  };
}

function unknownReservation(id, rootTaskId, batchId) {
  return {
    id,
    organizationId: 'org_a',
    enterpriseId: 'ent_a',
    periodId: null,
    rootTaskId,
    linkedTaskId: null,
    actorUserId: 'user_a',
    idempotencyKey: `root:${rootTaskId}`,
    taskCreatedAt: '2026-08-01T00:00:00.000Z',
    credits: 1,
    status: 'unknown',
    allocations: [{ batchId, credits: 1 }],
    reason: 'postgres_orchestration_commit_status_unknown',
    createdAt: '2026-08-01T00:00:00.000Z',
    updatedAt: '2026-08-01T00:00:00.000Z'
  };
}

class FakeCreditRepository {
  constructor() {
    this.persistCount = 0;
    this.store = {
      organizations: [
        { id: 'platform_org', status: 'active' },
        { id: 'org_a', status: 'active' }
      ],
      enterprises: [],
      users: [],
      sessions: [],
      platformPlans: [{
        id: 'plan_default',
        name: '默认套餐',
        status: 'active',
        enabledAgentIds: ['invoice-agent'],
        workflowIds: ['invoice_application_review'],
        knowledgeCollectionIds: ['platform-common-knowledge-v1'],
        cycleCredits: 1000,
        cycleRollover: false,
        staffLimit: 5,
        enterpriseLimit: 100
      }],
      tenantPlanBindings: [],
      tenantCreditPeriods: [],
      tenantCreditBatches: [],
      tenantCreditUserLimits: [],
      tenantCreditReservations: [],
      tenantCreditLedger: [],
      externalProviderCostRecords: [],
      auditLogs: [],
      settings: {}
    };
  }

  async loadControlPlane() {
    return structuredClone(this.store);
  }

  async persistControlPlane(_before, after) {
    this.persistCount += 1;
    this.store = structuredClone(after);
  }

  async appendAudits() {}
}
