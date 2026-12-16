import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const backendRoot = new URL('../', import.meta.url);
const repositoryRoot = new URL('../../../../', import.meta.url);

test('T77 production config mounts only application credentials and keeps CLS on the host', async () => {
  const [compose, envTemplate] = await Promise.all([
    fs.readFile(new URL('docker-compose.yml', backendRoot), 'utf8'),
    fs.readFile(new URL('.env.example', backendRoot), 'utf8')
  ]);

  assert.match(compose, /P3_SECRET_ROOT: \/run\/secrets/);
  assert.match(
    compose,
    /OBJECT_STORAGE_CREDENTIAL_REF: \$\{OBJECT_STORAGE_CREDENTIAL_REF:-file:object-storage-credentials\}/
  );
  assert.match(
    compose,
    /ALERT_WEBHOOK_URL_REF: \$\{ALERT_WEBHOOK_URL_REF:-file:alert-webhook-url\}/
  );
  assert.match(
    compose,
    /ALERT_WEBHOOK_APPROVED_HOSTNAMES: \$\{ALERT_WEBHOOK_APPROVED_HOSTNAMES:-\}/
  );
  assert.match(
    compose,
    /ATTACHMENT_DOWNLOAD_SIGNING_KEY_REF: \$\{ATTACHMENT_DOWNLOAD_SIGNING_KEY_REF:-file:attachment-download-signing-key\}/
  );
  assert.match(compose, /source: \$\{T77_SECRET_HOST_PATH:-\/tmp\/zhangling-disabled-secrets\}/);
  assert.match(compose, /target: \/run\/secrets/);
  assert.match(
    compose,
    /group_add:\s*\n\s+- "\$\{T77_SECRET_CONTAINER_GID:\?T77_SECRET_CONTAINER_GID is required\}"/
  );
  assert.match(
    compose,
    /T77_SECRET_CONTAINER_GID: \$\{T77_SECRET_CONTAINER_GID:\?T77_SECRET_CONTAINER_GID is required\}/
  );
  assert.match(
    compose,
    /T77_RUNTIME_ATTESTATION_REF: \$\{T77_RUNTIME_ATTESTATION_REF:-file:t77-runtime-attestation\.json\}/
  );
  assert.match(compose, /read_only: true/);
  assert.doesNotMatch(compose, /^\s+ALERT_WEBHOOK_URL:/m);
  assert.doesNotMatch(compose, /^\s+OBJECT_STORAGE_CREDENTIALS:/m);
  assert.doesNotMatch(compose, /^\s+CENTRAL_LOGGING_CREDENTIALS:/m);
  assert.doesNotMatch(compose, /CENTRAL_LOGGING_CREDENTIAL_REF|CENTRAL_LOGGING_ENDPOINT/);
  assert.doesNotMatch(compose, /^\s+ATTACHMENT_DOWNLOAD_SIGNING_KEY:/m);

  assert.match(envTemplate, /^T77_SECRET_HOST_PATH=$/m);
  assert.match(envTemplate, /^ATTACHMENT_STORAGE_PROVIDER=tencent_cos$/m);
  assert.match(envTemplate, /^OBJECT_STORAGE_CREDENTIAL_REF=file:object-storage-credentials$/m);
  assert.match(envTemplate, /^ALERT_PROVIDER=https_webhook$/m);
  assert.match(envTemplate, /^ALERT_WEBHOOK_URL_REF=file:alert-webhook-url$/m);
  assert.match(envTemplate, /^ALERT_WEBHOOK_APPROVED_HOSTNAMES=$/m);
  assert.match(envTemplate, /^CENTRAL_LOGGING_PROVIDER=tencent_cls_loglistener$/m);
  assert.match(
    envTemplate,
    /^ATTACHMENT_DOWNLOAD_SIGNING_KEY_REF=file:attachment-download-signing-key$/m
  );
  assert.doesNotMatch(envTemplate, /^ATTACHMENT_DOWNLOAD_SIGNING_KEY=/m);
  assert.match(envTemplate, /^DOCKER_LOGGING_DRIVER=json-file$/m);
  assert.doesNotMatch(envTemplate, /^CENTRAL_LOGGING_(?:CREDENTIAL|ENDPOINT)/m);
  assert.doesNotMatch(envTemplate, /^ALERT_WEBHOOK_URL=/m);
});

