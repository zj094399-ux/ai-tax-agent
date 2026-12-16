import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { PostgresConsultationService } from './consultation/postgres-service.js';
import { createInitialStore, getActor, handleChatMessage } from './logic.js';
import { projectTrustedKnowledgeSearchStore } from './knowledge/workflow.js';
import { transitionRootTaskCredit } from './billing/credits.js';

test('postgres FAQ dispatcher runs before aggregate store loading',()=>{const source=fs.readFileSync(new URL('./index.js',import.meta.url),'utf8');const native=source.indexOf('handlePostgresConsultationApi');const aggregate=source.indexOf('const store = await readStore();',source.indexOf('const body = await readBody(req)'));assert.notEqual(native,-1);assert.equal(native<aggregate,true);});

test('postgres consultation dispatcher does not blacklist policy or calculation questions', () => {
  const source = fs.readFileSync(new URL('./index.js', import.meta.url), 'utf8');
  const start = source.indexOf('async function handlePostgresConsultationApi');
  const end = source.indexOf('async function getPostgresConsultationService', start);
  const block = source.slice(start, end);
  assert.doesNotMatch(block, /政策\|税率\|计算\|测算/);
});

test('postgres consultation loads only the authorized conversation store', async () => {
  const actor = {
    id: 'customer_a', organizationId: 'org_a', role: 'customer',
    roles: ['enterprise_user'], permissions: ['conversation.write'], status: 'active'
  };
  const store = {
    orchestrationActorId: actor.id,
    organizations: [{ id: 'org_a', status: 'active' }],
    enterprises: [{ id: 'ent_a', organizationId: 'org_a', status: 'active' }],
    users: [actor],
    userEnterpriseAccess: [{ organizationId: 'org_a', enterpriseId: 'ent_a', userId: actor.id }],
    sessions: [{
      id: 'conversation_a', organizationId: 'org_a', tenantId: 'org_a',
      enterpriseId: 'ent_a', customerUserId: actor.id, messages: []
    }],
    taxTasks: [],
    taskQueueJobs: [],
    efficiencyEvents: [],
    auditLogs: [],
    settings: {},
  };
  const calls = [];
  const taskRepository = {
    async loadConsultationStore(context, sessionId) {
      calls.push({ type: 'load', context, sessionId });
      return structuredClone(store);
    },
    async persistOrchestration(before, after) {
      calls.push({ type: 'persist', before, after });
    },
  };
  const service = new PostgresConsultationService(
    { async load() { throw new Error('aggregate bootstrap must not be used'); } },
    taskRepository,
    { async authenticate() { return { actor, session: { id: 'auth_a', authenticationLevel: 'full' } }; } },
    () => { throw new Error('fallback must not be used by injected orchestrator'); },
    () => { throw new Error('session creation must not be used'); },
    async (_loaded, context) => ({
      ok: true,
      intent: 'consultation',
      response: 'ok',
      task: null,
      context,
      sources: [{
        title: '政策来源',
        url: 'https://www.gov.cn/policy/1',
        source: '中国政府网',
        publishedAt: '2026-07-01'
      }],
      requiresHumanReview: false
    }),
  );

  const result = await service.run('token_a', {
    sessionId: 'conversation_a',
    message: '查看服务进度',
    requestId: 'request_a',
  });

  assert.equal(result.sessionId, 'conversation_a');
  assert.equal(result.response, 'ok');
  assert.equal(result.success, true);
  assert.equal(result.data.answer, 'ok');
  assert.equal(result.data.sources[0].source, '中国政府网');
  assert.equal(result.requestId, 'request_a');
  assert.equal(calls[0].type, 'load');
  assert.equal(calls[0].sessionId, 'conversation_a');
  assert.equal(calls[0].context.actorId, actor.id);
  assert.equal(calls[0].context.organizationId, actor.organizationId);
  assert.equal(calls[1].type, 'persist');
});

