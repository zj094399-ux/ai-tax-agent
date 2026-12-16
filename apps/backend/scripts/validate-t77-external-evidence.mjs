#!/usr/bin/env node
import {
  createHash,
  createPublicKey,
  verify as verifySignature
} from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const UUID_PATTERN =
  '[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
const COS_PROBE_PATTERN = new RegExp(`^cos-probe-${UUID_PATTERN}$`, 'i');
const ALERT_PROBE_PATTERN = new RegExp(`^alert-probe-${UUID_PATTERN}$`, 'i');
const ALERT_RECEIPT_PATTERN = new RegExp(`^alert-receipt-${UUID_PATTERN}$`, 'i');
const RELEASE_NONCE_PATTERN = new RegExp(`^release-probe-${UUID_PATTERN}$`, 'i');
const RESOURCE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{7,159}$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/;
const WORKFLOW_RUN_ID_PATTERN = /^[1-9][0-9]{0,19}$/;
const ENVIRONMENT_PATTERN = /^(?:production|hongkong-gray|hk-gray)$/;
const REGION_PATTERN = /^ap-[a-z0-9]+(?:-[a-z0-9]+)*$/;
const BUCKET_PATTERN = /^[a-z0-9][a-z0-9-]{1,62}-[0-9]{5,20}$/;
const PHASES = new Set(['preflight', 'deploy-input', 'candidate', 'post-switch']);
const SECRET_MARKER_PATTERN =
  /AKID[A-Za-z0-9]{8,}|secret(?:id|key)?\s*[:=]|password\s*[:=]|authorization\s*[:=]|bearer\s+[A-Za-z0-9._~-]+|https?:\/\/|webhook[_-]?url|(?:access|api)[_-]?key\s*[:=]|token\s*[:=]/i;

const COS_FIELDS = new Set([
  'schemaVersion',
  'provider',
  'releaseNonce',
  'commitSha',
  'workflowRunId',
  'workflowRunAttempt',
  'environment',
  'phase',
  'targetHostSha256',
  'region',
  'bucket',
  'probeId',
  'objectKeySha256',
  'payloadSha256',
  'put',
  'head',
  'read',
  'versioning',
  'lifecyclePolicy',
  'retentionPolicy',
  'camPolicy',
  'anonymousRead',
  'crossPrefixRead',
  'listBucket',
  'changeBucketPolicy',
  'delete',
  'versionCleanup',
  'deletionHead',
  'validatedAt'
]);
const ALERT_FIELDS = new Set([
  'schemaVersion',
  'provider',
  'releaseNonce',
  'commitSha',
  'workflowRunId',
  'workflowRunAttempt',
  'environment',
  'phase',
  'targetHostSha256',
  'channelType',
  'channelBindingSha256',
  'probeId',
  'dispatchRequestId',
  'receiverReceiptId',
  'dispatchStatusCode',
  'receiverMatchedCount',
  'receiptQueryRequestId',
  'receiverKeyId',
  'receiverSignature',
  'sentAt',
  'receivedAt',
  'validatedAt'
]);
const OPERATION_FIELDS = new Set(['requestId', 'statusCode', 'completedAt']);
const READ_OPERATION_FIELDS = new Set([
  'requestId',
  'statusCode',
  'completedAt',
  'payloadSha256'
]);
const VERSIONING_FIELDS = new Set([
  'requestId',
  'statusCode',
  'completedAt',
  'status'
]);
const LIFECYCLE_POLICY_FIELDS = new Set([
  'requestId',
  'statusCode',
  'completedAt',
  'policyId',
  'policySha256',
  'enabled',
  'temporaryObjectExpirationDays',
  'orphanObjectExpirationDays'
]);
const RETENTION_POLICY_FIELDS = new Set([
  'policyId',
  'policySha256',
  'minimumRetentionDays',
  'deletionMode',
  'approvedAt'
]);
const CAM_POLICY_FIELDS = new Set([
  'requestId',
  'statusCode',
  'completedAt',
  'principalSha256',
  'policySha256',
  'allowedScopeSha256',
  'policyVersionId'
]);
const VERSION_CLEANUP_FIELDS = new Set([
  'requestId',
  'statusCode',
  'completedAt',
  'deletedVersionCount',
  'remainingVersionCount',
  'deleteMarkerRemoved'
]);
const ALERT_CHANNEL_TYPES = new Set([
  'wecom',
  'feishu',
  'dingtalk',
  'incident_webhook'
]);

