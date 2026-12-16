import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile as execFileCallback } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

import {
  createValidationSummary,
  runRealAiProviderValidation,
  runRealAiProviderValidationCli
} from '../scripts/validate-real-ai-provider.mjs';

const execFile = promisify(execFileCallback);
const scriptPath = fileURLToPath(new URL('../scripts/validate-real-ai-provider.mjs', import.meta.url));

test('runRealAiProviderValidation refuses to run without explicit allow flag', async () => {
  await assert.rejects(
    runRealAiProviderValidation({
      env: {},
      probe: async () => ({ ok: true, latencyMs: 10, usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })
    }),
    (error) => {
      assert.equal(error.code, 'REAL_AI_VALIDATION_NOT_ALLOWED');
      return true;
    }
  );
});

test('runRealAiProviderValidation clamps defaults into a complete summary and cost stays unverified without both prices', async () => {
  const calls = [];
  const result = await runRealAiProviderValidation({
    env: { ALLOW_REAL_AI_VALIDATION: 'true' },
    probe: async () => {
      calls.push('probe');
      return {
        ok: true,
        provider: 'deepseek',
        model: 'deepseek-v4-flash',
        latencyMs: 20 + calls.length,
        status: 200,
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
      };
    }
  });

  assert.equal(calls.length, 3);
  assert.equal(result.exitCode, 0);
  assert.equal(result.summary.requestCount, 3);
  assert.equal(result.summary.concurrency, 1);
  assert.equal(result.summary.successRate, 1);
  assert.equal(result.summary.tokens.prompt, 30);
  assert.equal(result.summary.tokens.completion, 15);
  assert.equal(result.summary.tokens.total, 45);
  assert.equal(result.summary.costStatus, 'unverified');
});

test('runRealAiProviderValidation rejects out-of-range requests and concurrency', async () => {
  await assert.rejects(
    runRealAiProviderValidation({
      env: { ALLOW_REAL_AI_VALIDATION: 'true' },
      args: { requests: 0 },
      probe: async () => ({ ok: true, latencyMs: 1, usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })
    }),
    /requests must be between 1 and 20/i
  );

  await assert.rejects(
    runRealAiProviderValidation({
      env: { ALLOW_REAL_AI_VALIDATION: 'true' },
      args: { concurrency: 6 },
      probe: async () => ({ ok: true, latencyMs: 1, usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })
    }),
    /concurrency must be between 1 and 5/i
  );
});

test('runRealAiProviderValidation returns non-zero and redacts secrets when any probe fails', async () => {
  const result = await runRealAiProviderValidation({
    env: {
      ALLOW_REAL_AI_VALIDATION: 'true',
      DEEPSEEK_API_KEY: 'super-secret',
      AI_INPUT_PRICE_PER_MILLION_CNY: '2',
      AI_OUTPUT_PRICE_PER_MILLION_CNY: '8'
    },
    args: { requests: 2, concurrency: 2 },
    probe: async () => ({
      ok: false,
      provider: 'deepseek',
      model: 'deepseek-v4-flash',
      latencyMs: 45,
      status: 429,
      error: 'MODEL_RATE_LIMITED',
      body: 'forbidden body',
      authorization: 'Bearer super-secret'
    })
  });

  assert.equal(result.exitCode, 1);
  assert.equal(result.summary.successRate, 0);
  assert.equal(result.summary.statusCounts['429'], 2);
  assert.equal(result.summary.errorCounts.MODEL_RATE_LIMITED, 2);
  assert.equal(JSON.stringify(result).includes('super-secret'), false);
  assert.equal(JSON.stringify(result).includes('forbidden body'), false);
  assert.equal(JSON.stringify(result).includes('Authorization'), false);
});

