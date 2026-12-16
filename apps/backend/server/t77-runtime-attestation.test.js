import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { getExternalCapabilityStatuses } from './providers/external-capabilities.js';
import {
  hasCurrentT77RuntimeAttestation,
  isT77RuntimeAttestationRequired
} from './providers/t77-runtime-attestation.js';

const EVIDENCE_IDS = Object.freeze({
  objectStorage: 'cos-probe-550e8400-e29b-41d4-a716-446655440001',
  alerting: 'alert-receipt-550e8400-e29b-41d4-a716-446655440002',
  centralLogging: 'cls-query-550e8400-e29b-41d4-a716-446655440003'
});
const TEST_OWNERSHIP = Object.freeze({
  expectedUid: process.getuid(),
  expectedGid: process.getgid()
});

test('T77 runtime attestation is required for every production-readiness signal', () => {
  assert.equal(isT77RuntimeAttestationRequired({ NODE_ENV: 'production' }), true);
  assert.equal(isT77RuntimeAttestationRequired({ APP_ENV: 'production' }), true);
  assert.equal(isT77RuntimeAttestationRequired({ ZHANGLING_DEPLOYMENT_TARGET: 'hk-gray' }), true);
  assert.equal(isT77RuntimeAttestationRequired({ PRODUCTION_READINESS_REQUIRED: 'true' }), true);
  assert.equal(isT77RuntimeAttestationRequired({ NODE_ENV: 'test' }), false);
});

test('production status stays available only while current evidence, config and credentials match', async (t) => {
  const fixture = await createRuntimeFixture(t);

  assert.deepEqual(runtimeStates(fixture.env), {
    object_storage: ['degraded', 'PROVIDER_RUNTIME_ATTESTATION_UNAVAILABLE'],
    alerting: ['degraded', 'PROVIDER_RUNTIME_ATTESTATION_UNAVAILABLE'],
    central_logging: ['degraded', 'PROVIDER_RUNTIME_ATTESTATION_UNAVAILABLE']
  });
  for (const capability of ['object_storage', 'alerting', 'central_logging']) {
    assert.equal(
      hasCurrentT77RuntimeAttestation(fixture.env, capability, TEST_OWNERSHIP),
      true
    );
  }

  await fs.rm(fixture.objectCredentialPath);
  assert.equal(
    hasCurrentT77RuntimeAttestation(fixture.env, 'object_storage', TEST_OWNERSHIP),
    false
  );
  assert.equal(
    hasCurrentT77RuntimeAttestation(fixture.env, 'alerting', TEST_OWNERSHIP),
    true
  );
  assert.equal(
    hasCurrentT77RuntimeAttestation(fixture.env, 'central_logging', TEST_OWNERSHIP),
    true
  );

  await fs.writeFile(fixture.objectCredentialPath, fixture.objectCredentialBytes, { mode: 0o400 });
  await fs.chmod(fixture.objectCredentialPath, 0o400);
  assert.equal(
    hasCurrentT77RuntimeAttestation(fixture.env, 'object_storage', TEST_OWNERSHIP),
    true
  );

  assert.equal(hasCurrentT77RuntimeAttestation({
    ...fixture.env,
    OBJECT_STORAGE_ENDPOINT: 'https://other.cos.ap-hongkong.myqcloud.com'
  }, 'object_storage', TEST_OWNERSHIP), false);
  assert.equal(hasCurrentT77RuntimeAttestation({
    ...fixture.env,
    ALERT_PROVIDER_VALIDATION_EVIDENCE_ID:
      'alert-receipt-550e8400-e29b-41d4-a716-446655440099'
  }, 'alerting', TEST_OWNERSHIP), false);
  assert.equal(hasCurrentT77RuntimeAttestation({
    ...fixture.env,
    T77_COMMIT_SHA: 'b'.repeat(40)
  }, 'central_logging', TEST_OWNERSHIP), false);

  await fs.rm(fixture.summaryPath);
  for (const capability of ['object_storage', 'alerting', 'central_logging']) {
    assert.equal(
      hasCurrentT77RuntimeAttestation(fixture.env, capability, TEST_OWNERSHIP),
      false
    );
  }
});

test('runtime attestation rejects linked or mutable evidence files', async (t) => {
  const symlinkFixture = await createRuntimeFixture(t, 'symlink');
  const attestationBytes = await fs.readFile(symlinkFixture.attestationPath);
  await fs.rm(symlinkFixture.attestationPath);
  const realAttestationPath = path.join(symlinkFixture.secretRoot, 'real-attestation.json');
  await fs.writeFile(realAttestationPath, attestationBytes, { mode: 0o400 });
  await fs.symlink(realAttestationPath, symlinkFixture.attestationPath);
  assert.equal(
    hasCurrentT77RuntimeAttestation(
      symlinkFixture.env,
      'central_logging',
      TEST_OWNERSHIP
    ),
    false
  );

  const hardlinkFixture = await createRuntimeFixture(t, 'hardlink');
  await fs.link(
    hardlinkFixture.summaryPath,
    path.join(hardlinkFixture.secretRoot, 'summary-hardlink.json')
  );
  assert.equal(
    hasCurrentT77RuntimeAttestation(
      hardlinkFixture.env,
      'central_logging',
      TEST_OWNERSHIP
    ),
    false
  );

  const mutableFixture = await createRuntimeFixture(t, 'mutable');
  await fs.chmod(mutableFixture.attestationPath, 0o622);
  assert.equal(
    hasCurrentT77RuntimeAttestation(
      mutableFixture.env,
      'central_logging',
      TEST_OWNERSHIP
    ),
    false
  );
});

