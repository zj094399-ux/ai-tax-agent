import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getModelGatewayConfig,
  isModelGatewayConfigured,
  probeModelGateway,
  routeModelForTask,
  runAgentModelCompletion
} from './model-gateway/index.js';

test('model readiness probe verifies credentials, model and response without exposing secrets', async () => {
  const env = {
    MODEL_PROVIDER: 'deepseek',
    DEEPSEEK_API_KEY: 'probe-test-secret',
    DEEPSEEK_MODEL: 'deepseek-v4-flash'
  };
  let probeRequest;
  const success = await probeModelGateway({
    env,
    fetchImpl: async (_url, options) => {
      probeRequest = JSON.parse(options.body);
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            choices: [{ message: { content: 'OK' } }],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
          })
      };
    }
  });
  assert.equal(success.ok, true);
  assert.equal(success.model, 'deepseek-v4-flash');
  assert.equal(success.provider, 'deepseek');
  assert.deepEqual(success.usage, {
    prompt_tokens: 1,
    completion_tokens: 1,
    total_tokens: 2
  });
  assert.equal(probeRequest.max_tokens, 32);
  assert.equal(JSON.stringify(success).includes('probe-test-secret'), false);

  const invalidCredential = await probeModelGateway({
    env,
    fetchImpl: async () => ({ ok: false, status: 401, text: async () => '{"error":"bad key"}' })
  });
  assert.equal(invalidCredential.ok, false);
  assert.equal(invalidCredential.error, 'MODEL_CREDENTIALS_INVALID');

  const missingModel = await probeModelGateway({
    env,
    fetchImpl: async () => ({ ok: false, status: 404, text: async () => '{"error":"model missing"}' })
  });
  assert.equal(missingModel.error, 'MODEL_NOT_FOUND');
});

test('model readiness probe distinguishes quota, timeout and invalid responses', async () => {
  const env = { MODEL_PROVIDER: 'deepseek', DEEPSEEK_API_KEY: 'probe-test-secret' };
  const quota = await probeModelGateway({
    env,
    fetchImpl: async () => ({ ok: false, status: 402, text: async () => '' })
  });
  assert.equal(quota.error, 'MODEL_QUOTA_EXHAUSTED');

  const invalid = await probeModelGateway({
    env,
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => '{}' })
  });
  assert.equal(invalid.error, 'MODEL_RESPONSE_INVALID');

  const rateLimited = await probeModelGateway({
    env,
    fetchImpl: async () => ({ ok: false, status: 429, text: async () => '' })
  });
  assert.equal(rateLimited.error, 'MODEL_RATE_LIMITED');

  const timeout = await probeModelGateway({
    env,
    fetchImpl: async () => {
      const error = new Error('timeout');
      error.name = 'TimeoutError';
      throw error;
    }
  });
  assert.equal(timeout.error, 'MODEL_PROVIDER_TIMEOUT');
});

test('model readiness probe retries one transient failure but never retries credentials', async () => {
  const env = { MODEL_PROVIDER: 'deepseek', DEEPSEEK_API_KEY: 'probe-test-secret' };
  let transientCalls = 0;
  const recovered = await probeModelGateway({
    env,
    retryDelay: async () => {},
    fetchImpl: async () => {
      transientCalls += 1;
      if (transientCalls === 1) {
        return { ok: false, status: 429, text: async () => '' };
      }
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          choices: [{ message: { content: 'OK' } }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
        })
      };
    }
  });
  assert.equal(recovered.ok, true);
  assert.equal(transientCalls, 2);

  let credentialCalls = 0;
  const credentialFailure = await probeModelGateway({
    env,
    retryDelay: async () => {},
    fetchImpl: async () => {
      credentialCalls += 1;
      return { ok: false, status: 401, text: async () => '' };
    }
  });
  assert.equal(credentialFailure.error, 'MODEL_CREDENTIALS_INVALID');
  assert.equal(credentialCalls, 1);
});

test('model gateway stays disabled without a server-side key', () => {
  const env = {};
  const config = getModelGatewayConfig(env);
  assert.equal(config.enabled, false);
  assert.equal(isModelGatewayConfigured(env), false);
});

test('DeepSeek provider uses v4 flash through OpenAI-compatible chat completions', async () => {
  const calls = [];
  const result = await runAgentModelCompletion({
    env: {
      MODEL_PROVIDER: 'deepseek',
      DEEPSEEK_API_KEY: 'test-secret',
      DEEPSEEK_BASE_URL: 'https://api.deepseek.com',
      DEEPSEEK_MODEL: 'deepseek-v4-flash',
      DEEPSEEK_V3_MODEL: 'deepseek-v4-flash',
      DEEPSEEK_R1_MODEL: 'deepseek-v4-flash'
    },
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          choices: [{ message: { content: '{"任务类型":"开票任务","风险提示":["需复核"],"所需资料":["发票抬头"],"下一步操作":"提交审批"}' } }],
          usage: { prompt_tokens: 10, completion_tokens: 12 }
        })
      };
    },
    agent: { id: 'invoice-agent' },
    context: { organizationId: 'org_test', enterpriseId: 'enterprise_test' },
    routeTask: '聊天',
    messages: [{ role: 'user', content: '我要开票' }]
  });

  assert.equal(result.ok, true);
  assert.equal(result.provider, 'deepseek');
  assert.equal(result.model, 'deepseek-v4-flash');
  assert.equal(result.logicalModel, 'v3');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.deepseek.com/chat/completions');
  assert.equal(calls[0].options.headers.authorization, 'Bearer test-secret');
  const body = JSON.parse(calls[0].options.body);
  assert.equal(body.model, 'deepseek-v4-flash');
  assert.equal(body.response_format.type, 'json_object');
  assert.equal(body.thinking.type, 'disabled');
});

