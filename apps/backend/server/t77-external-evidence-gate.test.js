import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {
  createHash,
  generateKeyPairSync,
  sign
} from 'node:crypto';
import {
  alertReceiptSigningPayload,
  validateAlertDeliveryEvidence,
  validateCosValidationEvidence
} from '../scripts/validate-t77-external-evidence.mjs';

const repositoryRoot = new URL('../../../../', import.meta.url);
const NOW = new Date('2026-07-29T10:05:00.000Z');
const BUCKET = 'zhangling-private-1234567890';
const REGION = 'ap-hongkong';
const CHANNEL_BINDING_SHA256 = 'b'.repeat(64);
const CAM_PRINCIPAL_SHA256 = 'f'.repeat(64);
const RELEASE_NONCE = 'release-probe-550e8400-e29b-41d4-a716-446655440000';
const COMMIT_SHA = 'a'.repeat(40);
const WORKFLOW_RUN_ID = '123456789';
const WORKFLOW_RUN_ATTEMPT = 2;
const ENVIRONMENT = 'production';
const PHASE = 'candidate';
const TARGET_HOST_SHA256 = '9'.repeat(64);
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const RECEIPT_PUBLIC_KEY_PEM = publicKey.export({ type: 'spki', format: 'pem' });
const RECEIPT_KEY_ID = `ed25519-sha256:${
  createHash('sha256')
    .update(publicKey.export({ type: 'spki', format: 'der' }))
    .digest('hex')
}`;

function releaseBinding() {
  return {
    releaseNonce: RELEASE_NONCE,
    commitSha: COMMIT_SHA,
    workflowRunId: WORKFLOW_RUN_ID,
    workflowRunAttempt: WORKFLOW_RUN_ATTEMPT,
    environment: ENVIRONMENT,
    phase: PHASE,
    targetHostSha256: TARGET_HOST_SHA256
  };
}

function operation(requestId, statusCode, completedAt) {
  return { requestId, statusCode, completedAt };
}

function validCosEvidence() {
  return {
    schemaVersion: 1,
    provider: 'tencent_cos',
    ...releaseBinding(),
    region: REGION,
    bucket: BUCKET,
    probeId: 'cos-probe-4d7d47c2-eacb-4c8c-b5e2-ff717fd7297f',
    objectKeySha256: 'a'.repeat(64),
    payloadSha256: 'c'.repeat(64),
    put: operation('cos-request-put-0123456789', 200, '2026-07-29T10:00:00.000Z'),
    head: operation('cos-request-head-0123456789', 200, '2026-07-29T10:00:01.000Z'),
    read: {
      ...operation('cos-request-read-0123456789', 200, '2026-07-29T10:00:02.000Z'),
      payloadSha256: 'c'.repeat(64)
    },
    versioning: {
      ...operation('cos-request-versioning-0123456789', 200, '2026-07-29T10:00:03.000Z'),
      status: 'Enabled'
    },
    lifecyclePolicy: {
      ...operation('cos-request-lifecycle-0123456789', 200, '2026-07-29T10:00:04.000Z'),
      policyId: 'lifecycle-policy-0123456789',
      policySha256: 'd'.repeat(64),
      enabled: true,
      temporaryObjectExpirationDays: 7,
      orphanObjectExpirationDays: 7
    },
    retentionPolicy: {
      policyId: 'retention-policy-0123456789',
      policySha256: 'e'.repeat(64),
      minimumRetentionDays: 2555,
      deletionMode: 'approved_tombstone_only',
      approvedAt: '2026-07-28T08:00:00.000Z'
    },
    camPolicy: {
      ...operation('cam-request-policy-0123456789', 200, '2026-07-29T10:00:05.000Z'),
      principalSha256: 'f'.repeat(64),
      policySha256: '1'.repeat(64),
      allowedScopeSha256: '2'.repeat(64),
      policyVersionId: 'cam-policy-version-0123456789'
    },
    anonymousRead: operation(
      'cos-request-anonymous-0123456789',
      403,
      '2026-07-29T10:00:06.000Z'
    ),
    crossPrefixRead: operation(
      'cos-request-cross-prefix-0123456789',
      403,
      '2026-07-29T10:00:07.000Z'
    ),
    listBucket: operation(
      'cos-request-list-bucket-0123456789',
      403,
      '2026-07-29T10:00:08.000Z'
    ),
    changeBucketPolicy: operation(
      'cos-request-change-policy-0123456789',
      403,
      '2026-07-29T10:00:09.000Z'
    ),
    delete: operation('cos-request-delete-0123456789', 204, '2026-07-29T10:00:10.000Z'),
    versionCleanup: {
      ...operation(
        'cos-request-version-cleanup-0123456789',
        200,
        '2026-07-29T10:00:10.500Z'
      ),
      deletedVersionCount: 1,
      remainingVersionCount: 0,
      deleteMarkerRemoved: true
    },
    deletionHead: operation(
      'cos-request-deletion-head-0123456789',
      404,
      '2026-07-29T10:00:11.000Z'
    ),
    validatedAt: '2026-07-29T10:00:12.000Z'
  };
}

