import test from 'node:test';
import assert from 'node:assert/strict';
import { createInitialStore, handleChatMessage, publicStoreForUser } from './logic.js';
import { buildTrustedAccessContext } from './security/access-context.js';
import { orchestrateTaxAIMessage } from './ai/tax-ai-orchestrator.js';

test('DeepSeek structured intent success registers all five central intents as created tasks', async () => {
  const cases = [
    ['帮我咨询小规模纳税人政策', 'consult', 'consultation'],
    ['帮我开一张1000元技术服务发票', 'invoice', 'invoice'],
    ['银行流水已经上传,请做账', 'bookkeeping', 'bookkeeping'],
    ['本月增值税申报', 'filing', 'tax'],
    ['今天下午天气如何', 'other', 'other']
  ];

  for (const [message, expectedCentralIntent, expectedInternalIntent] of cases) {
    const store = createConfirmedStore();
    const context = contextFor(store, 'user_customer_yunfan');
    const calls = [];
    const result = await orchestrateTaxAIMessage(
      store,
      context,
      message,
      () => handleChatMessage(store, { actorId: context.actorUserId, sessionId: context.sessionId, message }),
      {
        env: deepSeekEnv(),
        fetchImpl: async (url, options) => {
          calls.push({ url, options });
          return jsonCompletion({
            intent: expectedCentralIntent,
            entities: {
              company: '杭州云帆科技有限公司',
              taxId: '91330000FICTION001',
              amount: expectedCentralIntent === 'invoice' ? '1000' : '',
              period: expectedCentralIntent === 'filing' ? '2026-06' : '',
              subject: ''
            }
          });
        }
      }
    );

    assert.equal(calls.length, 1);
    assert.equal(result.centralIntent, expectedCentralIntent);
    assert.equal(result.intent, expectedInternalIntent);
    assert.equal(result.task.status, 'created');
    assert.equal(result.task.organizationId, context.organizationId);
    assert.equal(result.task.enterpriseId, context.enterpriseId);
    assert.equal(result.task.recognizedIntent, expectedCentralIntent);
    assert.equal(result.task.payload.centralIntent, expectedCentralIntent);
    assert.equal(store.externalProviderCostRecords.length, 1);
    assert.equal(store.externalProviderCostRecords[0].provider, 'deepseek');
    assert.equal(store.externalProviderCostRecords[0].taskId, result.task.id);
    assert.equal(store.externalProviderCostRecords[0].organizationId, context.organizationId);
    assert.equal(store.auditLogs.some((item) => item.action === 'deepseek_intent:usage'), true);
    assert.equal(JSON.stringify(store.auditLogs).includes('test-secret'), false);
    if (['invoice', 'bookkeeping', 'filing'].includes(expectedCentralIntent)) {
      assert.equal(result.response, '已登记，已进入财税运营处理；AI 仅生成草稿和资料清单，正式办理需人工授权。');
    }
  }
});

test('invalid DeepSeek JSON falls back to keyword intent and keeps the flow alive', async () => {
  const store = createConfirmedStore();
  const context = contextFor(store, 'user_customer_yunfan');
  const result = await orchestrateTaxAIMessage(
    store,
    context,
    '本月增值税申报',
    () => {
      throw new Error('fallback handler should not run for filing task');
    },
    {
      env: deepSeekEnv(),
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          choices: [{ message: { content: 'not json' } }],
          usage: { prompt_tokens: 9, completion_tokens: 1, total_tokens: 10 }
        })
      })
    }
  );

  assert.equal(result.centralIntent, 'filing');
  assert.equal(result.intent, 'tax');
  assert.equal(result.task.status, 'created');
  assert.equal(result.task.recognizedIntent, 'filing');
  assert.equal(result.intentClassification.source, 'keyword_fallback');
  assert.equal(result.intentClassification.fallbackReason, 'INTENT_JSON_PARSE_FAILED');
  assert.equal(store.auditLogs.some((item) => item.action === 'deepseek_intent:fallback'), true);
});

test('DeepSeek classification cannot bypass a disabled fixed agent', async () => {
  const store = createConfirmedStore();
  const context = contextFor(store, 'user_customer_yunfan');
  store.settings.agentRuntime = {
    [context.organizationId]: {
      'invoice-agent': { enabled: false, permission: 'manual_review' }
    }
  };
  const taskCount = store.taxTasks.length;
  let providerCalls = 0;
  const result = await orchestrateTaxAIMessage(
    store,
    context,
    '帮我开一张测试发票',
    () => {
      throw new Error('disabled agent must not reach the fallback handler');
    },
    {
      env: deepSeekEnv(),
      fetchImpl: async () => {
        providerCalls += 1;
        return jsonCompletion({ intent: 'invoice', entities: {} });
      }
    }
  );

  assert.equal(providerCalls, 0);
  assert.equal(result.agent?.enabled, false);
  assert.equal(result.task, null);
  assert.equal(store.taxTasks.length, taskCount);
});

