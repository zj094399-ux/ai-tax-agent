import test from 'node:test';
import assert from 'node:assert/strict';
import { runAgentModelCompletion } from './model-gateway/index.js';
import { runGovernedWebSearch } from './integrations/search-service.js';
import { createOcrProvider } from './providers/ocr-provider.js';
import { recordProviderInvocations } from './billing/credits.js';
import { createBookkeepingDocument, runBookkeepingOcr } from './bookkeeping/workflow.js';
import { createInitialStore, handleChatMessage } from './logic.js';
import { buildTrustedAccessContext } from './security/access-context.js';
import { orchestrateTaxAIMessage } from './ai/tax-ai-orchestrator.js';

test('DeepSeek r1 to v3 exposes one redacted provider invocation per real HTTP call', async () => {
  const responses = [
    modelResponse('deepseek-call-r1', '{"reason":"ok"}', { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 }),
    modelResponse('deepseek-call-v3', '{"answer":"ok"}', { prompt_tokens: 13, completion_tokens: 5, total_tokens: 18 })
  ];
  const result = await runAgentModelCompletion({
    env: {
      MODEL_PROVIDER: 'deepseek',
      DEEPSEEK_API_KEY: 'unit-test-secret',
      DEEPSEEK_V3_MODEL: 'deepseek-v3-test',
      DEEPSEEK_R1_MODEL: 'deepseek-r1-test',
      AI_INPUT_PRICE_PER_MILLION_CNY: '2',
      AI_OUTPUT_PRICE_PER_MILLION_CNY: '8'
    },
    fetchImpl: async () => responses.shift(),
    agent: { id: 'invoice-agent' },
    context: {
      organizationId: 'org_a',
      enterpriseId: 'enterprise_a',
      taskId: 'task_a',
      requestId: 'request_a'
    },
    purpose: 'invoice_feasibility',
    routeTask: '开票可行性判断',
    messages: [{ role: 'user', content: 'sensitive customer prompt' }]
  });

  assert.equal(result.ok, true);
  assert.equal(result.providerInvocations.length, 2);
  assert.deepEqual(result.providerInvocations.map((item) => item.outcome), ['succeeded', 'succeeded']);
  assert.deepEqual(result.providerInvocations.map((item) => item.units), [18, 18]);
  assert.equal(result.providerInvocations.every((item) => item.provider === 'deepseek'), true);
  const serialized = JSON.stringify(result.providerInvocations);
  assert.equal(serialized.includes('sensitive customer prompt'), false);
  assert.equal(serialized.includes('unit-test-secret'), false);
  assert.equal(serialized.includes('{"reason":"ok"}'), false);
});

test('Bocha search exposes one redacted invocation for success and failed real attempts', async () => {
  const env = {
    SEARCH_EXECUTION_ENABLED: 'true',
    BOCHA_SEARCH_API_KEY: 'unit-test-bocha-secret',
    BOCHA_PRICE_PER_1000_CNY: '20'
  };
  const success = await runGovernedWebSearch('sensitive policy query', {
    env,
    allowUnverified: true,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      async json() {
        return { data: { webPages: { value: [{ name: '政策', url: 'https://gov.cn/policy', snippet: '摘要' }] } } };
      }
    })
  });
  assert.equal(success.providerInvocations.length, 1);
  assert.equal(success.providerInvocations[0].provider, 'bocha');
  assert.equal(success.providerInvocations[0].outcome, 'succeeded');
  assert.equal(success.providerInvocations[0].units, 1);
  assert.equal(JSON.stringify(success).includes('providerInvocations'), false);

  const failure = await runGovernedWebSearch('another sensitive policy query', {
    env,
    allowUnverified: true,
    fetchImpl: async () => ({ ok: false, status: 429, async json() { return {}; } })
  });
  assert.equal(failure.providerInvocations.length, 1);
  assert.equal(failure.providerInvocations[0].outcome, 'failed');
  assert.equal(failure.providerInvocations[0].fallbackResult, 'SEARCH_PROVIDER_RATE_LIMITED');
  const serialized = JSON.stringify(failure.providerInvocations);
  assert.equal(serialized.includes('another sensitive policy query'), false);
  assert.equal(serialized.includes('unit-test-bocha-secret'), false);
});