function validAlertEvidence() {
  const evidence = {
    schemaVersion: 1,
    provider: 'https_webhook',
    ...releaseBinding(),
    channelType: 'wecom',
    channelBindingSha256: CHANNEL_BINDING_SHA256,
    probeId: 'alert-probe-19c26fcf-92fe-43fa-a50e-b004beac52e2',
    dispatchRequestId: 'alert-dispatch-request-0123456789',
    receiverReceiptId: 'alert-receipt-482142ed-1dce-441b-a13e-913fb17ca00a',
    dispatchStatusCode: 200,
    receiverMatchedCount: 1,
    receiptQueryRequestId: 'alert-receipt-query-0123456789',
    receiverKeyId: RECEIPT_KEY_ID,
    receiverSignature: '',
    sentAt: '2026-07-29T10:01:00.000Z',
    receivedAt: '2026-07-29T10:01:02.000Z',
    validatedAt: '2026-07-29T10:01:03.000Z'
  };
  evidence.receiverSignature = sign(
    null,
    Buffer.from(alertReceiptSigningPayload(evidence)),
    privateKey
  ).toString('base64');
  return evidence;
}

function cosOptions(overrides = {}) {
  return {
    now: NOW,
    maxAgeSeconds: 3600,
    expectedBucket: BUCKET,
    expectedRegion: REGION,
    expectedCamPrincipalSha256: CAM_PRINCIPAL_SHA256,
    expectedReleaseNonce: RELEASE_NONCE,
    expectedCommitSha: COMMIT_SHA,
    expectedWorkflowRunId: WORKFLOW_RUN_ID,
    expectedWorkflowRunAttempt: WORKFLOW_RUN_ATTEMPT,
    expectedEnvironment: ENVIRONMENT,
    expectedPhase: PHASE,
    expectedTargetHostSha256: TARGET_HOST_SHA256,
    ...overrides
  };
}

function alertOptions(overrides = {}) {
  return {
    now: NOW,
    maxAgeSeconds: 3600,
    expectedChannelBindingSha256: CHANNEL_BINDING_SHA256,
    expectedReleaseNonce: RELEASE_NONCE,
    expectedCommitSha: COMMIT_SHA,
    expectedWorkflowRunId: WORKFLOW_RUN_ID,
    expectedWorkflowRunAttempt: WORKFLOW_RUN_ATTEMPT,
    expectedEnvironment: ENVIRONMENT,
    expectedPhase: PHASE,
    expectedTargetHostSha256: TARGET_HOST_SHA256,
    receiptPublicKeyPem: RECEIPT_PUBLIC_KEY_PEM,
    ...overrides
  };
}

test('COS evidence proves fresh write, HEAD, read, private denial, delete, and deletion', () => {
  const result = validateCosValidationEvidence(validCosEvidence(), cosOptions());

  assert.deepEqual(result, {
    evidenceId: 'cos-probe-4d7d47c2-eacb-4c8c-b5e2-ff717fd7297f',
    provider: 'tencent_cos',
    ...releaseBinding(),
    region: REGION,
    bucket: BUCKET,
    validatedAt: '2026-07-29T10:00:12.000Z'
  });

  const wrongRead = validCosEvidence();
  wrongRead.read.payloadSha256 = 'd'.repeat(64);
  assert.throws(() => validateCosValidationEvidence(
    wrongRead,
    cosOptions()
  ), /COS_EVIDENCE_PAYLOAD_MISMATCH/);

  const publicBucket = validCosEvidence();
  publicBucket.anonymousRead.statusCode = 200;
  assert.throws(() => validateCosValidationEvidence(
    publicBucket,
    cosOptions()
  ), /COS_EVIDENCE_PRIVATE_ACCESS_NOT_DENIED/);

  const undeleted = validCosEvidence();
  undeleted.deletionHead.statusCode = 200;
  assert.throws(() => validateCosValidationEvidence(
    undeleted,
    cosOptions()
  ), /COS_EVIDENCE_DELETE_NOT_CONFIRMED/);

  const versionResidue = validCosEvidence();
  versionResidue.versionCleanup.remainingVersionCount = 1;
  assert.throws(() => validateCosValidationEvidence(
    versionResidue,
    cosOptions()
  ), /COS_EVIDENCE_VERSION_CLEANUP_INVALID/);
});

