import crypto from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  openSync,
  readFileSync,
  realpathSync
} from 'node:fs';
import path from 'node:path';

const DEFAULT_SECRET_ROOT = '/run/secrets';
const ATTESTATION_REFERENCE = 'file:t77-runtime-attestation.json';
const SUMMARY_REFERENCE = 'file:t77-deploy-input-validation.json';
const MAX_EVIDENCE_FILE_BYTES = 128 * 1024;
const MAX_SECRET_BYTES = 16 * 1024;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/;
const RUN_ID_PATTERN = /^[1-9][0-9]{0,19}$/;
const RELEASE_NONCE_PATTERN =
  /^release-probe-[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const EVIDENCE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,159}$/;
const TOP_LEVEL_FIELDS = new Set([
  'schemaVersion',
  'releaseNonce',
  'commitSha',
  'workflowRunId',
  'workflowRunAttempt',
  'environment',
  'targetHostSha256',
  'evidencePhase',
  'evidenceSummaryRef',
  'evidenceSummarySha256',
  'issuedAt',
  'capabilities'
]);
const CREDENTIAL_CAPABILITY_FIELDS = new Set([
  'provider',
  'evidenceId',
  'credentialRef',
  'credentialSha256',
  'configSha256'
]);
const NON_CREDENTIAL_CAPABILITY_FIELDS = new Set([
  'provider',
  'evidenceId',
  'configSha256'
]);

const CAPABILITY_BINDINGS = Object.freeze({
  object_storage: {
    attestationKey: 'objectStorage',
    evidencePath: ['evidence', 'objectStorage', 'record', 'probeId'],
    evidenceIdEnv: 'OBJECT_STORAGE_PROVIDER_VALIDATION_EVIDENCE_ID',
    expectedProvider: 'tencent_cos',
    credentialRefEnv: 'OBJECT_STORAGE_CREDENTIAL_REF',
    validateCredential: validateCosCredential,
    config(env) {
      return {
        provider: normalized(env.ATTACHMENT_STORAGE_PROVIDER),
        endpoint: normalized(env.OBJECT_STORAGE_ENDPOINT),
        bucket: normalized(env.OBJECT_STORAGE_BUCKET),
        region: normalized(env.OBJECT_STORAGE_REGION),
        credentialRef: normalized(env.OBJECT_STORAGE_CREDENTIAL_REF)
      };
    }
  },
  alerting: {
    attestationKey: 'alerting',
    evidencePath: ['evidence', 'alerting', 'record', 'receiverReceiptId'],
    evidenceIdEnv: 'ALERT_PROVIDER_VALIDATION_EVIDENCE_ID',
    expectedProvider: 'https_webhook',
    credentialRefEnv: 'ALERT_WEBHOOK_URL_REF',
    validateCredential: validateAlertCredential,
    config(env) {
      return {
        provider: normalized(env.ALERT_PROVIDER),
        credentialRef: normalized(env.ALERT_WEBHOOK_URL_REF),
        approvedHostnames: normalized(env.ALERT_WEBHOOK_APPROVED_HOSTNAMES)
      };
    }
  },
  central_logging: {
    attestationKey: 'centralLogging',
    evidencePath: ['evidence', 'centralLogging', 'record', 'queryProbeId'],
    evidenceIdEnv: 'CENTRAL_LOGGING_PROVIDER_VALIDATION_EVIDENCE_ID',
    expectedProvider: 'tencent_cls_loglistener',
    config(env) {
      return {
        provider: normalized(env.CENTRAL_LOGGING_PROVIDER),
        dockerLoggingDriver: normalized(env.DOCKER_LOGGING_DRIVER),
        region: normalized(env.CLS_REGION),
        logsetId: normalized(env.CLS_LOGSET_ID),
        topicId: normalized(env.CLS_TOPIC_ID),
        machineGroupId: normalized(env.CLS_MACHINE_GROUP_ID),
        collectionConfigId: normalized(env.CLS_COLLECTION_CONFIG_ID),
        retentionDays: normalized(env.LOG_RETENTION_DAYS)
      };
    }
  }
});

export function isT77RuntimeAttestationRequired(env = process.env) {
  return String(env.PRODUCTION_READINESS_REQUIRED || '').trim().toLowerCase() === 'true'
    || String(env.NODE_ENV || '').trim().toLowerCase() === 'production'
    || String(env.APP_ENV || '').trim().toLowerCase() === 'production'
    || ['production', 'hongkong-gray', 'hk-gray'].includes(
      String(env.ZHANGLING_DEPLOYMENT_TARGET || '').trim().toLowerCase()
    );
}