test('OCR retry returns one redacted provider invocation per external adapter attempt', async () => {
  let attempt = 0;
  const provider = createOcrProvider({
    env: {
      OCR_PROVIDER: 'tencent_cloud',
      OCR_PROVIDER_MAX_RETRIES: '1',
      OCR_PRICE_PER_1000_CNY: '100'
    },
    adapters: {
      tencent_cloud: {
        async recognize() {
          attempt += 1;
          if (attempt === 1) {
            const error = new Error('sensitive upstream diagnostic');
            error.status = 503;
            throw error;
          }
          return {
            ok: true,
            status: 'needs_review',
            providerRequestId: 'ocr-provider-request-2',
            extractedFields: { purchaserTaxId: 'sensitive-tax-id' }
          };
        }
      }
    }
  });

  const result = await provider.recognize({
    taskId: 'task_a',
    organizationId: 'org_a',
    enterpriseId: 'enterprise_a',
    contentBase64: 'c2Vuc2l0aXZlLW9jci1jb250ZW50'
  });
  assert.equal(result.ok, true);
  assert.equal(result.providerInvocations.length, 2);
  assert.deepEqual(result.providerInvocations.map((item) => item.outcome), ['failed', 'succeeded']);
  assert.equal(result.providerInvocations.every((item) => item.units === 1), true);
  const serialized = JSON.stringify(result.providerInvocations);
  assert.equal(serialized.includes('sensitive upstream diagnostic'), false);
  assert.equal(serialized.includes('sensitive-tax-id'), false);
  assert.equal(serialized.includes('c2Vuc2l0aXZlLW9jci1jb250ZW50'), false);
});

test('trusted runtime records customer-triggered provider calls idempotently in the T81 authority table', () => {
  const store = {
    organizations: [{ id: 'org_a' }],
    enterprises: [{ id: 'enterprise_a', organizationId: 'org_a' }],
    users: [{ id: 'customer_a', organizationId: 'org_a', role: 'customer' }],
    taxTasks: [{ id: 'task_a', organizationId: 'org_a', enterpriseId: 'enterprise_a' }],
    externalProviderCostRecords: [],
    auditLogs: []
  };
  const context = {
    organizationId: 'org_a',
    enterpriseId: 'enterprise_a',
    actorUserId: 'customer_a',
    roles: ['customer'],
    providerRuntimeTrusted: true
  };
  const input = {
    taskId: 'task_a',
    enterpriseId: 'enterprise_a',
    invocations: [{
      invocationId: 'deepseek-call-a',
      provider: 'deepseek',
      capability: 'model_completion:deepseek-v3-test',
      outcome: 'succeeded',
      units: 36,
      costMicros: 620,
      occurredAt: '2026-08-02T00:00:00.000Z'
    }]
  };

  const first = recordProviderInvocations(store, context, input);
  const replay = recordProviderInvocations(store, context, input);
  assert.equal(first.records.length, 1);
  assert.equal(replay.records.length, 1);
  assert.equal(replay.replayed, true);
  assert.equal(store.externalProviderCostRecords.length, 1);
  assert.equal(store.externalProviderCostRecords[0].taskId, 'task_a');
  assert.equal(store.externalProviderCostRecords[0].costMicros, 620);
  assert.equal(JSON.stringify(store.externalProviderCostRecords).includes('prompt'), false);
});

test('Tax AI consultation associates a real Bocha attempt with the created root task', async () => {
  const store = createInitialStore();
  store.enterprises[0].onboardingStatus = 'CONFIRMED';
  store.sessions[0].workflowState = 'CONFIRMED';
  const customer = store.users.find((item) => item.id === 'user_customer_yunfan');
  const context = {
    ...buildTrustedAccessContext(store, customer, store.sessions[0].id),
    enterpriseId: store.sessions[0].enterpriseId
  };
  let searchCalls = 0;
  const result = await orchestrateTaxAIMessage(
    store,
    context,
    '查询一条虚构政策咨询',
    async () => {
      const search = await runGovernedWebSearch('虚构政策查询', {
        env: {
          SEARCH_EXECUTION_ENABLED: 'true',
          BOCHA_SEARCH_API_KEY: 'unit-test-bocha-secret',
          BOCHA_PRICE_PER_1000_CNY: '20'
        },
        allowUnverified: true,
        fetchImpl: async () => {
          searchCalls += 1;
          return {
            ok: true,
            status: 200,
            async json() {
              return { data: { webPages: { value: [{ name: '政策', url: 'https://gov.cn/test', snippet: '摘要' }] } } };
            }
          };
        }
      });
      return {
        ok: true,
        intent: 'faq',
        response: '仅用于本地集成测试',
        toolCalls: [{ name: 'policy-search', output: search }]
      };
    },
    { env: {} }
  );

  assert.equal(searchCalls, 1);
  assert.equal(result.task.status, 'done');
  assert.equal(result.task.requiresHumanReview, false);
  assert.equal(store.taskQueueJobs.some((job) => job.taskId === result.task.id), false);
  assert.equal(store.externalProviderCostRecords.length, 1);
  assert.equal(store.externalProviderCostRecords[0].provider, 'bocha');
  assert.equal(store.externalProviderCostRecords[0].taskId, result.task.id);
  assert.equal(store.externalProviderCostRecords[0].organizationId, context.organizationId);
});