test('runtime attestation rejects wrong owner, wrong group and oversized credentials', async (t) => {
  const ownerFixture = await createRuntimeFixture(t, 'ownership');
  assert.equal(
    hasCurrentT77RuntimeAttestation(ownerFixture.env, 'object_storage', {
      expectedUid: TEST_OWNERSHIP.expectedUid + 1,
      expectedGid: TEST_OWNERSHIP.expectedGid
    }),
    false
  );
  assert.equal(
    hasCurrentT77RuntimeAttestation(ownerFixture.env, 'object_storage', {
      expectedUid: TEST_OWNERSHIP.expectedUid,
      expectedGid: TEST_OWNERSHIP.expectedGid + 1
    }),
    false
  );

  const oversizedFixture = await createRuntimeFixture(t, 'oversized', {
    secretId: 'a'.repeat(257),
    secretKey: 'synthetic-key'
  });
  assert.equal(
    hasCurrentT77RuntimeAttestation(
      oversizedFixture.env,
      'object_storage',
      TEST_OWNERSHIP
    ),
    false
  );

  const tooLargeFixture = await createRuntimeFixture(t, 'too-large', {
    secretId: 'synthetic-id',
    secretKey: 'b'.repeat(512),
    securityToken: 'c'.repeat(16 * 1024)
  });
  assert.equal(
    hasCurrentT77RuntimeAttestation(
      tooLargeFixture.env,
      'object_storage',
      TEST_OWNERSHIP
    ),
    false
  );
});

