import test from 'node:test';
import assert from 'node:assert/strict';
import { summarizeLimitedCapacityEvidence } from './summarize-limited-capacity-evidence.mjs';
import { maxConcurrentByLane, percentile95 } from './limited-capacity-runner.mjs';

test('limited runner derives server-side overlap and percentile without fabricated constants', () => {
  assert.equal(percentile95([1, 2, 3, 4, 100]), 100);
  assert.deepEqual(maxConcurrentByLane([
    { lane: 'standard', body: { startedAtMs: 100, completedAtMs: 300 } },
    { lane: 'standard', body: { startedAtMs: 150, completedAtMs: 250 } },
    { lane: 'critical', body: { startedAtMs: 175, completedAtMs: 225 } }
  ]), { total: 3, standard: 2, critical: 1 });
});

test('limited evidence accepts only fixed 5 8 10 thresholds and bounded profile', () => {
  const summary = summarizeLimitedCapacityEvidence(validInput());
  assert.equal(summary.ok, true);
  assert.deepEqual(summary.thresholds, {
    5: { minimumSuccessRate: 100, maximumP95Ms: 1000 },
    8: { minimumSuccessRate: 99.9, maximumP95Ms: 1500 },
    10: { minimumSuccessRate: 99.5, maximumP95Ms: 2000 }
  });
  assert.deepEqual(summary.observed, {
    scenarios: [
      { concurrency: 5, requestCount: 100, successRate: 100, p95Ms: 900 },
      { concurrency: 8, requestCount: 100, successRate: 100, p95Ms: 1400 },
      { concurrency: 10, requestCount: 100, successRate: 100, p95Ms: 1900 }
    ],
    integrity: { duplicateWrites: 0, lostWrites: 0, scopeViolations: 0 },
    healthP95Ms: 400,
    healthSuccessRate: 100,
    eventLoopP95Ms: 90,
    availableMemoryBytes: 2 * 1024 ** 3,
    diskAvailableBytes: 20 * 1024 ** 3,
    reservation: { standardActive: 8, criticalActive: 2 },
    overflow: { active: 10, queued: 20, rejected: 1, retryAfterSeconds: 5 },
    timeoutMs: 3000,
    timeoutObservedP50Ms: 3005,
    cancelledQueueDelayedWrites: 0,
    approvalWinners: 1,
    soakSeconds: 1800,
    soakSuccessRate: 100
  });
});

test('limited evidence rejects real data providers excess bounds and integrity failures', () => {
  for (const mutate of [
    (v) => { v.productionDatabaseConnected = true; },
    (v) => { v.realDataUsed = true; },
    (v) => { v.providersDisabled = false; },
    (v) => { v.profile.totalActive = 11; },
    (v) => { v.profile.standardActive = 9; },
    (v) => { v.profile.queueMax = 21; },
    (v) => { v.profile.queueTimeoutMs = 2999; },
    (v) => { v.integrity.duplicateWrites = 1; },
    (v) => { delete v.healthP95Ms; },
    (v) => { delete v.eventLoopP95Ms; },
    (v) => { delete v.availableMemoryBytes; },
    (v) => { delete v.diskAvailableBytes; },
    (v) => { delete v.releaseTag; },
    (v) => { delete v.commitSha; },
    (v) => { delete v.backendImageDigest; },
    (v) => { delete v.timeoutObservedP50Ms; },
    (v) => { delete v.scenarios[0].requestCount; },
    (v) => { delete v.scenarios[0].successRate; },
    (v) => { delete v.scenarios[0].p95Ms; },
    (v) => { v.scenarios.push({ ...v.scenarios[0] }); },
    (v) => { v.healthSuccessRate = 99.9; },
    (v) => { v.overflow.retryAfterSeconds = 4; },
    (v) => { v.soakSuccessRate = 99.4; },
    (v) => { v.scenarios[1].p95Ms = 1501; }
  ]) {
    const input = validInput(); mutate(input);
    assert.equal(summarizeLimitedCapacityEvidence(input).ok, false);
  }
});

function validInput() {
  return {
    releaseTag: 'v1.2.3',
    commitSha: 'a'.repeat(40),
    backendImageDigest: `sha256:${'b'.repeat(64)}`,
    productionDatabaseConnected: false,
    realDataUsed: false,
    providersDisabled: true,
    profile: {
      totalActive: 10,
      standardActive: 8,
      queueMax: 20,
      queueTimeoutMs: 3000,
      retryAfterSeconds: 5
    },
    scenarios: [
      { concurrency: 5, requestCount: 100, successRate: 100, p95Ms: 900 },
      { concurrency: 8, requestCount: 100, successRate: 100, p95Ms: 1400 },
      { concurrency: 10, requestCount: 100, successRate: 100, p95Ms: 1900 }
    ],
    integrity: { duplicateWrites: 0, lostWrites: 0, scopeViolations: 0 },
    healthP95Ms: 400,
    healthSuccessRate: 100,
    eventLoopP95Ms: 90,
    availableMemoryBytes: 2 * 1024 ** 3,
    diskAvailableBytes: 20 * 1024 ** 3,
    reservation: { standardActive: 8, criticalActive: 2 },
    overflow: { active: 10, queued: 20, rejected: 1, retryAfterSeconds: 5 },
    timeoutMs: 3000,
    timeoutObservedP50Ms: 3005,
    cancelledQueueDelayedWrites: 0,
    approvalWinners: 1,
    soakSeconds: 1800,
    soakSuccessRate: 100
  };
}
