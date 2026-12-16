import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {
  REQUIRED_CLS_INDEXED_FIELDS,
  validateClsLogListenerEvidence
} from '../scripts/validate-cls-loglistener-evidence.mjs';

const backendRoot = new URL('../', import.meta.url);
const repositoryRoot = new URL('../../../../', import.meta.url);
const RELEASE_NONCE = 'release-probe-550e8400-e29b-41d4-a716-446655440000';
const COMMIT_SHA = 'a'.repeat(40);
const WORKFLOW_RUN_ID = '123456789';
const WORKFLOW_RUN_ATTEMPT = 2;
const ENVIRONMENT = 'production';
const PHASE = 'candidate';
const TARGET_HOST_SHA256 = '9'.repeat(64);
const BINARY_SHA256 = '8'.repeat(64);
const CONFIG_SHA256 = '7'.repeat(64);
const QUERY_PROBE_ID = 'cls-query-1c8cc845-fd04-441b-a48e-6dd26e920c3e';

function options(now, overrides = {}) {
  return {
    now,
    maxAgeSeconds: 900,
    expectedRetentionDays: 90,
    versionOutput: 'LogListener version 3.6.4',
    expectedReleaseNonce: RELEASE_NONCE,
    expectedCommitSha: COMMIT_SHA,
    expectedWorkflowRunId: WORKFLOW_RUN_ID,
    expectedWorkflowRunAttempt: WORKFLOW_RUN_ATTEMPT,
    expectedEnvironment: ENVIRONMENT,
    expectedPhase: PHASE,
    expectedTargetHostSha256: TARGET_HOST_SHA256,
    expectedLogListenerBinarySha256: BINARY_SHA256,
    expectedCollectionConfigSha256: CONFIG_SHA256,
    expectedRegion: 'ap-hongkong',
    expectedLogsetId: 'logset-12345678',
    expectedTopicId: 'topic-12345678',
    expectedMachineGroupId: 'machine-group-12345678',
    expectedCollectionConfigId: 'collection-config-12345678',
    expectedQueryProbeId: QUERY_PROBE_ID,
    ...overrides
  };
}

function validEvidence(now = new Date('2026-07-29T08:00:00.000Z')) {
  return {
    schemaVersion: 1,
    provider: 'tencent_cls_loglistener',
    releaseNonce: RELEASE_NONCE,
    commitSha: COMMIT_SHA,
    workflowRunId: WORKFLOW_RUN_ID,
    workflowRunAttempt: WORKFLOW_RUN_ATTEMPT,
    environment: ENVIRONMENT,
    phase: PHASE,
    targetHostSha256: TARGET_HOST_SHA256,
    logListenerBinarySha256: BINARY_SHA256,
    collectionConfigSha256: CONFIG_SHA256,
    region: 'ap-hongkong',
    logsetId: 'logset-12345678',
    topicId: 'topic-12345678',
    machineGroupId: 'machine-group-12345678',
    collectionConfigId: 'collection-config-12345678',
    retentionDays: 90,
    indexedFields: [...REQUIRED_CLS_INDEXED_FIELDS, 'resultStatus'],
    queryProbeId: QUERY_PROBE_ID,
    queryMatchedCount: 1,
    probeEmittedAt: new Date(now.getTime() - 2_000).toISOString(),
    queryCompletedAt: new Date(now.getTime() - 1_000).toISOString(),
    validatedAt: now.toISOString()
  };
}

