import { pathToFileURL } from 'node:url';

import { probeModelGateway } from '../server/model-gateway/index.js';

const DEFAULT_REQUESTS = 3;
const DEFAULT_CONCURRENCY = 1;
const REQUESTS_RANGE = { min: 1, max: 20 };
const CONCURRENCY_RANGE = { min: 1, max: 5 };
const SAFE_CLI_ERROR_MESSAGES = {
  REAL_AI_VALIDATION_NOT_ALLOWED: 'Real AI provider validation is not allowed',
  REAL_AI_VALIDATION_INVALID_ARGUMENT: 'Real AI provider validation arguments are invalid',
  REAL_AI_VALIDATION_INVALID_PROBE: 'Real AI provider validation probe is invalid',
  REAL_AI_VALIDATION_FAILED: 'Real AI provider validation failed'
};

export function parseValidationArgs(argv = []) {
  const args = { requests: DEFAULT_REQUESTS, concurrency: DEFAULT_CONCURRENCY };
  for (let index = 0; index < argv.length; index += 1) {
    const token = String(argv[index] || '').trim();
    if (!token) continue;
    if (token === '--requests') {
      args.requests = parseIntegerArg(argv[index + 1], 'requests');
      index += 1;
      continue;
    }
    if (token === '--concurrency') {
      args.concurrency = parseIntegerArg(argv[index + 1], 'concurrency');
      index += 1;
      continue;
    }
    if (token === '--help') {
      args.help = true;
      continue;
    }
    throw validationError('REAL_AI_VALIDATION_INVALID_ARGUMENT', `Unknown argument: ${token}`);
  }
  validateRange('requests', args.requests, REQUESTS_RANGE);
  validateRange('concurrency', args.concurrency, CONCURRENCY_RANGE);
  return args;
}

export async function runRealAiProviderValidation({
  env = process.env,
  argv,
  args,
  probe = probeModelGateway,
  fetchImpl,
  now = () => new Date()
} = {}) {
  ensureAllowed(env);
  if (typeof probe !== 'function') {
    throw validationError('REAL_AI_VALIDATION_INVALID_PROBE', 'probe must be a function');
  }
  const parsedArgs = normalizeValidationArgs(args, argv);
  if (parsedArgs.help) {
    return {
      exitCode: 0,
      summary: {
        help: 'Usage: node scripts/validate-real-ai-provider.mjs [--requests <1-20>] [--concurrency <1-5>]'
      },
      results: []
    };
  }

  const startedAt = now().toISOString();
  const results = await executeConcurrent(parsedArgs.requests, parsedArgs.concurrency, async () =>
    sanitizeProbeResult(await probe({ env, fetchImpl }))
  );
  const finishedAt = now().toISOString();
  const summary = createValidationSummary({
    requestCount: parsedArgs.requests,
    concurrency: parsedArgs.concurrency,
    startedAt,
    finishedAt,
    results,
    env
  });

  return {
    exitCode: summary.failureCount === 0 ? 0 : 1,
    summary,
    results
  };
}

export async function runRealAiProviderValidationCli({
  argv = process.argv.slice(2),
  env = process.env,
  probe = probeModelGateway,
  fetchImpl,
  stdout = process.stdout,
  stderr = process.stderr,
  setExitCode = (value) => {
    process.exitCode = value;
  }
} = {}) {
  try {
    const result = await runRealAiProviderValidation({ argv, env, probe, fetchImpl });
    stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    setExitCode(result.exitCode);
    return result;
  } catch (error) {
    const payload = createSafeCliErrorPayload(error);
    stderr.write(`${JSON.stringify(payload, null, 2)}\n`);
    setExitCode(1);
    return { exitCode: 1, error: payload.error };
  }
}

export function createValidationSummary({
  requestCount,
  concurrency,
  startedAt,
  finishedAt,
  results = [],
  env = process.env
} = {}) {
  const latencies = results
    .map((item) => Number(item?.latencyMs))
    .filter((value) => Number.isFinite(value) && value >= 0)
    .sort((left, right) => left - right);
  const successCount = results.filter((item) => item?.ok).length;
  const failureCount = results.length - successCount;
  const statusCounts = {};
  const errorCounts = {};
  let promptTokens = 0;
  let completionTokens = 0;
  let totalTokens = 0;
  let completeUsage = true;

  for (const result of results) {
    const statusKey = String(result?.status ?? (result?.ok ? 200 : 'unknown'));
    statusCounts[statusKey] = (statusCounts[statusKey] || 0) + 1;
    if (result?.error) {
      errorCounts[result.error] = (errorCounts[result.error] || 0) + 1;
    }
    const usage = normalizeUsage(result?.usage);
    if (usage === null) {
      completeUsage = false;
      continue;
    }
    promptTokens += usage.prompt_tokens;
    completionTokens += usage.completion_tokens;
    totalTokens += usage.total_tokens;
  }

  const pricing = completeUsage
    ? calculateCost({ promptTokens, completionTokens, env })
    : { costStatus: 'unverified', costCny: null };

  return {
    requestCount,
    concurrency,
    startedAt,
    finishedAt,
    successCount,
    failureCount,
    successRate: results.length ? successCount / results.length : 0,
    latencyMs: {
      p50: percentile(latencies, 0.5),
      p95: percentile(latencies, 0.95),
      max: latencies.length ? latencies[latencies.length - 1] : 0
    },
    statusCounts,
    errorCounts,
    tokens: {
      prompt: promptTokens,
      completion: completionTokens,
      total: totalTokens
    },
    costStatus: pricing.costStatus,
    costCny: pricing.costCny,
    statisticsComplete: latencies.length === results.length && completeUsage,
    provider: firstNonEmpty(results.map((item) => item?.provider)),
    model: firstNonEmpty(results.map((item) => item?.model))
  };
}

