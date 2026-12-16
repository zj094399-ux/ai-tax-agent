import test from 'node:test';
import assert from 'node:assert/strict';
import { persistUnknownRootCredit } from './billing/postgres-credit-recovery.js';

const CONTEXT = Object.freeze({
  organizationId: 'org_a',
  actorUserId: 'customer_a',
  roles: ['enterprise_user']
});

test('credit recovery uses the credit-only path only when no task or provider cost exists', async () => {
  const baseline = reservedBaseline();
  let creditWrites = 0;
  const recovered = await persistUnknownRootCredit({
    repository: {
      async persistPreOrchestrationCreditReservation(before, after) {
        creditWrites += 1;
        assert.equal(before.tenantCreditReservations[0].status, 'reserved');
        assert.equal(after.tenantCreditReservations[0].status, 'unknown');
      },
      async persistOrchestration() {
        throw new Error('task recovery must not run without task evidence');
      }
    },
    persistedBaseline: baseline,
    attemptedStore: structuredClone(baseline),
    context: CONTEXT,
    preparedRoot: preparedRoot(),
    reason: 'no_task_or_provider_cost'
  });

  assert.equal(creditWrites, 1);
  assert.equal(recovered.tenantCreditReservations[0].status, 'unknown');
  assert.equal(recovered.tenantCreditReservations[0].linkedTaskId, null);
  assert.equal(recovered.taxTasks.length, 0);
  assert.equal(recovered.externalProviderCostRecords.length, 0);
});

test('credit recovery persists only the sanitized root task, its events, costs and unknown facts', async () => {
  const baseline = reservedBaseline();
  const attemptedStore = structuredClone(baseline);
  attemptedStore.sessions[0].messages.push({ role: 'user', content: '不得进入恢复事务的客户原文' });
  attemptedStore.businessObjects.push({ id: 'unrelated_business_object', payload: { secret: true } });
  attemptedStore.taxTasks.push(attemptedTask());
  attemptedStore.taxTasks.push({
    ...attemptedTask(),
    id: 'unrelated_task',
    idempotencyKey: 'chat:conversation_a:unrelated_task'
  });
  attemptedStore.taxTaskEvents.push({
    id: 'event_root_a_created',
    taxTaskId: 'root_a',
    organizationId: 'org_a',
    enterpriseId: 'enterprise_a',
    actorUserId: 'customer_a',
    action: 'created',
    before: null,
    after: { status: 'created', customerContent: 'secret' },
    createdAt: '2026-08-02T00:00:00.000Z'
  });
  attemptedStore.taxTaskEvents.push({
    id: 'event_unrelated_task_created',
    taxTaskId: 'unrelated_task',
    organizationId: 'org_a',
    enterpriseId: 'enterprise_a',
    actorUserId: 'customer_a',
    action: 'created',
    before: null,
    after: { status: 'created' },
    createdAt: '2026-08-02T00:00:00.000Z'
  });
  attemptedStore.externalProviderCostRecords.push({
    id: 'provider_cost_root_a',
    organizationId: 'org_a',
    enterpriseId: 'enterprise_a',
    taskId: 'root_a',
    provider: 'local-fake-deepseek',
    capability: 'intent_classification',
    outcome: 'succeeded',
    units: 1,
    costMicros: 7,
    fallbackResult: '',
    createdBy: 'customer_a',
    createdAt: '2026-08-02T00:00:00.000Z',
    prompt: 'secret'
  });
  attemptedStore.externalProviderCostRecords.push({
    id: 'provider_cost_unrelated_task',
    organizationId: 'org_a',
    enterpriseId: 'enterprise_a',
    taskId: 'unrelated_task',
    provider: 'local-fake-deepseek',
    capability: 'intent_classification',
    outcome: 'succeeded',
    units: 1,
    costMicros: 99,
    fallbackResult: '',
    createdBy: 'customer_a',
    createdAt: '2026-08-02T00:00:00.000Z'
  });
  let orchestrationWrites = 0;
  const recovered = await persistUnknownRootCredit({
    repository: {
      async persistPreOrchestrationCreditReservation() {
        throw new Error('credit-only recovery must not run when a root task exists');
      },
      async persistOrchestration(before, after) {
        orchestrationWrites += 1;
        assert.equal(before.tenantCreditReservations[0].status, 'reserved');
        assert.equal(after.tenantCreditReservations[0].status, 'unknown');
      }
    },
    persistedBaseline: baseline,
    attemptedStore,
    context: CONTEXT,
    preparedRoot: preparedRoot(),
    reason: 'final_persist_failed'
  });

  assert.equal(orchestrationWrites, 1);
  assert.equal(recovered.tenantCreditReservations[0].linkedTaskId, 'root_a');
  assert.equal(recovered.taxTasks.length, 1);
  assert.equal(recovered.taxTasks[0].id, 'root_a');
  assert.equal(recovered.taxTasks[0].sourceMessage, '');
  assert.equal(recovered.taxTasks[0].summary, '任务创建后的最终持久化失败，等待人工核对。');
  assert.equal('payload' in recovered.taxTasks[0], false);
  assert.deepEqual(recovered.taxTaskEvents[0].after, { status: 'created' });
  assert.equal(recovered.externalProviderCostRecords.length, 1);
  assert.equal(recovered.externalProviderCostRecords[0].taskId, 'root_a');
  assert.equal('prompt' in recovered.externalProviderCostRecords[0], false);
  assert.deepEqual(recovered.sessions, baseline.sessions);
  assert.deepEqual(recovered.businessObjects, baseline.businessObjects);
  assert.equal(JSON.stringify(recovered).includes('不得进入恢复事务的客户原文'), false);
  assert.equal(JSON.stringify(recovered).includes('客户原始摘要不得进入恢复事务'), false);
});