test('CLS evidence requires a fresh real query contract and LogListener 3.4 or newer', () => {
  const now = new Date('2026-07-29T08:00:00.000Z');
  const result = validateClsLogListenerEvidence(validEvidence(now), options(now));

  assert.deepEqual(result, {
    evidenceId: 'cls-query-1c8cc845-fd04-441b-a48e-6dd26e920c3e',
    provider: 'tencent_cls_loglistener',
    releaseNonce: RELEASE_NONCE,
    commitSha: COMMIT_SHA,
    workflowRunId: WORKFLOW_RUN_ID,
    workflowRunAttempt: WORKFLOW_RUN_ATTEMPT,
    environment: ENVIRONMENT,
    phase: PHASE,
    targetHostSha256: TARGET_HOST_SHA256,
    region: 'ap-hongkong',
    topicId: 'topic-12345678',
    version: '3.6.4',
    validatedAt: '2026-07-29T08:00:00.000Z'
  });

  assert.throws(() => validateClsLogListenerEvidence(
    validEvidence(now),
    options(now, { versionOutput: 'LogListener 3.3.9' })
  ), /CLS_LOGLISTENER_VERSION_UNSUPPORTED/);
});

test('CLS evidence fails closed for stale, malformed, incomplete, or secret-bearing records', () => {
  const now = new Date('2026-07-29T08:00:00.000Z');
  const validationOptions = options(now, { versionOutput: 'LogListener version 3.4.0' });
  const stale = validEvidence(new Date('2026-07-29T07:44:59.000Z'));
  assert.throws(
    () => validateClsLogListenerEvidence(stale, validationOptions),
    /CLS_EVIDENCE_STALE/
  );

  const future = validEvidence(new Date('2026-07-29T08:05:01.000Z'));
  assert.throws(
    () => validateClsLogListenerEvidence(future, validationOptions),
    /CLS_EVIDENCE_FROM_FUTURE/
  );

  const missingIndex = validEvidence(now);
  missingIndex.indexedFields = missingIndex.indexedFields.filter((field) => field !== 'auditId');
  assert.throws(
    () => validateClsLogListenerEvidence(missingIndex, validationOptions),
    /CLS_EVIDENCE_INDEXED_FIELDS_INVALID/
  );

  const reusedLookingProbe = validEvidence(now);
  reusedLookingProbe.queryProbeId = 'cls-query-fixed';
  assert.throws(
    () => validateClsLogListenerEvidence(reusedLookingProbe, validationOptions),
    /CLS_EVIDENCE_QUERY_PROBE_ID_INVALID/
  );

  const unmatchedProbe = validEvidence(now);
  unmatchedProbe.queryMatchedCount = 0;
  assert.throws(
    () => validateClsLogListenerEvidence(unmatchedProbe, validationOptions),
    /CLS_EVIDENCE_QUERY_PROBE_NOT_FOUND/
  );

  const wrongRetention = validEvidence(now);
  wrongRetention.retentionDays = 30;
  assert.throws(
    () => validateClsLogListenerEvidence(wrongRetention, validationOptions),
    /CLS_EVIDENCE_RETENTION_MISMATCH/
  );

  const secretBearing = {
    ...validEvidence(now),
    secretKey: 'AKIDEXAMPLEPRIVATEVALUE'
  };
  assert.throws(
    () => validateClsLogListenerEvidence(secretBearing, validationOptions),
    /CLS_EVIDENCE_SCHEMA_INVALID/
  );

  const wrongHost = validEvidence(now);
  assert.throws(() => validateClsLogListenerEvidence(
    wrongHost,
    options(now, { expectedTargetHostSha256: '1'.repeat(64) })
  ), /CLS_EVIDENCE_TARGET_HOST_SHA256_MISMATCH/);
});

