import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { PostgresAgentOrchestrationService } from './agent-orchestration/postgres-service.js';
import { transitionRootTaskCredit } from './billing/credits.js';

test('agent orchestration derives scope from authenticated session and persists once', async () => {
  const store = scopedStore();
  const repository = {
    writes: [],
    async loadOrchestrationStore(context, sessionId) {
      assert.equal(context.organizationId, 'org_a');
      assert.equal(sessionId, 'conversation_a');
      return structuredClone(store);
    },
    async persistOrchestration(before, after) { this.writes.push({ before, after }); }
  };
  const service = new PostgresAgentOrchestrationService(repository, auth(), async (state, context) => {
    state.taxTasks.push({ id: 'task_a', organizationId: context.organizationId, enterpriseId: context.enterpriseId });
    return { ok: true, task: state.taxTasks[0] };
  });

  const result = await service.run('token', { sessionId: 'conversation_a', message: '请做风险检查' });

  assert.equal(result.ok, true);
  assert.equal(repository.writes.length, 1);
  assert.equal(repository.writes[0].after.taxTasks[0].organizationId, 'org_a');
});

test('agent orchestration native routes run before aggregate store loading', () => {
  const source = fs.readFileSync(new URL('./index.js', import.meta.url), 'utf8');
  assert.match(source, /handlePostgresAgentOrchestrationApi/);
  assert.equal(source.indexOf('handlePostgresAgentOrchestrationApi') < source.indexOf('const store = await readStore();', source.indexOf('const body = await readBody(req)')), true);
});

test('agent orchestration durably reserves credit before provider work', async () => {
  const store = billableScopedStore();
  const order = [];
  const repository = {
    async loadOrchestrationStore() { return structuredClone(store); },
    async loadPlatformGlobalKnowledge() { return []; },
    async persistPreOrchestrationCreditReservation(before, after) {
      order.push('credit_reserved');
      assert.equal((before.tenantCreditReservations || []).length, 0);
      assert.equal(after.tenantCreditReservations[0].status, 'reserved');
    },
    async persistOrchestration(before, after) {
      order.push('final_persist');
      assert.equal(before.tenantCreditReservations[0].status, 'reserved');
      assert.equal(after.tenantCreditReservations[0].status, 'consumed');
    }
  };
  const service = new PostgresAgentOrchestrationService(repository, auth(), async (
    state,
    context,
    _message,
    _fallback,
    options
  ) => {
    order.push('provider_orchestration');
    const task = {
      id: options.preparedRoot.rootTaskId,
      organizationId: context.organizationId,
      enterpriseId: context.enterpriseId,
      type: 'risk',
      status: 'created'
    };
    state.taxTasks.push(task);
    transitionRootTaskCredit(state, context, {
      rootTaskId: options.preparedRoot.rootTaskId,
      toStatus: 'consumed',
      linkedTaskId: options.preparedRoot.rootTaskId,
      reason: 'test_task_created',
      now: options.preparedRoot.taskCreatedAt
    });
    return { ok: true, intent: 'risk', task };
  });

  await service.run('token', { sessionId: 'conversation_a', message: '请做风险检查' });
  assert.deepEqual(order, ['credit_reserved', 'provider_orchestration', 'final_persist']);
});

test('agent orchestration never invokes a provider after durable pre-reservation conflict', async () => {
  const store = billableScopedStore();
  let providerCalls = 0;
  const service = new PostgresAgentOrchestrationService({
    async loadOrchestrationStore() { return structuredClone(store); },
    async loadPlatformGlobalKnowledge() { return []; },
    async persistPreOrchestrationCreditReservation() {
      const error = new Error('STORE_VERSION_CONFLICT');
      error.code = 'STORE_VERSION_CONFLICT';
      throw error;
    },
    async persistOrchestration() { throw new Error('final persist must not run'); }
  }, auth(), async () => {
    providerCalls += 1;
    return { ok: true, intent: 'risk' };
  });

  await assert.rejects(
    service.run('token', { sessionId: 'conversation_a', message: '请做风险检查' }),
    (error) => error.code === 'STORE_VERSION_CONFLICT'
  );
  assert.equal(providerCalls, 0);
});