test('postgres consultation durably reserves a root credit before any injected provider orchestration', async () => {
  const store = createBillableConsultationStore();
  const actor = store.users.find((item) => item.id === 'user_customer_yunfan');
  const session = store.sessions.find((item) => item.customerUserId === actor.id);
  const order = [];
  let persistedBaseline = null;
  const repository = {
    async loadConsultationStore() { return structuredClone(store); },
    async loadPlatformGlobalKnowledge() { return []; },
    async persistPreOrchestrationCreditReservation(before, after) {
      order.push('credit_reserved');
      const reservation = after.tenantCreditReservations.find((item) => item.status === 'reserved');
      assert.ok(reservation);
      assert.equal((before.tenantCreditReservations || []).length, 0);
      persistedBaseline = structuredClone(after);
    },
    async persistOrchestration(before, after) {
      order.push('final_persist');
      assert.equal(before.tenantCreditReservations.length, 1);
      assert.equal(before.tenantCreditReservations[0].status, 'reserved');
      assert.equal(after.tenantCreditReservations[0].status, 'consumed');
    }
  };
  const service = new PostgresConsultationService(
    { async load() { throw new Error('aggregate bootstrap must not be used'); } },
    repository,
    fullAuth(actor),
    () => {},
    () => {},
    async (loaded, context, _message, _fallback, options) => {
      order.push('provider_orchestration');
      assert.ok(persistedBaseline);
      assert.equal(options.preparedRoot.credit.reservation.status, 'reserved');
      const task = {
        id: options.preparedRoot.rootTaskId,
        organizationId: context.organizationId,
        enterpriseId: context.enterpriseId
      };
      loaded.taxTasks.push(task);
      transitionRootTaskCredit(loaded, context, {
        rootTaskId: options.preparedRoot.rootTaskId,
        toStatus: 'consumed',
        linkedTaskId: options.preparedRoot.rootTaskId,
        reason: 'test_task_created',
        now: options.preparedRoot.taskCreatedAt
      });
      return {
        ok: true,
        intent: 'consultation',
        response: 'ok',
        task
      };
    }
  );

  await service.run('token', {
    sessionId: session.id,
    message: '虚构材料准备指南是什么'
  });

  assert.deepEqual(order, ['credit_reserved', 'provider_orchestration', 'final_persist']);
});

test('postgres consultation never invokes a provider when durable pre-reservation loses a concurrency race', async () => {
  const store = createBillableConsultationStore();
  const actor = store.users.find((item) => item.id === 'user_customer_yunfan');
  const session = store.sessions.find((item) => item.customerUserId === actor.id);
  let providerCalls = 0;
  const service = new PostgresConsultationService(
    { async load() { throw new Error('aggregate bootstrap must not be used'); } },
    {
      async loadConsultationStore() { return structuredClone(store); },
      async loadPlatformGlobalKnowledge() { return []; },
      async persistPreOrchestrationCreditReservation() {
        const error = new Error('STORE_VERSION_CONFLICT');
        error.code = 'STORE_VERSION_CONFLICT';
        error.httpStatus = 409;
        throw error;
      },
      async persistOrchestration() { throw new Error('final persist must not run'); }
    },
    fullAuth(actor),
    () => {},
    () => {},
    async () => {
      providerCalls += 1;
      return { ok: true, intent: 'consultation', response: 'must not run' };
    }
  );

  await assert.rejects(
    service.run('token', { sessionId: session.id, message: '并发虚构咨询' }),
    (error) => error.code === 'STORE_VERSION_CONFLICT'
  );
  assert.equal(providerCalls, 0);
});

