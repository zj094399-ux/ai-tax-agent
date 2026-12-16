export const LIMITED_CAPACITY_THRESHOLDS = Object.freeze({
  5: Object.freeze({ minimumSuccessRate: 100, maximumP95Ms: 1000 }),
  8: Object.freeze({ minimumSuccessRate: 99.9, maximumP95Ms: 1500 }),
  10: Object.freeze({ minimumSuccessRate: 99.5, maximumP95Ms: 2000 })
});

export function summarizeLimitedCapacityEvidence(input = {}) {
  const issues = [];
  const releaseTag = /^v\d+\.\d+\.\d+$/.test(String(input.releaseTag || '')) ? input.releaseTag : null;
  const commitSha = /^[a-f0-9]{40}$/.test(String(input.commitSha || '')) ? input.commitSha : null;
  const backendImageDigest = /^sha256:[a-f0-9]{64}$/.test(String(input.backendImageDigest || ''))
    ? input.backendImageDigest : null;
  if (!releaseTag) issues.push('RELEASE_TAG_INVALID');
  if (!commitSha) issues.push('COMMIT_SHA_INVALID');
  if (!backendImageDigest) issues.push('BACKEND_IMAGE_DIGEST_INVALID');
  if (input.productionDatabaseConnected !== false) issues.push('PRODUCTION_DATABASE_FORBIDDEN');
  if (input.realDataUsed !== false) issues.push('REAL_DATA_FORBIDDEN');
  if (input.providersDisabled !== true) issues.push('PROVIDERS_MUST_BE_DISABLED');
  const profile = input.profile || {};
  for (const [field, expected] of Object.entries({
    totalActive: 10,
    standardActive: 8,
    queueMax: 20,
    queueTimeoutMs: 3000,
    retryAfterSeconds: 5
  })) {
    if (profile[field] !== expected) issues.push(`PROFILE_${field.toUpperCase()}_INVALID`);
  }
  const scenarios = Array.isArray(input.scenarios) ? input.scenarios : [];
  if (scenarios.length !== 3) issues.push('SCENARIO_COUNT_INVALID');
  for (const [concurrencyText, threshold] of Object.entries(LIMITED_CAPACITY_THRESHOLDS)) {
    const concurrency = Number(concurrencyText);
    const scenario = scenarios.find((item) => item.concurrency === concurrency);
    if (!scenario || !Number.isInteger(scenario.requestCount) || scenario.requestCount < 100
      || !within(scenario.successRate, threshold.minimumSuccessRate, 100)
      || !within(scenario.p95Ms, 0, threshold.maximumP95Ms)) issues.push(`SCENARIO_${concurrency}_FAILED`);
  }
  if (scenarios.some((item) => !LIMITED_CAPACITY_THRESHOLDS[item.concurrency])) issues.push('SCENARIO_CONCURRENCY_INVALID');
  const integrity = input.integrity || {};
  if (integrity.duplicateWrites !== 0 || integrity.lostWrites !== 0 || integrity.scopeViolations !== 0) issues.push('INTEGRITY_FAILED');
  if (!within(input.healthP95Ms, 0, 500)) issues.push('HEALTH_LATENCY_FAILED');
  if (!within(input.healthSuccessRate, 100, 100)) issues.push('HEALTH_SUCCESS_RATE_FAILED');
  if (!within(input.eventLoopP95Ms, 0, 100)) issues.push('EVENT_LOOP_FAILED');
  if (!within(input.availableMemoryBytes, 1024 ** 3, Number.MAX_SAFE_INTEGER)) issues.push('MEMORY_FAILED');
  if (!within(input.diskAvailableBytes, 15 * 1024 ** 3, Number.MAX_SAFE_INTEGER)) issues.push('DISK_FAILED');
  if (input.reservation?.standardActive !== 8 || input.reservation?.criticalActive !== 2) issues.push('RESERVATION_FAILED');
  if (input.overflow?.active !== 10 || input.overflow?.queued !== 20
    || input.overflow?.rejected < 1 || input.overflow?.retryAfterSeconds !== 5) issues.push('OVERFLOW_FAILED');
  if (input.timeoutMs !== 3000) issues.push('TIMEOUT_FAILED');
  if (!within(input.timeoutObservedP50Ms, 2500, 4000)) issues.push('TIMEOUT_OBSERVATION_FAILED');
  if (input.cancelledQueueDelayedWrites !== 0) issues.push('CANCELLATION_FAILED');
  if (input.approvalWinners !== 1) issues.push('APPROVAL_RACE_FAILED');
  if (!within(input.soakSeconds, 1800, 7200)) issues.push('SOAK_FAILED');
  if (!within(input.soakSuccessRate, 99.5, 100)) issues.push('SOAK_SUCCESS_RATE_FAILED');
  const observed = {
    scenarios: [5, 8, 10].map((concurrency) => {
      const scenario = scenarios.find((item) => item.concurrency === concurrency) || {};
      return {
        concurrency,
        requestCount: finiteOrNull(scenario.requestCount),
        successRate: finiteOrNull(scenario.successRate),
        p95Ms: finiteOrNull(scenario.p95Ms)
      };
    }),
    integrity: {
      duplicateWrites: finiteOrNull(integrity.duplicateWrites),
      lostWrites: finiteOrNull(integrity.lostWrites),
      scopeViolations: finiteOrNull(integrity.scopeViolations)
    },
    healthP95Ms: finiteOrNull(input.healthP95Ms),
    healthSuccessRate: finiteOrNull(input.healthSuccessRate),
    eventLoopP95Ms: finiteOrNull(input.eventLoopP95Ms),
    availableMemoryBytes: finiteOrNull(input.availableMemoryBytes),
    diskAvailableBytes: finiteOrNull(input.diskAvailableBytes),
    reservation: {
      standardActive: finiteOrNull(input.reservation?.standardActive),
      criticalActive: finiteOrNull(input.reservation?.criticalActive)
    },
    overflow: {
      active: finiteOrNull(input.overflow?.active),
      queued: finiteOrNull(input.overflow?.queued),
      rejected: finiteOrNull(input.overflow?.rejected),
      retryAfterSeconds: finiteOrNull(input.overflow?.retryAfterSeconds)
    },
    timeoutMs: finiteOrNull(input.timeoutMs),
    timeoutObservedP50Ms: finiteOrNull(input.timeoutObservedP50Ms),
    cancelledQueueDelayedWrites: finiteOrNull(input.cancelledQueueDelayedWrites),
    approvalWinners: finiteOrNull(input.approvalWinners),
    soakSeconds: finiteOrNull(input.soakSeconds),
    soakSuccessRate: finiteOrNull(input.soakSuccessRate)
  };
  return {
    schemaVersion: 1,
    sanitized: true,
    ok: issues.length === 0,
    releaseTag,
    commitSha,
    backendImageDigest,
    thresholds: structuredClone(LIMITED_CAPACITY_THRESHOLDS),
    observed,
    issues
  };
}

function within(value, minimum, maximum) {
  const number = Number(value);
  return Number.isFinite(number) && number >= minimum && number <= maximum;
}

function finiteOrNull(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

if (process.argv[1] && import.meta.url === (await import('node:url')).pathToFileURL(process.argv[1]).href) {
  const [{ readFile, writeFile, chmod }, path] = await Promise.all([
    import('node:fs/promises'),
    import('node:path')
  ]);
  const inputFile = process.argv[2];
  const outputFile = process.argv[3];
  if (!inputFile || !outputFile) throw new Error('LIMITED_CAPACITY_INPUT_OUTPUT_REQUIRED');
  const raw = JSON.parse(await readFile(inputFile, 'utf8'));
  const summary = summarizeLimitedCapacityEvidence(raw);
  const target = path.resolve(outputFile);
  await writeFile(target, `${JSON.stringify(summary)}\n`, { mode: 0o600 });
  await chmod(target, 0o600);
  if (!summary.ok) process.exitCode = 1;
}