test('agent orchestration marks a durably reserved root unknown when final persistence fails and blocks provider retry', async () => {
  const initialStore = billableScopedStore();
  const message = '最终提交失败的虚构风险检查';
  let persistedStore = null;
  let providerCalls = 0;
  let creditWrites = 0;
  let orchestrationWrites = 0;
  const repository = {
    async loadOrchestrationStore() {
      return structuredClone(persistedStore || initialStore);
    },
    async loadPlatformGlobalKnowledge() { return []; },
    async persistPreOrchestrationCreditReservation(before, after) {
      creditWrites += 1;
      if (creditWrites === 1) {
        assert.equal((before.tenantCreditReservations || []).length, 0);
        assert.equal(after.tenantCreditReservations[0].status, 'reserved');
      } else {
        assert.equal(before.tenantCreditReservations[0].status, 'reserved');
        assert.equal(after.tenantCreditReservations[0].status, 'unknown');
        assert.equal(after.tenantCreditLedger.at(-1).action, 'unknown');
        assert.equal(after.auditLogs.at(-1).action, 't81.credits.unknown');
      }
      persistedStore = structuredClone(after);
    },
    async persistOrchestration(before, after) {
      orchestrationWrites += 1;
      if (orchestrationWrites === 1) {
        const error = new Error('STORE_VERSION_CONFLICT');
        error.code = 'STORE_VERSION_CONFLICT';
        error.httpStatus = 409;
        throw error;
      }
      assert.equal(before.tenantCreditReservations[0].status, 'reserved');
      assert.equal(after.tenantCreditReservations[0].status, 'unknown');
      persistedStore = structuredClone(after);
    }
  };
  const service = new PostgresAgentOrchestrationService(
    repository,
    auth(),
    async (store, context, _message, _fallback, options) => {
      providerCalls += 1;
      const task = {
        id: options.preparedRoot.rootTaskId,
        organizationId: context.organizationId,
        enterpriseId: context.enterpriseId,
        type: 'risk',
        title: '恢复用虚构风险任务',
        summary: '等待人工核对',
        status: 'created',
        statusLabel: '已登记',
        source: 'local_test',
        sourceMessage: '不得进入恢复事务的客户原文',
        createdBy: context.actorUserId,
        idempotencyKey: options.preparedRoot.idempotencyKey,
        version: 1,
        createdAt: options.preparedRoot.taskCreatedAt,
        updatedAt: options.preparedRoot.taskCreatedAt
      };
      store.taxTaskEvents = Array.isArray(store.taxTaskEvents) ? store.taxTaskEvents : [];
      store.taxTasks.push(task);
      transitionRootTaskCredit(store, context, {
        rootTaskId: options.preparedRoot.rootTaskId,
        toStatus: 'consumed',
        linkedTaskId: options.preparedRoot.rootTaskId,
        reason: 'test_task_created',
        now: options.preparedRoot.taskCreatedAt
      });
      store.taxTaskEvents.push({
        id: `${task.id}_created`, taxTaskId: task.id,
        organizationId: task.organizationId, enterpriseId: task.enterpriseId,
        actorUserId: context.actorUserId, action: 'created', before: null,
        after: { status: 'created' }, createdAt: task.createdAt
      });
      store.externalProviderCostRecords.push({
        id: `${task.id}_deepseek_cost`, organizationId: task.organizationId,
        enterpriseId: task.enterpriseId, taskId: task.id, provider: 'local-fake-deepseek',
        capability: 'intent_classification', outcome: 'succeeded', units: 1,
        costMicros: 7, fallbackResult: '', createdBy: context.actorUserId,
        createdAt: task.createdAt
      });
      return { ok: true, intent: 'risk', task };
    }
  );

  await assert.rejects(
    service.run('token', { sessionId: 'conversation_a', message }),
    (error) => error.code === 'STORE_VERSION_CONFLICT'
  );
  assert.equal(creditWrites, 1);
  assert.equal(orchestrationWrites, 2);
  assert.equal(persistedStore.tenantCreditReservations[0].status, 'unknown');
  assert.equal(persistedStore.tenantCreditReservations[0].linkedTaskId, persistedStore.taxTasks[0].id);
  assert.equal(persistedStore.taxTasks[0].sourceMessage, '');
  assert.equal(persistedStore.taxTaskEvents.length, 1);
  assert.equal(persistedStore.externalProviderCostRecords.length, 1);
  assert.equal(providerCalls, 1);

  const manuallyResolved = structuredClone(persistedStore);
  transitionRootTaskCredit(manuallyResolved, {
    organizationId: 'platform_org', actorUserId: 'platform_admin', roles: ['system_admin']
  }, {
    organizationId: 'org_a', rootTaskId: persistedStore.tenantCreditReservations[0].rootTaskId,
    toStatus: 'consumed', linkedTaskId: persistedStore.taxTasks[0].id,
    manualResolution: true, reason: '人工核对确认供应商已完成'
  });
  assert.equal(manuallyResolved.tenantCreditReservations[0].status, 'consumed');

  await assert.rejects(
    service.run('token', { sessionId: 'conversation_a', message }),
    (error) => error.code === 'T81_UNKNOWN_MANUAL_REVIEW_REQUIRED' && error.httpStatus === 409
  );
  assert.equal(providerCalls, 1);
  assert.equal(creditWrites, 1);
});

test('consultation result falls back without persisting partial scoped state', async () => {
  const repository = { writes: 0, async loadOrchestrationStore() { return structuredClone(scopedStore()); }, async persistOrchestration() { this.writes += 1; } };
  const service = new PostgresAgentOrchestrationService(repository, auth(), async () => ({ ok: true, intent: 'consultation' }));

  await assert.rejects(() => service.run('token', { sessionId: 'conversation_a', message: '请解释政策' }), (error) => error.code === 'AGGREGATE_CHAT_FALLBACK_REQUIRED');
  assert.equal(repository.writes, 0);
});