test('model router maps business task classes to V3 and R1', () => {
  assert.equal(routeModelForTask('聊天').logicalModel, 'v3');
  assert.equal(routeModelForTask('FAQ').logicalModel, 'v3');
  assert.equal(routeModelForTask('税务计算').logicalModel, 'r1');
  assert.equal(routeModelForTask('做账').logicalModel, 'r1');
  assert.equal(routeModelForTask('风险判断').logicalModel, 'r1');
  assert.equal(routeModelForTask('申报计算').logicalModel, 'r1');
  assert.deepEqual(routeModelForTask('开票可行性判断').pipeline, ['r1', 'v3']);
  assert.deepEqual(routeModelForTask('知识查询').pipeline, ['knowledge_base', 'v3']);
});

test('R1 route enables thinking mode and omits temperature', async () => {
  const calls = [];
  const result = await runAgentModelCompletion({
    env: {
      MODEL_PROVIDER: 'deepseek',
      DEEPSEEK_API_KEY: 'test-secret',
      DEEPSEEK_R1_MODEL: 'deepseek-v4-flash'
    },
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          choices: [{ message: { content: '{"结论":"需要推导"}' } }]
        })
      };
    },
    routeTask: '税务计算',
    messages: [{ role: 'user', content: '计算税负' }]
  });
  assert.equal(result.ok, true);
  assert.equal(result.logicalModel, 'r1');
  const body = JSON.parse(calls[0].options.body);
  assert.equal(body.thinking.type, 'enabled');
  assert.equal(body.reasoning_effort, 'high');
  assert.equal(Object.hasOwn(body, 'temperature'), false);
});

test('invoice feasibility route runs R1 then V3 explanation', async () => {
  const calls = [];
  const result = await runAgentModelCompletion({
    env: {
      MODEL_PROVIDER: 'deepseek',
      DEEPSEEK_API_KEY: 'test-secret',
      DEEPSEEK_V3_MODEL: 'deepseek-v4-flash',
      DEEPSEEK_R1_MODEL: 'deepseek-v4-flash'
    },
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      const body = JSON.parse(options.body);
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          choices: [{ message: { content: body.thinking.type === 'enabled' ? '{"推理":"可开票但需复核"}' : '{"解释":"可提交审批"}' } }]
        })
      };
    },
    routeTask: '开票可行性判断',
    messages: [{ role: 'user', content: '这笔业务能开票吗' }]
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.pipeline, ['r1', 'v3']);
  assert.equal(calls.length, 2);
  assert.equal(JSON.parse(calls[0].options.body).thinking.type, 'enabled');
  assert.equal(JSON.parse(calls[1].options.body).thinking.type, 'disabled');
});

test('agent workflow 配置的 modelPipeline 覆盖默认路由', async () => {
  const calls = [];
  const result = await runAgentModelCompletion({
    env: {
      MODEL_PROVIDER: 'deepseek',
      DEEPSEEK_API_KEY: 'test-secret',
      DEEPSEEK_V3_MODEL: 'deepseek-v4-flash',
      DEEPSEEK_R1_MODEL: 'deepseek-v4-flash'
    },
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      const body = JSON.parse(options.body);
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          choices: [{ message: { content: body.thinking.type === 'enabled' ? '{"推理":"x"}' : '{"解释":"y"}' } }]
        })
      };
    },
    routeTask: '聊天', // 默认会路由到单步 v3
    modelPipeline: 'r1_then_v3', // 租户工作流配置强制 r1 -> v3
    messages: [{ role: 'user', content: '随便问问' }]
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.pipeline, ['r1', 'v3']);
  assert.equal(calls.length, 2);
  assert.equal(result.routeReason, 'agent_workflow:r1_then_v3');
});

test('model gateway failures return stable metadata without leaking keys', async () => {
  const result = await runAgentModelCompletion({
    env: {
      MODEL_PROVIDER: 'deepseek',
      DEEPSEEK_API_KEY: 'test-secret',
      DEEPSEEK_MODEL: 'deepseek-v4-flash'
    },
    fetchImpl: async () => ({
      ok: false,
      status: 401,
      text: async () => '{"error":"bad key"}'
    }),
    agent: { id: 'risk-agent' },
    messages: [{ role: 'user', content: '检查风险' }]
  });

  assert.equal(result.ok, false);
  assert.equal(result.error, 'MODEL_CREDENTIALS_INVALID');
  assert.equal(result.status, 401);
  assert.equal(JSON.stringify(result).includes('test-secret'), false);
});

test('DeepSeek completion classifies quota, rate limit and provider outages', async () => {
  for (const [status, expected] of [
    [402, 'MODEL_QUOTA_EXHAUSTED'],
    [429, 'MODEL_RATE_LIMITED'],
    [503, 'MODEL_PROVIDER_UNAVAILABLE']
  ]) {
    const result = await runAgentModelCompletion({
      env: {
        MODEL_PROVIDER: 'deepseek',
        DEEPSEEK_API_KEY: 'test-secret',
        DEEPSEEK_MODEL: 'deepseek-v4-flash'
      },
      fetchImpl: async () => ({
        ok: false,
        status,
        text: async () => '{"error":"provider detail must stay private"}'
      }),
      messages: [{ role: 'user', content: '检查服务状态' }]
    });
    assert.equal(result.ok, false);
    assert.equal(result.error, expected);
    assert.equal(result.status, status);
  }
});
