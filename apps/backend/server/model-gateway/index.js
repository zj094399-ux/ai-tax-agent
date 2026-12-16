import crypto from 'node:crypto';

const DEFAULT_DEEPSEEK_BASE_URL = 'https://api.deepseek.com';
const DEFAULT_DEEPSEEK_MODEL = 'deepseek-v4-flash';
const DEFAULT_DEEPSEEK_V3_MODEL = 'deepseek-v4-flash';
const DEFAULT_DEEPSEEK_R1_MODEL = 'deepseek-v4-flash';

export function getModelGatewayConfig(env = process.env) {
  const explicitProvider = String(env.MODEL_PROVIDER || env.LLM_PROVIDER || '').trim().toLowerCase();
  const provider = explicitProvider || (env.DEEPSEEK_API_KEY ? 'deepseek' : 'disabled');
  if (provider !== 'deepseek') {
    return {
      enabled: false,
      provider,
      model: '',
      baseUrl: '',
      timeoutMs: 0
    };
  }
  const apiKey = String(env.DEEPSEEK_API_KEY || '').trim();
  return {
    enabled: Boolean(apiKey) && env.MODEL_GATEWAY_ENABLED !== 'false',
    provider: 'deepseek',
    model: String(env.DEEPSEEK_MODEL || DEFAULT_DEEPSEEK_MODEL).trim() || DEFAULT_DEEPSEEK_MODEL,
    models: {
      v3: String(env.DEEPSEEK_V3_MODEL || env.DEEPSEEK_MODEL || DEFAULT_DEEPSEEK_V3_MODEL).trim() || DEFAULT_DEEPSEEK_V3_MODEL,
      r1: String(env.DEEPSEEK_R1_MODEL || env.DEEPSEEK_MODEL || DEFAULT_DEEPSEEK_R1_MODEL).trim() || DEFAULT_DEEPSEEK_R1_MODEL
    },
    baseUrl: normalizeBaseUrl(env.DEEPSEEK_BASE_URL || DEFAULT_DEEPSEEK_BASE_URL),
    apiKey,
    timeoutMs: clampNumber(env.MODEL_GATEWAY_TIMEOUT_MS || env.DEEPSEEK_TIMEOUT_MS, 800, 30000, 6000),
    maxTokens: clampNumber(env.MODEL_GATEWAY_MAX_TOKENS || env.DEEPSEEK_MAX_TOKENS, 256, 8192, 1200),
    temperature: clampNumber(env.MODEL_GATEWAY_TEMPERATURE || env.DEEPSEEK_TEMPERATURE, 0, 1, 0.2),
    inputPricePerMillionCny: optionalNonNegativeNumber(
      env.DEEPSEEK_INPUT_PRICE_PER_MILLION_CNY ?? env.AI_INPUT_PRICE_PER_MILLION_CNY
    ),
    outputPricePerMillionCny: optionalNonNegativeNumber(
      env.DEEPSEEK_OUTPUT_PRICE_PER_MILLION_CNY ?? env.AI_OUTPUT_PRICE_PER_MILLION_CNY
    )
  };
}

export function routeModelForTask(task) {
  const text = String(task || '').trim();
  if (/(知识查询|知识库|政策查询|资料查询)/.test(text)) {
    return { logicalModel: 'v3', pipeline: ['knowledge_base', 'v3'], thinking: false, reason: 'knowledge_polish' };
  }
  if (/(开票可行性判断|开票可行性|能否开票|是否可以开票)/.test(text)) {
    return { logicalModel: 'r1', pipeline: ['r1', 'v3'], thinking: true, reason: 'invoice_feasibility_reason_then_explain' };
  }
  if (/(税务计算|做账|利润计算|多步骤财务推导|风险判断|稽查风险|虚开发票判断|合规性判断|申报计算|社保个税计算|复杂报表生成)/.test(text)) {
    return { logicalModel: 'r1', pipeline: ['r1'], thinking: true, reason: 'finance_reasoning' };
  }
  if (/(聊天|解释|FAQ|操作指引|客服|状态查询)/i.test(text)) {
    return { logicalModel: 'v3', pipeline: ['v3'], thinking: false, reason: 'service_chat' };
  }
  return { logicalModel: 'v3', pipeline: ['v3'], thinking: false, reason: 'default_v3' };
}