export function validateCosValidationEvidence(evidence, options = {}) {
  assertExactObject(evidence, COS_FIELDS, 'COS_EVIDENCE_SCHEMA_INVALID');
  if (evidence.schemaVersion !== 1
    || evidence.provider !== 'tencent_cos'
    || !REGION_PATTERN.test(String(evidence.region || ''))
    || !BUCKET_PATTERN.test(String(evidence.bucket || ''))
    || !COS_PROBE_PATTERN.test(String(evidence.probeId || ''))
    || !SHA256_PATTERN.test(String(evidence.objectKeySha256 || ''))
    || !SHA256_PATTERN.test(String(evidence.payloadSha256 || ''))) {
    fail('COS_EVIDENCE_SCHEMA_INVALID');
  }
  assertNoSecrets(evidence, 'COS_EVIDENCE_SECRET_FORBIDDEN');
  const binding = validateReleaseBinding(evidence, options, 'COS_EVIDENCE');

  const expectedBucket = requiredOption(
    options.expectedBucket,
    BUCKET_PATTERN,
    'COS_VALIDATION_BUCKET_INVALID'
  );
  const expectedRegion = requiredOption(
    options.expectedRegion,
    REGION_PATTERN,
    'COS_VALIDATION_REGION_INVALID'
  );
  if (evidence.bucket !== expectedBucket) fail('COS_EVIDENCE_BUCKET_MISMATCH');
  if (evidence.region !== expectedRegion) fail('COS_EVIDENCE_REGION_MISMATCH');

  const now = validNow(options.now, 'COS_EVIDENCE_CLOCK_INVALID');
  const validatedAt = validateFreshness(
    evidence.validatedAt,
    now,
    options.maxAgeSeconds,
    'COS_EVIDENCE'
  );
  const put = validateOperation(evidence.put, OPERATION_FIELDS, [200], 'COS_EVIDENCE_PUT');
  const head = validateOperation(evidence.head, OPERATION_FIELDS, [200], 'COS_EVIDENCE_HEAD');
  const read = validateOperation(evidence.read, READ_OPERATION_FIELDS, [200], 'COS_EVIDENCE_READ');
  if (!SHA256_PATTERN.test(String(evidence.read.payloadSha256 || ''))
    || evidence.read.payloadSha256 !== evidence.payloadSha256) {
    fail('COS_EVIDENCE_PAYLOAD_MISMATCH');
  }
  const versioning = validateOperation(
    evidence.versioning,
    VERSIONING_FIELDS,
    [200],
    'COS_EVIDENCE_VERSIONING'
  );
  if (evidence.versioning.status !== 'Enabled') {
    fail('COS_EVIDENCE_VERSIONING_NOT_ENABLED');
  }
  const lifecyclePolicy = validateOperation(
    evidence.lifecyclePolicy,
    LIFECYCLE_POLICY_FIELDS,
    [200],
    'COS_EVIDENCE_LIFECYCLE'
  );
  if (!RESOURCE_ID_PATTERN.test(String(evidence.lifecyclePolicy.policyId || ''))
    || !SHA256_PATTERN.test(String(evidence.lifecyclePolicy.policySha256 || ''))
    || evidence.lifecyclePolicy.enabled !== true
    || !boundedPolicyDays(evidence.lifecyclePolicy.temporaryObjectExpirationDays, 1, 30)
    || !boundedPolicyDays(evidence.lifecyclePolicy.orphanObjectExpirationDays, 1, 30)) {
    fail('COS_EVIDENCE_LIFECYCLE_POLICY_INVALID');
  }
  assertExactObject(
    evidence.retentionPolicy,
    RETENTION_POLICY_FIELDS,
    'COS_EVIDENCE_RETENTION_POLICY_INVALID'
  );
  if (!RESOURCE_ID_PATTERN.test(String(evidence.retentionPolicy.policyId || ''))
    || !SHA256_PATTERN.test(String(evidence.retentionPolicy.policySha256 || ''))
    || !boundedPolicyDays(evidence.retentionPolicy.minimumRetentionDays, 2555, 36_500)
    || evidence.retentionPolicy.deletionMode !== 'approved_tombstone_only') {
    fail('COS_EVIDENCE_RETENTION_POLICY_INVALID');
  }
  const retentionApprovedAt = parseStrictIsoDate(
    evidence.retentionPolicy.approvedAt,
    'COS_EVIDENCE_RETENTION_POLICY_INVALID'
  );
  if (retentionApprovedAt.getTime() > validatedAt.getTime()) {
    fail('COS_EVIDENCE_RETENTION_POLICY_INVALID');
  }
  const camPolicy = validateOperation(
    evidence.camPolicy,
    CAM_POLICY_FIELDS,
    [200],
    'COS_EVIDENCE_CAM_POLICY'
  );
  if (!SHA256_PATTERN.test(String(evidence.camPolicy.principalSha256 || ''))
    || !SHA256_PATTERN.test(String(evidence.camPolicy.policySha256 || ''))
    || !SHA256_PATTERN.test(String(evidence.camPolicy.allowedScopeSha256 || ''))
    || !RESOURCE_ID_PATTERN.test(String(evidence.camPolicy.policyVersionId || ''))) {
    fail('COS_EVIDENCE_CAM_POLICY_INVALID');
  }
  const expectedCamPrincipalSha256 = requiredOption(
    options.expectedCamPrincipalSha256,
    SHA256_PATTERN,
    'COS_VALIDATION_CAM_PRINCIPAL_INVALID'
  );
  if (evidence.camPolicy.principalSha256 !== expectedCamPrincipalSha256) {
    fail('COS_EVIDENCE_CAM_PRINCIPAL_MISMATCH');
  }
  const anonymousRead = validateOperation(
    evidence.anonymousRead,
    OPERATION_FIELDS,
    [403],
    'COS_EVIDENCE_PRIVATE_ACCESS'
  );
  if (anonymousRead.statusCode !== 403) fail('COS_EVIDENCE_PRIVATE_ACCESS_NOT_DENIED');
  const crossPrefixRead = validateOperation(
    evidence.crossPrefixRead,
    OPERATION_FIELDS,
    [403],
    'COS_EVIDENCE_CAM_CROSS_PREFIX'
  );
  const listBucket = validateOperation(
    evidence.listBucket,
    OPERATION_FIELDS,
    [403],
    'COS_EVIDENCE_CAM_LIST_BUCKET'
  );
  const changeBucketPolicy = validateOperation(
    evidence.changeBucketPolicy,
    OPERATION_FIELDS,
    [403],
    'COS_EVIDENCE_CAM_CHANGE_POLICY'
  );
  const deletion = validateOperation(
    evidence.delete,
    OPERATION_FIELDS,
    [200, 204],
    'COS_EVIDENCE_DELETE'
  );
  const versionCleanup = validateOperation(
    evidence.versionCleanup,
    VERSION_CLEANUP_FIELDS,
    [200],
    'COS_EVIDENCE_VERSION_CLEANUP'
  );
  if (!Number.isInteger(evidence.versionCleanup.deletedVersionCount)
    || evidence.versionCleanup.deletedVersionCount < 1
    || evidence.versionCleanup.deletedVersionCount > 100
    || evidence.versionCleanup.remainingVersionCount !== 0
    || evidence.versionCleanup.deleteMarkerRemoved !== true) {
    fail('COS_EVIDENCE_VERSION_CLEANUP_INVALID');
  }
  const deletionHead = validateOperation(
    evidence.deletionHead,
    OPERATION_FIELDS,
    [404],
    'COS_EVIDENCE_DELETE_CONFIRMATION'
  );
  if (deletionHead.statusCode !== 404) fail('COS_EVIDENCE_DELETE_NOT_CONFIRMED');

  const operations = [
    put,
    head,
    read,
    versioning,
    lifecyclePolicy,
    camPolicy,
    anonymousRead,
    crossPrefixRead,
    listBucket,
    changeBucketPolicy,
    deletion,
    versionCleanup,
    deletionHead
  ];
  const requestIds = operations.map((entry) => entry.requestId);
  if (new Set(requestIds).size !== requestIds.length) {
    fail('COS_EVIDENCE_REQUEST_IDS_NOT_UNIQUE');
  }
  const operationTimes = operations.map((entry) => entry.completedAt.getTime());
  if (operationTimes.some((value, index) => index > 0 && value < operationTimes[index - 1])
    || operationTimes[0] > validatedAt.getTime()
    || operationTimes.at(-1) > validatedAt.getTime()
    || operationTimes.at(-1) - operationTimes[0] > 900_000
    || validatedAt.getTime() - operationTimes.at(-1) > 300_000) {
    fail('COS_EVIDENCE_TIME_ORDER_INVALID');
  }

  return {
    evidenceId: evidence.probeId,
    provider: evidence.provider,
    ...binding,
    region: evidence.region,
    bucket: evidence.bucket,
    validatedAt: evidence.validatedAt
  };
}

