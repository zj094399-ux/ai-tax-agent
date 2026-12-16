#!/usr/bin/env node
import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

export const REQUIRED_CLS_INDEXED_FIELDS = Object.freeze([
  'level',
  'event',
  'traceId',
  'requestId',
  'organizationId',
  'enterpriseId',
  'taskId',
  'auditId'
]);

const ALLOWED_EVIDENCE_FIELDS = new Set([
  'schemaVersion',
  'provider',
  'releaseNonce',
  'commitSha',
  'workflowRunId',
  'workflowRunAttempt',
  'environment',
  'phase',
  'targetHostSha256',
  'logListenerBinarySha256',
  'collectionConfigSha256',
  'region',
  'logsetId',
  'topicId',
  'machineGroupId',
  'collectionConfigId',
  'retentionDays',
  'indexedFields',
  'queryProbeId',
  'queryMatchedCount',
  'probeEmittedAt',
  'queryCompletedAt',
  'validatedAt'
]);
const EVIDENCE_ID_PATTERN =
  /^cls-query-[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const RESOURCE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{7,127}$/;
const REGION_PATTERN = /^ap-[a-z0-9]+(?:-[a-z0-9]+)*$/;
const RELEASE_NONCE_PATTERN =
  /^release-probe-[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/;
const WORKFLOW_RUN_ID_PATTERN = /^[1-9][0-9]{0,19}$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const ENVIRONMENT_PATTERN = /^(?:production|hongkong-gray|hk-gray)$/;
const PHASES = new Set(['preflight', 'deploy-input', 'candidate', 'post-switch']);
const SECRET_MARKER_PATTERN =
  /AKID[A-Za-z0-9]{8,}|secret(?:id|key)?\s*[:=]|password\s*[:=]|(?:access|api)[_-]?key\s*[:=]|bearer\s+[A-Za-z0-9._~-]+/i;

export function validateClsLogListenerEvidence(evidence, options = {}) {
  if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) {
    fail('CLS_EVIDENCE_SCHEMA_INVALID');
  }
  const fields = Object.keys(evidence);
  if (fields.some((field) => !ALLOWED_EVIDENCE_FIELDS.has(field))
    || fields.length !== ALLOWED_EVIDENCE_FIELDS.size) {
    fail('CLS_EVIDENCE_SCHEMA_INVALID');
  }
  if (SECRET_MARKER_PATTERN.test(JSON.stringify(evidence))) {
    fail('CLS_EVIDENCE_SECRET_FORBIDDEN');
  }
  if (evidence.schemaVersion !== 1
    || evidence.provider !== 'tencent_cls_loglistener'
    || !REGION_PATTERN.test(String(evidence.region || ''))
    || !SHA256_PATTERN.test(String(evidence.targetHostSha256 || ''))
    || !SHA256_PATTERN.test(String(evidence.logListenerBinarySha256 || ''))
    || !SHA256_PATTERN.test(String(evidence.collectionConfigSha256 || ''))) {
    fail('CLS_EVIDENCE_SCHEMA_INVALID');
  }
  const binding = validateReleaseBinding(evidence, options);
  assertExpectedResource(evidence, options, 'region', REGION_PATTERN);
  for (const field of ['logsetId', 'topicId', 'machineGroupId', 'collectionConfigId']) {
    assertExpectedResource(evidence, options, field, RESOURCE_ID_PATTERN);
  }
  for (const field of [
    'targetHostSha256',
    'logListenerBinarySha256',
    'collectionConfigSha256'
  ]) {
    assertExpectedResource(evidence, options, field, SHA256_PATTERN);
  }
  for (const field of ['logsetId', 'topicId', 'machineGroupId', 'collectionConfigId']) {
    if (!RESOURCE_ID_PATTERN.test(String(evidence[field] || ''))) {
      fail('CLS_EVIDENCE_RESOURCE_ID_INVALID');
    }
  }

  const expectedRetentionDays = boundedInteger(options.expectedRetentionDays, 1, 365, 90);
  if (!Number.isInteger(evidence.retentionDays)
    || evidence.retentionDays < expectedRetentionDays
    || evidence.retentionDays > 3650) {
    fail('CLS_EVIDENCE_RETENTION_MISMATCH');
  }

  if (!Array.isArray(evidence.indexedFields)
    || evidence.indexedFields.length > 64
    || evidence.indexedFields.some((field) => (
      typeof field !== 'string'
      || !/^[A-Za-z][A-Za-z0-9_.]{0,79}$/.test(field)
    ))
    || new Set(evidence.indexedFields).size !== evidence.indexedFields.length
    || REQUIRED_CLS_INDEXED_FIELDS.some((field) => !evidence.indexedFields.includes(field))) {
    fail('CLS_EVIDENCE_INDEXED_FIELDS_INVALID');
  }

  if (!EVIDENCE_ID_PATTERN.test(String(evidence.queryProbeId || ''))) {
    fail('CLS_EVIDENCE_QUERY_PROBE_ID_INVALID');
  }
  if (!Number.isInteger(evidence.queryMatchedCount)
    || evidence.queryMatchedCount !== 1) {
    fail('CLS_EVIDENCE_QUERY_PROBE_NOT_FOUND');
  }
  if (evidence.queryProbeId !== options.expectedQueryProbeId) {
    fail('CLS_EVIDENCE_QUERY_PROBE_MISMATCH');
  }

  const validatedAt = parseStrictIsoDate(evidence.validatedAt);
  const probeEmittedAt = parseStrictIsoDate(evidence.probeEmittedAt);
  const queryCompletedAt = parseStrictIsoDate(evidence.queryCompletedAt);
  if (probeEmittedAt.getTime() > queryCompletedAt.getTime()
    || queryCompletedAt.getTime() > validatedAt.getTime()
    || queryCompletedAt.getTime() - probeEmittedAt.getTime() > 300_000
    || validatedAt.getTime() - queryCompletedAt.getTime() > 300_000) {
    fail('CLS_EVIDENCE_TIME_ORDER_INVALID');
  }
  const now = options.now instanceof Date ? options.now : new Date();
  if (!Number.isFinite(now.getTime())) fail('CLS_EVIDENCE_CLOCK_INVALID');
  const ageMs = now.getTime() - validatedAt.getTime();
  if (ageMs < -300_000) fail('CLS_EVIDENCE_FROM_FUTURE');
  const maxAgeSeconds = boundedInteger(options.maxAgeSeconds, 60, 86400, 86400);
  if (ageMs > maxAgeSeconds * 1000) fail('CLS_EVIDENCE_STALE');

  const version = parseSupportedVersion(options.versionOutput);
  return {
    evidenceId: evidence.queryProbeId,
    provider: evidence.provider,
    ...binding,
    region: evidence.region,
    topicId: evidence.topicId,
    version,
    validatedAt: evidence.validatedAt
  };
}

function validateReleaseBinding(evidence, options) {
  const expectedReleaseNonce = requiredExpected(
    options.expectedReleaseNonce,
    RELEASE_NONCE_PATTERN
  );
  const expectedCommitSha = requiredExpected(options.expectedCommitSha, COMMIT_SHA_PATTERN);
  const expectedWorkflowRunId = requiredExpected(
    options.expectedWorkflowRunId,
    WORKFLOW_RUN_ID_PATTERN
  );
  const expectedEnvironment = requiredExpected(
    options.expectedEnvironment,
    ENVIRONMENT_PATTERN
  );
  const expectedPhase = String(options.expectedPhase || '');
  const expectedAttempt = Number(options.expectedWorkflowRunAttempt);
  if (!PHASES.has(expectedPhase)
    || !Number.isInteger(expectedAttempt)
    || expectedAttempt < 1
    || expectedAttempt > 100) {
    fail('CLS_EVIDENCE_RELEASE_BINDING_OPTION_INVALID');
  }
  if (evidence.releaseNonce !== expectedReleaseNonce
    || evidence.commitSha !== expectedCommitSha
    || evidence.workflowRunId !== expectedWorkflowRunId
    || evidence.workflowRunAttempt !== expectedAttempt
    || evidence.environment !== expectedEnvironment
    || evidence.phase !== expectedPhase) {
    fail('CLS_EVIDENCE_RELEASE_BINDING_MISMATCH');
  }
  return {
    releaseNonce: evidence.releaseNonce,
    commitSha: evidence.commitSha,
    workflowRunId: evidence.workflowRunId,
    workflowRunAttempt: evidence.workflowRunAttempt,
    environment: evidence.environment,
    phase: evidence.phase,
    targetHostSha256: evidence.targetHostSha256
  };
}

function assertExpectedResource(evidence, options, field, pattern) {
  const optionName = `expected${field[0].toUpperCase()}${field.slice(1)}`;
  const expected = requiredExpected(options[optionName], pattern);
  if (evidence[field] !== expected) {
    fail(`CLS_EVIDENCE_${field.replace(/[A-Z]/g, (value) => `_${value}`).toUpperCase()}_MISMATCH`);
  }
}

function requiredExpected(value, pattern) {
  const normalized = String(value || '');
  if (!pattern.test(normalized)) fail('CLS_VALIDATION_EXPECTED_RESOURCE_INVALID');
  return normalized;
}

function parseStrictIsoDate(value) {
  if (typeof value !== 'string') fail('CLS_EVIDENCE_VALIDATED_AT_INVALID');
  const date = new Date(value);
  if (!Number.isFinite(date.getTime()) || date.toISOString() !== value) {
    fail('CLS_EVIDENCE_VALIDATED_AT_INVALID');
  }
  return date;
}

function parseSupportedVersion(value) {
  const match = String(value || '').match(/(?:^|[^0-9])v?(\d+)\.(\d+)\.(\d+)(?:[^0-9]|$)/i);
  if (!match) fail('CLS_LOGLISTENER_VERSION_INVALID');
  const parts = match.slice(1).map(Number);
  const supported = parts[0] > 3
    || (parts[0] === 3 && (parts[1] > 4 || (parts[1] === 4 && parts[2] >= 0)));
  if (!supported) fail('CLS_LOGLISTENER_VERSION_UNSUPPORTED');
  return parts.join('.');
}

function boundedInteger(value, minimum, maximum, fallback) {
  const number = value === undefined ? fallback : Number(value);
  if (!Number.isInteger(number) || number < minimum || number > maximum) {
    fail('CLS_VALIDATION_OPTION_INVALID');
  }
  return number;
}

function fail(code) {
  throw new Error(code);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  let handle;
  let raw;
  try {
    handle = await fs.open(
      args.evidencePath,
      fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW
    );
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size < 2 || stat.size > 65_536) {
      fail('CLS_EVIDENCE_FILE_INVALID');
    }
    raw = await handle.readFile('utf8');
  } finally {
    await handle?.close().catch(() => {});
  }
  let evidence;
  try {
    evidence = JSON.parse(raw);
  } catch {
    fail('CLS_EVIDENCE_JSON_INVALID');
  }
  const result = validateClsLogListenerEvidence(evidence, {
    maxAgeSeconds: args.maxAgeSeconds,
    expectedRetentionDays: args.expectedRetentionDays,
    versionOutput: process.env.CLS_LOGLISTENER_VERSION_OUTPUT,
    expectedReleaseNonce: args.expectedReleaseNonce,
    expectedCommitSha: args.expectedCommitSha,
    expectedWorkflowRunId: args.expectedWorkflowRunId,
    expectedWorkflowRunAttempt: args.expectedWorkflowRunAttempt,
    expectedEnvironment: args.expectedEnvironment,
    expectedPhase: args.expectedPhase,
    expectedTargetHostSha256: args.expectedTargetHostSha256,
    expectedLogListenerBinarySha256: args.expectedLogListenerBinarySha256,
    expectedCollectionConfigSha256: args.expectedCollectionConfigSha256,
    expectedRegion: args.expectedRegion,
    expectedLogsetId: args.expectedLogsetId,
    expectedTopicId: args.expectedTopicId,
    expectedMachineGroupId: args.expectedMachineGroupId,
    expectedCollectionConfigId: args.expectedCollectionConfigId,
    expectedQueryProbeId: args.expectedQueryProbeId
  });
  if (args.printEvidenceId) {
    process.stdout.write(`${result.evidenceId}\n`);
    return;
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

function parseArgs(argv) {
  const result = {
    evidencePath: '',
    maxAgeSeconds: 86400,
    expectedRetentionDays: 90,
    expectedReleaseNonce: '',
    expectedCommitSha: '',
    expectedWorkflowRunId: '',
    expectedWorkflowRunAttempt: 0,
    expectedEnvironment: '',
    expectedPhase: '',
    expectedTargetHostSha256: '',
    expectedLogListenerBinarySha256: '',
    expectedCollectionConfigSha256: '',
    expectedRegion: '',
    expectedLogsetId: '',
    expectedTopicId: '',
    expectedMachineGroupId: '',
    expectedCollectionConfigId: '',
    expectedQueryProbeId: '',
    printEvidenceId: false
  };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--evidence') result.evidencePath = argv[++index] || '';
    else if (argument === '--max-age-seconds') result.maxAgeSeconds = Number(argv[++index]);
    else if (argument === '--expected-retention-days') {
      result.expectedRetentionDays = Number(argv[++index]);
    } else if (argument === '--expected-release-nonce') {
      result.expectedReleaseNonce = argv[++index] || '';
    } else if (argument === '--expected-commit-sha') {
      result.expectedCommitSha = argv[++index] || '';
    } else if (argument === '--expected-workflow-run-id') {
      result.expectedWorkflowRunId = argv[++index] || '';
    } else if (argument === '--expected-workflow-run-attempt') {
      result.expectedWorkflowRunAttempt = Number(argv[++index]);
    } else if (argument === '--expected-environment') {
      result.expectedEnvironment = argv[++index] || '';
    } else if (argument === '--expected-phase') {
      result.expectedPhase = argv[++index] || '';
    } else if (argument === '--expected-target-host-sha256') {
      result.expectedTargetHostSha256 = argv[++index] || '';
    } else if (argument === '--expected-loglistener-binary-sha256') {
      result.expectedLogListenerBinarySha256 = argv[++index] || '';
    } else if (argument === '--expected-collection-config-sha256') {
      result.expectedCollectionConfigSha256 = argv[++index] || '';
    } else if (argument === '--expected-region') {
      result.expectedRegion = argv[++index] || '';
    } else if (argument === '--expected-logset-id') {
      result.expectedLogsetId = argv[++index] || '';
    } else if (argument === '--expected-topic-id') {
      result.expectedTopicId = argv[++index] || '';
    } else if (argument === '--expected-machine-group-id') {
      result.expectedMachineGroupId = argv[++index] || '';
    } else if (argument === '--expected-collection-config-id') {
      result.expectedCollectionConfigId = argv[++index] || '';
    } else if (argument === '--expected-query-probe-id') {
      result.expectedQueryProbeId = argv[++index] || '';
    } else if (argument === '--print-evidence-id') result.printEvidenceId = true;
    else fail('CLS_VALIDATION_ARGUMENT_INVALID');
  }
  if (!result.evidencePath) fail('CLS_EVIDENCE_PATH_REQUIRED');
  for (const [name, value] of Object.entries(result)) {
    if (name.startsWith('expected') && name !== 'expectedRetentionDays' && !value) {
      fail('CLS_VALIDATION_EXPECTED_RESOURCE_REQUIRED');
    }
  }
  return result;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main().catch((error) => {
    process.stderr.write(`${error?.message || 'CLS_EVIDENCE_VALIDATION_FAILED'}\n`);
    process.exitCode = 1;
  });
}