test('runRealAiProviderValidation keeps successful probes successful when usage is missing', async () => {
  const result = await runRealAiProviderValidation({
    env: {
      ALLOW_REAL_AI_VALIDATION: 'true',
      AI_INPUT_PRICE_PER_MILLION_CNY: '2',
      AI_OUTPUT_PRICE_PER_MILLION_CNY: '8'
    },
    args: { requests: 1, concurrency: 1 },
    probe: async () => ({
      ok: true,
      provider: 'deepseek',
      model: 'deepseek-v4-flash',
      latencyMs: 12,
      status: 200
    })
  });

  assert.equal(result.summary.failureCount, 0);
  assert.equal(result.summary.statisticsComplete, false);
  assert.equal(result.summary.costStatus, 'unverified');
  assert.equal(result.summary.costCny, null);
  assert.equal(result.exitCode, 0);
});

test('runRealAiProviderValidation marks statistics and cost unverified when failed probes omit usage', async () => {
  let callCount = 0;
  const result = await runRealAiProviderValidation({
    env: {
      ALLOW_REAL_AI_VALIDATION: 'true',
      AI_INPUT_PRICE_PER_MILLION_CNY: '2',
      AI_OUTPUT_PRICE_PER_MILLION_CNY: '8'
    },
    args: { requests: 2, concurrency: 1 },
    probe: async () => {
      callCount += 1;
      return {
        ok: false,
        latencyMs: 10,
        status: callCount === 1 ? 429 : 500,
        error: callCount === 1 ? 'MODEL_RATE_LIMITED' : 'MODEL_PROVIDER_UNAVAILABLE'
      };
    }
  });

  assert.equal(result.exitCode, 1);
  assert.equal(result.summary.failureCount, 2);
  assert.equal(result.summary.statusCounts['429'], 1);
  assert.equal(result.summary.statusCounts['500'], 1);
  assert.equal(result.summary.statisticsComplete, false);
  assert.equal(result.summary.costStatus, 'unverified');
  assert.equal(result.summary.costCny, null);
});

test('runRealAiProviderValidation enforces configured concurrency while running probes in parallel', { timeout: 1000 }, async () => {
  let started = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  let releaseProbes;
  let resolveConcurrencyReached;
  const delayedProbe = new Promise((resolve) => {
    releaseProbes = resolve;
  });
  const concurrencyReached = new Promise((resolve) => {
    resolveConcurrencyReached = resolve;
  });

  const validation = runRealAiProviderValidation({
    env: { ALLOW_REAL_AI_VALIDATION: 'true' },
    args: { requests: 4, concurrency: 3 },
    probe: async () => {
      started += 1;
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      if (started === 3) resolveConcurrencyReached();
      await delayedProbe;
      inFlight -= 1;
      return {
        ok: true,
        latencyMs: 10,
        status: 200,
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
      };
    }
  });

  await concurrencyReached;
  assert.equal(started, 3);
  assert.equal(maxInFlight, 3);
  assert.ok(maxInFlight > 1);

  releaseProbes();
  const result = await validation;
  assert.equal(result.summary.successCount, 4);
  assert.ok(maxInFlight <= 3);
});

test('createValidationSummary calculates percentiles and verified cost when both prices are finite non-negative numbers', () => {
  const summary = createValidationSummary({
    requestCount: 4,
    concurrency: 2,
    startedAt: '2026-07-13T00:00:00.000Z',
    finishedAt: '2026-07-13T00:00:02.000Z',
    results: [
      { ok: true, latencyMs: 10, status: 200, usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 } },
      { ok: true, latencyMs: 20, status: 200, usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 } },
      { ok: true, latencyMs: 40, status: 200, usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 } },
      { ok: false, latencyMs: 100, status: 500, error: 'MODEL_PROVIDER_UNAVAILABLE', usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } }
    ],
    env: {
      AI_INPUT_PRICE_PER_MILLION_CNY: '2',
      AI_OUTPUT_PRICE_PER_MILLION_CNY: '8'
    }
  });

  assert.equal(summary.latencyMs.p50, 20);
  assert.equal(summary.latencyMs.p95, 100);
  assert.equal(summary.latencyMs.max, 100);
  assert.equal(summary.tokens.total, 450);
  assert.equal(summary.costStatus, 'verified');
  assert.equal(summary.costCny, 0.0018);
});