test('T77 uses host LogListener plus bounded json-file buffering without application CLS credentials', async () => {
  const [
    compose,
    clsOverride,
    backendEnv,
    workflow,
    update,
    hostValidator
  ] = await Promise.all([
    fs.readFile(new URL('docker-compose.yml', backendRoot), 'utf8'),
    fs.readFile(new URL('docker-compose.cls-loglistener.yml', backendRoot), 'utf8'),
    fs.readFile(new URL('.env.example', backendRoot), 'utf8'),
    fs.readFile(new URL('.github/workflows/production-release.yml', repositoryRoot), 'utf8'),
    fs.readFile(new URL('deployment/server/update.sh', backendRoot), 'utf8'),
    fs.readFile(new URL('scripts/validate-cls-loglistener-host.sh', backendRoot), 'utf8')
  ]);

  assert.match(backendEnv, /^CENTRAL_LOGGING_PROVIDER=tencent_cls_loglistener$/m);
  assert.match(backendEnv, /^DOCKER_LOGGING_DRIVER=json-file$/m);
  assert.doesNotMatch(backendEnv, /^CENTRAL_LOGGING_(?:CREDENTIAL|ENDPOINT)/m);
  assert.doesNotMatch(compose, /CENTRAL_LOGGING_(?:CREDENTIAL|ENDPOINT)/);
  assert.doesNotMatch(workflow, /CENTRAL_LOGGING_(?:CREDENTIAL|ENDPOINT)/);
  assert.doesNotMatch(workflow, /secrets\.CENTRAL_LOGGING/);
  assert.doesNotMatch(workflow, /CENTRAL_LOGGING_PROVIDER_PRODUCTION_VALIDATED:\s*['"]?true/);
  assert.ok((workflow.match(/LOCAL_LOG_MAX_SIZE: 20m/g) || []).length >= 2);
  assert.ok((workflow.match(/LOCAL_LOG_MAX_FILE: '5'/g) || []).length >= 2);

  assert.match(clsOverride, /driver: json-file/);
  assert.match(clsOverride, /max-size: \$\{LOCAL_LOG_MAX_SIZE:-20m\}/);
  assert.match(clsOverride, /max-file: \$\{LOCAL_LOG_MAX_FILE:-5\}/);
  assert.match(clsOverride, /compress: "true"/);
  assert.doesNotMatch(clsOverride, /fluentd|fluent_forward/i);

  assert.match(update, /tencent_cls_loglistener\)/);
  assert.match(update, /docker-compose\.cls-loglistener\.yml/);
  assert.match(update, /CENTRAL_LOGGING_PROVIDER_UNSUPPORTED/);
  assert.doesNotMatch(update, /docker-compose\.central-logging\.yml/);

  assert.match(hostValidator, /systemctl is-active --quiet "\$LOGLISTENER_SERVICE"/);
  assert.match(hostValidator, /systemctl show "\$LOGLISTENER_SERVICE" --property=MainPID/);
  assert.match(hostValidator, /\/proc\/\$main_pid\/exe/);
  assert.match(hostValidator, /--property=ExecStart/);
  assert.match(hostValidator, /\/opt\/loglistener\/loglistener/);
  assert.match(hostValidator, /CLS_LOGLISTENER_COLLECTION_CONFIG_PATH/);
  assert.match(hostValidator, /assert_trusted_file "\$COLLECTION_CONFIG_PATH" COLLECTION_CONFIG/);
  assert.match(hostValidator, /HARDLINK_FORBIDDEN/);
  assert.match(hostValidator, /zhangling-t77-cls-live-query/);
  assert.match(hostValidator, /x-operations-trace-probe: 1/);
  assert.match(hostValidator, /-v/);
  assert.doesNotMatch(hostValidator, /CLS_LOGLISTENER_EVIDENCE_PATH/);

  assert.ok((workflow.match(/run-t77-live-validation\.sh/g) || []).length >= 2);
  assert.match(update, /run_t77_live_validation candidate/);
  assert.match(update, /run_t77_live_validation post-switch/);
  assert.ok((workflow.match(/validate-t78-live-providers\.mjs/g) || []).length >= 2);
  assert.ok((workflow.match(/printf 'MODEL_PROVIDER=deepseek\\n'/g) || []).length >= 2);
  assert.ok((workflow.match(/printf 'MODEL_GATEWAY_ENABLED=true\\n'/g) || []).length >= 2);
  assert.ok((workflow.match(/printf 'SEARCH_EXECUTION_ENABLED=true\\n'/g) || []).length >= 2);
  assert.ok((workflow.match(/printf 'OCR_PROVIDER=tencent_cloud\\n'/g) || []).length >= 2);
});
