import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repositoryRoot = new URL('../../../../', import.meta.url);

test('production release keeps model, search and OCR enabled with zero-cost PostgreSQL attachment storage', async () => {
  const [workflow, compose] = await Promise.all([
    fs.readFile(new URL('.github/workflows/production-release.yml', repositoryRoot), 'utf8'),
    fs.readFile(new URL('AI财税员工/apps/backend/docker-compose.yml', repositoryRoot), 'utf8')
  ]);
  assert.ok((workflow.match(/MODEL_PROVIDER: deepseek/g) || []).length >= 2);
  assert.ok((workflow.match(/MODEL_GATEWAY_TIMEOUT_MS: '30000'/g) || []).length >= 2);
  assert.ok((workflow.match(/MODEL_PROBE_TIMEOUT_MS: '30000'/g) || []).length >= 2);
  assert.ok((workflow.match(/MODEL_GATEWAY_TIMEOUT_MS=30000/g) || []).length >= 2);
  assert.ok((workflow.match(/MODEL_PROBE_TIMEOUT_MS=30000/g) || []).length >= 2);
  assert.match(compose, /MODEL_GATEWAY_TIMEOUT_MS: \$\{MODEL_GATEWAY_TIMEOUT_MS:-6000\}/);
  assert.ok((workflow.match(/SEARCH_EXECUTION_ENABLED: 'true'/g) || []).length >= 2);
  assert.ok((workflow.match(/OCR_PROVIDER: tencent_cloud/g) || []).length >= 2);
  assert.ok((workflow.match(/validate-t78-live-providers\.mjs/g) || []).length >= 2);
  assert.ok((workflow.match(/inputs\.enable_real_attachment_upload && 'postgres_object_store'/g) || []).length >= 2);
  assert.ok((workflow.match(/OBJECT_STORAGE_PROVIDER_VALIDATION_EVIDENCE_ID="postgres-object-store-v1"/g) || []).length >= 2);
  assert.ok((workflow.match(/mode: realAttachmentUploadEnabled \? 'zero_cost_postgres_object_store' : 'zero_cost_deferred'/g) || []).length >= 2);
  assert.ok((workflow.match(/objectStorage: realAttachmentUploadEnabled \? 'available' : 'disabled'/g) || []).length >= 2);
  assert.doesNotMatch(workflow, /if len\(key\) != 32:\s*\n\s*if len\(key\) != 32:/);
});

test('zero-cost attachment release profile enables restricted scanning and fails closed otherwise', async () => {
  const [derive, validate, update, rollback, workflow] = await Promise.all([
    fs.readFile(new URL('AI财税员工/apps/backend/scripts/derive-clamav-release-config.sh', repositoryRoot), 'utf8'),
    fs.readFile(new URL('AI财税员工/apps/backend/scripts/validate-t77-production-config.sh', repositoryRoot), 'utf8'),
    fs.readFile(new URL('AI财税员工/apps/backend/deployment/server/update.sh', repositoryRoot), 'utf8'),
    fs.readFile(new URL('AI财税员工/apps/backend/deployment/server/rollback.sh', repositoryRoot), 'utf8'),
    fs.readFile(new URL('.github/workflows/production-release.yml', repositoryRoot), 'utf8')
  ]);
  assert.match(derive, /ATTACHMENT_STORAGE_PROVIDER.*postgres_object_store/);
  assert.match(derive, /REAL_ATTACHMENT_UPLOAD_ENABLED=true/);
  assert.match(derive, /ATTACHMENT_SECURITY_SCAN_PROVIDER=restricted_file/);
  assert.match(derive, /ATTACHMENT_SECURITY_SCAN_PROVIDER_VALIDATION_EVIDENCE_ID=restricted-file-v1/);
  assert.match(validate, /require_exact ATTACHMENT_STORAGE_PROVIDER postgres_object_store/);
  assert.match(validate, /require_exact OBJECT_STORAGE_PROVIDER_VALIDATION_EVIDENCE_ID postgres-object-store-v1/);
  assert.match(validate, /require_exact ATTACHMENT_SECURITY_SCAN_PROVIDER restricted_file/);
  assert.match(validate, /require_exact ATTACHMENT_SECURITY_SCAN_PROVIDER_VALIDATION_EVIDENCE_ID restricted-file-v1/);
  assert.match(validate, /require_exact MODEL_GATEWAY_TIMEOUT_MS 30000/);
  assert.match(validate, /require_exact MODEL_PROBE_TIMEOUT_MS 30000/);
  assert.match(update, /ATTACHMENT_SECURITY_SCAN_PROVIDER/);
  assert.match(rollback, /ATTACHMENT_SECURITY_SCAN_PROVIDER/);
  assert.match(workflow, /if \[ "\$ATTACHMENT_SECURITY_SCAN_PROVIDER" = clamav \]; then/);
});