test('unconfigured DeepSeek falls back to keywords without calling fetch', async () => {
  const store = createConfirmedStore();
  const context = contextFor(store, 'user_customer_yunfan');
  const result = await orchestrateTaxAIMessage(
    store,
    context,
    '帮我开票',
    () => {
      throw new Error('fallback handler should not run for invoice task');
    },
    {
      env: {},
      fetchImpl: async () => {
        throw new Error('fetch should not be called when key is missing');
      }
    }
  );

  assert.equal(result.centralIntent, 'invoice');
  assert.equal(result.intentClassification.source, 'keyword_fallback');
  assert.equal(result.intentClassification.fallbackReason, 'MODEL_GATEWAY_NOT_CONFIGURED');
  assert.equal(result.task.status, 'created');
  assert.equal(result.task.organizationId, context.organizationId);
});

test('AI answered policy consultation stays auditable without entering the human task queue', async () => {
  const store = createConfirmedStore();
  const context = contextFor(store, 'user_customer_yunfan');
  const result = await orchestrateTaxAIMessage(
    store,
    context,
    '杭州市的社保最低缴纳基数是什么',
    async () => {
      store.sessions[0].messages.push({
        id: 'msg_policy_answer_test',
        role: 'assistant',
        content: '根据官方已公布信息，当前可核验口径为4986元/月。',
        createdAt: new Date().toISOString(),
        toolCallIds: []
      });
      return {
        ok: true,
        intent: 'policy_search',
        ticket: null,
        requiresHumanReview: false,
        sources: [{ title: '浙江税务官方政策', publishedAt: '2025-12-11' }],
        toolCalls: []
      };
    },
    {
      env: deepSeekEnv(),
      fetchImpl: async () => jsonCompletion({ intent: 'consult', entities: {} })
    }
  );

  assert.equal(result.task.requiresHumanReview, false);
  assert.equal(result.response, '根据官方已公布信息，当前可核验口径为4986元/月。');
  assert.equal(result.task.status, 'done');
  assert.equal(result.task.statusLabel, 'AI 已答复');
  assert.equal(result.task.t80Execution, undefined);
  assert.equal(store.taskQueueJobs.some((job) => job.taskId === result.task.id), false);
  assert.equal(store.taxTasks.some((task) => task.id === result.task.id), true);
});

test('consultation that still needs a person remains in the human task queue', async () => {
  const store = createConfirmedStore();
  const context = contextFor(store, 'user_customer_yunfan');
  const result = await orchestrateTaxAIMessage(
    store,
    context,
    '我要找人工顾问',
    async () => ({
      ok: true,
      intent: 'human',
      response: '已为您转交顾问。',
      ticket: { id: 'ticket_test_handoff' },
      requiresHumanReview: true,
      sources: [],
      toolCalls: []
    }),
    {
      env: deepSeekEnv(),
      fetchImpl: async () => jsonCompletion({ intent: 'consult', entities: {} })
    }
  );

  assert.equal(result.task.requiresHumanReview, true);
  assert.equal(result.task.status, 'created');
  assert.equal(result.task.t80Execution.state.mainStatus, 'created');
  assert.equal(store.taskQueueJobs.some((job) => job.taskId === result.task.id), true);
});

test('intent tasks stay scoped to the trusted tenant and public store cannot cross tenant', async () => {
  const store = createConfirmedStore();
  const context = contextFor(store, 'user_customer_yunfan');
  const result = await orchestrateTaxAIMessage(
    store,
    context,
    '帮我开票',
    () => {
      throw new Error('fallback handler should not run for invoice task');
    },
    {
      env: deepSeekEnv(),
      fetchImpl: async () => jsonCompletion({ intent: 'invoice', entities: {} })
    }
  );
  store.businessObjects.push({
    ...result.businessObject,
    id: 'business_object_other_tenant',
    organizationId: 'org_other',
    enterpriseId: 'enterprise_other'
  });

  const visible = publicStoreForUser(store, 'user_customer_yunfan');
  assert.equal(visible.taxTasks.length, 0);
  assert.equal(visible.businessCases.some((item) => item.id === result.businessCase.id), true);
  assert.equal(visible.businessObjects.some((item) => item.organizationId === 'org_other'), false);
});

function deepSeekEnv() {
  return {
    MODEL_PROVIDER: 'deepseek',
    MODEL_GATEWAY_ENABLED: 'true',
    DEEPSEEK_API_KEY: 'test-secret',
    DEEPSEEK_MODEL: 'deepseek-v4-flash'
  };
}

function jsonCompletion(content) {
  return {
    ok: true,
    status: 200,
    text: async () => JSON.stringify({
      choices: [{ message: { content: JSON.stringify(content) } }],
      usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 }
    })
  };
}

function createConfirmedStore() {
  const store = createInitialStore();
  store.enterprises[0].onboardingStatus = 'CONFIRMED';
  store.sessions[0].workflowState = 'CONFIRMED';
  return store;
}

function contextFor(store, userId) {
  const actor = store.users.find((item) => item.id === userId);
  const context = buildTrustedAccessContext(store, actor, store.sessions[0].id);
  return {
    ...context,
    enterpriseId: store.sessions[0].enterpriseId,
    requestId: `deepseek-intent-${userId}`,
    ipAddress: '127.0.0.1',
    userAgent: 'node-test'
  };
}