test('COS evidence fails closed for wrong resource, stale record, duplicate receipts, or secrets', () => {
  const wrongBucket = validCosEvidence();
  assert.throws(() => validateCosValidationEvidence(wrongBucket, cosOptions({
    expectedBucket: 'another-private-1234567890'
  })), /COS_EVIDENCE_BUCKET_MISMATCH/);

  const stale = validCosEvidence();
  stale.validatedAt = '2026-07-28T10:00:06.000Z';
  assert.throws(() => validateCosValidationEvidence(stale, cosOptions()), /COS_EVIDENCE_STALE/);

  const duplicateReceipt = validCosEvidence();
  duplicateReceipt.head.requestId = duplicateReceipt.put.requestId;
  assert.throws(() => validateCosValidationEvidence(
    duplicateReceipt,
    cosOptions()
  ), /COS_EVIDENCE_REQUEST_IDS_NOT_UNIQUE/);

  const secretBearing = validCosEvidence();
  secretBearing.secretKey = 'AKIDTHISMUSTNEVERAPPEAR';
  assert.throws(() => validateCosValidationEvidence(
    secretBearing,
    cosOptions()
  ), /COS_EVIDENCE_SCHEMA_INVALID/);
});

test('COS evidence requires versioning, lifecycle, retention, least-privilege CAM, and denied scope probes', () => {
  const versioningDisabled = validCosEvidence();
  versioningDisabled.versioning.status = 'Suspended';
  assert.throws(() => validateCosValidationEvidence(
    versioningDisabled,
    cosOptions()
  ), /COS_EVIDENCE_VERSIONING_NOT_ENABLED/);

  const lifecycleDisabled = validCosEvidence();
  lifecycleDisabled.lifecyclePolicy.enabled = false;
  assert.throws(() => validateCosValidationEvidence(
    lifecycleDisabled,
    cosOptions()
  ), /COS_EVIDENCE_LIFECYCLE_POLICY_INVALID/);

  const insufficientRetention = validCosEvidence();
  insufficientRetention.retentionPolicy.minimumRetentionDays = 30;
  assert.throws(() => validateCosValidationEvidence(
    insufficientRetention,
    cosOptions()
  ), /COS_EVIDENCE_RETENTION_POLICY_INVALID/);

  const overPrivileged = validCosEvidence();
  overPrivileged.listBucket.statusCode = 200;
  assert.throws(() => validateCosValidationEvidence(
    overPrivileged,
    cosOptions()
  ), /COS_EVIDENCE_CAM_SCOPE_NOT_DENIED/);

  const missingCamFingerprint = validCosEvidence();
  missingCamFingerprint.camPolicy.policySha256 = '';
  assert.throws(() => validateCosValidationEvidence(
    missingCamFingerprint,
    cosOptions()
  ), /COS_EVIDENCE_CAM_POLICY_INVALID/);

  assert.throws(() => validateCosValidationEvidence(validCosEvidence(), cosOptions({
    expectedCamPrincipalSha256: '9'.repeat(64)
  })), /COS_EVIDENCE_CAM_PRINCIPAL_MISMATCH/);
});

test('alert evidence requires one fresh externally received unique probe bound to the webhook', () => {
  const result = validateAlertDeliveryEvidence(validAlertEvidence(), alertOptions());

  assert.deepEqual(result, {
    evidenceId: 'alert-receipt-482142ed-1dce-441b-a13e-913fb17ca00a',
    provider: 'https_webhook',
    ...releaseBinding(),
    channelType: 'wecom',
    probeId: 'alert-probe-19c26fcf-92fe-43fa-a50e-b004beac52e2',
    validatedAt: '2026-07-29T10:01:03.000Z'
  });

  const notReceived = validAlertEvidence();
  notReceived.receiverMatchedCount = 0;
  assert.throws(
    () => validateAlertDeliveryEvidence(notReceived, alertOptions()),
    /ALERT_EVIDENCE_RECEIPT_NOT_UNIQUE/
  );

  const wrongChannel = validAlertEvidence();
  assert.throws(() => validateAlertDeliveryEvidence(wrongChannel, alertOptions({
    expectedChannelBindingSha256: 'e'.repeat(64)
  })), /ALERT_EVIDENCE_CHANNEL_MISMATCH/);

  const reversedDelivery = validAlertEvidence();
  reversedDelivery.receivedAt = '2026-07-29T10:00:59.000Z';
  assert.throws(
    () => validateAlertDeliveryEvidence(reversedDelivery, alertOptions()),
    /ALERT_EVIDENCE_TIME_ORDER_INVALID/
  );

  const tamperedReceipt = validAlertEvidence();
  tamperedReceipt.receivedAt = '2026-07-29T10:01:01.000Z';
  assert.throws(
    () => validateAlertDeliveryEvidence(tamperedReceipt, alertOptions()),
    /ALERT_EVIDENCE_RECEIPT_SIGNATURE_INVALID/
  );
});