export function validateAlertDeliveryEvidence(evidence, options = {}) {
  assertExactObject(evidence, ALERT_FIELDS, 'ALERT_EVIDENCE_SCHEMA_INVALID');
  if (evidence.schemaVersion !== 1
    || evidence.provider !== 'https_webhook'
    || !ALERT_CHANNEL_TYPES.has(evidence.channelType)
    || !SHA256_PATTERN.test(String(evidence.channelBindingSha256 || ''))
    || !ALERT_PROBE_PATTERN.test(String(evidence.probeId || ''))
    || !RESOURCE_ID_PATTERN.test(String(evidence.dispatchRequestId || ''))
    || !ALERT_RECEIPT_PATTERN.test(String(evidence.receiverReceiptId || ''))
    || !Number.isInteger(evidence.dispatchStatusCode)
    || evidence.dispatchStatusCode < 200
    || evidence.dispatchStatusCode > 299) {
    fail('ALERT_EVIDENCE_SCHEMA_INVALID');
  }
  assertNoSecrets(evidence, 'ALERT_EVIDENCE_SECRET_FORBIDDEN');
  const binding = validateReleaseBinding(evidence, options, 'ALERT_EVIDENCE');

  const expectedChannelBindingSha256 = requiredOption(
    options.expectedChannelBindingSha256,
    SHA256_PATTERN,
    'ALERT_VALIDATION_CHANNEL_BINDING_INVALID'
  );
  if (evidence.channelBindingSha256 !== expectedChannelBindingSha256) {
    fail('ALERT_EVIDENCE_CHANNEL_MISMATCH');
  }
  if (evidence.receiverMatchedCount !== 1) fail('ALERT_EVIDENCE_RECEIPT_NOT_UNIQUE');
  if (!RESOURCE_ID_PATTERN.test(String(evidence.receiptQueryRequestId || ''))
    || !/^ed25519-sha256:[0-9a-f]{64}$/.test(String(evidence.receiverKeyId || ''))
    || !/^[A-Za-z0-9+/]{86}==$/.test(String(evidence.receiverSignature || ''))) {
    fail('ALERT_EVIDENCE_RECEIPT_SIGNATURE_INVALID');
  }

  const now = validNow(options.now, 'ALERT_EVIDENCE_CLOCK_INVALID');
  const validatedAt = validateFreshness(
    evidence.validatedAt,
    now,
    options.maxAgeSeconds,
    'ALERT_EVIDENCE'
  );
  const sentAt = parseStrictIsoDate(evidence.sentAt, 'ALERT_EVIDENCE_SENT_AT_INVALID');
  const receivedAt = parseStrictIsoDate(
    evidence.receivedAt,
    'ALERT_EVIDENCE_RECEIVED_AT_INVALID'
  );
  if (sentAt.getTime() > receivedAt.getTime()
    || receivedAt.getTime() > validatedAt.getTime()
    || receivedAt.getTime() - sentAt.getTime() > 300_000
    || validatedAt.getTime() - receivedAt.getTime() > 300_000) {
    fail('ALERT_EVIDENCE_TIME_ORDER_INVALID');
  }
  verifyAlertReceiptSignature(evidence, options.receiptPublicKeyPem);

  return {
    evidenceId: evidence.receiverReceiptId,
    provider: evidence.provider,
    ...binding,
    channelType: evidence.channelType,
    probeId: evidence.probeId,
    validatedAt: evidence.validatedAt
  };
}