export function hasCurrentT77RuntimeAttestation(env = process.env, capability, options = {}) {
  if (!isT77RuntimeAttestationRequired(env)) return true;
  const binding = CAPABILITY_BINDINGS[capability];
  if (!binding) return false;
  try {
    const expectedOwnership = resolveExpectedOwnership(env, options);
    if (!expectedOwnership) return false;
    const reference = normalized(env.T77_RUNTIME_ATTESTATION_REF);
    if (reference !== ATTESTATION_REFERENCE) return false;
    const secretRoot = env.P3_SECRET_ROOT || DEFAULT_SECRET_ROOT;
    const attestationBytes = readTrustedReference(reference, secretRoot, {
      ...expectedOwnership,
      maxBytes: MAX_EVIDENCE_FILE_BYTES
    });
    const attestation = JSON.parse(attestationBytes.toString('utf8'));
    if (!validateAttestationBinding(attestation, env)) return false;

    const summaryBytes = readTrustedReference(attestation.evidenceSummaryRef, secretRoot, {
      ...expectedOwnership,
      maxBytes: MAX_EVIDENCE_FILE_BYTES
    });
    if (sha256(summaryBytes) !== attestation.evidenceSummarySha256) return false;
    const summary = JSON.parse(summaryBytes.toString('utf8'));
    if (!validateSummaryBinding(summary, attestation)) return false;

    const capabilityAttestation = attestation.capabilities?.[binding.attestationKey];
    const expectedFields = binding.credentialRefEnv
      ? CREDENTIAL_CAPABILITY_FIELDS
      : NON_CREDENTIAL_CAPABILITY_FIELDS;
    if (!hasExactFields(capabilityAttestation, expectedFields)
      || capabilityAttestation.provider !== binding.expectedProvider
      || !EVIDENCE_ID_PATTERN.test(String(capabilityAttestation.evidenceId || ''))
      || !SHA256_PATTERN.test(String(capabilityAttestation.configSha256 || ''))
      || capabilityAttestation.evidenceId !== normalized(env[binding.evidenceIdEnv])
      || getNested(summary, binding.evidencePath) !== capabilityAttestation.evidenceId
      || sha256(canonicalJson(binding.config(env))) !== capabilityAttestation.configSha256) {
      return false;
    }

    if (!binding.credentialRefEnv) return true;
    const credentialRef = normalized(env[binding.credentialRefEnv]);
    if (credentialRef !== capabilityAttestation.credentialRef
      || !SHA256_PATTERN.test(String(capabilityAttestation.credentialSha256 || ''))) {
      return false;
    }
    const credentialBytes = readTrustedReference(credentialRef, secretRoot, {
      ...expectedOwnership,
      maxBytes: MAX_SECRET_BYTES
    });
    if (!binding.validateCredential(credentialBytes)) return false;
    return sha256(credentialBytes) === capabilityAttestation.credentialSha256;
  } catch {
    return false;
  }
}

function validateAttestationBinding(value, env) {
  if (!hasExactFields(value, TOP_LEVEL_FIELDS)
    || value.schemaVersion !== 1
    || !RELEASE_NONCE_PATTERN.test(String(value.releaseNonce || ''))
    || !COMMIT_SHA_PATTERN.test(String(value.commitSha || ''))
    || !RUN_ID_PATTERN.test(String(value.workflowRunId || ''))
    || !Number.isInteger(value.workflowRunAttempt)
    || value.workflowRunAttempt < 1
    || value.workflowRunAttempt > 100
    || !['production', 'hongkong-gray', 'hk-gray'].includes(value.environment)
    || !SHA256_PATTERN.test(String(value.targetHostSha256 || ''))
    || value.evidencePhase !== 'deploy-input'
    || value.evidenceSummaryRef !== SUMMARY_REFERENCE
    || !SHA256_PATTERN.test(String(value.evidenceSummarySha256 || ''))
    || !isStrictTimestamp(value.issuedAt)
    || !value.capabilities
    || typeof value.capabilities !== 'object'
    || Array.isArray(value.capabilities)
    || !hasExactFields(value.capabilities, new Set([
      'objectStorage',
      'alerting',
      'centralLogging'
    ]))) {
    return false;
  }
  return value.releaseNonce === normalized(env.T77_RELEASE_NONCE)
    && value.commitSha === normalized(env.T77_COMMIT_SHA)
    && value.workflowRunId === normalized(env.T77_WORKFLOW_RUN_ID)
    && value.workflowRunAttempt === Number(env.T77_WORKFLOW_RUN_ATTEMPT)
    && value.environment === normalized(env.T77_RELEASE_ENVIRONMENT)
    && value.targetHostSha256 === normalized(env.T77_EXPECTED_TARGET_HOST_SHA256);
}