// 把 agent workflow 配置的 modelPipeline 字符串(v3 / r1 / r1_then_v3)
// 覆盖到路由上,使租户对工作流模型管线的调整真实生效。
function applyConfiguredPipeline(route, modelPipeline) {
  const pipeline = normalizeConfiguredPipeline(modelPipeline);
  if (!pipeline) return;
  route.pipeline = pipeline;
  route.logicalModel = pipeline[0];
  route.thinking = pipeline.includes('r1');
  route.reason = `agent_workflow:${String(modelPipeline).trim()}`;
}

function normalizeConfiguredPipeline(modelPipeline) {
  const value = String(modelPipeline || '').trim().toLowerCase();
  if (value === 'v3') return ['v3'];
  if (value === 'r1') return ['r1'];
  if (value === 'r1_then_v3' || value === 'r1-then-v3') return ['r1', 'v3'];
  return null;
}

export function isModelGatewayConfigured(env = process.env) {
  return getModelGatewayConfig(env).enabled;
}

export async function probeModelGateway({
  env = process.env,
  fetchImpl = globalThis.fetch,
  retryDelay = delay
} = {}) {
  const config = getModelGatewayConfig(env);
  const checkedAt = new Date().toISOString();
  if (!config.enabled || config.provider !== 'deepseek') {
    return {
      ok: false,
      provider: config.provider,
      model: config.model,
      error: 'MODEL_GATEWAY_NOT_CONFIGURED',
      checkedAt,
      latencyMs: 0
    };
  }
  if (typeof fetchImpl !== 'function') {
    return { ok: false, provider: config.provider, model: config.model, error: 'FETCH_UNAVAILABLE', checkedAt, latencyMs: 0 };
  }
  let result = await performModelProbe({ config, env, fetchImpl });
  if (isTransientModelProbeFailure(result)) {
    await retryDelay(1000);
    result = await performModelProbe({ config, env, fetchImpl });
  }
  return result;
}

async function performModelProbe({ config, env, fetchImpl }) {
  const checkedAt = new Date().toISOString();
  const startedAt = Date.now();
  try {
    const response = await fetchImpl(`${config.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${config.apiKey}`,
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        model: config.model,
        messages: [{ role: 'user', content: 'Reply with exactly OK.' }],
        // DeepSeek reasoning-capable models may consume part of the completion
        // budget before emitting the final answer. Eight tokens can therefore
        // return HTTP 200 with an empty content field and create a false
        // readiness failure.
        max_tokens: 32,
        temperature: 0
      }),
      signal: AbortSignal.timeout(clampNumber(env.MODEL_PROBE_TIMEOUT_MS, 2000, 30000, 15000))
    });
    const responseText = await response.text();
    const latencyMs = Date.now() - startedAt;
    if (!response.ok) {
      return {
        ok: false,
        provider: config.provider,
        model: config.model,
        error: modelProbeError(response.status),
        status: response.status,
        checkedAt,
        latencyMs
      };
    }
    const payload = parseJson(responseText);
    const content = String(payload?.choices?.[0]?.message?.content || '').trim();
    if (!content) {
      return {
        ok: false,
        provider: config.provider,
        model: config.model,
        error: 'MODEL_RESPONSE_INVALID',
        status: response.status,
        checkedAt,
        latencyMs
      };
    }
    return {
      ok: true,
      provider: config.provider,
      model: config.model,
      checkedAt,
      latencyMs,
      quotaStatus: 'request_accepted',
      usage: sanitizeUsage(payload?.usage)
    };
  } catch (error) {
    return {
      ok: false,
      provider: config.provider,
      model: config.model,
      error: error?.name === 'TimeoutError' ? 'MODEL_PROVIDER_TIMEOUT' : 'MODEL_PROVIDER_UNAVAILABLE',
      checkedAt,
      latencyMs: Date.now() - startedAt
    };
  }
}

