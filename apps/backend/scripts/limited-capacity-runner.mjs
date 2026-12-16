import fs from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';

export function percentile95(values = []) {
  const sorted = values.map(Number).filter(Number.isFinite).sort((a, b) => a - b);
  return sorted.length ? sorted[Math.max(0, Math.ceil(sorted.length * 0.95) - 1)] : null;
}

export function maxConcurrentByLane(samples = []) {
  const events = [];
  for (const sample of samples) {
    const startedAtMs = Number(sample.body?.startedAtMs);
    const completedAtMs = Number(sample.body?.completedAtMs);
    if (!Number.isFinite(startedAtMs) || !Number.isFinite(completedAtMs) || completedAtMs < startedAtMs) continue;
    const lane = sample.lane === 'critical' ? 'critical' : 'standard';
    events.push({ at: startedAtMs, delta: 1, lane });
    events.push({ at: completedAtMs, delta: -1, lane });
  }
  events.sort((left, right) => left.at - right.at || right.delta - left.delta);
  const active = { standard: 0, critical: 0 };
  const peak = { total: 0, standard: 0, critical: 0 };
  for (const event of events) {
    active[event.lane] += event.delta;
    peak.standard = Math.max(peak.standard, active.standard);
    peak.critical = Math.max(peak.critical, active.critical);
    peak.total = Math.max(peak.total, active.standard + active.critical);
  }
  return peak;
}

export async function runLimitedCapacityValidation({
  baseUrl,
  syntheticToken,
  adminToken,
  soakSeconds,
  fetchImpl = fetch
}) {
  assertLoopback(baseUrl);
  if (String(syntheticToken || '').length < 32 || !adminToken) {
    throw new Error('LIMITED_CAPACITY_RUNNER_CONFIG_REQUIRED');
  }
  const origin = String(baseUrl).replace(/\/$/, '');
  let sequence = 0;
  const hold = async ({ lane = 'standard', holdMs = 25, validationId, signal } = {}) => {
    const startedAt = performance.now();
    try {
      const response = await fetchImpl(`${origin}/internal/capacity/hold`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-capacity-validation-token': syntheticToken,
          'x-capacity-validation-lane': lane,
          'x-request-id': `limited-capacity-${++sequence}`
        },
        body: JSON.stringify({ holdMs, validationId }),
        signal: signal || AbortSignal.timeout(15_000)
      });
      return {
        lane,
        status: response.status,
        ok: response.ok,
        retryAfter: response.headers.get('retry-after'),
        durationMs: performance.now() - startedAt,
        body: await response.json().catch(() => ({}))
      };
    } catch (error) {
      return {
        lane,
        status: 0,
        ok: false,
        aborted: error?.name === 'AbortError',
        durationMs: performance.now() - startedAt,
        body: {}
      };
    }
  };

  const scenarios = [];
  for (const concurrency of [5, 8, 10]) {
    const samples = [];
    for (let offset = 0; offset < 100; offset += concurrency) {
      const count = Math.min(concurrency, 100 - offset);
      samples.push(...await Promise.all(Array.from({ length: count }, () => hold())));
    }
    scenarios.push({
      concurrency,
      requestCount: samples.length,
      successRate: percentage(samples.filter((sample) => sample.ok).length, samples.length),
      p95Ms: rounded(percentile95(samples.map((sample) => sample.durationMs)))
    });
  }

  const reservationSamples = await Promise.all([
    ...Array.from({ length: 8 }, () => hold({ lane: 'standard', holdMs: 750 })),
    ...Array.from({ length: 2 }, () => hold({ lane: 'critical', holdMs: 750 }))
  ]);
  const reservationPeak = maxConcurrentByLane(reservationSamples);

  const activeHolds = [
    ...Array.from({ length: 8 }, () => hold({ lane: 'standard', holdMs: 5000 })),
    ...Array.from({ length: 2 }, () => hold({ lane: 'critical', holdMs: 5000 }))
  ];
  await delay(150);
  const overflowPending = Array.from({ length: 21 }, () => hold({ lane: 'standard', holdMs: 10 }));
  await delay(100);
  const healthSamples = await Promise.all(Array.from({ length: 50 }, async () => {
    const startedAt = performance.now();
    const response = await fetchImpl(`${origin}/health/live`, { signal: AbortSignal.timeout(2000) });
    return { ok: response.ok, durationMs: performance.now() - startedAt };
  }));
  const [activeResults, overflowResults] = await Promise.all([
    Promise.all(activeHolds),
    Promise.all(overflowPending)
  ]);
  const immediateRejections = overflowResults.filter((sample) => sample.status === 503 && sample.durationMs < 1500);
  const timeoutRejections = overflowResults.filter((sample) => sample.status === 503
    && sample.durationMs >= 2500 && sample.durationMs <= 4500);
  const overflowPeak = maxConcurrentByLane(activeResults);

  const cancellationId = `cancel-${Date.now().toString(36)}`;
  const cancellationHolds = [
    ...Array.from({ length: 8 }, () => hold({ lane: 'standard', holdMs: 1000 })),
    ...Array.from({ length: 2 }, () => hold({ lane: 'critical', holdMs: 1000 }))
  ];
  await delay(100);
  const abortController = new AbortController();
  const cancelled = hold({ lane: 'standard', holdMs: 25, validationId: cancellationId, signal: abortController.signal });
  await delay(100);
  abortController.abort();
  await Promise.all([...cancellationHolds, cancelled]);
  const cancellationStatus = await syntheticStatus(origin, syntheticToken, cancellationId, fetchImpl);

  const soakStartedAt = performance.now();
  let soakSucceeded = 0;
  let soakRequests = 0;
  while ((performance.now() - soakStartedAt) / 1000 < soakSeconds) {
    const batch = await Promise.all(Array.from({ length: 8 }, () => hold({ holdMs: 1000 })));
    soakRequests += batch.length;
    soakSucceeded += batch.filter((sample) => sample.ok).length;
  }
  const measuredSoakSeconds = (performance.now() - soakStartedAt) / 1000;
  const metricsResponse = await fetchImpl(`${origin}/api/metrics`, {
    headers: { authorization: `Bearer ${adminToken}` },
    signal: AbortSignal.timeout(10_000)
  });
  const metricsPayload = await metricsResponse.json().catch(() => ({}));
  if (!metricsResponse.ok || !metricsPayload.metrics) throw new Error('LIMITED_CAPACITY_METRICS_UNAVAILABLE');

  return {
    profile: {
      totalActive: 10,
      standardActive: 8,
      queueMax: 20,
      queueTimeoutMs: 3000,
      retryAfterSeconds: 5
    },
    scenarios,
    healthP95Ms: rounded(percentile95(healthSamples.map((sample) => sample.durationMs))),
    healthSuccessRate: percentage(healthSamples.filter((sample) => sample.ok).length, healthSamples.length),
    eventLoopP95Ms: Number(metricsPayload.metrics.eventLoopDelay?.p95Ms),
    availableMemoryBytes: Number(metricsPayload.metrics.resources?.availableMemoryBytes),
    diskAvailableBytes: Number(metricsPayload.metrics.resources?.diskAvailableBytes),
    reservation: {
      standardActive: reservationPeak.standard,
      criticalActive: reservationPeak.critical
    },
    overflow: {
      active: overflowPeak.total,
      queued: timeoutRejections.length,
      rejected: immediateRejections.length,
      retryAfterSeconds: immediateRejections.length
        && immediateRejections.every((sample) => sample.retryAfter === '5') ? 5 : null
    },
    timeoutMs: 3000,
    timeoutObservedP50Ms: rounded(median(timeoutRejections.map((sample) => sample.durationMs))),
    cancelledQueueDelayedWrites: cancellationStatus.started ? 1 : 0,
    soakSeconds: Number(measuredSoakSeconds.toFixed(3)),
    soakSuccessRate: percentage(soakSucceeded, soakRequests)
  };
}

