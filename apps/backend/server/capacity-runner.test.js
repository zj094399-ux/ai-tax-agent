import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';

import {
  assertSafeCapacityTarget,
  buildCapacityRequestDefinition,
  evaluateCapacityThresholds,
  normalizeCapacityResponse,
  performCaptchaLogin,
  runCapacityStage,
  summarizeCapacitySamples
} from '../scripts/capacity-runner.mjs';
import {
  evaluateApprovalRace,
  evaluateWriteIntegrity
} from '../scripts/capacity-integrity.mjs';
import { createLoginCaptchaService } from './security/login-captcha.js';
import { summarizeProductionCapacityEvidence } from '../scripts/summarize-production-capacity-evidence.mjs';
import * as productionCapacityDiagnostics from '../scripts/summarize-production-capacity-diagnostics.mjs';

test('capacity summary reports nearest-rank percentiles and status totals', () => {
  const summary = summarizeCapacitySamples([
    { durationMs: 10, status: 200, ok: true },
    { durationMs: 20, status: 200, ok: true },
    { durationMs: 30, status: 503, ok: false, errorCode: 'DB_POOL_EXHAUSTED' },
    { durationMs: 40, status: 200, ok: true }
  ]);

  assert.equal(summary.requests, 4);
  assert.equal(summary.successes, 3);
  assert.equal(summary.failures, 1);
  assert.equal(summary.successRate, 75);
  assert.equal(summary.p50Ms, 20);
  assert.equal(summary.p95Ms, 40);
  assert.deepEqual(summary.statuses, { 200: 3, 503: 1 });
  assert.deepEqual(summary.errors, { DB_POOL_EXHAUSTED: 1 });
});

test('capacity thresholds fail when success rate or p95 misses the target', () => {
  const result = evaluateCapacityThresholds({ successRate: 99.4, p95Ms: 2600 }, {
    minSuccessRate: 99.5,
    maxP95Ms: 2500
  });

  assert.equal(result.passed, false);
  assert.deepEqual(result.failures, [
    'SUCCESS_RATE_BELOW_THRESHOLD',
    'P95_ABOVE_THRESHOLD'
  ]);
});

test('capacity stage starts the configured virtual users concurrently', async () => {
  let active = 0;
  let maxActive = 0;
  const summary = await runCapacityStage({
    concurrency: 8,
    requestsPerUser: 2,
    request: async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      return { status: 200, ok: true };
    }
  });

  assert.equal(maxActive, 8);
  assert.equal(summary.requests, 16);
  assert.equal(summary.successes, 16);
});