test('createValidationSummary keeps cost unverified when an input price is empty or whitespace', () => {
  for (const inputPrice of ['', '   ']) {
    const summary = createValidationSummary({
      requestCount: 1,
      concurrency: 1,
      results: [
        { ok: true, latencyMs: 10, usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 } }
      ],
      env: {
        AI_INPUT_PRICE_PER_MILLION_CNY: inputPrice,
        AI_OUTPUT_PRICE_PER_MILLION_CNY: '8'
      }
    });

    assert.equal(summary.costStatus, 'unverified');
    assert.equal(summary.costCny, null);
  }
});

test('createValidationSummary uses nearest-rank percentiles', () => {
  const summary = createValidationSummary({
    requestCount: 3,
    concurrency: 1,
    results: [
      { ok: true, latencyMs: 10, usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
      { ok: true, latencyMs: 20, usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
      { ok: true, latencyMs: 30, usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }
    ],
    env: {}
  });

  assert.equal(summary.latencyMs.p50, 20);
  assert.equal(summary.latencyMs.p95, 30);
});

test('runRealAiProviderValidationCli emits only a stable safe error when a probe throws sensitive text', async () => {
  const stdoutWrites = [];
  const stderrWrites = [];
  let exitCode = null;
  const sensitiveMessage = 'Authorization: Bearer super-secret body=MODEL_RESPONSE_TEXT';

  const result = await runRealAiProviderValidationCli({
    argv: ['--requests', '1'],
    env: { ALLOW_REAL_AI_VALIDATION: 'true' },
    probe: async () => {
      throw new Error(sensitiveMessage);
    },
    stdout: { write: (chunk) => stdoutWrites.push(String(chunk)) },
    stderr: { write: (chunk) => stderrWrites.push(String(chunk)) },
    setExitCode: (value) => {
      exitCode = value;
    }
  });

  const stderr = stderrWrites.join('');
  assert.equal(exitCode, 1);
  assert.deepEqual(result, { exitCode: 1, error: 'REAL_AI_VALIDATION_FAILED' });
  assert.deepEqual(JSON.parse(stderr), {
    ok: false,
    error: 'REAL_AI_VALIDATION_FAILED',
    message: 'Real AI provider validation failed'
  });
  assert.equal(stdoutWrites.join(''), '');
  assert.equal(stderr.includes('Authorization'), false);
  assert.equal(stderr.includes('super-secret'), false);
  assert.equal(stderr.includes('MODEL_RESPONSE_TEXT'), false);
  assert.equal(stderr.includes(sensitiveMessage), false);
});

test('runRealAiProviderValidationCli uses process contract without running on import', async () => {
  const writes = [];
  let exitCode = null;
  await runRealAiProviderValidationCli({
    argv: ['--requests', '1'],
    env: { ALLOW_REAL_AI_VALIDATION: 'true' },
    probe: async () => ({
      ok: true,
      provider: 'deepseek',
      model: 'deepseek-v4-flash',
      latencyMs: 12,
      status: 200,
      usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 }
    }),
    stdout: { write: (chunk) => writes.push(String(chunk)) },
    stderr: { write: (chunk) => writes.push(String(chunk)) },
    setExitCode: (value) => {
      exitCode = value;
    }
  });

  assert.equal(exitCode, 0);
  assert.match(writes.join(''), /"requestCount": 1/);

  const imported = await execFile(process.execPath, ['--input-type=module', '--eval', `import ${JSON.stringify(scriptPath)};`], {
    env: { ...process.env, ALLOW_REAL_AI_VALIDATION: 'false' }
  });
  assert.equal(imported.stderr, '');
  assert.equal(imported.stdout, '');
});