function validateSummaryBinding(summary, attestation) {
  return summary?.schemaVersion === 1
    && summary.releaseNonce === attestation.releaseNonce
    && summary.commitSha === attestation.commitSha
    && summary.workflowRunId === attestation.workflowRunId
    && summary.workflowRunAttempt === attestation.workflowRunAttempt
    && summary.environment === attestation.environment
    && summary.targetHostSha256 === attestation.targetHostSha256
    && summary.phase === attestation.evidencePhase
    && summary.evidence
    && typeof summary.evidence === 'object'
    && ['objectStorage', 'alerting', 'centralLogging'].every((key) => (
      SHA256_PATTERN.test(String(summary.evidence?.[key]?.sha256 || ''))
      && summary.evidence?.[key]?.record
      && typeof summary.evidence[key].record === 'object'
    ));
}

function readTrustedReference(reference, secretRoot, {
  expectedUid,
  expectedGid,
  maxBytes
}) {
  const match = /^file:([A-Za-z0-9][A-Za-z0-9_.-]{0,79})$/.exec(String(reference || ''));
  if (!match) throw new Error('REFERENCE_INVALID');
  const root = realpathSync(path.resolve(secretRoot));
  const target = path.resolve(root, match[1]);
  if (path.dirname(target) !== root) throw new Error('REFERENCE_OUTSIDE_ROOT');
  const descriptor = openSync(target, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  try {
    const stat = fstatSync(descriptor);
    if (!stat.isFile()
      || stat.nlink !== 1
      || stat.size < 1
      || stat.size > maxBytes
      || stat.uid !== expectedUid
      || stat.gid !== expectedGid
      || (stat.mode & 0o022) !== 0) {
      throw new Error('REFERENCE_FILE_UNTRUSTED');
    }
    return readFileSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

function validateCosCredential(bytes) {
  try {
    const value = JSON.parse(bytes.toString('utf8'));
    const keys = Object.keys(value || {});
    const secretId = value && typeof value === 'object'
      ? String(value.secretId || '').trim()
      : '';
    const secretKey = value && typeof value === 'object'
      ? String(value.secretKey || '').trim()
      : '';
    const securityToken = value && typeof value === 'object'
      ? String(value.securityToken || '').trim()
      : '';
    return value
      && typeof value === 'object'
      && !Array.isArray(value)
      && keys.every((key) => ['secretId', 'secretKey', 'securityToken'].includes(key))
      && Boolean(secretId)
      && Boolean(secretKey)
      && secretId.length <= 256
      && secretKey.length <= 512
      && securityToken.length <= 4096;
  } catch {
    return false;
  }
}

function validateAlertCredential(bytes) {
  try {
    const value = new URL(bytes.toString('utf8').trim());
    return value.protocol === 'https:' && !value.username && !value.password;
  } catch {
    return false;
  }
}

function hasExactFields(value, expected) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.length === expected.size && keys.every((key) => expected.has(key));
}

function getNested(value, segments) {
  return segments.reduce((current, segment) => current?.[segment], value);
}

function canonicalJson(value) {
  return Buffer.from(JSON.stringify(value));
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function normalized(value) {
  return String(value || '').trim();
}

function resolveExpectedOwnership(env, options) {
  if (Number.isInteger(options.expectedUid)
    && options.expectedUid >= 0
    && Number.isInteger(options.expectedGid)
    && options.expectedGid >= 0) {
    return {
      expectedUid: options.expectedUid,
      expectedGid: options.expectedGid
    };
  }
  const expectedGid = Number(env.T77_SECRET_CONTAINER_GID);
  if (!Number.isInteger(expectedGid) || expectedGid < 2000 || expectedGid > 60000) {
    return null;
  }
  return {
    expectedUid: 0,
    expectedGid
  };
}

function isStrictTimestamp(value) {
  if (typeof value !== 'string') return false;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime()) || date.toISOString() !== value) return false;
  return date.getTime() <= Date.now() + 300_000;
}
