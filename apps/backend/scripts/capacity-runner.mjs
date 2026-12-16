import fs from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { readCaptchaCode } from '../tests/helpers/login-captcha.js';

const REMOTE_ACKNOWLEDGEMENT = 'I_UNDERSTAND_THIS_IS_A_LOAD_TEST';
const PRODUCTION_ACKNOWLEDGEMENT = 'PRODUCTION_LOAD_APPROVED';
const PRODUCTION_HOSTS = new Set([
  'tax.example',
  'www.tax.example',
  'app.tax.example'
]);

export function summarizeCapacitySamples(samples) {
  const durations = samples.map((sample) => Number(sample.durationMs) || 0).sort((left, right) => left - right);
  const statuses = {};
  const errors = {};
  let successes = 0;
  for (const sample of samples) {
    const status = String(sample.status || 'network_error');
    statuses[status] = (statuses[status] || 0) + 1;
    if (!sample.ok && sample.errorCode) {
      errors[sample.errorCode] = (errors[sample.errorCode] || 0) + 1;
    }
    if (sample.ok) successes += 1;
  }
  const requests = samples.length;
  return {
    requests,
    successes,
    failures: requests - successes,
    successRate: requests ? round((successes / requests) * 100, 3) : 0,
    p50Ms: percentile(durations, 50),
    p95Ms: percentile(durations, 95),
    maxMs: durations.at(-1) || 0,
    statuses,
    errors
  };
}

export function evaluateCapacityThresholds(summary, thresholds) {
  const failures = [];
  if (summary.successRate < thresholds.minSuccessRate) {
    failures.push('SUCCESS_RATE_BELOW_THRESHOLD');
  }
  if (summary.p95Ms > thresholds.maxP95Ms) {
    failures.push('P95_ABOVE_THRESHOLD');
  }
  return { passed: failures.length === 0, failures };
}

export async function runCapacityStage({ concurrency, requestsPerUser = 1, request }) {
  const users = positiveInteger(concurrency, 'concurrency');
  const iterations = positiveInteger(requestsPerUser, 'requestsPerUser');
  if (users > 5000) throw new Error('CAPACITY_CONCURRENCY_TOO_HIGH');
  if (typeof request !== 'function') throw new Error('CAPACITY_REQUEST_REQUIRED');

  const samples = [];
  const startedAt = performance.now();
  await Promise.all(Array.from({ length: users }, async (_, userIndex) => {
    for (let iteration = 0; iteration < iterations; iteration += 1) {
      const requestStartedAt = performance.now();
      try {
        const response = await request({ userIndex, iteration });
        samples.push({
          durationMs: round(performance.now() - requestStartedAt, 3),
          status: response?.status || 0,
          ok: response?.ok === true,
          errorCode: response?.errorCode || ''
        });
      } catch (error) {
        samples.push({
          durationMs: round(performance.now() - requestStartedAt, 3),
          status: error?.code || 'network_error',
          ok: false,
          errorCode: error?.code || error?.message || 'network_error'
        });
      }
    }
  }));

  return {
    concurrency: users,
    requestsPerUser: iterations,
    elapsedMs: round(performance.now() - startedAt, 3),
    ...summarizeCapacitySamples(samples)
  };
}

export function assertSafeCapacityTarget(baseUrl, options = {}) {
  const target = new URL(baseUrl);
  const loopback = ['127.0.0.1', 'localhost', '::1'].includes(target.hostname);
  if (loopback) return target;
  if (!options.allowRemote || options.acknowledgement !== REMOTE_ACKNOWLEDGEMENT) {
    throw new Error('REMOTE_CAPACITY_TARGET_BLOCKED');
  }
  if (PRODUCTION_HOSTS.has(target.hostname)
    && (!options.allowProduction || options.productionAcknowledgement !== PRODUCTION_ACKNOWLEDGEMENT)) {
    throw new Error('PRODUCTION_CAPACITY_TARGET_BLOCKED');
  }
  return target;
}