test('task recovery transaction failure propagates and never falls back to credit-only success', async () => {
  const baseline = reservedBaseline();
  const attemptedStore = structuredClone(baseline);
  attemptedStore.taxTasks.push(attemptedTask());
  let creditWrites = 0;

  await assert.rejects(
    persistUnknownRootCredit({
      repository: {
        async persistPreOrchestrationCreditReservation() { creditWrites += 1; },
        async persistOrchestration() {
          const error = new Error('RECOVERY_TX_FAILED');
          error.code = 'RECOVERY_TX_FAILED';
          throw error;
        }
      },
      persistedBaseline: baseline,
      attemptedStore,
      context: CONTEXT,
      preparedRoot: preparedRoot(),
      reason: 'final_persist_failed'
    }),
    { code: 'RECOVERY_TX_FAILED' }
  );
  assert.equal(creditWrites, 0);
  assert.equal(baseline.tenantCreditReservations[0].status, 'reserved');
});

function preparedRoot() {
  return {
    rootTaskId: 'root_a',
    idempotencyKey: 'chat:conversation_a:root_a',
    credit: {
      billingApplied: true,
      reservation: { id: 'reservation_root_a' }
    }
  };
}

function attemptedTask() {
  return {
    id: 'root_a',
    organizationId: 'org_a',
    enterpriseId: 'enterprise_a',
    type: 'consultation',
    title: '恢复用虚构任务',
    summary: '客户原始摘要不得进入恢复事务',
    status: 'created',
    statusLabel: '已登记',
    source: 'local_test',
    sourceMessage: '不得进入恢复事务的客户原文',
    payload: { customerContent: 'secret' },
    createdBy: 'customer_a',
    idempotencyKey: 'chat:conversation_a:root_a',
    version: 1,
    createdAt: '2026-08-02T00:00:00.000Z',
    updatedAt: '2026-08-02T00:00:00.000Z'
  };
}

function reservedBaseline() {
  return {
    sessions: [{
      id: 'conversation_a', organizationId: 'org_a', enterpriseId: 'enterprise_a', messages: []
    }],
    businessObjects: [],
    taxTasks: [],
    taxTaskEvents: [],
    tenantCreditPeriods: [],
    tenantCreditBatches: [{
      id: 'batch_a', organizationId: 'org_a', periodId: null,
      source: 'top_up', idempotencyKey: 'batch_a', grantedCredits: 1,
      remainingCredits: 1, reservedCredits: 1, status: 'active',
      effectiveAt: '2026-08-01T00:00:00.000Z', expiresAt: null,
      createdAt: '2026-08-01T00:00:00.000Z', updatedAt: '2026-08-02T00:00:00.000Z'
    }],
    tenantCreditUserLimits: [],
    tenantCreditReservations: [{
      id: 'reservation_root_a', organizationId: 'org_a', enterpriseId: 'enterprise_a',
      periodId: null, rootTaskId: 'root_a', linkedTaskId: null, actorUserId: 'customer_a',
      idempotencyKey: 'chat:conversation_a:root_a', taskCreatedAt: '2026-08-02T00:00:00.000Z',
      credits: 1, status: 'reserved', attemptCount: 1,
      allocations: [{ batchId: 'batch_a', credits: 1 }], reason: '',
      createdAt: '2026-08-02T00:00:00.000Z', updatedAt: '2026-08-02T00:00:00.000Z'
    }],
    tenantCreditLedger: [],
    externalProviderCostRecords: [],
    auditLogs: []
  };
}
