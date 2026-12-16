import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInitialStore, handleChatMessage, normalizeStore } from './logic.js';
import { buildTrustedAccessContext } from './security/access-context.js';
import { reviewOnboardingTask } from './onboarding/state-machine.js';
import { orchestrateTaxAIMessage } from './ai/tax-ai-orchestrator.js';
import { buildEfficiencyMetrics, recordEfficiencyEvent } from './efficiency/metrics.js';
import { openFoundationDatabase } from './db/connection.js';
import { StructuredStoreRepository } from './repositories/structured-store-repository.js';

test('task flow records duration and DeepSeek cost efficiency events', async () => {
  const store = createConfirmedStore();
  const customer = contextFor(store, 'user_customer_yunfan');
  const result = await orchestrateTaxAIMessage(
    store,
    customer,
    '帮我开一张1000元技术服务发票',
    () => handleChatMessage(store, { actorId: customer.actorUserId, sessionId: customer.sessionId, message: '帮我开票' }),
    {
      env: deepSeekEnv(),
      fetchImpl: async () => jsonCompletion({
        intent: 'invoice',
        entities: { amount: '1000', company: '杭州云帆科技有限公司' }
      }, { prompt_tokens: 30, completion_tokens: 20, total_tokens: 50 })
    }
  );
  const operator = contextFor(store, 'user_service');
  makeTaskLegacy(store, result.task);
  reviewOnboardingTask(store, operator, {
    taskId: result.task.id,
    action: 'confirm',
    title: result.task.title,
    summary: result.task.summary
  });

  const durationEvents = store.efficiencyEvents.filter((item) => item.eventType === 'task_duration');
  const costEvents = store.efficiencyEvents.filter((item) => item.eventType === 'ai_cost');
  assert.equal(durationEvents.some((item) => item.taskId === result.task.id && item.humanInvolved), true);
  assert.equal(costEvents.some((item) => item.source === 'deepseek_intent_classification' && item.totalTokens === 50), true);
  const metrics = buildEfficiencyMetrics(store, operator);
  assert.equal(metrics.aiCallCount >= 1, true);
  assert.equal(metrics.aiTokenTotal >= 50, true);
  assert.equal(metrics.averageTaskDurationMs >= 0, true);
  assert.equal(metrics.servedEnterpriseCount, 1);
  assert.equal(metrics.activeAccountantCount >= 1, true);
  assert.equal(typeof metrics.netEfficiencyCents, 'number');
});

test('efficiency metrics aggregate by trusted tenant scope only', () => {
  const store = createInitialStore();
  const context = contextFor(store, 'user_service');
  recordEfficiencyEvent(store, context, {
    eventType: 'ai_cost',
    enterpriseId: context.enterpriseId,
    totalTokens: 100,
    estimatedCostCents: 1,
    occurredAt: '2026-06-19T00:00:00.000Z'
  });
  store.organizations.push({
    id: 'org_other',
    name: '其他虚构组织',
    status: 'active',
    createdAt: '2026-06-19T00:00:00.000Z',
    updatedAt: '2026-06-19T00:00:00.000Z'
  });
  store.enterprises.push({
    id: 'enterprise_other',
    organizationId: 'org_other',
    name: '其他虚构企业',
    taxpayerIdentifier: '91330000OTHER0001',
    status: 'active',
    createdAt: '2026-06-19T00:00:00.000Z',
    updatedAt: '2026-06-19T00:00:00.000Z'
  });
  recordEfficiencyEvent(store, {
    organizationId: 'org_other',
    enterpriseId: 'enterprise_other',
    allowedEnterpriseIds: ['enterprise_other']
  }, {
    eventType: 'ai_cost',
    totalTokens: 900,
    estimatedCostCents: 9,
    occurredAt: '2026-06-19T00:00:00.000Z'
  });

  const metrics = buildEfficiencyMetrics(store, context);
  assert.equal(metrics.aiTokenTotal, 100);
  assert.equal(metrics.aiCostCents, 1);
  assert.equal(metrics.tenantId, context.organizationId);
});

test('efficiency events persist through structured SQLite reload', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'efficiency-events-'));
  const databaseFile = path.join(directory, 'efficiency.sqlite');
  const database = openFoundationDatabase(databaseFile);
  try {
    const repository = new StructuredStoreRepository(database);
    const store = createInitialStore();
    const context = contextFor(store, 'user_service');
    recordEfficiencyEvent(store, context, {
      eventType: 'customer_service',
      resolvedByAi: true,
      estimatedManualMinutesSaved: 8,
      payload: { intent: 'faq' },
      occurredAt: '2026-06-19T00:00:00.000Z'
    });
    repository.saveStore(store, { expectedRevision: 0 });
    const reloaded = normalizeStore(repository.loadStore());
    const metrics = buildEfficiencyMetrics(reloaded, context);
    assert.equal(reloaded.efficiencyEvents.length, 1);
    assert.equal(metrics.customerSelfServiceRate, 1);
    assert.equal(metrics.estimatedManualMinutesSaved, 8);
  } finally {
    database.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

function deepSeekEnv() {
  return {
    MODEL_PROVIDER: 'deepseek',
    MODEL_GATEWAY_ENABLED: 'true',
    DEEPSEEK_API_KEY: 'test-secret',
    DEEPSEEK_MODEL: 'deepseek-v4-flash'
  };
}

function jsonCompletion(content, usage) {
  return {
    ok: true,
    status: 200,
    text: async () => JSON.stringify({
      choices: [{ message: { content: JSON.stringify(content) } }],
      usage
    })
  };
}

function createConfirmedStore() {
  const store = createInitialStore();
  store.enterprises[0].onboardingStatus = 'CONFIRMED';
  store.sessions[0].workflowState = 'CONFIRMED';
  return store;
}

function makeTaskLegacy(store, task) {
  delete task.configurationSnapshot;
  delete task.t80Execution;
  store.t80WorkflowExecutions = (store.t80WorkflowExecutions || [])
    .filter((execution) => execution.taxTaskId !== task.id);
}

function contextFor(store, userId) {
  const actor = store.users.find((item) => item.id === userId);
  const context = buildTrustedAccessContext(store, actor, store.sessions[0].id);
  return {
    ...context,
    enterpriseId: store.sessions[0].enterpriseId,
    requestId: `efficiency-${userId}`,
    ipAddress: '127.0.0.1',
    userAgent: 'node-test'
  };
}