test('release workflow derives COS and alert validation only from trusted host evidence', async () => {
  const [workflow, hostValidator, liveValidator, update] = await Promise.all([
    fs.readFile(new URL('.github/workflows/production-release.yml', repositoryRoot), 'utf8'),
    fs.readFile(
      new URL('../scripts/validate-t77-external-evidence-host.sh', import.meta.url),
      'utf8'
    ),
    fs.readFile(new URL('../scripts/run-t77-live-validation.sh', import.meta.url), 'utf8'),
    fs.readFile(new URL('../deployment/server/update.sh', import.meta.url), 'utf8')
  ]);

  assert.doesNotMatch(
    workflow,
    /OBJECT_STORAGE_PROVIDER_PRODUCTION_VALIDATED:\s*['"]?true/
  );
  assert.doesNotMatch(
    workflow,
    /ALERT_PROVIDER_PRODUCTION_VALIDATED:\s*['"]?true/
  );
  assert.doesNotMatch(
    workflow,
    /vars\.(?:OBJECT_STORAGE|ALERT_PROVIDER)_VALIDATION_EVIDENCE_ID/
  );
  assert.doesNotMatch(workflow, /VALIDATION_EVIDENCE_PATH/);
  assert.ok((workflow.match(/run-t77-live-validation\.sh/g) || []).length >= 2);
  assert.match(update, /run_t77_live_validation candidate/);
  assert.match(update, /run_t77_live_validation post-switch/);
  assert.ok((workflow.match(/elif \[ "\$REAL_ATTACHMENT_UPLOAD_ENABLED" = true \]; then/g) || []).length >= 2);
  assert.ok((workflow.match(/export OBJECT_STORAGE_PROVIDER_PRODUCTION_VALIDATED=true/g) || []).length >= 4);
  assert.ok((workflow.match(/export OBJECT_STORAGE_PROVIDER_VALIDATION_EVIDENCE_ID="postgres-object-store-v1"/g) || []).length >= 2);
  assert.ok(
    (workflow.match(
      /export ALERT_PROVIDER_PRODUCTION_VALIDATED="\$T77_ENHANCED_MODE"/g
    ) || []).length >= 2
  );
  assert.ok(
    (workflow.match(/if \[ "\$T77_ENHANCED_MODE" = true \]; then/g) || []).length >= 6
  );
  assert.ok((workflow.match(/mode: realAttachmentUploadEnabled \? 'zero_cost_postgres_object_store' : 'zero_cost_deferred'/g) || []).length >= 2);
  assert.ok((workflow.match(/objectStorage: realAttachmentUploadEnabled \? 'available' : 'disabled'/g) || []).length >= 2);
  assert.match(workflow, /alerting: 'disabled'/);
  assert.match(workflow, /centralLogging: 'disabled'/);
  assert.match(workflow, /T77_RELEASE_NONCE=/);
  assert.match(workflow, /T77_TARGET_HOST_SHA256=/);
  assert.match(workflow, /T77_PREFLIGHT_EVIDENCE_SHA256=/);
  assert.doesNotMatch(workflow, /echo ["']?\$ALERT_WEBHOOK_URL|set -x/);

  assert.match(hostValidator, /\[ "\$\(id -u\)" -eq 0 \]/);
  assert.match(hostValidator, /zhangling-t77-cos-live-probe/);
  assert.match(hostValidator, /zhangling-t77-alert-live-dispatch/);
  assert.match(hostValidator, /zhangling-t77-alert-receipt-verify/);
  assert.match(hostValidator, /HARDLINK_FORBIDDEN/);
  assert.match(hostValidator, /O_NOFOLLOW/);
  assert.match(hostValidator, /validate-t77-external-evidence\.mjs/);
  assert.doesNotMatch(hostValidator, /VALIDATION_EVIDENCE_PATH/);
  assert.match(liveValidator, /object-storage --phase "\$PHASE"/);
  assert.match(liveValidator, /alert --phase "\$PHASE"/);
  assert.match(liveValidator, /T77_EXPECTED_TARGET_HOST_SHA256/);
});