test('capacity response timing waits for a successful response body to finish', async () => {
  let releaseBody;
  let bodyFinished = false;
  const blocked = new Promise((resolve) => { releaseBody = resolve; });
  const response = {
    ok: true,
    status: 200,
    body: {
      async *[Symbol.asyncIterator]() {
        await blocked;
        bodyFinished = true;
        yield Buffer.from('{}');
      }
    }
  };
  let normalized;
  const pending = normalizeCapacityResponse(response).then((value) => { normalized = value; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(normalized, undefined);
  assert.equal(bodyFinished, false);
  releaseBody();
  await pending;
  assert.equal(bodyFinished, true);
  assert.deepEqual(normalized, { status: 200, ok: true, errorCode: '' });
});

test('capacity runner blocks remote targets without an explicit production acknowledgement', () => {
  assert.doesNotThrow(() => assertSafeCapacityTarget('http://127.0.0.1:3122'));
  assert.doesNotThrow(() => assertSafeCapacityTarget('http://localhost:3122'));
  assert.throws(
    () => assertSafeCapacityTarget('https://app.tax.example'),
    /REMOTE_CAPACITY_TARGET_BLOCKED/
  );
  assert.doesNotThrow(() => assertSafeCapacityTarget('https://staging.tax.example', {
    allowRemote: true,
    acknowledgement: 'I_UNDERSTAND_THIS_IS_A_LOAD_TEST'
  }));
});

test('write scenarios isolate each virtual user in its own customer conversation', () => {
  const consultation = buildCapacityRequestDefinition('consultation', {
    'allow-write-scenario': 'true',
    'session-prefix': 'capacity_session_',
    'run-id': 'write-500'
  }, { requestIndex: 18, userIndex: 7 });
  const upload = buildCapacityRequestDefinition('upload', {
    'allow-write-scenario': 'true',
    'session-prefix': 'capacity_session_',
    'run-id': 'write-500'
  }, { requestIndex: 18, userIndex: 7 });

  assert.equal(consultation.body.sessionId, 'capacity_session_7');
  assert.equal(upload.body.sessionId, 'capacity_session_7');
  assert.equal(consultation.body.message, 'write-500:consultation:7:18 我要查看当前服务进度');
  assert.equal(upload.body.name, 'write-500-upload-7-18.png');
});

test('write integrity requires one correctly scoped fact per virtual customer', () => {
  const passed = evaluateWriteIntegrity({
    expected: 500,
    matched: 500,
    distinctUsers: 500,
    distinctConversations: 500,
    scopeViolations: 0,
    duplicates: 0
  });
  const failed = evaluateWriteIntegrity({
    expected: 500,
    matched: 500,
    distinctUsers: 499,
    distinctConversations: 500,
    scopeViolations: 1,
    duplicates: 1
  });

  assert.deepEqual(passed, { passed: true, failures: [] });
  assert.deepEqual(failed, {
    passed: false,
    failures: [
      'WRITE_USER_ISOLATION_FAILED',
      'WRITE_SCOPE_VIOLATION',
      'WRITE_DUPLICATE_DETECTED'
    ]
  });
});

test('approval race accepts exactly one winner and stale conflicts only', () => {
  const passed = evaluateApprovalRace({
    concurrency: 100,
    successes: 1,
    conflicts: 99,
    unexpected: 0,
    approvalState: 'approved',
    approvalVersion: 2,
    approvedEvents: 1,
    approvedAudits: 1
  });
  const failed = evaluateApprovalRace({
    concurrency: 100,
    successes: 2,
    conflicts: 97,
    unexpected: 1,
    approvalState: 'approved',
    approvalVersion: 3,
    approvedEvents: 2,
    approvedAudits: 2
  });

  assert.deepEqual(passed, { passed: true, failures: [] });
  assert.deepEqual(failed, {
    passed: false,
    failures: [
      'APPROVAL_RACE_WINNER_COUNT_INVALID',
      'APPROVAL_RACE_CONFLICT_COUNT_INVALID',
      'APPROVAL_RACE_UNEXPECTED_RESPONSE',
      'APPROVAL_RACE_VERSION_INVALID',
      'APPROVAL_RACE_EVENT_DUPLICATED',
      'APPROVAL_RACE_AUDIT_DUPLICATED'
    ]
  });
});

test('isolated postgres capacity command covers the three release stages without production access', async () => {
  const [packageFile, smokeScript] = await Promise.all([
    fs.readFile(new URL('../package.json', import.meta.url), 'utf8'),
    fs.readFile(new URL('../scripts/docker-capacity-smoke-test.sh', import.meta.url), 'utf8')
  ]);

  assert.match(packageFile, /"capacity:run": "node scripts\/capacity-runner\.mjs"/);
  assert.match(packageFile, /"docker:capacity": "sh scripts\/docker-capacity-smoke-test\.sh"/);
  assert.match(smokeScript, /STORAGE_DRIVER=postgres/);
  assert.match(smokeScript, /127\.0\.0\.1/);
  assert.match(smokeScript, /CAPACITY_READ_STAGES=.*100 500 1000/);
  assert.match(smokeScript, /for stage in \$CAPACITY_READ_STAGES/);
  assert.match(smokeScript, /bootstrap tickets approvals accounting-books/);
  assert.match(smokeScript, /CAPACITY_WRITE_CONCURRENCY/);
  assert.match(smokeScript, /CAPACITY_WRITE_STAGES/);
  assert.match(smokeScript, /consultation upload/);
  assert.match(smokeScript, /capacity_session_/);
  assert.match(smokeScript, /verify-capacity-integrity\.mjs/);
  assert.match(smokeScript, /approval-race-runner\.mjs/);
  assert.match(smokeScript, /resource-sampler\.mjs/);
  assert.match(smokeScript, /DEEPSEEK_BASE_URL="http:\/\/127\.0\.0\.1:9"/);
  assert.match(smokeScript, /\/api\/auth\/change-password/);
  assert.doesNotMatch(smokeScript, /\/api\/auth\/password\/change/);
  assert.doesNotMatch(smokeScript, /allow-production|CAPACITY_PRODUCTION_ACKNOWLEDGEMENT/);
});

test('capacity runner exercises the complete captcha login exchange', async () => {
  const captchaService = createLoginCaptchaService({
    randomInt: () => 1,
    randomUUID: () => 'capacity-captcha',
    randomBytes: () => Buffer.alloc(16, 7)
  });
  const calls = [];
  const response = await performCaptchaLogin({
    baseUrl: 'http://127.0.0.1:3132',
    username: 'capacity_customer_42',
    password: 'CapacityPassword2026!',
    fetchImpl: async (url, options = {}) => {
      calls.push({ url: String(url), options });
      if (String(url).endsWith('/api/auth/captcha')) {
        return { ok: true, status: 200, json: async () => captchaService.issue() };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
  });

  assert.equal(response.ok, true);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].options.method, 'GET');
  assert.deepEqual(JSON.parse(calls[1].options.body), {
    username: 'capacity_customer_42',
    password: 'CapacityPassword2026!',
    captchaId: 'capacity-captcha',
    captchaCode: '1111'
  });
});

test('production capacity summary exposes thresholds and integrity without raw operational data', () => {
  const summary = summarizeProductionCapacityEvidence({
    capacity: [
      capacityRecord(100, 'bootstrap', 100, 100, 321),
      capacityRecord(500, 'tickets', 500, 500, 1200),
      capacityRecord(1000, 'upload', 1000, 1000, 3860)
    ],
    integrity: [
      { kind: 'upload', runId: 'write-1000', expected: 1000, matched: 1000, distinctUsers: 1000, distinctConversations: 1000, scopeViolations: 0, duplicates: 0, evaluation: { passed: true, failures: [] } },
      { kind: 'approval', concurrency: 100, successes: 1, conflicts: 99, unexpected: 0, evaluation: { passed: true, failures: [] } }
    ]
  }, {
    releaseTag: 'v1.0.18',
    backendImageDigest: `sha256:${'a'.repeat(64)}`,
    productionHost: true
  });

  assert.equal(summary.ok, true);
  assert.equal(summary.releaseTag, 'v1.0.18');
  assert.equal(summary.productionHost, true);
  assert.equal(summary.productionDatabaseConnected, false);
  assert.equal(summary.syntheticDataOnly, true);
  assert.equal(summary.externalProvidersEnabled, false);
  assert.equal(summary.attachmentStorage, 'ephemeral_validation_volume');
  assert.equal(summary.results.length, 3);
  assert.deepEqual(summary.integrity, {
    writesPassed: true,
    approvalRacePassed: true,
    scopeViolations: 0,
    duplicates: 0
  });
  assert.doesNotMatch(JSON.stringify(summary), /token|password|container|target|row/i);
});

test('capacity Docker smoke exports a safe summary before raw cleanup', async () => {
  const source = await fs.readFile(new URL('../scripts/docker-capacity-smoke-test.sh', import.meta.url), 'utf8');
  assert.match(source, /CAPACITY_SUMMARY_OUTPUT/);
  assert.match(source, /summarize-production-capacity-evidence\.mjs/);
  assert.match(source, /temporaryResourcesCleaned/);
  assert.match(source, /rm -rf "\$CAPACITY_RUNTIME_ROOT"/);
  assert.doesNotMatch(source, /CAPACITY_KEEP_EVIDENCE|retain-raw/);
});

test('production capacity diagnostics expose only bounded stage-level resource peaks', () => {
  assert.equal(typeof productionCapacityDiagnostics.summarizeProductionCapacityDiagnostics, 'function');
  const summary = productionCapacityDiagnostics.summarizeProductionCapacityDiagnostics({
    application: [{
      capturedAt: '2026-07-15T00:00:01.000Z',
      stage: '100-consultation',
      probeLatencyMs: 83.4,
      status: 200,
      ok: true,
      eventLoopDelay: { p95Ms: 41.2, maxMs: 90.5, meanMs: 12.1 },
      databasePoolExhaustionTotal: 0,
      databaseErrorTotal: 0,
      apiTimeoutTotal: 0
    }],
    docker: [
      { capturedAt: '2026-07-15T00:00:01.000Z', stage: '100-consultation', name: 'secret-project-app-1', cpu: '91.50%', memoryPercent: '44.20%', pids: '18' },
      { capturedAt: '2026-07-15T00:00:01.000Z', stage: '100-consultation', name: 'secret-project-postgres-1', cpu: '62.10%', memoryPercent: '31.00%', pids: '12' }
    ],
    postgres: [{
      capturedAt: '2026-07-15T00:00:01.000Z',
      stage: '100-consultation',
      connections: 6,
      activeQueries: 5,
      waitingQueries: 4,
      lockWaiters: 0,
      longestActiveQueryMs: 218.7,
      waitEventTypes: { Client: 4, IO: 1 }
    }],
    host: [{
      capturedAt: '2026-07-15T00:00:01.000Z',
      stage: '100-consultation',
      load1: 3.2,
      load5: 2.4,
      load15: 1.8,
      cpuUtilizationPercent: 87.5,
      cpuIowaitPercent: 22.4,
      cpuStealPercent: 7.3,
      logicalCpuCount: 2,
      cpuQuotaCores: 2,
      memoryAvailablePercent: 18.5
    }]
  }, {
    releaseTag: 'v1.0.27',
    backendImageDigest: `sha256:${'a'.repeat(64)}`,
    productionHost: true,
    validationPassed: false,
    failedStage: '100-consultation'
  });

  assert.equal(summary.validationPassed, false);
  assert.equal(summary.failedStage, '100-consultation');
  assert.equal(summary.temporaryResourcesCleaned, false);
  assert.deepEqual(summary.sampleCounts, { application: 1, docker: 2, postgres: 1, host: 1 });
  assert.equal(summary.peaks.application.eventLoopP95Ms, 41.2);
  assert.equal(summary.peaks.containers.app.cpuPercent, 91.5);
  assert.equal(summary.peaks.containers.postgres.cpuPercent, 62.1);
  assert.equal(summary.peaks.postgres.connections, 6);
  assert.deepEqual(summary.peaks.postgres.waitEventTypes, { Client: 4, IO: 1 });
  assert.equal(summary.peaks.host.cpuUtilizationPercent, 87.5);
  assert.equal(summary.peaks.host.cpuIowaitPercent, 22.4);
  assert.equal(summary.peaks.host.cpuStealPercent, 7.3);
  assert.equal(summary.peaks.host.logicalCpuCount, 2);
  assert.equal(summary.peaks.host.cpuQuotaCores, 2);
  assert.equal(summary.peaks.host.minimumMemoryAvailablePercent, 18.5);
  assert.equal(summary.stagePeaks[0].stage, '100-consultation');
  assert.doesNotMatch(JSON.stringify(summary), /secret-project|token|password|authorization|queryText|target/i);
});

test('capacity Docker smoke labels samples and preserves sanitized diagnostics after failure cleanup', async () => {
  const [source, resourceSampler] = await Promise.all([
    fs.readFile(new URL('../scripts/docker-capacity-smoke-test.sh', import.meta.url), 'utf8'),
    fs.readFile(new URL('../scripts/resource-sampler.mjs', import.meta.url), 'utf8')
  ]);

  assert.match(source, /CAPACITY_DIAGNOSTICS_OUTPUT/);
  assert.match(source, /CAPACITY_STAGE_FILE/);
  assert.match(source, /write_stage\(\) \{\s+_capacity_stage_value="\$1"/);
  assert.doesNotMatch(source, /write_stage\(\) \{\s+stage="\$1"/);
  assert.match(source, /summarize-production-capacity-diagnostics\.mjs/);
  assert.match(source, /host-resources\.ndjson/);
  assert.match(source, /cpuStealPercent/);
  assert.match(source, /logicalCpuCount/);
  assert.match(source, /cpuQuotaCores/);
  assert.match(source, /waitEventTypes/);
  assert.match(source, /--stage-file/);
  assert.match(source, /--mark-cleaned/);
  assert.doesNotMatch(source, /CAPACITY_KEEP_EVIDENCE|retain-raw/);
  assert.ok(
    resourceSampler.indexOf('const stage =') < resourceSampler.indexOf("fetch(new URL('/api/metrics'"),
    'the stage snapshot must be captured before the metrics request starts'
  );
});

function capacityRecord(concurrency, scenario, requests, successes, p95Ms) {
  return {
    generatedAt: '2026-07-14T00:00:00.000Z',
    target: 'http://127.0.0.1:3132',
    scenario,
    thresholds: { minSuccessRate: 99, maxP95Ms: 4000 },
    concurrency,
    requestsPerUser: 1,
    elapsedMs: p95Ms,
    requests,
    successes,
    failures: requests - successes,
    successRate: successes / requests * 100,
    p50Ms: p95Ms / 2,
    p95Ms,
    maxMs: p95Ms,
    statuses: { 200: successes },
    errors: {},
    evaluation: { passed: successes === requests, failures: [] }
  };
}