test('zero-cost attachment release configuration passes the executable production validator', async () => {
  const repositoryPath = fileURLToPath(repositoryRoot);
  const backendRoot = path.join(repositoryPath, 'AI财税员工/apps/backend');
  const temporaryDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 't82-zero-cost-release-'));
  const derived = path.join(temporaryDirectory, 'attachment.env');
  try {
    const derive = spawnSync('bash', [
      path.join(backendRoot, 'scripts/derive-clamav-release-config.sh'),
      '--requested', 'true',
      '--secret-dir', temporaryDirectory,
      '--output-env', derived
    ], {
      encoding: 'utf8',
      env: { ...process.env, ATTACHMENT_STORAGE_PROVIDER: 'postgres_object_store' }
    });
    assert.equal(derive.status, 0, derive.stderr);
    const derivedEnv = Object.fromEntries((await fs.readFile(derived, 'utf8'))
      .trim().split('\n').map((line) => {
        const index = line.indexOf('=');
        return [line.slice(0, index), line.slice(index + 1)];
      }));
    const liveId = 't78-live-550e8400-e29b-41d4-a716-446655440000';
    const validation = spawnSync('bash', [path.join(backendRoot, 'scripts/validate-t77-production-config.sh')], {
      encoding: 'utf8',
      env: {
        ...process.env,
        ...derivedEnv,
        T77_ENHANCED_MODE: 'false',
        ATTACHMENT_STORAGE_PROVIDER: 'postgres_object_store',
        OBJECT_STORAGE_PROVIDER_PRODUCTION_VALIDATED: 'true',
        OBJECT_STORAGE_PROVIDER_VALIDATION_EVIDENCE_ID: 'postgres-object-store-v1',
        ATTACHMENT_DOWNLOAD_SIGNING_KEY_REF: 'file:attachment-download-signing-key',
        ATTACHMENT_DOWNLOAD_SIGNING_KEY: 'x'.repeat(32),
        ALERT_PROVIDER: 'disabled',
        ALERT_PROVIDER_PRODUCTION_VALIDATED: 'false',
        ALERT_PROVIDER_VALIDATION_EVIDENCE_ID: '',
        CENTRAL_LOGGING_PROVIDER: 'disabled',
        CENTRAL_LOGGING_PROVIDER_PRODUCTION_VALIDATED: 'false',
        CENTRAL_LOGGING_PROVIDER_VALIDATION_EVIDENCE_ID: '',
        DOCKER_LOGGING_DRIVER: 'local',
        LOCAL_LOG_MAX_SIZE: '20m',
        LOCAL_LOG_MAX_FILE: '5',
        T77_RELEASE_NONCE: 'release-probe-550e8400-e29b-41d4-a716-446655440000',
        T77_RUNTIME_ATTESTATION_REF: 'disabled',
        T77_COMMIT_SHA: 'a'.repeat(40),
        T77_WORKFLOW_RUN_ID: '123456789',
        T77_WORKFLOW_RUN_ATTEMPT: '1',
        T77_RELEASE_ENVIRONMENT: 'production',
        T77_EXPECTED_TARGET_HOST_SHA256: 'b'.repeat(64),
        T77_SECRET_CONTAINER_GID: '30000',
        MODEL_PROVIDER: 'deepseek',
        MODEL_GATEWAY_ENABLED: 'true',
        DEEPSEEK_BASE_URL: 'https://api.deepseek.com',
        DEEPSEEK_MODEL: 'deepseek-v4-flash',
        MODEL_GATEWAY_TIMEOUT_MS: '30000',
        MODEL_PROBE_TIMEOUT_MS: '30000',
        DEEPSEEK_API_KEY: 'synthetic',
        MODEL_PROVIDER_PRODUCTION_VALIDATED: 'true',
        MODEL_PROVIDER_VALIDATION_EVIDENCE_ID: liveId,
        SEARCH_EXECUTION_ENABLED: 'true',
        BOCHA_SEARCH_API_URL: 'https://api.bochaai.com/v1/web-search',
        BOCHA_SEARCH_API_KEY: 'synthetic',
        SEARCH_PROVIDER_PRODUCTION_VALIDATED: 'true',
        SEARCH_PROVIDER_VALIDATION_EVIDENCE_ID: liveId,
        OCR_PROVIDER: 'tencent_cloud',
        TENCENT_OCR_ENDPOINT: 'ocr.tencentcloudapi.com',
        TENCENT_OCR_REGION: 'ap-guangzhou',
        TENCENT_OCR_SECRET_ID: 'synthetic',
        TENCENT_OCR_SECRET_KEY: 'synthetic',
        OCR_PROVIDER_PRODUCTION_VALIDATED: 'true',
        OCR_PROVIDER_VALIDATION_EVIDENCE_ID: liveId,
        API_EXECUTION_ENABLED: 'false'
      }
    });
    assert.equal(validation.status, 0, validation.stderr);
    assert.match(validation.stdout, /T77_PRODUCTION_CONFIG_OK/);
  } finally {
    await fs.rm(temporaryDirectory, { recursive: true, force: true });
  }
});