async function createRuntimeFixture(t, suffix = 'current', credential = {
  secretId: 'synthetic-id',
  secretKey: 'synthetic-key'
}) {
  const secretRoot = await fs.mkdtemp(
    path.join(os.tmpdir(), `zhangling-t77-runtime-${suffix}-`)
  );
  t.after(() => fs.rm(secretRoot, { recursive: true, force: true }));

  const objectCredentialBytes = Buffer.from(JSON.stringify(credential));
  const alertCredentialBytes = Buffer.from('https://monitor.example/hooks/synthetic');
  const objectCredentialPath = path.join(secretRoot, 'object-storage-credentials');
  const alertCredentialPath = path.join(secretRoot, 'alert-webhook-url');
  const summaryPath = path.join(secretRoot, 't77-deploy-input-validation.json');
  const attestationPath = path.join(secretRoot, 't77-runtime-attestation.json');

  await fs.writeFile(objectCredentialPath, objectCredentialBytes, { mode: 0o400 });
  await fs.writeFile(alertCredentialPath, alertCredentialBytes, { mode: 0o400 });

  const binding = {
    releaseNonce: 'release-probe-550e8400-e29b-41d4-a716-446655440000',
    commitSha: 'a'.repeat(40),
    workflowRunId: '123456789',
    workflowRunAttempt: 2,
    environment: 'production',
    targetHostSha256: 'c'.repeat(64)
  };
  const summary = {
    schemaVersion: 1,
    ...binding,
    phase: 'deploy-input',
    evidence: {
      objectStorage: {
        sha256: '1'.repeat(64),
        record: { probeId: EVIDENCE_IDS.objectStorage }
      },
      alerting: {
        sha256: '2'.repeat(64),
        record: { receiverReceiptId: EVIDENCE_IDS.alerting }
      },
      centralLogging: {
        sha256: '3'.repeat(64),
        record: { queryProbeId: EVIDENCE_IDS.centralLogging }
      }
    }
  };
  const summaryBytes = Buffer.from(`${JSON.stringify(summary, null, 2)}\n`);
  await fs.writeFile(summaryPath, summaryBytes, { mode: 0o400 });

  const env = {
    NODE_ENV: 'production',
    P3_SECRET_ROOT: secretRoot,
    T77_SECRET_CONTAINER_GID: '23456',
    T77_RUNTIME_ATTESTATION_REF: 'file:t77-runtime-attestation.json',
    T77_RELEASE_NONCE: binding.releaseNonce,
    T77_COMMIT_SHA: binding.commitSha,
    T77_WORKFLOW_RUN_ID: binding.workflowRunId,
    T77_WORKFLOW_RUN_ATTEMPT: String(binding.workflowRunAttempt),
    T77_RELEASE_ENVIRONMENT: binding.environment,
    T77_EXPECTED_TARGET_HOST_SHA256: binding.targetHostSha256,
    MODEL_PROVIDER: 'disabled',
    OCR_PROVIDER: 'disabled',
    ATTACHMENT_STORAGE_PROVIDER: 'tencent_cos',
    OBJECT_STORAGE_ENDPOINT: 'https://cos.ap-hongkong.myqcloud.com',
    OBJECT_STORAGE_BUCKET: 'zhangling-private-1234567890',
    OBJECT_STORAGE_REGION: 'ap-hongkong',
    OBJECT_STORAGE_CREDENTIAL_REF: 'file:object-storage-credentials',
    OBJECT_STORAGE_PROVIDER_PRODUCTION_VALIDATED: 'true',
    OBJECT_STORAGE_PROVIDER_VALIDATION_EVIDENCE_ID: EVIDENCE_IDS.objectStorage,
    ALERT_PROVIDER: 'https_webhook',
    ALERT_WEBHOOK_URL_REF: 'file:alert-webhook-url',
    ALERT_WEBHOOK_APPROVED_HOSTNAMES: 'monitor.example',
    ALERT_PROVIDER_PRODUCTION_VALIDATED: 'true',
    ALERT_PROVIDER_VALIDATION_EVIDENCE_ID: EVIDENCE_IDS.alerting,
    CENTRAL_LOGGING_PROVIDER: 'tencent_cls_loglistener',
    CENTRAL_LOGGING_PROVIDER_PRODUCTION_VALIDATED: 'true',
    CENTRAL_LOGGING_PROVIDER_VALIDATION_EVIDENCE_ID: EVIDENCE_IDS.centralLogging,
    DOCKER_LOGGING_DRIVER: 'json-file',
    CLS_REGION: 'ap-hongkong',
    CLS_LOGSET_ID: 'logset-12345678',
    CLS_TOPIC_ID: 'topic-12345678',
    CLS_MACHINE_GROUP_ID: 'machine-group-12345678',
    CLS_COLLECTION_CONFIG_ID: 'collection-config-12345678',
    LOG_RETENTION_DAYS: '90'
  };
  const attestation = {
    schemaVersion: 1,
    ...binding,
    evidencePhase: 'deploy-input',
    evidenceSummaryRef: 'file:t77-deploy-input-validation.json',
    evidenceSummarySha256: sha256(summaryBytes),
    issuedAt: new Date().toISOString(),
    capabilities: {
      objectStorage: {
        provider: 'tencent_cos',
        evidenceId: EVIDENCE_IDS.objectStorage,
        credentialRef: env.OBJECT_STORAGE_CREDENTIAL_REF,
        credentialSha256: sha256(objectCredentialBytes),
        configSha256: configSha256({
          provider: env.ATTACHMENT_STORAGE_PROVIDER,
          endpoint: env.OBJECT_STORAGE_ENDPOINT,
          bucket: env.OBJECT_STORAGE_BUCKET,
          region: env.OBJECT_STORAGE_REGION,
          credentialRef: env.OBJECT_STORAGE_CREDENTIAL_REF
        })
      },
      alerting: {
        provider: 'https_webhook',
        evidenceId: EVIDENCE_IDS.alerting,
        credentialRef: env.ALERT_WEBHOOK_URL_REF,
        credentialSha256: sha256(alertCredentialBytes),
        configSha256: configSha256({
          provider: env.ALERT_PROVIDER,
          credentialRef: env.ALERT_WEBHOOK_URL_REF,
          approvedHostnames: env.ALERT_WEBHOOK_APPROVED_HOSTNAMES
        })
      },
      centralLogging: {
        provider: 'tencent_cls_loglistener',
        evidenceId: EVIDENCE_IDS.centralLogging,
        configSha256: configSha256({
          provider: env.CENTRAL_LOGGING_PROVIDER,
          dockerLoggingDriver: env.DOCKER_LOGGING_DRIVER,
          region: env.CLS_REGION,
          logsetId: env.CLS_LOGSET_ID,
          topicId: env.CLS_TOPIC_ID,
          machineGroupId: env.CLS_MACHINE_GROUP_ID,
          collectionConfigId: env.CLS_COLLECTION_CONFIG_ID,
          retentionDays: env.LOG_RETENTION_DAYS
        })
      }
    }
  };
  await fs.writeFile(attestationPath, `${JSON.stringify(attestation, null, 2)}\n`, {
    mode: 0o400
  });
  for (const filePath of [
    objectCredentialPath,
    alertCredentialPath,
    summaryPath,
    attestationPath
  ]) {
    await fs.chmod(filePath, 0o400);
  }

  return {
    secretRoot,
    env,
    objectCredentialBytes,
    objectCredentialPath,
    summaryPath,
    attestationPath
  };
}

function runtimeStates(env) {
  return Object.fromEntries(
    getExternalCapabilityStatuses(env)
      .filter((status) => ['object_storage', 'alerting', 'central_logging'].includes(status.capability))
      .map((status) => [status.capability, [status.state, status.reason]])
  );
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function configSha256(value) {
  return sha256(Buffer.from(JSON.stringify(value)));
}
