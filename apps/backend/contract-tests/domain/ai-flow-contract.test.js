import test from 'node:test';
import assert from 'node:assert/strict';
import { createInitialStore, handleChatMessage } from '../../server/logic.js';
import { buildTrustedAccessContext } from '../../server/security/access-context.js';
import { orchestrateTaxAIMessage } from '../../server/ai/tax-ai-orchestrator.js';

test('domain contract: AI flow registers a tenant scoped task without executing fiscal actions', async () => {
  const store = createConfirmedStore();
  const context = contextFor(store, 'user_customer_yunfan');
  const calls = [];

  const result = await orchestrateTaxAIMessage(
    store,
    context,
    '帮我开一张1000元技术服务发票',
    () => handleChatMessage(store, {
      actorId: context.actorUserId,
      sessionId: context.sessionId,
      message: 'fallback should not be used'
    }),
    {
      env: deepSeekEnv(),
      fetchImpl: async (url, options) => {
        calls.push({ url, options });
        return jsonCompletion({
          intent: 'invoice',
          entities: {
            company: '杭州云帆科技有限公司',
            taxId: '91330000FICTION001',
            amount: '1000',
            period: '',
            subject: '技术服务'
          }
        });
      }
    }
  );

  assert.equal(calls.length, 1);
  assert.equal(result.ok, true);
  assert.equal(result.centralIntent, 'invoice');
  assert.equal(result.intent, 'invoice');
  assert.equal(result.task.status, 'created');
  assert.equal(result.task.statusLabel, '已登记');
  assert.equal(result.task.organizationId, context.organizationId);
  assert.equal(result.task.enterpriseId, context.enterpriseId);
  assert.equal(result.businessCase.status, 'created');
  assert.equal(result.response, '已登记，已进入财税运营处理；AI 仅生成草稿和资料清单，正式办理需人工授权。');
  assert.equal(store.approvalExecutionAttempts.length, 0);
  assert.equal(store.businessExecutionAttempts.length, 0);
  assert.equal(store.declarations.length, 0);
  assert.equal(store.auditLogs.some((log) => log.action === 'deepseek_intent:usage'), true);
  assert.equal(store.auditLogs.some((log) => log.action === 'tax_ai:task_registered'), true);
  assert.equal(JSON.stringify(store.auditLogs).includes('test-secret'), false);
});

test('domain contract: failed AI classification falls back to deterministic task routing', async () => {
  const store = createConfirmedStore();
  const context = contextFor(store, 'user_customer_yunfan');

  const result = await orchestrateTaxAIMessage(
    store,
    context,
    '本月增值税申报',
    () => {
      throw new Error('fallback handler should not run for tax task');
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
  assert.equal(store.auditLogs.some((log) => log.action === 'deepseek_intent:fallback'), true);
});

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
    requestId: `domain-ai-flow-${userId}`,
    ipAddress: '127.0.0.1',
    userAgent: 'node-test'
  };
}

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