function isTransientModelProbeFailure(result) {
  return [
    'MODEL_RATE_LIMITED',
    'MODEL_PROVIDER_TIMEOUT',
    'MODEL_PROVIDER_UNAVAILABLE'
  ].includes(result?.error);
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function modelProbeError(status) {
  if (status === 401 || status === 403) return 'MODEL_CREDENTIALS_INVALID';
  if (status === 402) return 'MODEL_QUOTA_EXHAUSTED';
  if (status === 404) return 'MODEL_NOT_FOUND';
  if (status === 408 || status === 504) return 'MODEL_PROVIDER_TIMEOUT';
  if (status === 429) return 'MODEL_RATE_LIMITED';
  return status >= 500 ? 'MODEL_PROVIDER_UNAVAILABLE' : 'MODEL_PROVIDER_ERROR';
}

export async function runAgentModelCompletion({
  env = process.env,
  fetchImpl = globalThis.fetch,
  agent,
  context = {},
  purpose = 'agent_draft',
  messages = [],
  responseFormat = 'json_object',
  routeTask = '',
  logicalModel = '',
  modelPipeline = '',
  maxTokens,
  temperature
} = {}) {
  const config = getModelGatewayConfig(env);
  if (!config.enabled) {
    return {
      ok: false,
      skipped: true,
      reason: 'MODEL_GATEWAY_NOT_CONFIGURED',
      provider: config.provider,
      model: config.model
    };
  }
  if (typeof fetchImpl !== 'function') {
    return {
      ok: false,
      skipped: true,
      reason: 'FETCH_UNAVAILABLE',
      provider: config.provider,
      model: config.model
    };
  }
  if (!Array.isArray(messages) || !messages.length) {
    return {
      ok: false,
      skipped: true,
      reason: 'MODEL_MESSAGES_EMPTY',
      provider: config.provider,
      model: config.model
    };
  }
  if (config.provider !== 'deepseek') {
    return {
      ok: false,
      skipped: true,
      reason: 'MODEL_PROVIDER_UNSUPPORTED',
      provider: config.provider,
      model: config.model
    };
  }
  const route = logicalModel
    ? routeModelForTask(logicalModel === 'r1' ? '税务计算' : '聊天')
    : routeModelForTask(routeTask || purpose);
  if (logicalModel === 'r1') {
    route.logicalModel = 'r1';
    route.pipeline = ['r1'];
    route.thinking = true;
    route.reason = 'explicit_r1';
  } else if (logicalModel === 'v3') {
    route.logicalModel = 'v3';
    route.pipeline = ['v3'];
    route.thinking = false;
    route.reason = 'explicit_v3';
  }
  // 租户在 agent workflow 里配置的 modelPipeline 优先生效,
  // 让"调整工作流模型管线"真实改变运行时调用。
  applyConfiguredPipeline(route, modelPipeline);
  return runDeepSeekRoute({
    config,
    fetchImpl,
    agent,
    context,
    purpose,
    messages,
    responseFormat,
    route,
    maxTokens,
    temperature
  });
}

async function runDeepSeekRoute({
  config,
  fetchImpl,
  agent,
  context,
  purpose,
  messages,
  responseFormat,
  route,
  maxTokens,
  temperature
}) {
  const executablePipeline = route.pipeline.filter((item) => item === 'v3' || item === 'r1');
  if (executablePipeline.length === 2 && executablePipeline[0] === 'r1' && executablePipeline[1] === 'v3') {
    const reasoning = await callDeepSeekChat({
      config,
      fetchImpl,
      agent,
      context,
      purpose,
      messages,
      responseFormat,
      route: { ...route, logicalModel: 'r1', thinking: true, pipeline: ['r1'] },
      maxTokens,
      temperature
    });
    if (!reasoning.ok) return reasoning;
    const explanationMessages = [
      ...messages,
      {
        role: 'assistant',
        content: `R1推理结果：${reasoning.content}`
      },
      {
        role: 'user',
        content: '请基于上面的推理结果，输出面向企业端可读的中文 JSON，保留风险提示和下一步操作，不新增执行动作。'
      }
    ];
    const explanation = await callDeepSeekChat({
      config,
      fetchImpl,
      agent,
      context,
      purpose: `${purpose}:explain`,
      messages: explanationMessages,
      responseFormat,
      route: { ...route, logicalModel: 'v3', thinking: false, pipeline: ['v3'] },
      maxTokens,
      temperature
    });
    return {
      ...explanation,
      pipeline: ['r1', 'v3'],
      routeReason: route.reason,
      providerInvocations: [
        ...(reasoning.providerInvocations || []),
        ...(explanation.providerInvocations || [])
      ],
      intermediate: {
        provider: reasoning.provider,
        model: reasoning.model,
        logicalModel: reasoning.logicalModel,
        latencyMs: reasoning.latencyMs
      },
      latencyMs: Number(reasoning.latencyMs || 0) + Number(explanation.latencyMs || 0)
    };
  }
  const step = executablePipeline[0] || route.logicalModel || 'v3';
  return callDeepSeekChat({
    config,
    fetchImpl,
    agent,
    context,
    purpose,
    messages,
    responseFormat,
    route: { ...route, logicalModel: step, thinking: step === 'r1' },
    maxTokens,
    temperature
  });
}

async function callDeepSeekChat({
  config,
  fetchImpl,
  agent,
  context,
  purpose,
  messages,
  responseFormat,
  route,
  maxTokens,
  temperature
}) {
  const startedAt = Date.now();
  const occurredAt = new Date().toISOString();
  const localInvocationId = `provider_invocation_${crypto.randomUUID()}`;
  const logicalModel = route?.logicalModel === 'r1' ? 'r1' : 'v3';
  const model = config.models?.[logicalModel] || config.model;
  try {
    const thinking = logicalModel === 'r1';
    const body = {
      model,
      messages: sanitizeMessages(messages),
      max_tokens: Number.isFinite(maxTokens) ? maxTokens : config.maxTokens,
      stream: false,
      response_format: responseFormat === 'json_object' ? { type: 'json_object' } : undefined,
      thinking: { type: thinking ? 'enabled' : 'disabled' }
    };
    if (thinking) {
      body.reasoning_effort = 'high';
    } else {
      body.temperature = Number.isFinite(temperature) ? temperature : config.temperature;
    }
    const response = await fetchImpl(`${config.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${config.apiKey}`,
        'content-type': 'application/json'
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(config.timeoutMs)
    });
    const responseText = await response.text();
    if (!response.ok) {
      const errorCode = modelProbeError(response.status);
      return {
        ok: false,
        provider: config.provider,
        model,
        logicalModel,
        pipeline: route?.pipeline || [logicalModel],
        routeReason: route?.reason || '',
        taskId: context.taskId || '',
        error: errorCode,
        status: response.status,
        latencyMs: Date.now() - startedAt,
        providerInvocations: [modelProviderInvocation({
          invocationId: localInvocationId,
          config,
          model,
          logicalModel,
          outcome: 'failed',
          fallbackResult: errorCode,
          occurredAt
        })]
      };
    }
    const payload = parseJson(responseText);
    const content = payload?.choices?.[0]?.message?.content;
    const ok = Boolean(content);
    const usage = sanitizeUsage(payload?.usage);
    return {
      ok,
      provider: config.provider,
      model,
      logicalModel,
      pipeline: route?.pipeline || [logicalModel],
      routeReason: route?.reason || '',
      agentId: agent?.id || '',
      purpose,
      content: String(content || ''),
      usage: payload?.usage || null,
      tenantId: context.organizationId || '',
      enterpriseId: context.enterpriseId || '',
      taskId: context.taskId || '',
      latencyMs: Date.now() - startedAt,
      providerInvocations: [modelProviderInvocation({
        invocationId: safeProviderInvocationId(payload?.id) || localInvocationId,
        config,
        model,
        logicalModel,
        outcome: ok ? 'succeeded' : 'failed',
        usage,
        fallbackResult: ok ? '' : 'MODEL_RESPONSE_INVALID',
        occurredAt
      })]
    };
  } catch (error) {
    const errorCode = error?.name === 'TimeoutError'
      ? 'MODEL_PROVIDER_TIMEOUT'
      : 'MODEL_PROVIDER_UNAVAILABLE';
    return {
      ok: false,
      provider: config.provider,
      model: config.models?.[route?.logicalModel === 'r1' ? 'r1' : 'v3'] || config.model,
      logicalModel: route?.logicalModel || 'v3',
      pipeline: route?.pipeline || [route?.logicalModel || 'v3'],
      routeReason: route?.reason || '',
      taskId: context.taskId || '',
      error: errorCode,
      latencyMs: Date.now() - startedAt,
      providerInvocations: [modelProviderInvocation({
        invocationId: localInvocationId,
        config,
        model: config.models?.[route?.logicalModel === 'r1' ? 'r1' : 'v3'] || config.model,
        logicalModel: route?.logicalModel || 'v3',
        outcome: 'failed',
        fallbackResult: errorCode,
        occurredAt
      })]
    };
  }
}