export function selectCapacityToken(tokens, userIndex) {
  if (!Array.isArray(tokens) || !tokens.length) return '';
  return String(tokens[userIndex % tokens.length] || '');
}

export async function performCaptchaLogin({
  baseUrl,
  username,
  password,
  fetchImpl = globalThis.fetch
}) {
  if (typeof fetchImpl !== 'function') throw new Error('CAPACITY_FETCH_REQUIRED');
  const challengeResponse = await fetchImpl(new URL('/api/auth/captcha', baseUrl), { method: 'GET' });
  if (!challengeResponse.ok) return challengeResponse;
  const challenge = await challengeResponse.json();
  const captchaCode = readCaptchaCode(challenge.image);
  if (!challenge.captchaId || !/^\d{4}$/.test(captchaCode)) {
    throw new Error('CAPACITY_CAPTCHA_INVALID');
  }
  return fetchImpl(new URL('/api/auth/login', baseUrl), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      username,
      password,
      captchaId: challenge.captchaId,
      captchaCode
    }),
    signal: AbortSignal.timeout(30_000)
  });
}

export async function normalizeCapacityResponse(response) {
  if (response?.ok === true) {
    if (response.body) {
      for await (const _chunk of response.body) {
        // Drain the complete response so latency and stage boundaries include transport work.
      }
    }
    return { status: response.status || 0, ok: true, errorCode: '' };
  }
  const payload = await response?.json?.().catch(() => ({})) || {};
  return {
    status: response?.status || 0,
    ok: false,
    errorCode: payload.error || payload.code || `HTTP_${response?.status || 0}`
  };
}

function percentile(sortedValues, percentage) {
  if (!sortedValues.length) return 0;
  const index = Math.max(0, Math.ceil((percentage / 100) * sortedValues.length) - 1);
  return sortedValues[index];
}

function positiveInteger(value, name) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) throw new Error(`INVALID_${name.toUpperCase()}`);
  return parsed;
}

function round(value, digits) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function parseArguments(argv) {
  return Object.fromEntries(argv.map((argument) => {
    const [key, ...parts] = argument.replace(/^--/, '').split('=');
    return [key, parts.length ? parts.join('=') : 'true'];
  }));
}

export function buildCapacityRequestDefinition(name, args, { requestIndex, userIndex }) {
  const sessionId = args['session-prefix'] ? `${args['session-prefix']}${userIndex}` : undefined;
  const runId = String(args['run-id'] || 'capacity').trim();
  if (!/^[a-z0-9-]{1,80}$/i.test(runId)) throw new Error('CAPACITY_RUN_ID_INVALID');
  const definitions = {
    health: { method: 'GET', path: '/health/ready' },
    bootstrap: { method: 'GET', path: '/api/bootstrap', authenticated: true },
    tickets: {
      method: 'POST', path: '/api/tickets/list', authenticated: true,
      body: { page: 1, pageSize: 20 }
    },
    approvals: {
      method: 'POST', path: '/api/approvals/list', authenticated: true,
      body: { page: 1, pageSize: 20 }
    },
    'accounting-books': {
      method: 'POST', path: '/api/accounting/account-books/list', authenticated: true,
      body: {}
    },
    consultation: {
      method: 'POST', path: '/api/chat/messages', authenticated: true, writes: true,
      body: {
        message: `${runId}:consultation:${userIndex}:${requestIndex} ${args.message || '我要查看当前服务进度'}`,
        ...(sessionId ? { sessionId } : {})
      }
    },
    upload: {
      method: 'POST', path: '/api/chat/attachments', authenticated: true, writes: true,
      body: {
        name: `${runId}-upload-${userIndex}-${requestIndex}.png`,
        mimeType: 'image/png',
        contentBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=',
        ...(sessionId ? { sessionId } : {})
      }
    }
  };
  const definition = definitions[name];
  if (!definition) throw new Error(`UNKNOWN_CAPACITY_SCENARIO:${name}`);
  if (definition.writes && args['allow-write-scenario'] !== 'true') {
    throw new Error('CAPACITY_WRITE_SCENARIO_BLOCKED');
  }
  return definition;
}