test('Tax AI consultation preserves grounded DeepSeek metering from the FAQ tool chain', async () => {
  const store = createInitialStore();
  store.enterprises[0].onboardingStatus = 'CONFIRMED';
  store.sessions[0].workflowState = 'CONFIRMED';
  store.knowledgeBase = [{
    id: 'kb_t81_grounded_cost',
    title: '虚构材料准备指南',
    answer: '虚构验收只需使用合成资料。',
    source: '本地测试知识',
    keywords: ['虚构材料准备指南'],
    confidence: 0.9,
    scope: 'tenant',
    organizationId: 'tenant_demo'
  }];
  const customer = store.users.find((item) => item.id === 'user_customer_yunfan');
  const context = {
    ...buildTrustedAccessContext(store, customer, store.sessions[0].id),
    enterpriseId: store.sessions[0].enterpriseId
  };
  const environment = [
    'MODEL_PROVIDER',
    'MODEL_GATEWAY_ENABLED',
    'DEEPSEEK_API_KEY',
    'DEEPSEEK_MODEL'
  ];
  const previousEnvironment = Object.fromEntries(environment.map((key) => [key, process.env[key]]));
  const previousFetch = globalThis.fetch;
  process.env.MODEL_PROVIDER = 'deepseek';
  process.env.MODEL_GATEWAY_ENABLED = 'true';
  process.env.DEEPSEEK_API_KEY = 'unit-test-grounded-secret';
  process.env.DEEPSEEK_MODEL = 'deepseek-v3-test';
  let modelCalls = 0;
  globalThis.fetch = async () => {
    modelCalls += 1;
    return modelResponse(
      'deepseek-grounded-cost-call',
      '{"answer":"请使用合成资料。","handoff":false}',
      { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
    );
  };
  try {
    const message = '虚构材料准备指南是什么';
    const result = await orchestrateTaxAIMessage(
      store,
      context,
      message,
      () => handleChatMessage(store, {
        actorId: context.actorUserId,
        sessionId: context.sessionId,
        message
      }),
      { env: {} }
    );
    assert.equal(modelCalls, 1);
    assert.equal(result.task.status, 'done');
    assert.equal(result.task.requiresHumanReview, false);
    assert.equal(store.taskQueueJobs.some((job) => job.taskId === result.task.id), false);
    assert.equal(store.externalProviderCostRecords.length, 1);
    assert.equal(store.externalProviderCostRecords[0].provider, 'deepseek');
    assert.equal(store.externalProviderCostRecords[0].taskId, result.task.id);
  } finally {
    globalThis.fetch = previousFetch;
    for (const key of environment) {
      if (previousEnvironment[key] === undefined) delete process.env[key];
      else process.env[key] = previousEnvironment[key];
    }
  }
});

test('bookkeeping records a real OCR adapter attempt only after a scoped task exists', async () => {
  const store = createInitialStore();
  const customer = store.users.find((item) => item.id === 'user_customer_yunfan');
  const context = {
    ...buildTrustedAccessContext(store, customer, store.sessions[0].id),
    enterpriseId: store.sessions[0].enterpriseId
  };
  const task = {
    id: 'task_ocr_cost_a',
    organizationId: context.organizationId,
    enterpriseId: context.enterpriseId,
    createdBy: context.actorUserId
  };
  store.taxTasks.unshift(task);
  const created = createBookkeepingDocument(store, context, {
    enterpriseId: context.enterpriseId,
    attachmentId: 'attachment_ocr_cost_a',
    fileName: 'invoice.png',
    mimeType: 'image/png'
  });
  let calls = 0;
  const env = {
    OCR_PROVIDER: 'tencent_cloud',
    OCR_PRICE_PER_1000_CNY: '100'
  };
  const provider = createOcrProvider({
    env,
    adapters: {
      tencent_cloud: {
        async recognize() {
          calls += 1;
          return {
            ok: true,
            status: 'needs_review',
            providerRequestId: 'ocr-cost-request-a',
            extractedFields: { amountCents: 100 }
          };
        }
      }
    }
  });

  await runBookkeepingOcr(store, context, {
    documentId: created.document.id,
    taskId: task.id,
    contentBase64: 'bG9jYWwtdGVzdC1maXh0dXJl'
  }, { env, ocrProvider: provider });
  assert.equal(calls, 1);
  assert.equal(store.externalProviderCostRecords.length, 1);
  assert.equal(store.externalProviderCostRecords[0].taskId, task.id);
  assert.equal(store.externalProviderCostRecords[0].provider, 'tencent_cloud');

  const second = createBookkeepingDocument(store, context, {
    enterpriseId: context.enterpriseId,
    attachmentId: 'attachment_ocr_cost_missing_task',
    fileName: 'invoice-2.png',
    mimeType: 'image/png'
  });
  await assert.rejects(() => runBookkeepingOcr(store, context, {
    documentId: second.document.id,
    contentBase64: 'bG9jYWwtdGVzdC1maXh0dXJl'
  }, { env, ocrProvider: provider }), { code: 'T81_PROVIDER_COST_TASK_REQUIRED' });
  assert.equal(calls, 1);
});

function modelResponse(id, content, usage) {
  return {
    ok: true,
    status: 200,
    async text() {
      return JSON.stringify({ id, choices: [{ message: { content } }], usage });
    }
  };
}
