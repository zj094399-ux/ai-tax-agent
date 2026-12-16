const COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const RUN_ID_PATTERN = /^[1-9][0-9]{0,19}$/;
const VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.+-]{2,79}$/;
const CLEAN_PROBE = Object.freeze({
  scannedBytes: 36,
  contentSha256: '4a15f049fc3c22d5260e1136108881a3340566d46f1bce10f6777fa99a9676e5'
});
const EICAR_PROBE = Object.freeze({
  scannedBytes: 68,
  contentSha256: '275a021bbfb6489e54d471899f7db9d1663fc695ec2fe2a2c4538aabf651fd0f'
});
const EVIDENCE_ID_PATTERN =
  /^clamav-probe-[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ALLOWED_ENVIRONMENTS = new Set(['production', 'hongkong-gray', 'hk-gray']);
const SECRET_PATTERN =
  /(?:password|secret|authorization|bearer|token|api[_-]?key|https?:\/\/|AKID)[\s:=/]/i;
const ROOT_FIELDS = new Set([
  'schemaVersion',
  'provider',
  'evidenceId',
  'releaseSha',
  'workflowRunId',
  'workflowRunAttempt',
  'environment',
  'targetHostSha256',
  'clamdHostSha256',
  'engineVersion',
  'signatureVersion',
  'signatureUpdatedAt',
  'startedAt',
  'completedAt',
  'probeTransport',
  'applicationStorageWrites',
  'businessStorageWrites',
  'clean',
  'eicar',
  'timeout',
  'unavailable'
]);
const SCAN_FIELDS = new Set([
  'verdict',
  'contentSha256',
  'scannedBytes',
  'completedAt'
]);
const EICAR_FIELDS = new Set([...SCAN_FIELDS, 'signature']);
const FAILURE_FIELDS = new Set(['errorCode', 'completedAt']);

export function validateClamAvScanEvidence(evidence, options = {}) {
  assertExactObject(evidence, ROOT_FIELDS, 'CLAMAV_EVIDENCE_SCHEMA_INVALID');
  if (SECRET_PATTERN.test(JSON.stringify(evidence))) {
    fail('CLAMAV_EVIDENCE_SECRET_FORBIDDEN');
  }
  if (evidence.schemaVersion !== 1
    || evidence.provider !== 'clamav'
    || !EVIDENCE_ID_PATTERN.test(String(evidence.evidenceId || ''))
    || !COMMIT_SHA_PATTERN.test(String(evidence.releaseSha || ''))
    || !RUN_ID_PATTERN.test(String(evidence.workflowRunId || ''))
    || !Number.isSafeInteger(evidence.workflowRunAttempt)
    || evidence.workflowRunAttempt < 1
    || evidence.workflowRunAttempt > 999
    || !ALLOWED_ENVIRONMENTS.has(evidence.environment)
    || !SHA256_PATTERN.test(String(evidence.targetHostSha256 || ''))
    || !SHA256_PATTERN.test(String(evidence.clamdHostSha256 || ''))
    || !VERSION_PATTERN.test(String(evidence.engineVersion || ''))
    || !VERSION_PATTERN.test(String(evidence.signatureVersion || ''))
    || evidence.probeTransport !== 'clamav_instream'
    || evidence.applicationStorageWrites !== 0
    || evidence.businessStorageWrites !== 0) {
    fail('CLAMAV_EVIDENCE_SCHEMA_INVALID');
  }
  requireMatch(evidence.releaseSha, options.expectedReleaseSha, 'CLAMAV_EVIDENCE_RELEASE_MISMATCH');
  requireMatch(evidence.workflowRunId, options.expectedWorkflowRunId, 'CLAMAV_EVIDENCE_RUN_MISMATCH');
  requireMatch(
    evidence.workflowRunAttempt,
    normalizedPositiveInteger(options.expectedWorkflowRunAttempt),
    'CLAMAV_EVIDENCE_RUN_ATTEMPT_MISMATCH'
  );
  requireMatch(
    evidence.environment,
    options.expectedEnvironment,
    'CLAMAV_EVIDENCE_ENVIRONMENT_MISMATCH'
  );
  requireMatch(
    evidence.targetHostSha256,
    options.expectedTargetHostSha256,
    'CLAMAV_EVIDENCE_HOST_MISMATCH'
  );
  if (options.expectedClamdHostSha256) {
    requireMatch(
      evidence.clamdHostSha256,
      options.expectedClamdHostSha256,
      'CLAMAV_EVIDENCE_CLAMD_HOST_MISMATCH'
    );
  }

  const now = options.now instanceof Date ? options.now : new Date(options.now || Date.now());
  if (!Number.isFinite(now.getTime())) fail('CLAMAV_EVIDENCE_CLOCK_INVALID');
  const maxAgeSeconds = normalizedBoundedInteger(options.maxAgeSeconds, 60, 3600, 900);
  const startedAt = strictDate(evidence.startedAt, 'CLAMAV_EVIDENCE_TIME_INVALID');
  const completedAt = strictDate(evidence.completedAt, 'CLAMAV_EVIDENCE_TIME_INVALID');
  const signatureUpdatedAt = strictDate(
    evidence.signatureUpdatedAt,
    'CLAMAV_EVIDENCE_SIGNATURE_TIMESTAMP_INVALID'
  );
  if (completedAt < startedAt
    || completedAt.getTime() - startedAt.getTime() > 2 * 60 * 1000
    || completedAt.getTime() > now.getTime() + 30 * 1000) {
    fail('CLAMAV_EVIDENCE_TIME_INVALID');
  }
  if (options.allowHistoricalReleaseEvidence !== true
    && now.getTime() - completedAt.getTime() > maxAgeSeconds * 1000) {
    fail('CLAMAV_EVIDENCE_STALE');
  }
  const maxSignatureAgeSeconds = normalizedBoundedInteger(
    options.maxSignatureAgeSeconds,
    3600,
    7 * 24 * 3600,
    72 * 3600
  );
  if (signatureUpdatedAt > completedAt
    || completedAt.getTime() - signatureUpdatedAt.getTime() > maxSignatureAgeSeconds * 1000) {
    fail('CLAMAV_EVIDENCE_SIGNATURE_DATABASE_STALE');
  }

  validateScan(
    evidence.clean,
    'clean',
    SCAN_FIELDS,
    startedAt,
    completedAt,
    CLEAN_PROBE
  );
  validateScan(
    evidence.eicar,
    'malicious',
    EICAR_FIELDS,
    startedAt,
    completedAt,
    EICAR_PROBE
  );
  if (!VERSION_PATTERN.test(String(evidence.eicar.signature || ''))
    || !/EICAR/i.test(evidence.eicar.signature)) {
    fail('CLAMAV_EVIDENCE_EICAR_SIGNATURE_INVALID');
  }
  validateFailure(
    evidence.timeout,
    'CLAMAV_TIMEOUT',
    startedAt,
    completedAt,
    'CLAMAV_EVIDENCE_TIMEOUT_INVALID'
  );
  validateFailure(
    evidence.unavailable,
    'CLAMAV_UNAVAILABLE',
    startedAt,
    completedAt,
    'CLAMAV_EVIDENCE_UNAVAILABLE_INVALID'
  );
  if (evidence.clean.contentSha256 === evidence.eicar.contentSha256) {
    fail('CLAMAV_EVIDENCE_PROBE_COLLISION');
  }

  return Object.freeze({
    evidenceId: evidence.evidenceId,
    engineVersion: evidence.engineVersion,
    signatureVersion: evidence.signatureVersion,
    validatedAt: completedAt.toISOString()
  });
}

function validateScan(value, expectedVerdict, fields, startedAt, completedAt, expectedProbe) {
  assertExactObject(value, fields, 'CLAMAV_EVIDENCE_SCAN_INVALID');
  if (value.verdict !== expectedVerdict
    || !SHA256_PATTERN.test(String(value.contentSha256 || ''))
    || !Number.isSafeInteger(value.scannedBytes)
    || value.scannedBytes < 1
    || value.scannedBytes > 1024 * 1024
    || value.scannedBytes !== expectedProbe.scannedBytes
    || value.contentSha256 !== expectedProbe.contentSha256) {
    fail('CLAMAV_EVIDENCE_SCAN_INVALID');
  }
  assertWithinWindow(value.completedAt, startedAt, completedAt, 'CLAMAV_EVIDENCE_SCAN_INVALID');
}

function validateFailure(value, expectedCode, startedAt, completedAt, errorCode) {
  assertExactObject(value, FAILURE_FIELDS, errorCode);
  if (value.errorCode !== expectedCode) fail(errorCode);
  assertWithinWindow(value.completedAt, startedAt, completedAt, errorCode);
}

function assertWithinWindow(value, startedAt, completedAt, errorCode) {
  const timestamp = strictDate(value, errorCode);
  if (timestamp < startedAt || timestamp > completedAt) fail(errorCode);
}

function requireMatch(actual, expected, errorCode) {
  if (expected === undefined || expected === null || expected === '') fail(`${errorCode}_EXPECTED_REQUIRED`);
  if (actual !== expected) fail(errorCode);
}

function assertExactObject(value, fields, errorCode) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(errorCode);
  const keys = Object.keys(value);
  if (keys.length !== fields.size || keys.some((key) => !fields.has(key))) fail(errorCode);
}

function strictDate(value, errorCode) {
  if (typeof value !== 'string'
    || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)) {
    fail(errorCode);
  }
  const date = new Date(value);
  if (!Number.isFinite(date.getTime()) || date.toISOString() !== value) fail(errorCode);
  return date;
}

function normalizedPositiveInteger(value) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

function normalizedBoundedInteger(value, minimum, maximum, fallback) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= minimum && number <= maximum
    ? number
    : fallback;
}

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}