function modelProviderInvocation({
  invocationId,
  config,
  model,
  logicalModel,
  outcome,
  usage = null,
  fallbackResult = '',
  occurredAt
}) {
  const safeUsage = sanitizeUsage(usage);
  return {
    invocationId,
    provider: 'deepseek',
    capability: `model_completion:${String(model || logicalModel || 'unknown').slice(0, 80)}`,
    outcome,
    units: Number(safeUsage?.total_tokens || 0),
    costMicros: estimateModelCostMicros(config, safeUsage),
    fallbackResult,
    occurredAt,
    externalApiCalled: true
  };
}

function estimateModelCostMicros(config, usage) {
  if (
    !usage
    || config.inputPricePerMillionCny === null
    || config.outputPricePerMillionCny === null
  ) return 0;
  const costCny = (
    Number(usage.prompt_tokens || 0) * config.inputPricePerMillionCny
    + Number(usage.completion_tokens || 0) * config.outputPricePerMillionCny
  ) / 1_000_000;
  return Math.max(0, Math.round(costCny * 1_000_000));
}

function safeProviderInvocationId(value) {
  const normalized = String(value || '').trim();
  return /^[A-Za-z0-9_.:-]{1,160}$/.test(normalized) ? normalized : '';
}

function sanitizeMessages(messages) {
  return messages.map((message) => ({
    role: ['system', 'user', 'assistant', 'tool'].includes(message.role) ? message.role : 'user',
    content: String(message.content || '').slice(0, 12000)
  }));
}

function parseJson(value) {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function sanitizeUsage(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const promptTokens = nonNegativeInteger(usage.prompt_tokens ?? usage.promptTokens);
  const completionTokens = nonNegativeInteger(usage.completion_tokens ?? usage.completionTokens);
  const totalTokens = nonNegativeInteger(
    usage.total_tokens ?? usage.totalTokens ?? (
      promptTokens !== null && completionTokens !== null ? promptTokens + completionTokens : null
    )
  );
  if (promptTokens === null || completionTokens === null || totalTokens === null) {
    return null;
  }
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: totalTokens
  };
}

function normalizeBaseUrl(value) {
  return String(value || DEFAULT_DEEPSEEK_BASE_URL).trim().replace(/\/+$/, '');
}

function clampNumber(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(min, Math.min(max, number));
}

function optionalNonNegativeNumber(value) {
  if (value === undefined || value === null || String(value).trim() === '') return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

function nonNegativeInteger(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return null;
  return Math.trunc(number);
}