test('postgres consultation fails closed on an in-flight root reservation instead of duplicating provider calls', async () => {
  const store = createBillableConsultationStore();
  const actor = store.users.find((item) => item.id === 'user_customer_yunfan');
  const session = store.sessions.find((item) => item.customerUserId === actor.id);
  const message = '同根虚构咨询';
  let providerCalls = 0;
  let persistedStore = null;
  const repository = {
    async loadConsultationStore() {
      return structuredClone(persistedStore || store);
    },
    async loadPlatformGlobalKnowledge() { return []; },
    async persistPreOrchestrationCreditReservation(_before, after) {
      persistedStore = structuredClone(after);
      const pending = new Error('stop after reservation');
      pending.code = 'TEST_STOP_AFTER_RESERVATION';
      throw pending;
    },
    async persistOrchestration() {}
  };
  const first = new PostgresConsultationService(
    { async load() {} }, repository, fullAuth(actor), () => {}, () => {},
    async () => { providerCalls += 1; return { intent: 'consultation' }; }
  );
  await assert.rejects(
    first.run('token', { sessionId: session.id, message }),
    (error) => error.code === 'TEST_STOP_AFTER_RESERVATION'
  );
  assert.ok(persistedStore.tenantCreditReservations.some((item) => item.status === 'reserved'));

  repository.persistPreOrchestrationCreditReservation = async () => {
    throw new Error('replayed reservation must not be persisted again');
  };
  const second = new PostgresConsultationService(
    { async load() {} }, repository, fullAuth(actor), () => {}, () => {},
    async () => { providerCalls += 1; return { intent: 'consultation' }; }
  );
  await assert.rejects(
    second.run('token', { sessionId: session.id, message }),
    (error) => error.code === 'T81_ROOT_TASK_IN_PROGRESS' && error.httpStatus === 409
  );
  assert.equal(providerCalls, 0);
});

