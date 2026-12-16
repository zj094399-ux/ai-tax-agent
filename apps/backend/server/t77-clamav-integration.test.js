import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { productionEnvironmentIssues } from './providers/config.js';
import {
  getAttachmentSecurityScannerStatus
} from './providers/attachment-security-scanner.js';

test('production real attachment upload only accepts a bounded ClamAV configuration', () => {
  const base = {
    NODE_ENV: 'production',
    REAL_ATTACHMENT_UPLOAD_ENABLED: 'true',
    ATTACHMENT_SECURITY_SCAN_ENABLED: 'true',
    ATTACHMENT_SECURITY_SCAN_PROVIDER: 'fixture_scanner',
    ATTACHMENT_SECURITY_SCAN_TIMEOUT_MS: '10000',
    ATTACHMENT_SECURITY_SCAN_MAX_RETRIES: '0',
    ATTACHMENT_SECURITY_SCAN_PROVIDER_PRODUCTION_VALIDATED: 'true',
    ATTACHMENT_SECURITY_SCAN_PROVIDER_VALIDATION_EVIDENCE_ID:
      'clamav-probe-123e4567-e89b-42d3-a456-426614174000',
    ATTACHMENT_SECURITY_SCAN_PROVIDER_VALIDATION_EVIDENCE_REF:
      'file:attachment-security-scan-validation-evidence',
    CLAMAV_SOCKET_PATH: '/run/clamav/clamd.ctl',
    CLAMAV_SOCKET_DIRECTORY: '/run/clamav',
    CLAMAV_SOCKET_GID: '23001',
    CLAMAV_HOST: '',
    CLAMAV_PORT: '',
    CLAMAV_SOCKET_TIMEOUT_MS: '8000',
    CLAMAV_MAX_STREAM_BYTES: '1048576'
  };
  assert.equal(
    productionEnvironmentIssues(base)
      .some((item) => item.code === 'ATTACHMENT_SECURITY_SCAN_PROVIDER_INVALID'),
    true
  );
  const validScannerIssues = productionEnvironmentIssues({
    ...base,
    ATTACHMENT_SECURITY_SCAN_PROVIDER: 'clamav'
  }).map((item) => item.code);
  assert.equal(validScannerIssues.includes('ATTACHMENT_SECURITY_SCAN_PROVIDER_INVALID'), false);
  assert.equal(validScannerIssues.includes('CLAMAV_SOCKET_PATH_INVALID'), false);
  assert.equal(validScannerIssues.includes('CLAMAV_SOCKET_GID_INVALID'), false);
  assert.equal(validScannerIssues.includes('CLAMAV_TCP_TRANSPORT_FORBIDDEN'), false);
  assert.equal(validScannerIssues.includes('CLAMAV_MAX_STREAM_BYTES_INVALID'), false);
});

test('runtime scanner rejects a pre-set boolean with an arbitrary evidence identifier', () => {
  const status = getAttachmentSecurityScannerStatus({
    NODE_ENV: 'production',
    ATTACHMENT_SECURITY_SCAN_ENABLED: 'true',
    ATTACHMENT_SECURITY_SCAN_PROVIDER: 'clamav',
    ATTACHMENT_SECURITY_SCAN_PROVIDER_PRODUCTION_VALIDATED: 'true',
    ATTACHMENT_SECURITY_SCAN_PROVIDER_VALIDATION_EVIDENCE_ID: 'operator-says-valid'
  }, {
    clamav: { async scan() {} }
  });
  assert.equal(status.configured, true);
  assert.equal(status.ready, false);
  assert.equal(status.reason, 'ATTACHMENT_SECURITY_SCAN_VALIDATION_REQUIRED');

  const validated = getAttachmentSecurityScannerStatus({
    NODE_ENV: 'production',
    ATTACHMENT_SECURITY_SCAN_ENABLED: 'true',
    ATTACHMENT_SECURITY_SCAN_PROVIDER: 'clamav',
    ATTACHMENT_SECURITY_SCAN_PROVIDER_PRODUCTION_VALIDATED: 'true',
    ATTACHMENT_SECURITY_SCAN_PROVIDER_VALIDATION_EVIDENCE_ID:
      'clamav-probe-123e4567-e89b-42d3-a456-426614174000',
    CLAMAV_SOCKET_PATH: '/run/clamav/clamd.ctl',
    CLAMAV_HOST: '',
    CLAMAV_PORT: '',
    T77_COMMIT_SHA: 'a'.repeat(40),
    T77_WORKFLOW_RUN_ID: '12345',
    T77_WORKFLOW_RUN_ATTEMPT: '2',
    T77_RELEASE_ENVIRONMENT: 'hongkong-gray',
    T77_EXPECTED_TARGET_HOST_SHA256: 'b'.repeat(64)
  }, {
    clamav: { async scan() {} }
  }, {
    validationEvidence: runtimeEvidence()
  });
  assert.equal(validated.ready, true);
});