async function main() {
  const args = parseArguments(process.argv.slice(2));
  const baseUrl = args['base-url'] || process.env.CAPACITY_BASE_URL || 'http://127.0.0.1:3122';
  assertSafeCapacityTarget(baseUrl, {
    allowRemote: args['allow-remote'] === 'true',
    acknowledgement: process.env.CAPACITY_REMOTE_ACKNOWLEDGEMENT,
    allowProduction: args['allow-production'] === 'true',
    productionAcknowledgement: process.env.CAPACITY_PRODUCTION_ACKNOWLEDGEMENT
  });
  const scenario = args.scenario || 'bootstrap';
  const concurrency = positiveInteger(args.concurrency || 100, 'concurrency');
  const requestsPerUser = positiveInteger(args['requests-per-user'] || 1, 'requestsPerUser');
  const token = args.token || process.env.CAPACITY_AUTH_TOKEN || '';
  const tokenFilePayload = args['tokens-file']
    ? JSON.parse(await fs.readFile(args['tokens-file'], 'utf8'))
    : null;
  const tokens = Array.isArray(tokenFilePayload) ? tokenFilePayload : tokenFilePayload?.tokens || [];
  const loginPassword = process.env.CAPACITY_LOGIN_PASSWORD || '';
  const loginUsernamePrefix = args['username-prefix'] || 'capacity_customer_';
  if (scenario === 'login' && args['allow-auth-scenario'] !== 'true') {
    throw new Error('CAPACITY_AUTH_SCENARIO_BLOCKED');
  }
  if (scenario === 'login' && !loginPassword) throw new Error('CAPACITY_LOGIN_PASSWORD_REQUIRED');
  let requestIndex = 0;

  const summary = await runCapacityStage({
    concurrency,
    requestsPerUser,
    request: async ({ userIndex }) => {
      requestIndex += 1;
      if (scenario === 'login') {
        return normalizeCapacityResponse(await performCaptchaLogin({
          baseUrl,
          username: `${loginUsernamePrefix}${userIndex}`,
          password: loginPassword
        }));
      }
      const definition = buildCapacityRequestDefinition(scenario, args, { requestIndex, userIndex });
      const requestToken = selectCapacityToken(tokens, userIndex) || token;
      if (definition.authenticated && !requestToken) throw Object.assign(new Error('CAPACITY_AUTH_TOKEN_REQUIRED'), { code: 'auth_missing' });
      const response = await fetch(new URL(definition.path, baseUrl), {
        method: definition.method,
        headers: {
          ...(definition.body ? { 'content-type': 'application/json' } : {}),
          ...(requestToken ? { authorization: `Bearer ${requestToken}` } : {}),
          'x-request-id': `capacity-${Date.now()}-${requestIndex}`
        },
        body: definition.body ? JSON.stringify(definition.body) : undefined,
        signal: AbortSignal.timeout(30_000)
      });
      return normalizeCapacityResponse(response);
    }
  });

  const thresholds = {
    minSuccessRate: Number(args['min-success-rate'] || 99.9),
    maxP95Ms: Number(args['max-p95-ms'] || 1500)
  };
  const result = {
    generatedAt: new Date().toISOString(),
    target: new URL(baseUrl).origin,
    scenario,
    thresholds,
    ...summary,
    evaluation: evaluateCapacityThresholds(summary, thresholds)
  };
  const serialized = `${JSON.stringify(result, null, 2)}\n`;
  if (args.output) await fs.writeFile(args.output, serialized, 'utf8');
  process.stdout.write(serialized);
  if (!result.evaluation.passed) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