async function syntheticStatus(origin, token, validationId, fetchImpl) {
  const response = await fetchImpl(`${origin}/internal/capacity/status`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-capacity-validation-token': token },
    body: JSON.stringify({ action: 'status', validationId }),
    signal: AbortSignal.timeout(10_000)
  });
  if (!response.ok) throw new Error('LIMITED_CAPACITY_STATUS_UNAVAILABLE');
  return response.json();
}

function assertLoopback(value) {
  if (!/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?\/?$/.test(String(value || ''))) {
    throw new Error('LIMITED_CAPACITY_LOOPBACK_URL_REQUIRED');
  }
}

function median(values) {
  const sorted = values.map(Number).filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function percentage(numerator, denominator) {
  return denominator ? Number(((numerator / denominator) * 100).toFixed(3)) : 0;
}

function rounded(value) {
  return Number.isFinite(Number(value)) ? Number(Number(value).toFixed(3)) : null;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
  const output = process.env.LIMITED_CAPACITY_RUNNER_OUTPUT;
  const soakSeconds = Number(process.env.LIMITED_SOAK_SECONDS || 1800);
  if (!output || !Number.isInteger(soakSeconds) || soakSeconds < 1 || soakSeconds > 7200) {
    throw new Error('LIMITED_CAPACITY_RUNNER_OUTPUT_OR_SOAK_INVALID');
  }
  const result = await runLimitedCapacityValidation({
    baseUrl: process.env.LIMITED_CAPACITY_BASE_URL,
    syntheticToken: process.env.CAPACITY_SYNTHETIC_TOKEN,
    adminToken: process.env.CAPACITY_AUTH_TOKEN,
    soakSeconds
  });
  await fs.writeFile(output, `${JSON.stringify(result)}\n`, { mode: 0o600 });
  await fs.chmod(output, 0o600);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    process.stderr.write(`${error.code || error.message || 'LIMITED_CAPACITY_RUNNER_FAILED'}\n`);
    process.exitCode = 1;
  });
}