test('production release separates zero-cost T77 deferral from enhanced T77 evidence', async () => {
  const workflow = await fs.readFile(
    new URL('.github/workflows/production-release.yml', repositoryRoot),
    'utf8'
  );

  for (const secretName of [
    'OBJECT_STORAGE_CREDENTIALS',
    'ALERT_WEBHOOK_URL',
    'ATTACHMENT_DOWNLOAD_SIGNING_KEY'
  ]) {
    assert.match(workflow, new RegExp(`secrets\\.${secretName}`));
  }
  for (const variableName of [
    'OBJECT_STORAGE_ENDPOINT',
    'OBJECT_STORAGE_BUCKET',
    'OBJECT_STORAGE_REGION',
    'ALERT_WEBHOOK_APPROVED_HOSTNAMES'
  ]) {
    assert.match(workflow, new RegExp(`vars\\.${variableName}`));
  }
  assert.doesNotMatch(
    workflow,
    /vars\.(?:OBJECT_STORAGE_PROVIDER|ALERT_PROVIDER)_VALIDATION_EVIDENCE_ID/
  );
  assert.doesNotMatch(
    workflow,
    /(?:OBJECT_STORAGE_PROVIDER|ALERT_PROVIDER)_PRODUCTION_VALIDATED:\s*['"]?true/
  );
  assert.ok((workflow.match(/run-t77-live-validation\.sh/g) || []).length >= 2);
  assert.doesNotMatch(workflow, /VALIDATION_EVIDENCE_PATH/);

  assert.ok(
    (workflow.match(/validate-t77-production-config\.sh/g) || []).length >= 2,
    'preflight and deployment must both validate T77 inputs'
  );
  assert.match(workflow, /T77_ENHANCED_MODE: \$\{\{ vars\.T77_ENHANCED_MODE \|\| 'false' \}\}/);
  assert.match(
    workflow,
    /T77_SECRET_CONTAINER_GID: \$\{\{ vars\.T77_SECRET_CONTAINER_GID \|\| '30000' \}\}/
  );
  assert.match(workflow, /mode: realAttachmentUploadEnabled \? 'zero_cost_postgres_object_store' : 'zero_cost_deferred'/);
  assert.match(workflow, /objectStorage: realAttachmentUploadEnabled \? 'available' : 'disabled'/);
  assert.match(workflow, /alerting: 'disabled'/);
  assert.match(workflow, /centralLogging: 'disabled'/);
  assert.match(workflow, /getent group zhangling-app-secrets/);
  assert.match(workflow, /groupadd --gid "\$T77_SECRET_CONTAINER_GID" zhangling-app-secrets/);
  assert.match(workflow, /install -d -m 0750 -o root -g "\$T77_SECRET_CONTAINER_GID"/);
  assert.match(workflow, /install -m 0440 -o root -g "\$T77_SECRET_CONTAINER_GID"/);
  assert.match(
    workflow,
    /secret_version_dir="\/srv\/tax-app\/secrets\/\$\{\{ needs\.approve-and-validate\.outputs\.commit_sha \}\}-\$\{\{ github\.run_id \}\}-\$\{\{ github\.run_attempt \}\}"/
  );
  assert.match(workflow, /printf 'T77_SECRET_HOST_PATH=%s\\n' "\$secret_version_dir"/);
  assert.match(
    workflow,
    /install -m 0440 -o root -g "\$T77_SECRET_CONTAINER_GID" \\\s*"\$runtime_attestation"/
  );
  assert.match(workflow, /t77-deploy-input-validation\.json/);
  assert.match(workflow, /t77-runtime-attestation\.json/);
  assert.match(workflow, /scripts\/create-t77-runtime-attestation\.mjs/);
  assert.match(
    workflow,
    /T77_RUNTIME_ATTESTATION_REF: \$\{\{ vars\.T77_ENHANCED_MODE == 'true'/
  );
  assert.ok((workflow.match(/runtime_attestation_ref=disabled/g) || []).length >= 2);
  assert.doesNotMatch(workflow, /-g 1000 \/srv\/tax-app\/secrets/);
  assert.match(workflow, /OBJECT_STORAGE_CREDENTIAL_REF: file:object-storage-credentials/);
  assert.match(workflow, /ALERT_WEBHOOK_URL_REF: file:alert-webhook-url/);
  assert.match(
    workflow,
    /ALERT_WEBHOOK_APPROVED_HOSTNAMES: \$\{\{ vars\.ALERT_WEBHOOK_APPROVED_HOSTNAMES \}\}/
  );
  assert.match(workflow, /printf 'ALERT_WEBHOOK_APPROVED_HOSTNAMES=%s\\n'/);
  assert.match(
    workflow,
    /CENTRAL_LOGGING_PROVIDER: \$\{\{ vars\.T77_ENHANCED_MODE == 'true'/
  );
  assert.match(
    workflow,
    /DOCKER_LOGGING_DRIVER: \$\{\{ vars\.T77_ENHANCED_MODE == 'true'/
  );
  assert.match(workflow, /CLS_LOGLISTENER_COLLECTION_CONFIG_PATH/);
  assert.match(workflow, /CLS_LOGSET_ID/);
  assert.match(workflow, /T77_RELEASE_NONCE/);
  assert.match(workflow, /T77_PREFLIGHT_EVIDENCE_SHA256/);
  assert.match(
    workflow,
    /ATTACHMENT_DOWNLOAD_SIGNING_KEY_REF: file:attachment-download-signing-key/
  );
  assert.match(workflow, /attachment-download-signing-key/);
  assert.doesNotMatch(workflow, /printf 'ALERT_WEBHOOK_URL=%s/);
  assert.doesNotMatch(workflow, /printf 'OBJECT_STORAGE_CREDENTIALS=%s/);
  assert.doesNotMatch(workflow, /printf 'CENTRAL_LOGGING_CREDENTIALS=%s/);
  assert.doesNotMatch(workflow, /secrets\.CENTRAL_LOGGING|CENTRAL_LOGGING_CREDENTIAL_REF|CENTRAL_LOGGING_ENDPOINT/);
  assert.doesNotMatch(workflow, /printf 'ATTACHMENT_DOWNLOAD_SIGNING_KEY=%s/);
  assert.doesNotMatch(workflow, /printf 'DEEPSEEK_API_KEY=\\n'/);
  assert.ok((workflow.match(/validate-t78-live-providers\.mjs/g) || []).length >= 2);
});

test('T77 runtime attestation generator binds evidence and hashes credentials', async () => {
  const scriptUrl = new URL('../scripts/create-t77-runtime-attestation.mjs', import.meta.url);
  const script = await fs.readFile(scriptUrl, 'utf8');

  assert.match(script, /T77_RUNTIME_ATTESTATION_SUMMARY_BINDING_INVALID/);
  assert.match(script, /evidenceSummarySha256: fileHash\(summaryPath\)/);
  assert.match(script, /credentialSha256: fileHash\(objectCredentialPath\)/);
  assert.match(script, /credentialSha256: fileHash\(alertCredentialPath\)/);
  assert.match(script, /configSha256: configHash/);
  assert.match(script, /flag: 'wx'/);
  assert.match(script, /mode: 0o600/);

  const temporaryDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 't77-attestation-'));
  const outputPath = path.join(temporaryDirectory, 't77-runtime-attestation.json');
  const summaryPath = path.join(temporaryDirectory, 't77-deploy-input-validation.json');
  const objectCredentialPath = path.join(temporaryDirectory, 'object-storage-credentials');
  const alertCredentialPath = path.join(temporaryDirectory, 'alert-webhook-url');
  const binding = {
    releaseNonce: 'release-probe-550e8400-e29b-41d4-a716-446655440000',
    commitSha: 'a'.repeat(40),
    workflowRunId: '123456789',
    workflowRunAttempt: 2,
    environment: 'production',
    targetHostSha256: 'b'.repeat(64)
  };
  const summary = {
    ...binding,
    phase: 'deploy-input',
    evidence: {
      objectStorage: { record: { probeId: 'cos-probe-550e8400-e29b-41d4-a716-446655440000' } },
      alerting: {
        record: { receiverReceiptId: 'alert-receipt-550e8400-e29b-41d4-a716-446655440000' }
      },
      centralLogging: {
        record: { queryProbeId: 'cls-query-550e8400-e29b-41d4-a716-446655440000' }
      }
    }
  };
  const objectCredential = '{"secretId":"synthetic","secretKey":"private-object-marker"}';
  const alertCredential = 'https://alerts.example/hooks/private-alert-marker';
  const env = {
    ...process.env,
    T77_RELEASE_NONCE: binding.releaseNonce,
    T77_COMMIT_SHA: binding.commitSha,
    T77_WORKFLOW_RUN_ID: binding.workflowRunId,
    T77_WORKFLOW_RUN_ATTEMPT: String(binding.workflowRunAttempt),
    T77_RELEASE_ENVIRONMENT: binding.environment,
    T77_EXPECTED_TARGET_HOST_SHA256: binding.targetHostSha256,
    ATTACHMENT_STORAGE_PROVIDER: 'tencent_cos',
    OBJECT_STORAGE_ENDPOINT: 'https://cos.ap-guangzhou.myqcloud.com',
    OBJECT_STORAGE_BUCKET: 'zhangling-private-1234567890',
    OBJECT_STORAGE_REGION: 'ap-guangzhou',
    OBJECT_STORAGE_CREDENTIAL_REF: 'file:object-storage-credentials',
    ALERT_PROVIDER: 'https_webhook',
    ALERT_WEBHOOK_URL_REF: 'file:alert-webhook-url',
    ALERT_WEBHOOK_APPROVED_HOSTNAMES: 'alerts.example',
    CENTRAL_LOGGING_PROVIDER: 'tencent_cls_loglistener',
    DOCKER_LOGGING_DRIVER: 'json-file',
    CLS_REGION: 'ap-hongkong',
    CLS_LOGSET_ID: 'logset-12345678',
    CLS_TOPIC_ID: 'topic-12345678',
    CLS_MACHINE_GROUP_ID: 'machine-group-12345678',
    CLS_COLLECTION_CONFIG_ID: 'collection-config-12345678',
    LOG_RETENTION_DAYS: '90'
  };

  try {
    await Promise.all([
      fs.writeFile(summaryPath, `${JSON.stringify(summary)}\n`),
      fs.writeFile(objectCredentialPath, objectCredential),
      fs.writeFile(alertCredentialPath, alertCredential)
    ]);
    const result = spawnSync(
      process.execPath,
      [
        fileURLToPath(scriptUrl),
        outputPath,
        summaryPath,
        objectCredentialPath,
        alertCredentialPath
      ],
      { env, encoding: 'utf8' }
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, '');

    const attestation = JSON.parse(await fs.readFile(outputPath, 'utf8'));
    assert.equal(attestation.releaseNonce, binding.releaseNonce);
    assert.equal(attestation.evidenceSummarySha256, crypto
      .createHash('sha256')
      .update(await fs.readFile(summaryPath))
      .digest('hex'));
    assert.equal(attestation.capabilities.objectStorage.credentialSha256, crypto
      .createHash('sha256')
      .update(objectCredential)
      .digest('hex'));
    assert.equal(attestation.capabilities.alerting.credentialSha256, crypto
      .createHash('sha256')
      .update(alertCredential)
      .digest('hex'));
    assert.doesNotMatch(JSON.stringify(attestation), /private-(?:object|alert)-marker/);

    const replay = spawnSync(
      process.execPath,
      [
        fileURLToPath(scriptUrl),
        outputPath,
        summaryPath,
        objectCredentialPath,
        alertCredentialPath
      ],
      { env, encoding: 'utf8' }
    );
    assert.notEqual(replay.status, 0);
  } finally {
    await fs.rm(temporaryDirectory, { recursive: true, force: true });
  }
});

test('T77 validator accepts complete synthetic config, fails closed, and never prints secrets', () => {
  const script = fileURLToPath(
    new URL('../scripts/validate-t77-production-config.sh', import.meta.url)
  );
  const syntheticSecrets = {
    OBJECT_STORAGE_CREDENTIALS: '{"secretId":"synthetic","secretKey":"private-marker"}',
    ALERT_WEBHOOK_URL: 'https://monitor.example/hooks/private-alert-marker',
    ATTACHMENT_DOWNLOAD_SIGNING_KEY: 'private-download-signing-marker-1234567890'
  };
  const validEnv = {
    ...process.env,
    ...syntheticSecrets,
    T77_ENHANCED_MODE: 'true',
    ATTACHMENT_STORAGE_PROVIDER: 'tencent_cos',
    OBJECT_STORAGE_ENDPOINT: 'https://cos.ap-guangzhou.myqcloud.com',
    OBJECT_STORAGE_BUCKET: 'zhangling-private-1234567890',
    OBJECT_STORAGE_REGION: 'ap-guangzhou',
    OBJECT_STORAGE_CREDENTIAL_REF: 'file:object-storage-credentials',
    OBJECT_STORAGE_PROVIDER_PRODUCTION_VALIDATED: 'true',
    OBJECT_STORAGE_PROVIDER_VALIDATION_EVIDENCE_ID: 't77-object-storage-20260729',
    ALERT_PROVIDER: 'https_webhook',
    ALERT_WEBHOOK_URL_REF: 'file:alert-webhook-url',
    ALERT_WEBHOOK_APPROVED_HOSTNAMES: 'monitor.example,alerts.example',
    ALERT_PROVIDER_PRODUCTION_VALIDATED: 'true',
    ALERT_PROVIDER_VALIDATION_EVIDENCE_ID: 't77-alerting-20260729',
    CENTRAL_LOGGING_PROVIDER: 'tencent_cls_loglistener',
    CENTRAL_LOGGING_ENDPOINT: '',
    CENTRAL_LOGGING_CREDENTIAL_REF: '',
    CENTRAL_LOGGING_CREDENTIALS: '',
    CENTRAL_LOGGING_PROVIDER_PRODUCTION_VALIDATED: 'true',
    CENTRAL_LOGGING_PROVIDER_VALIDATION_EVIDENCE_ID:
      'cls-query-1c8cc845-fd04-441b-a48e-6dd26e920c3e',
    CLS_LOGLISTENER_COLLECTION_CONFIG_PATH: '/etc/zhangling-ai/cls/input.conf',
    CLS_REGION: 'ap-hongkong',
    CLS_LOGSET_ID: 'logset-12345678',
    CLS_TOPIC_ID: 'topic-12345678',
    CLS_MACHINE_GROUP_ID: 'machine-group-12345678',
    CLS_COLLECTION_CONFIG_ID: 'collection-config-12345678',
    DOCKER_LOGGING_DRIVER: 'json-file',
    LOCAL_LOG_MAX_SIZE: '20m',
    LOCAL_LOG_MAX_FILE: '5',
    ATTACHMENT_DOWNLOAD_SIGNING_KEY_REF: 'file:attachment-download-signing-key',
    MODEL_PROVIDER: 'deepseek',
    MODEL_GATEWAY_ENABLED: 'true',
    DEEPSEEK_BASE_URL: 'https://api.deepseek.com',
    DEEPSEEK_MODEL: 'deepseek-v4-flash',
    MODEL_GATEWAY_TIMEOUT_MS: '30000',
    MODEL_PROBE_TIMEOUT_MS: '30000',
    DEEPSEEK_API_KEY: 'synthetic-deepseek-key',
    MODEL_PROVIDER_PRODUCTION_VALIDATED: 'true',
    MODEL_PROVIDER_VALIDATION_EVIDENCE_ID:
      't78-live-550e8400-e29b-41d4-a716-446655440000',
    SEARCH_EXECUTION_ENABLED: 'true',
    BOCHA_SEARCH_API_URL: 'https://api.bochaai.com/v1/web-search',
    BOCHA_SEARCH_API_KEY: 'synthetic-bocha-key',
    SEARCH_PROVIDER_PRODUCTION_VALIDATED: 'true',
    SEARCH_PROVIDER_VALIDATION_EVIDENCE_ID:
      't78-live-550e8400-e29b-41d4-a716-446655440000',
    OCR_PROVIDER: 'tencent_cloud',
    TENCENT_OCR_ENDPOINT: 'ocr.tencentcloudapi.com',
    TENCENT_OCR_REGION: 'ap-guangzhou',
    TENCENT_OCR_SECRET_ID: 'synthetic-tencent-id',
    TENCENT_OCR_SECRET_KEY: 'synthetic-tencent-key',
    OCR_PROVIDER_PRODUCTION_VALIDATED: 'true',
    OCR_PROVIDER_VALIDATION_EVIDENCE_ID:
      't78-live-550e8400-e29b-41d4-a716-446655440000',
    API_EXECUTION_ENABLED: 'false',
    T77_RELEASE_NONCE: 'release-probe-550e8400-e29b-41d4-a716-446655440000',
    T77_RUNTIME_ATTESTATION_REF: 'file:t77-runtime-attestation.json',
    T77_COMMIT_SHA: 'a'.repeat(40),
    T77_WORKFLOW_RUN_ID: '123456789',
    T77_WORKFLOW_RUN_ATTEMPT: '2',
    T77_RELEASE_ENVIRONMENT: 'production',
    T77_EXPECTED_TARGET_HOST_SHA256: 'b'.repeat(64),
    T77_SECRET_CONTAINER_GID: '23456'
  };

  const accepted = spawnSync('bash', [script], {
    env: validEnv,
    encoding: 'utf8'
  });
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.match(accepted.stdout, /T77_PRODUCTION_CONFIG_OK/);

  const rejected = spawnSync('bash', [script], {
    env: {
      ...validEnv,
      ALERT_PROVIDER_VALIDATION_EVIDENCE_ID: ''
    },
    encoding: 'utf8'
  });
  assert.notEqual(rejected.status, 0);
  const invalidAlertHostname = spawnSync('bash', [script], {
    env: {
      ...validEnv,
      ALERT_WEBHOOK_APPROVED_HOSTNAMES: '*.example'
    },
    encoding: 'utf8'
  });
  assert.notEqual(invalidAlertHostname.status, 0);
  const mismatchedAlertHostname = spawnSync('bash', [script], {
    env: {
      ...validEnv,
      ALERT_WEBHOOK_APPROVED_HOSTNAMES: 'alerts.example'
    },
    encoding: 'utf8'
  });
  assert.notEqual(mismatchedAlertHostname.status, 0);
  const shortSigningKey = spawnSync('bash', [script], {
    env: {
      ...validEnv,
      ATTACHMENT_DOWNLOAD_SIGNING_KEY: 'too-short'
    },
    encoding: 'utf8'
  });
  assert.notEqual(shortSigningKey.status, 0);
  const unboundedLocalLog = spawnSync('bash', [script], {
    env: {
      ...validEnv,
      LOCAL_LOG_MAX_SIZE: '-1'
    },
    encoding: 'utf8'
  });
  assert.notEqual(unboundedLocalLog.status, 0);
  const legacyCentralCredential = spawnSync('bash', [script], {
    env: {
      ...validEnv,
      CENTRAL_LOGGING_CREDENTIALS: 'private-legacy-cls-marker'
    },
    encoding: 'utf8'
  });
  assert.notEqual(legacyCentralCredential.status, 0);
  const output = [
    accepted.stdout,
    accepted.stderr,
    rejected.stdout,
    rejected.stderr,
    invalidAlertHostname.stdout,
    invalidAlertHostname.stderr,
    mismatchedAlertHostname.stdout,
    mismatchedAlertHostname.stderr,
    shortSigningKey.stdout,
    shortSigningKey.stderr,
    unboundedLocalLog.stdout,
    unboundedLocalLog.stderr,
    legacyCentralCredential.stdout,
    legacyCentralCredential.stderr
  ].join('');
  for (const secret of Object.values(syntheticSecrets)) {
    assert.equal(output.includes(secret), false);
  }
  assert.equal(output.includes('private-legacy-cls-marker'), false);
});

test('T77 validator accepts the bounded zero-cost mode and rejects partial activation', () => {
  const script = fileURLToPath(
    new URL('../scripts/validate-t77-production-config.sh', import.meta.url)
  );
  const baseEnv = {
    ...process.env,
    T77_ENHANCED_MODE: 'false',
    ATTACHMENT_STORAGE_PROVIDER: 'local_filesystem',
    OBJECT_STORAGE_PROVIDER_PRODUCTION_VALIDATED: 'false',
    OBJECT_STORAGE_PROVIDER_VALIDATION_EVIDENCE_ID: '',
    ATTACHMENT_DOWNLOAD_SIGNING_KEY_REF: 'file:attachment-download-signing-key',
    ATTACHMENT_DOWNLOAD_SIGNING_KEY: 'zero-cost-download-signing-key-1234567890',
    ALERT_PROVIDER: 'disabled',
    ALERT_PROVIDER_PRODUCTION_VALIDATED: 'false',
    ALERT_PROVIDER_VALIDATION_EVIDENCE_ID: '',
    CENTRAL_LOGGING_PROVIDER: 'disabled',
    CENTRAL_LOGGING_PROVIDER_PRODUCTION_VALIDATED: 'false',
    CENTRAL_LOGGING_PROVIDER_VALIDATION_EVIDENCE_ID: '',
    DOCKER_LOGGING_DRIVER: 'local',
    LOCAL_LOG_MAX_SIZE: '20m',
    LOCAL_LOG_MAX_FILE: '5',
    REAL_ATTACHMENT_UPLOAD_ENABLED: 'false',
    ATTACHMENT_SECURITY_SCAN_ENABLED: 'false',
    ATTACHMENT_SECURITY_SCAN_PROVIDER: 'disabled',
    ATTACHMENT_SECURITY_SCAN_PROVIDER_PRODUCTION_VALIDATED: 'false',
    ATTACHMENT_SECURITY_SCAN_PROVIDER_VALIDATION_EVIDENCE_ID: '',
    ATTACHMENT_SECURITY_SCAN_PROVIDER_VALIDATION_EVIDENCE_REF: '',
    MODEL_PROVIDER: 'disabled',
    MODEL_GATEWAY_ENABLED: 'false',
    MODEL_PROVIDER_PRODUCTION_VALIDATED: 'false',
    SEARCH_EXECUTION_ENABLED: 'false',
    SEARCH_PROVIDER_PRODUCTION_VALIDATED: 'false',
    OCR_PROVIDER: 'disabled',
    OCR_PROVIDER_PRODUCTION_VALIDATED: 'false',
    API_EXECUTION_ENABLED: 'false',
    T77_RELEASE_NONCE: 'release-probe-550e8400-e29b-41d4-a716-446655440000',
    T77_RUNTIME_ATTESTATION_REF: 'disabled',
    T77_COMMIT_SHA: 'a'.repeat(40),
    T77_WORKFLOW_RUN_ID: '123456789',
    T77_WORKFLOW_RUN_ATTEMPT: '2',
    T77_RELEASE_ENVIRONMENT: 'production',
    T77_EXPECTED_TARGET_HOST_SHA256: 'b'.repeat(64),
    T77_SECRET_CONTAINER_GID: '30000'
  };

  const accepted = spawnSync('bash', [script], { env: baseEnv, encoding: 'utf8' });
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.match(accepted.stdout, /T77_PRODUCTION_CONFIG_OK/);

  const t78EvidenceId = 't78-live-550e8400-e29b-41d4-a716-446655440000';
  const t78Enabled = spawnSync('bash', [script], {
    env: {
      ...baseEnv,
      MODEL_PROVIDER: 'deepseek',
      MODEL_GATEWAY_ENABLED: 'true',
      DEEPSEEK_BASE_URL: 'https://api.deepseek.com',
      DEEPSEEK_MODEL: 'deepseek-v4-flash',
      MODEL_GATEWAY_TIMEOUT_MS: '30000',
      MODEL_PROBE_TIMEOUT_MS: '30000',
      DEEPSEEK_API_KEY: 'synthetic-deepseek-key',
      MODEL_PROVIDER_PRODUCTION_VALIDATED: 'true',
      MODEL_PROVIDER_VALIDATION_EVIDENCE_ID: t78EvidenceId,
      SEARCH_EXECUTION_ENABLED: 'true',
      BOCHA_SEARCH_API_URL: 'https://api.bochaai.com/v1/web-search',
      BOCHA_SEARCH_API_KEY: 'synthetic-bocha-key',
      SEARCH_PROVIDER_PRODUCTION_VALIDATED: 'true',
      SEARCH_PROVIDER_VALIDATION_EVIDENCE_ID: t78EvidenceId,
      OCR_PROVIDER: 'tencent_cloud',
      TENCENT_OCR_ENDPOINT: 'ocr.tencentcloudapi.com',
      TENCENT_OCR_REGION: 'ap-guangzhou',
      TENCENT_OCR_SECRET_ID: 'synthetic-tencent-id',
      TENCENT_OCR_SECRET_KEY: 'synthetic-tencent-key',
      OCR_PROVIDER_PRODUCTION_VALIDATED: 'true',
      OCR_PROVIDER_VALIDATION_EVIDENCE_ID: t78EvidenceId
    },
    encoding: 'utf8'
  });
  assert.equal(t78Enabled.status, 0, t78Enabled.stderr);

  for (const invalidEnv of [
    { OBJECT_STORAGE_PROVIDER_PRODUCTION_VALIDATED: 'true' },
    { ALERT_PROVIDER: 'https_webhook' },
    { CENTRAL_LOGGING_PROVIDER_VALIDATION_EVIDENCE_ID: 'cls-query-stale' },
    { REAL_ATTACHMENT_UPLOAD_ENABLED: 'true' },
    { T77_RUNTIME_ATTESTATION_REF: 'file:t77-runtime-attestation.json' }
  ]) {
    const rejected = spawnSync('bash', [script], {
      env: { ...baseEnv, ...invalidEnv },
      encoding: 'utf8'
    });
    assert.notEqual(rejected.status, 0);
  }
});