test('agent orchestration returns only the canonical task after a PostgreSQL create race', async () => {
  const store = scopedStore();
  const canonicalTask = {
    id: 'task_canonical',
    organizationId: 'org_a',
    enterpriseId: 'ent_a',
    type: 'risk',
    status: 'created',
    title: '风险复核任务',
    summary: '已登记',
    source: 'tax_ai_orchestrator',
    sourceMessage: '请做风险检查'
  };
  const repository = {
    async loadOrchestrationStore() { return structuredClone(store); },
    async persistOrchestration() {
      const error = new Error('T80_IDEMPOTENT_CREATE_REPLAY');
      error.code = 'T80_IDEMPOTENT_CREATE_REPLAY';
      error.httpStatus = 409;
      error.replayedTask = canonicalTask;
      throw error;
    }
  };
  const service = new PostgresAgentOrchestrationService(
    repository,
    auth(),
    async (state, context) => {
      const loser = {
        id: 'task_loser',
        organizationId: context.organizationId,
        enterpriseId: context.enterpriseId,
        type: 'risk',
        status: 'created'
      };
      state.taxTasks.push(loser);
      return {
        ok: true,
        intent: 'risk',
        task: loser,
        taskLink: { taskId: loser.id, businessObjectId: 'object_loser' },
        businessObject: { id: 'object_loser', sourceTaskId: loser.id },
        businessCase: { id: 'case_loser', sourceTaskId: loser.id },
        businessInsights: [{ id: 'insight_loser' }],
        alerts: [{ id: 'alert_loser' }]
      };
    }
  );

  const result = await service.run('token', {
    sessionId: 'conversation_a',
    message: '请做风险检查'
  });

  assert.equal(result.replayed, true);
  assert.equal(result.task.id, canonicalTask.id);
  assert.equal(result.taskOs.id, canonicalTask.id);
  assert.deepEqual(result.taskLink, { taskId: canonicalTask.id });
  assert.equal(result.businessObject, undefined);
  assert.equal(result.businessCase, undefined);
  assert.equal(result.businessInsights, undefined);
  assert.equal(result.alerts, undefined);
  assert.equal(JSON.stringify(result).includes('task_loser'), false);
});

function auth() { return { async authenticate() { return { actor: { id: 'user_a', organizationId: 'org_a', role: 'service', roles: ['finance_operator'], permissions: ['conversation.write'], mustChangePassword: false }, session: { id: 'auth_a', authenticationLevel: 'full' } }; } }; }
function scopedStore() { return { organizations: [{ id: 'org_a', status: 'active' }], enterprises: [{ id: 'ent_a', organizationId: 'org_a', status: 'active', onboardingStatus: 'CONFIRMED' }], users: [{ id: 'user_a', organizationId: 'org_a', role: 'service', roles: ['finance_operator'], permissions: ['conversation.write'] }], userEnterpriseAccess: [{ userId: 'user_a', organizationId: 'org_a', enterpriseId: 'ent_a' }], sessions: [{ id: 'conversation_a', organizationId: 'org_a', enterpriseId: 'ent_a', customerUserId: 'customer_a', messages: [] }], taxTasks: [], auditLogs: [] }; }

function billableScopedStore() {
  return {
    ...scopedStore(),
    platformPlans: [{
      id: 'plan_agent_service_test',
      name: '本地虚构 Agent 套餐',
      status: 'active',
      enabledAgentIds: ['risk-agent'],
      workflowIds: ['exception_resolution_recheck'],
      knowledgeCollectionIds: ['platform-common-knowledge-v1'],
      cycleCredits: 1
    }],
    tenantPlanBindings: [{
      id: 'binding_agent_service_test',
      organizationId: 'org_a',
      planId: 'plan_agent_service_test',
      status: 'active',
      billingStatus: 'active',
      billingEffectiveAt: '2026-01-01T00:00:00.000Z',
      billingAnchorAt: '2026-01-01T00:00:00.000Z',
      billingTimeZone: 'Asia/Shanghai'
    }],
    tenantCreditPeriods: [],
    tenantCreditBatches: [{
      id: 'batch_agent_service_test',
      organizationId: 'org_a',
      periodId: null,
      source: 'top_up',
      idempotencyKey: 'topup:agent-service-test',
      grantedCredits: 1,
      remainingCredits: 1,
      reservedCredits: 0,
      effectiveAt: '2026-01-01T00:00:00.000Z',
      expiresAt: '2099-12-31T23:59:59.000Z',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z'
    }],
    tenantCreditUserLimits: [],
    tenantCreditReservations: [],
    tenantCreditLedger: [],
    externalProviderCostRecords: [],
    settings: {}
  };
}