test('postgres consultation marks a durably reserved root unknown when final persistence fails and blocks provider retry', async () => {
  const initialStore = createBillableConsultationStore();
  const actor = initialStore.users.find((item) => item.id === 'user_customer_yunfan');
  const session = initialStore.sessions.find((item) => item.customerUserId === actor.id);
  const message = '最终提交失败的虚构咨询';
  let persistedStore = null;
  let providerCalls = 0;
  let creditWrites = 0;
  let orchestrationWrites = 0;
  const repository = {
    async loadConsultationStore() {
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
      assert.equal(after.tenantCreditLedger.at(-1).action, 'unknown');
      assert.equal(after.auditLogs.at(-1).action, 't81.credits.unknown');
      persistedStore = structuredClone(after);
    }
  };
  const service = new PostgresConsultationService(
    { async load() { throw new Error('aggregate bootstrap must not be used'); } },
    repository,
    fullAuth(actor),
    () => {},
    () => {},
    async (store, context, _message, _fallback, options) => {
      providerCalls += 1;
      const task = {
        id: options.preparedRoot.rootTaskId,
        organizationId: context.organizationId,
        enterpriseId: context.enterpriseId,
        type: 'consultation',
        title: '恢复用虚构咨询任务',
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
      transitionRootTaskCredit(store, context, {
        rootTaskId: task.id,
        toStatus: 'consumed',
        linkedTaskId: task.id,
        reason: 'test_task_created',
        now: options.preparedRoot.taskCreatedAt
      });
      return {
        ok: true,
        intent: 'consultation',
        response: 'provider result',
        task
      };
    }
  );

  await assert.rejects(
    service.run('token', { sessionId: session.id, message }),
    (error) => error.code === 'STORE_VERSION_CONFLICT'
  );
  assert.equal(creditWrites, 1);
  assert.equal(orchestrationWrites, 2);
  assert.equal(persistedStore.tenantCreditReservations[0].status, 'unknown');
  assert.equal(persistedStore.tenantCreditReservations[0].linkedTaskId, persistedStore.taxTasks[0].id);
  assert.equal(persistedStore.taxTasks.length, 1);
  assert.equal(persistedStore.taxTasks[0].sourceMessage, '');
  assert.equal(persistedStore.taxTaskEvents.length, 1);
  assert.equal(persistedStore.externalProviderCostRecords.length, 1);
  assert.equal(providerCalls, 1);

  const manuallyResolved = structuredClone(persistedStore);
  transitionRootTaskCredit(manuallyResolved, {
    organizationId: 'platform_org', actorUserId: 'platform_admin', roles: ['system_admin']
  }, {
    organizationId: actor.organizationId,
    rootTaskId: persistedStore.tenantCreditReservations[0].rootTaskId,
    toStatus: 'consumed',
    linkedTaskId: persistedStore.taxTasks[0].id,
    manualResolution: true,
    reason: '人工核对确认供应商已完成'
  });
  assert.equal(manuallyResolved.tenantCreditReservations[0].status, 'consumed');

  await assert.rejects(
    service.run('token', { sessionId: session.id, message }),
    (error) => error.code === 'T81_UNKNOWN_MANUAL_REVIEW_REQUIRED' && error.httpStatus === 409
  );
  assert.equal(providerCalls, 1);
  assert.equal(creditWrites, 1);
});

test('postgres consultation returns a canonical task-only replay after a create race', async () => {
  const actor = {
    id: 'customer_a', organizationId: 'org_a', role: 'customer',
    roles: ['enterprise_user'], permissions: ['conversation.write'], status: 'active'
  };
  const store = {
    orchestrationActorId: actor.id,
    organizations: [{ id: 'org_a', status: 'active' }],
    enterprises: [{ id: 'ent_a', organizationId: 'org_a', status: 'active' }],
    users: [actor],
    userEnterpriseAccess: [{
      organizationId: 'org_a',
      enterpriseId: 'ent_a',
      userId: actor.id
    }],
    sessions: [{
      id: 'conversation_a',
      organizationId: 'org_a',
      tenantId: 'org_a',
      enterpriseId: 'ent_a',
      customerUserId: actor.id,
      messages: []
    }],
    taxTasks: [],
    taskQueueJobs: [],
    efficiencyEvents: [],
    auditLogs: [],
    settings: {}
  };
  const canonicalTask = {
    id: 'task_consultation_canonical',
    organizationId: 'org_a',
    enterpriseId: 'ent_a',
    type: 'consultation',
    status: 'created'
  };
  const taskRepository = {
    async loadConsultationStore() { return structuredClone(store); },
    async persistOrchestration() {
      const error = new Error('T80_IDEMPOTENT_CREATE_REPLAY');
      error.code = 'T80_IDEMPOTENT_CREATE_REPLAY';
      error.httpStatus = 409;
      error.replayedTask = canonicalTask;
      throw error;
    }
  };
  const service = new PostgresConsultationService(
    { async load() { throw new Error('aggregate bootstrap must not be used'); } },
    taskRepository,
    {
      async authenticate() {
        return {
          actor,
          session: { id: 'auth_a', authenticationLevel: 'full' }
        };
      }
    },
    () => {},
    () => {},
    async () => ({
      ok: true,
      intent: 'consultation',
      response: '咨询答复',
      task: { id: 'task_consultation_loser' },
      businessObject: { id: 'object_loser' },
      businessCase: { id: 'case_loser' }
    })
  );

  const result = await service.run('token', {
    sessionId: 'conversation_a',
    message: '咨询'
  });

  assert.equal(result.taskId, canonicalTask.id);
  assert.equal(result.replayed, true);
  assert.equal(JSON.stringify(result).includes('task_consultation_loser'), false);
  assert.equal(JSON.stringify(result).includes('object_loser'), false);
  assert.equal(JSON.stringify(result).includes('case_loser'), false);
});

test('postgres consultation exposes repository-published platform knowledge only through the trusted projection', async () => {
  const actor = {
    id: 'customer_a', organizationId: 'org_a', role: 'customer',
    roles: ['enterprise_user'], permissions: ['conversation.write'], status: 'active'
  };
  const trusted = publishedPlatformProjection('platform_knowledge');
  const taskRepository = {
    async loadConsultationStore() {
      return {
        organizations: [{ id: 'org_a', status: 'active' }],
        enterprises: [{ id: 'ent_a', organizationId: 'org_a', status: 'active' }],
        users: [actor],
        userEnterpriseAccess: [{ organizationId: 'org_a', enterpriseId: 'ent_a', userId: actor.id }],
        sessions: [{ id: 'conversation_a', organizationId: 'org_a', tenantId: 'org_a', enterpriseId: 'ent_a', customerUserId: actor.id, messages: [] }],
        knowledgeBase: [{ id: 'tenant_knowledge', scope: 'tenant', status: 'published' }],
        taxTasks: [], taskQueueJobs: [], efficiencyEvents: [], auditLogs: [], settings: {}
      };
    },
    async loadPlatformGlobalKnowledge() {
      return [trusted];
    },
    async persistOrchestration() {}
  };
  const service = new PostgresConsultationService(
    { async load() { throw new Error('aggregate bootstrap must not be used'); } },
    taskRepository,
    { async authenticate() { return { actor, session: { id: 'auth_a', authenticationLevel: 'full' } }; } },
    () => {},
    () => {},
    async (loaded) => {
      assert.deepEqual(loaded.knowledgeBase.map((entry) => entry.id), ['tenant_knowledge']);
      assert.deepEqual(
        projectTrustedKnowledgeSearchStore(loaded).knowledgeBase.map((entry) => entry.id),
        ['tenant_knowledge', trusted.id]
      );
      return { ok: true, intent: 'consultation', response: 'ok' };
    }
  );

  const result = await service.run('token_a', { sessionId: 'conversation_a', message: '咨询', requestId: 'request_a' });
  assert.equal(result.success, true);
});

test('postgres consultation default answer chain retrieves repository-published platform knowledge', async () => {
  const store = createInitialStore();
  const storedActor = getActor(store, 'user_customer_yunfan');
  const actor = { ...storedActor, permissions: ['conversation.write'] };
  const session = store.sessions.find((item) => item.customerUserId === actor.id);
  const enterprise = store.enterprises.find((item) => item.id === session.enterpriseId);
  enterprise.onboardingStatus = 'CONFIRMED';
  store.settings.platformOps.globalKnowledge = [];
  store.knowledgeBase = [];
  const question = '平台可信知识如何进入客户回答';
  const trusted = publishedPlatformProjection('platform_answer_knowledge', {
    title: '平台可信回答规则',
    answer: '机构客户只能使用经过平台三人治理并正式发布的知识。',
    questionPatterns: [question, '平台知识由谁审核后发布'],
    keywords: ['平台知识', '客户回答', '三人治理']
  });
  let persisted = null;
  const service = new PostgresConsultationService(
    { async load() { throw new Error('aggregate bootstrap must not be used'); } },
    {
      async loadConsultationStore() {
        return structuredClone(store);
      },
      async loadPlatformGlobalKnowledge() {
        return [trusted];
      },
      async persistOrchestration(before, after) {
        persisted = { before, after };
      }
    },
    {
      async authenticate() {
        return { actor, session: { id: 'auth_customer', authenticationLevel: 'full' } };
      }
    },
    (loaded, payload) => handleChatMessage(projectTrustedKnowledgeSearchStore(loaded), payload),
    () => { throw new Error('session creation must not be used'); }
  );

  const result = await service.run('token', {
    sessionId: session.id,
    message: question,
    requestId: 'request_platform_knowledge'
  });

  assert.equal(result.data.sources.some((source) => source.title === trusted.title), true);
  assert.equal(
    persisted.after.toolCalls.some((call) => (
      call.name === 'knowledge-search'
      && call.output?.topMatches?.some((match) => (
        match.id === trusted.id
        && match.answer === trusted.answer
      ))
    )),
    true
  );
  assert.equal(JSON.stringify(persisted.before).includes(trusted.id), false);
  assert.equal(JSON.stringify(persisted.after.knowledgeBase).includes(trusted.id), false);
  assert.equal(JSON.stringify(persisted.after.settings).includes(trusted.id), false);
});

test('postgres consultation creates the first session from customer-scoped bootstrap data', async () => {
  const actor = {
    id: 'customer_a', organizationId: 'org_a', tenantId: 'org_a', enterpriseId: 'ent_a',
    role: 'customer', roles: ['enterprise_user'], permissions: ['conversation.write'], status: 'active'
  };
  const initial = {
    orchestrationActorId: actor.id,
    organizations: [{ id: 'org_a', status: 'active' }],
    enterprises: [{ id: 'ent_a', organizationId: 'org_a', status: 'active' }],
    users: [actor],
    userEnterpriseAccess: [{ organizationId: 'org_a', enterpriseId: 'ent_a', userId: actor.id }],
    sessions: [], taxTasks: [], taskQueueJobs: [], efficiencyEvents: [], auditLogs: [], settings: {}
  };
  let persisted = null;
  const service = new PostgresConsultationService(
    { async load() { return structuredClone(initial); } },
    {
      async loadConsultationStore() { return { ...structuredClone(initial), organizations: [], enterprises: [], users: [], userEnterpriseAccess: [] }; },
      async persistOrchestration(before, after) { persisted = { before, after }; },
    },
    { async authenticate() { return { actor, session: { id: 'auth_a', authenticationLevel: 'full' } }; } },
    () => { throw new Error('fallback not expected'); },
    (store) => {
      const session = { id: 'conversation_new', organizationId: 'org_a', tenantId: 'org_a', enterpriseId: 'ent_a', customerUserId: actor.id, messages: [] };
      store.sessions.push(session);
      return session;
    },
    async () => ({ ok: true, intent: 'consultation', response: 'ok' }),
  );

  const result = await service.run('token_a', { message: '首次咨询' });

  assert.equal(result.sessionId, 'conversation_new');
  assert.equal(persisted.before.sessions.length, 0);
  assert.equal(persisted.after.sessions.length, 1);
});

test('postgres customer handoff creates and persists a scoped ticket', async () => {
  const actor = {
    id: 'customer_a', organizationId: 'org_a', tenantId: 'org_a', enterpriseId: 'ent_a',
    role: 'customer', roles: ['enterprise_user'], permissions: ['conversation.write', 'ticket.create'], status: 'active'
  };
  const store = {
    organizations: [{ id: 'org_a', status: 'active' }],
    enterprises: [{ id: 'ent_a', organizationId: 'org_a', status: 'active' }],
    users: [actor],
    userEnterpriseAccess: [{ organizationId: 'org_a', enterpriseId: 'ent_a', userId: actor.id }],
    sessions: [{ id: 'conversation_a', organizationId: 'org_a', tenantId: 'org_a', enterpriseId: 'ent_a', customerUserId: actor.id, messages: [] }],
    tickets: [], ticketEvents: [], auditLogs: [], taxTasks: [], taskQueueJobs: [], efficiencyEvents: [], settings: {}
  };
  let persisted = null;
  const service = new PostgresConsultationService(
    { async load() { throw new Error('aggregate bootstrap must not be used'); } },
    {
      async loadConsultationStore() { return structuredClone(store); },
      async persistOrchestration(before, after) { persisted = { before, after }; }
    },
    { async authenticate() { return { actor, session: { id: 'auth_a', authenticationLevel: 'full' } }; } },
    () => {},
    () => {}
  );

  const result = await service.handoff('token_a', { sessionId: 'conversation_a', reason: '需要人工协助' });

  assert.equal(result.ok, true);
  assert.equal(result.ticket.status, 'open');
  assert.equal(persisted.after.tickets.length, 1);
  assert.equal(persisted.after.auditLogs[0].result, 'success');
});

function publishedPlatformProjection(id, overrides = {}) {
  const versionId = `${id}_version`;
  return {
    id,
    governanceVersion: 'T79-V1',
    scope: 'global',
    status: 'published',
    activePublishedVersionId: versionId,
    knowledgeVersionId: versionId,
    title: '平台可信知识',
    summary: '供客户咨询链检索的正式平台知识。',
    answer: '平台知识只能通过服务端可信治理仓库进入客户回答。',
    source: '平台审核来源',
    sourceTitle: '平台审核来源',
    sourceUri: 'https://www.gov.cn/',
    sourceLocator: '咨询服务可信投影测试',
    category: '安全边界',
    questionPatterns: ['平台可信知识如何进入检索', '机构能否伪造平台知识'],
    keywords: ['平台知识', '可信投影', '客户回答'],
    requiredMaterials: ['适用主体信息', '业务场景信息'],
    allowedOutputs: ['来源摘要', '核对清单'],
    prohibitedActions: ['直接执行财税操作', '把推测作为正式事实'],
    regions: ['全国'],
    taxTypes: ['通用'],
    industries: ['通用'],
    enterpriseTypes: ['通用'],
    accountingFrameworks: ['通用'],
    allowedCapabilityIds: ['customer_service'],
    humanConfirmationRequired: true,
    humanConfirmationScenarios: ['涉及正式办理', '来源不明确'],
    professionalReview: { approved: true, reviewerUserId: 'professional' },
    independentReview: { approved: true, reviewerUserId: 'independent' },
    sourceStatus: 'verified_current',
    sourceCheckedAt: '2026-01-01T00:00:00.000Z',
    reviewDueAt: '2099-12-31T23:59:59.000Z',
    effectiveFrom: '2026-01-01T00:00:00.000Z',
    expiresAt: null,
    publishedAt: '2026-07-30T00:00:00.000Z',
    ...overrides
  };
}

function createBillableConsultationStore() {
  const store = createInitialStore();
  const actor = store.users.find((item) => item.id === 'user_customer_yunfan');
  const session = store.sessions.find((item) => item.customerUserId === actor.id);
  const enterprise = store.enterprises.find((item) => item.id === session.enterpriseId);
  enterprise.onboardingStatus = 'CONFIRMED';
  const organizationId = actor.organizationId;
  const planId = 'plan_postgres_consultation_test';
  store.platformPlans = [{
    id: planId,
    name: '本地虚构咨询套餐',
    status: 'active',
    enabledAgentIds: ['customer-agent'],
    workflowIds: ['customer_acceptance_handover'],
    knowledgeCollectionIds: ['platform-common-knowledge-v1'],
    cycleCredits: 1000,
    staffLimit: 5,
    enterpriseLimit: 100
  }];
  store.tenantPlanBindings = [{
    id: 'binding_postgres_consultation_test',
    organizationId,
    planId,
    status: 'active',
    billingStatus: 'active',
    billingEffectiveAt: '2026-01-01T00:00:00.000Z',
    billingAnchorAt: '2026-01-01T00:00:00.000Z',
    billingTimeZone: 'Asia/Shanghai',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z'
  }];
  store.tenantCreditPeriods = [];
  store.tenantCreditBatches = [{
    id: 'batch_postgres_consultation_test',
    organizationId,
    periodId: null,
    source: 'top_up',
    idempotencyKey: 'topup:postgres-consultation-test',
    grantedCredits: 100,
    remainingCredits: 100,
    reservedCredits: 0,
    effectiveAt: '2026-01-01T00:00:00.000Z',
    expiresAt: '2099-12-31T23:59:59.000Z',
    reason: 'local_fictional_test',
    createdBy: 'user_platform_admin',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z'
  }];
  store.tenantCreditUserLimits = [];
  store.tenantCreditReservations = [];
  store.tenantCreditLedger = [];
  store.externalProviderCostRecords = [];
  return store;
}

function fullAuth(actor) {
  return {
    async authenticate() {
      return {
        actor: { ...actor, permissions: ['conversation.write'] },
        session: { id: 'auth_postgres_consultation_test', authenticationLevel: 'full' }
      };
    }
  };
}