function validateReleaseBinding(evidence, options, prefix) {
  const expectedReleaseNonce = requiredOption(
    options.expectedReleaseNonce,
    RELEASE_NONCE_PATTERN,
    `${prefix}_RELEASE_NONCE_INVALID`
  );
  const expectedCommitSha = requiredOption(
    options.expectedCommitSha,
    COMMIT_SHA_PATTERN,
    `${prefix}_COMMIT_SHA_INVALID`
  );
  const expectedWorkflowRunId = requiredOption(
    options.expectedWorkflowRunId,
    WORKFLOW_RUN_ID_PATTERN,
    `${prefix}_WORKFLOW_RUN_ID_INVALID`
  );
  const expectedEnvironment = requiredOption(
    options.expectedEnvironment,
    ENVIRONMENT_PATTERN,
    `${prefix}_ENVIRONMENT_INVALID`
  );
  const expectedTargetHostSha256 = requiredOption(
    options.expectedTargetHostSha256,
    SHA256_PATTERN,
    `${prefix}_TARGET_HOST_INVALID`
  );
  const expectedPhase = String(options.expectedPhase || '');
  const expectedAttempt = Number(options.expectedWorkflowRunAttempt);
  if (!PHASES.has(expectedPhase)
    || !Number.isInteger(expectedAttempt)
    || expectedAttempt < 1
    || expectedAttempt > 100) {
    fail(`${prefix}_BINDING_OPTION_INVALID`);
  }
  if (evidence.releaseNonce !== expectedReleaseNonce
    || evidence.commitSha !== expectedCommitSha
    || evidence.workflowRunId !== expectedWorkflowRunId
    || evidence.workflowRunAttempt !== expectedAttempt
    || evidence.environment !== expectedEnvironment
    || evidence.phase !== expectedPhase
    || evidence.targetHostSha256 !== expectedTargetHostSha256) {
    fail(`${prefix}_RELEASE_BINDING_MISMATCH`);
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

function verifyAlertReceiptSignature(evidence, publicKeyPem) {
  let publicKey;
  try {
    publicKey = createPublicKey(String(publicKeyPem || ''));
  } catch {
    fail('ALERT_EVIDENCE_RECEIPT_PUBLIC_KEY_INVALID');
  }
  if (publicKey.asymmetricKeyType !== 'ed25519') {
    fail('ALERT_EVIDENCE_RECEIPT_PUBLIC_KEY_INVALID');
  }
  const publicKeyDer = publicKey.export({ type: 'spki', format: 'der' });
  const expectedKeyId = `ed25519-sha256:${
    createHash('sha256').update(publicKeyDer).digest('hex')
  }`;
  if (evidence.receiverKeyId !== expectedKeyId) {
    fail('ALERT_EVIDENCE_RECEIPT_KEY_MISMATCH');
  }
  let signature;
  try {
    signature = Buffer.from(evidence.receiverSignature, 'base64');
  } catch {
    fail('ALERT_EVIDENCE_RECEIPT_SIGNATURE_INVALID');
  }
  if (signature.length !== 64
    || !verifySignature(
      null,
      Buffer.from(alertReceiptSigningPayload(evidence)),
      publicKey,
      signature
    )) {
    fail('ALERT_EVIDENCE_RECEIPT_SIGNATURE_INVALID');
  }
}

export function alertReceiptSigningPayload(evidence) {
  return JSON.stringify({
    schemaVersion: evidence.schemaVersion,
    provider: evidence.provider,
    releaseNonce: evidence.releaseNonce,
    commitSha: evidence.commitSha,
    workflowRunId: evidence.workflowRunId,
    workflowRunAttempt: evidence.workflowRunAttempt,
    environment: evidence.environment,
    phase: evidence.phase,
    targetHostSha256: evidence.targetHostSha256,
    channelType: evidence.channelType,
    channelBindingSha256: evidence.channelBindingSha256,
    probeId: evidence.probeId,
    dispatchRequestId: evidence.dispatchRequestId,
    receiverReceiptId: evidence.receiverReceiptId,
    dispatchStatusCode: evidence.dispatchStatusCode,
    receiverMatchedCount: evidence.receiverMatchedCount,
    receiptQueryRequestId: evidence.receiptQueryRequestId,
    receiverKeyId: evidence.receiverKeyId,
    sentAt: evidence.sentAt,
    receivedAt: evidence.receivedAt,
    validatedAt: evidence.validatedAt
  });
}

function validateOperation(value, fields, acceptedStatuses, prefix) {
  assertExactObject(value, fields, `${prefix}_INVALID`);
  const requestId = String(value.requestId || '');
  if (!RESOURCE_ID_PATTERN.test(requestId)
    || !Number.isInteger(value.statusCode)
    || !acceptedStatuses.includes(value.statusCode)) {
    if (prefix === 'COS_EVIDENCE_PRIVATE_ACCESS') {
      fail('COS_EVIDENCE_PRIVATE_ACCESS_NOT_DENIED');
    }
    if (prefix === 'COS_EVIDENCE_DELETE_CONFIRMATION') {
      fail('COS_EVIDENCE_DELETE_NOT_CONFIRMED');
    }
    if (prefix.startsWith('COS_EVIDENCE_CAM_')) {
      fail('COS_EVIDENCE_CAM_SCOPE_NOT_DENIED');
    }
    fail(`${prefix}_INVALID`);
  }
  return {
    requestId,
    statusCode: value.statusCode,
    completedAt: parseStrictIsoDate(value.completedAt, `${prefix}_TIME_INVALID`)
  };
}

function validateFreshness(value, now, maxAgeSecondsOption, prefix) {
  const validatedAt = parseStrictIsoDate(value, `${prefix}_VALIDATED_AT_INVALID`);
  const ageMs = now.getTime() - validatedAt.getTime();
  if (ageMs < -300_000) fail(`${prefix}_FROM_FUTURE`);
  const maxAgeSeconds = boundedInteger(maxAgeSecondsOption, 60, 86_400, 86_400);
  if (ageMs > maxAgeSeconds * 1000) fail(`${prefix}_STALE`);
  return validatedAt;
}

function validNow(value, code) {
  const now = value instanceof Date ? value : new Date();
  if (!Number.isFinite(now.getTime())) fail(code);
  return now;
}

function parseStrictIsoDate(value, code) {
  if (typeof value !== 'string') fail(code);
  const date = new Date(value);
  if (!Number.isFinite(date.getTime()) || date.toISOString() !== value) fail(code);
  return date;
}

function assertExactObject(value, allowedFields, code) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(code);
  const fields = Object.keys(value);
  if (fields.length !== allowedFields.size
    || fields.some((field) => !allowedFields.has(field))) {
    fail(code);
  }
}

function assertNoSecrets(value, code) {
  if (SECRET_MARKER_PATTERN.test(JSON.stringify(value))) fail(code);
}

function requiredOption(value, pattern, code) {
  const normalized = String(value || '');
  if (!pattern.test(normalized)) fail(code);
  return normalized;
}

function boundedInteger(value, minimum, maximum, fallback) {
  const number = value === undefined ? fallback : Number(value);
  if (!Number.isInteger(number) || number < minimum || number > maximum) {
    fail('T77_EXTERNAL_EVIDENCE_OPTION_INVALID');
  }
  return number;
}

function boundedPolicyDays(value, minimum, maximum) {
  return Number.isInteger(value) && value >= minimum && value <= maximum;
}

function fail(code) {
  throw new Error(code);
}

async function readEvidence(path) {
  let handle;
  try {
    handle = await fs.open(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size < 2 || stat.size > 65_536) {
      fail('T77_EXTERNAL_EVIDENCE_FILE_INVALID');
    }
    return JSON.parse(await handle.readFile('utf8'));
  } catch (error) {
    if (error?.message === 'T77_EXTERNAL_EVIDENCE_FILE_INVALID') throw error;
    fail('T77_EXTERNAL_EVIDENCE_JSON_INVALID');
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function readPublicKey(path) {
  let handle;
  try {
    handle = await fs.open(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size < 64 || stat.size > 16_384) {
      fail('ALERT_EVIDENCE_RECEIPT_PUBLIC_KEY_INVALID');
    }
    return await handle.readFile('utf8');
  } catch (error) {
    if (error?.message?.startsWith('ALERT_')) throw error;
    fail('ALERT_EVIDENCE_RECEIPT_PUBLIC_KEY_INVALID');
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const evidence = await readEvidence(args.evidencePath);
  const bindingOptions = {
    maxAgeSeconds: args.maxAgeSeconds,
    expectedReleaseNonce: args.expectedReleaseNonce,
    expectedCommitSha: args.expectedCommitSha,
    expectedWorkflowRunId: args.expectedWorkflowRunId,
    expectedWorkflowRunAttempt: args.expectedWorkflowRunAttempt,
    expectedEnvironment: args.expectedEnvironment,
    expectedPhase: args.expectedPhase,
    expectedTargetHostSha256: args.expectedTargetHostSha256
  };
  const result = args.kind === 'object-storage'
    ? validateCosValidationEvidence(evidence, {
      ...bindingOptions,
      expectedBucket: args.expectedBucket,
      expectedRegion: args.expectedRegion,
      expectedCamPrincipalSha256: args.expectedCamPrincipalSha256
    })
    : validateAlertDeliveryEvidence(evidence, {
      ...bindingOptions,
      expectedChannelBindingSha256: args.expectedChannelBindingSha256,
      receiptPublicKeyPem: await readPublicKey(args.receiptPublicKeyPath)
    });
  process.stdout.write(args.printEvidenceId
    ? `${result.evidenceId}\n`
    : `${JSON.stringify(result)}\n`);
}

function parseArgs(argv) {
  const result = {
    kind: '',
    evidencePath: '',
    expectedBucket: '',
    expectedRegion: '',
    expectedCamPrincipalSha256: '',
    expectedChannelBindingSha256: '',
    expectedReleaseNonce: '',
    expectedCommitSha: '',
    expectedWorkflowRunId: '',
    expectedWorkflowRunAttempt: 0,
    expectedEnvironment: '',
    expectedPhase: '',
    expectedTargetHostSha256: '',
    receiptPublicKeyPath: '',
    maxAgeSeconds: 86_400,
    printEvidenceId: false
  };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--kind') result.kind = argv[++index] || '';
    else if (argument === '--evidence') result.evidencePath = argv[++index] || '';
    else if (argument === '--expected-bucket') result.expectedBucket = argv[++index] || '';
    else if (argument === '--expected-region') result.expectedRegion = argv[++index] || '';
    else if (argument === '--expected-cam-principal-sha256') {
      result.expectedCamPrincipalSha256 = argv[++index] || '';
    }
    else if (argument === '--expected-channel-binding-sha256') {
      result.expectedChannelBindingSha256 = argv[++index] || '';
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
    } else if (argument === '--receipt-public-key') {
      result.receiptPublicKeyPath = argv[++index] || '';
    } else if (argument === '--max-age-seconds') result.maxAgeSeconds = Number(argv[++index]);
    else if (argument === '--print-evidence-id') result.printEvidenceId = true;
    else fail('T77_EXTERNAL_EVIDENCE_ARGUMENT_INVALID');
  }
  if (!['object-storage', 'alert'].includes(result.kind)) {
    fail('T77_EXTERNAL_EVIDENCE_KIND_INVALID');
  }
  if (!result.evidencePath) fail('T77_EXTERNAL_EVIDENCE_PATH_REQUIRED');
  if (!result.expectedReleaseNonce
    || !result.expectedCommitSha
    || !result.expectedWorkflowRunId
    || !result.expectedWorkflowRunAttempt
    || !result.expectedEnvironment
    || !result.expectedPhase
    || !result.expectedTargetHostSha256) {
    fail('T77_EXTERNAL_EVIDENCE_RELEASE_BINDING_REQUIRED');
  }
  if (result.kind === 'object-storage'
    && (!result.expectedBucket
      || !result.expectedRegion
      || !result.expectedCamPrincipalSha256)) {
    fail('COS_VALIDATION_RESOURCE_REQUIRED');
  }
  if (result.kind === 'alert' && !result.expectedChannelBindingSha256) {
    fail('ALERT_VALIDATION_CHANNEL_BINDING_REQUIRED');
  }
  if (result.kind === 'alert' && !result.receiptPublicKeyPath) {
    fail('ALERT_VALIDATION_RECEIPT_PUBLIC_KEY_REQUIRED');
  }
  return result;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main().catch((error) => {
    process.stderr.write(`${error?.message || 'T77_EXTERNAL_EVIDENCE_VALIDATION_FAILED'}\n`);
    process.exitCode = 1;
  });
}