async function executeConcurrent(requestCount, concurrency, task) {
  const results = new Array(requestCount);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(requestCount, concurrency) }, async () => {
    while (cursor < requestCount) {
      const index = cursor;
      cursor += 1;
      results[index] = await task(index);
    }
  });
  await Promise.all(workers);
  return results;
}

function ensureAllowed(env) {
  if (String(env.ALLOW_REAL_AI_VALIDATION || '').trim().toLowerCase() !== 'true') {
    throw validationError(
      'REAL_AI_VALIDATION_NOT_ALLOWED',
      'Refusing to run without ALLOW_REAL_AI_VALIDATION=true'
    );
  }
}

function sanitizeProbeResult(result) {
  return {
    ok: Boolean(result?.ok),
    provider: String(result?.provider || ''),
    model: String(result?.model || ''),
    checkedAt: String(result?.checkedAt || ''),
    latencyMs: finiteNonNegative(result?.latencyMs, 0),
    quotaStatus: String(result?.quotaStatus || ''),
    status: Number.isInteger(result?.status) ? result.status : (result?.ok ? 200 : undefined),
    error: result?.error ? String(result.error) : undefined,
    usage: normalizeUsage(result?.usage)
  };
}

function normalizeUsage(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const promptTokens = finiteNonNegative(usage.prompt_tokens ?? usage.promptTokens, null);
  const completionTokens = finiteNonNegative(usage.completion_tokens ?? usage.completionTokens, null);
  const totalTokens = finiteNonNegative(
    usage.total_tokens ?? usage.totalTokens ?? (
      promptTokens !== null && completionTokens !== null ? promptTokens + completionTokens : null
    ),
    null
  );
  if (promptTokens === null || completionTokens === null || totalTokens === null) return null;
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: totalTokens
  };
}

function calculateCost({ promptTokens, completionTokens, env }) {
  const inputPrice = parseFiniteNonNegative(env.AI_INPUT_PRICE_PER_MILLION_CNY);
  const outputPrice = parseFiniteNonNegative(env.AI_OUTPUT_PRICE_PER_MILLION_CNY);
  if (inputPrice === null || outputPrice === null) {
    return { costStatus: 'unverified', costCny: null };
  }
  const costCny = (promptTokens / 1_000_000) * inputPrice + (completionTokens / 1_000_000) * outputPrice;
  return { costStatus: 'verified', costCny: Number(costCny.toFixed(10)) };
}

function percentile(values, ratio) {
  if (!values.length) return 0;
  const index = Math.max(0, Math.ceil(values.length * ratio) - 1);
  return values[Math.min(values.length - 1, index)];
}

function parseIntegerArg(value, name) {
  const parsed = Number.parseInt(String(value || ''), 10);
  if (!Number.isInteger(parsed)) {
    throw validationError('REAL_AI_VALIDATION_INVALID_ARGUMENT', `${name} must be an integer`);
  }
  return parsed;
}

function normalizeValidationArgs(args, argv) {
  if (!args) return parseValidationArgs(argv || []);
  const normalized = {
    requests: args.requests ?? DEFAULT_REQUESTS,
    concurrency: args.concurrency ?? DEFAULT_CONCURRENCY,
    help: Boolean(args.help)
  };
  validateRange('requests', normalized.requests, REQUESTS_RANGE);
  validateRange('concurrency', normalized.concurrency, CONCURRENCY_RANGE);
  return normalized;
}

function validateRange(name, value, range) {
  if (!Number.isInteger(value) || value < range.min || value > range.max) {
    throw validationError(
      'REAL_AI_VALIDATION_INVALID_ARGUMENT',
      `${name} must be between ${range.min} and ${range.max}`
    );
  }
}

function parseFiniteNonNegative(value) {
  if (value === undefined || value === null) return null;
  const normalized = String(value).trim();
  if (!normalized) return null;
  const number = Number(normalized);
  if (!Number.isFinite(number) || number < 0) return null;
  return number;
}

function finiteNonNegative(value, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return fallback;
  return number;
}

function firstNonEmpty(values) {
  return values.find((value) => String(value || '').trim()) || '';
}

function validationError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function createSafeCliErrorPayload(error) {
  const candidateCode = String(error?.code || '');
  const code = Object.hasOwn(SAFE_CLI_ERROR_MESSAGES, candidateCode)
    ? candidateCode
    : 'REAL_AI_VALIDATION_FAILED';
  return {
    ok: false,
    error: code,
    message: SAFE_CLI_ERROR_MESSAGES[code]
  };
}

function isCliEntryPoint(metaUrl, entryArg) {
  if (!entryArg) return false;
  return metaUrl === pathToFileURL(entryArg).href;
}

if (isCliEntryPoint(import.meta.url, process.argv[1])) {
  await runRealAiProviderValidationCli();
}