test('server factory injects ClamAV scanner only for explicit enabled provider', async () => {
  const source = await fs.readFile(new URL('./index.js', import.meta.url), 'utf8');
  assert.match(source, /createClamAvScannerAdapter/);
  assert.match(source, /ATTACHMENT_SECURITY_SCAN_ENABLED === "true"/);
  assert.match(source, /scanProvider === "clamav"/);
  assert.match(source, /securityScanner,/);
  assert.doesNotMatch(source, /exec(?:File)?Sync\([^)]*clam/i);
});

test('runtime defaults stay disabled and Unix socket is mounted only by the ClamAV override', async () => {
  const [rootEnv, backendEnv, compose, clamAvCompose, validator, updateScript] = await Promise.all([
    fs.readFile(new URL('../../../.env.example', import.meta.url), 'utf8'),
    fs.readFile(new URL('../.env.example', import.meta.url), 'utf8'),
    fs.readFile(new URL('../docker-compose.yml', import.meta.url), 'utf8'),
    fs.readFile(new URL('../docker-compose.clamav.yml', import.meta.url), 'utf8'),
    fs.readFile(new URL('../scripts/validate-t77-production-config.sh', import.meta.url), 'utf8'),
    fs.readFile(new URL('../deployment/server/update.sh', import.meta.url), 'utf8')
  ]);
  assert.match(rootEnv, /^ATTACHMENT_SECURITY_SCAN_ENABLED=false$/m);
  assert.match(backendEnv, /^ATTACHMENT_SECURITY_SCAN_PROVIDER=disabled$/m);
  assert.match(compose, /REAL_ATTACHMENT_UPLOAD_ENABLED: \$\{REAL_ATTACHMENT_UPLOAD_ENABLED:-false\}/);
  assert.match(compose, /CLAMAV_MAX_STREAM_BYTES: \$\{CLAMAV_MAX_STREAM_BYTES:-1048576\}/);
  assert.doesNotMatch(compose, /source: \$\{CLAMAV_SOCKET_DIRECTORY/);
  assert.match(clamAvCompose, /source: \$\{CLAMAV_SOCKET_DIRECTORY:\?/);
  assert.match(clamAvCompose, /read_only: true/);
  assert.match(clamAvCompose, /CLAMAV_SOCKET_GID:\?/);
  assert.match(updateScript, /REAL_ATTACHMENT_UPLOAD_ENABLED=/);
  assert.match(updateScript, /docker-compose\.clamav\.yml/);
  assert.match(validator, /require_exact ATTACHMENT_SECURITY_SCAN_PROVIDER clamav/);
  assert.match(
    validator,
    /require_exact ATTACHMENT_SECURITY_SCAN_PROVIDER_PRODUCTION_VALIDATED true/
  );
});

function runtimeEvidence(overrides = {}) {
  return {
    schemaVersion: 1,
    provider: 'clamav',
    evidenceId: 'clamav-probe-123e4567-e89b-42d3-a456-426614174000',
    releaseSha: 'a'.repeat(40),
    workflowRunId: '12345',
    workflowRunAttempt: 2,
    environment: 'hongkong-gray',
    targetHostSha256: 'b'.repeat(64),
    clamdHostSha256: crypto.createHash('sha256')
      .update('unix:/run/clamav/clamd.ctl')
      .digest('hex'),
    engineVersion: 'clamav-1.4.2',
    signatureVersion: 'clamav-db-27555',
    signatureUpdatedAt: '2026-07-29T00:00:00.000Z',
    startedAt: '2026-07-29T08:00:00.000Z',
    completedAt: '2026-07-29T08:00:20.000Z',
    probeTransport: 'clamav_instream',
    applicationStorageWrites: 0,
    businessStorageWrites: 0,
    clean: {
      verdict: 'clean',
      contentSha256: '4a15f049fc3c22d5260e1136108881a3340566d46f1bce10f6777fa99a9676e5',
      scannedBytes: 36,
      completedAt: '2026-07-29T08:00:10.000Z'
    },
    eicar: {
      verdict: 'malicious',
      contentSha256: '275a021bbfb6489e54d471899f7db9d1663fc695ec2fe2a2c4538aabf651fd0f',
      scannedBytes: 68,
      completedAt: '2026-07-29T08:00:12.000Z',
      signature: 'Win.Test.EICAR_HDB-1'
    },
    timeout: {
      errorCode: 'CLAMAV_TIMEOUT',
      completedAt: '2026-07-29T08:00:15.000Z'
    },
    unavailable: {
      errorCode: 'CLAMAV_UNAVAILABLE',
      completedAt: '2026-07-29T08:00:18.000Z'
    },
    ...overrides
  };
}
