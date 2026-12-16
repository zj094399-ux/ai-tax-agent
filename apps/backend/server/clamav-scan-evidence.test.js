import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  validateClamAvScanEvidence
} from './providers/clamav-scan-evidence.js';
import {
  validateClamAvDaemonConfiguration
} from '../scripts/validate-clamav-daemon-config.mjs';

const NOW = new Date('2026-07-29T08:00:30.000Z');
const RELEASE_SHA = 'a'.repeat(40);
const HOST_SHA = 'b'.repeat(64);
const CLAMD_HOST_SHA = 'c'.repeat(64);

test('ClamAV evidence validator accepts fresh release-bound live probe evidence', () => {
  const result = validateClamAvScanEvidence(validEvidence(), validationOptions());
  assert.equal(result.evidenceId, 'clamav-probe-123e4567-e89b-42d3-a456-426614174000');
  assert.equal(result.engineVersion, 'clamav-1.4.2');
  assert.equal(result.signatureVersion, 'clamav-db-27555');
});

test('ClamAV evidence validator rejects stale or differently bound evidence', () => {
  assert.throws(
    () => validateClamAvScanEvidence(
      validEvidence({ releaseSha: 'd'.repeat(40) }),
      validationOptions()
    ),
    { code: 'CLAMAV_EVIDENCE_RELEASE_MISMATCH' }
  );
  assert.throws(
    () => validateClamAvScanEvidence(
      validEvidence({ workflowRunId: '999' }),
      validationOptions()
    ),
    { code: 'CLAMAV_EVIDENCE_RUN_MISMATCH' }
  );
  assert.throws(
    () => validateClamAvScanEvidence(
      validEvidence({ targetHostSha256: 'e'.repeat(64) }),
      validationOptions()
    ),
    { code: 'CLAMAV_EVIDENCE_HOST_MISMATCH' }
  );
  assert.throws(
    () => validateClamAvScanEvidence(
      validEvidence({
        startedAt: '2026-07-29T07:00:00.000Z',
        completedAt: '2026-07-29T07:00:10.000Z'
      }),
      validationOptions()
    ),
    { code: 'CLAMAV_EVIDENCE_STALE' }
  );
  assert.throws(
    () => validateClamAvScanEvidence(
      validEvidence({ signatureUpdatedAt: '2026-07-26T08:00:19.000Z' }),
      validationOptions()
    ),
    { code: 'CLAMAV_EVIDENCE_SIGNATURE_DATABASE_STALE' }
  );
});

test('ClamAV evidence validator rejects forged probes, secrets and schema expansion', () => {
  assert.throws(
    () => validateClamAvScanEvidence(
      validEvidence({ timeout: { errorCode: 'CLAMAV_UNAVAILABLE', completedAt: '2026-07-29T08:00:20.000Z' } }),
      validationOptions()
    ),
    { code: 'CLAMAV_EVIDENCE_TIMEOUT_INVALID' }
  );
  assert.throws(
    () => validateClamAvScanEvidence(
      validEvidence({ businessStorageWrites: 1 }),
      validationOptions()
    ),
    { code: 'CLAMAV_EVIDENCE_SCHEMA_INVALID' }
  );
  assert.throws(
    () => validateClamAvScanEvidence(
      validEvidence({ engineVersion: 'secret:exposed' }),
      validationOptions()
    ),
    { code: 'CLAMAV_EVIDENCE_SECRET_FORBIDDEN' }
  );
  assert.throws(
    () => validateClamAvScanEvidence(
      { ...validEvidence(), arbitraryApproval: true },
      validationOptions()
    ),
    { code: 'CLAMAV_EVIDENCE_SCHEMA_INVALID' }
  );
});

test('live probe emits hashes and signature without exposing the EICAR payload', async (t) => {
  const socketDirectory = await fs.mkdtemp(path.join('/tmp', 'clamav-test-'));
  const socketPath = path.join(socketDirectory, 'clamd.ctl');
  const signatureUpdatedAt = new Date(Date.now() - 1000);
  const server = net.createServer((socket) => {
    let input = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      input = Buffer.concat([input, chunk]);
      if (input.subarray(0, 9).toString('ascii') === 'zVERSION\0') {
        socket.end(Buffer.from(
          `ClamAV 1.4.2/27555/${formatClamAvTimestamp(signatureUpdatedAt)}\0`,
          'ascii'
        ));
        return;
      }
      if (input.subarray(0, 10).toString('ascii') !== 'zINSTREAM\0') return;
      const parsed = parseInstream(input.subarray(10));
      if (!parsed.complete) return;
      const response = parsed.buffer.includes(Buffer.from('EICAR', 'ascii'))
        ? 'stream: Win.Test.EICAR_HDB-1 FOUND'
        : 'stream: OK';
      socket.end(Buffer.from(`${response}\0`, 'ascii'));
    });
  });
  await listenUnix(server, socketPath);
  t.after(async () => {
    await close(server);
    await fs.rm(socketDirectory, { recursive: true, force: true });
  });

  const child = spawn(process.execPath, [
    fileURLToPath(new URL('../scripts/run-clamav-validation-probes.mjs', import.meta.url))
  ], {
    env: {
      ...process.env,
      CLAMAV_VALIDATION_ALLOW_REAL_PROBES: 'true',
      T77_COMMIT_SHA: RELEASE_SHA,
      T77_WORKFLOW_RUN_ID: '12345',
      T77_WORKFLOW_RUN_ATTEMPT: '2',
      T77_RELEASE_ENVIRONMENT: 'hongkong-gray',
      T77_TARGET_HOST_SHA256: HOST_SHA,
      NODE_ENV: 'test',
      CLAMAV_ALLOW_TEST_SOCKET_PATH: 'true',
      CLAMAV_SOCKET_PATH: socketPath,
      CLAMAV_HOST: '',
      CLAMAV_PORT: '',
      CLAMAV_SOCKET_TIMEOUT_MS: '1000'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const exitCode = await new Promise((resolve) => child.once('close', resolve));
  assert.equal(exitCode, 0, stderr);
  assert.equal(stdout.includes('X5O!P%@AP'), false);
  const evidence = JSON.parse(stdout);
  assert.equal(evidence.probeTransport, 'clamav_instream');
  assert.equal(evidence.applicationStorageWrites, 0);
  assert.equal(evidence.businessStorageWrites, 0);
  assert.equal(evidence.eicar.verdict, 'malicious');
  validateClamAvScanEvidence(evidence, {
    ...validationOptions(),
    expectedClamdHostSha256: evidence.clamdHostSha256,
    now: new Date(),
    maxAgeSeconds: 900
  });
});

test('ClamAV host config forbids retained temporary files and unbounded streams', () => {
  assert.deepEqual(
    validateClamAvDaemonConfiguration(`
      # LeaveTemporaryFiles defaults to no
      StreamMaxLength 25M
      LocalSocket /run/clamav/clamd.ctl
      LocalSocketGroup zhangling-clamav
      LocalSocketMode 660
    `),
    {
      leaveTemporaryFiles: false,
      streamMaxLengthBytes: 25 * 1024 * 1024,
      localSocket: '/run/clamav/clamd.ctl',
      localSocketGroup: 'zhangling-clamav',
      localSocketMode: '660'
    }
  );
  assert.throws(
    () => validateClamAvDaemonConfiguration(`
      LeaveTemporaryFiles yes
      StreamMaxLength 25M
      LocalSocket /run/clamav/clamd.ctl
      LocalSocketGroup zhangling-clamav
      LocalSocketMode 660
    `),
    { code: 'CLAMAV_TEMPORARY_FILE_RETENTION_FORBIDDEN' }
  );
  assert.throws(
    () => validateClamAvDaemonConfiguration(`
      StreamMaxLength 100M
      LocalSocket /run/clamav/clamd.ctl
      LocalSocketGroup zhangling-clamav
      LocalSocketMode 660
    `),
    { code: 'CLAMAV_STREAM_MAX_LENGTH_INVALID' }
  );
  assert.throws(
    () => validateClamAvDaemonConfiguration('LeaveTemporaryFiles no'),
    { code: 'CLAMAV_STREAM_MAX_LENGTH_REQUIRED' }
  );
  assert.throws(
    () => validateClamAvDaemonConfiguration(`
      StreamMaxLength 25M
      LocalSocket /run/clamav/clamd.ctl
      LocalSocketGroup zhangling-clamav
      LocalSocketMode 660
      TCPSocket 3310
    `),
    { code: 'CLAMAV_TCP_TRANSPORT_FORBIDDEN' }
  );
});

function validationOptions() {
  return {
    expectedReleaseSha: RELEASE_SHA,
    expectedWorkflowRunId: '12345',
    expectedWorkflowRunAttempt: 2,
    expectedEnvironment: 'hongkong-gray',
    expectedTargetHostSha256: HOST_SHA,
    expectedClamdHostSha256: CLAMD_HOST_SHA,
    maxAgeSeconds: 900,
    now: NOW
  };
}

function validEvidence(overrides = {}) {
  return {
    schemaVersion: 1,
    provider: 'clamav',
    evidenceId: 'clamav-probe-123e4567-e89b-42d3-a456-426614174000',
    releaseSha: RELEASE_SHA,
    workflowRunId: '12345',
    workflowRunAttempt: 2,
    environment: 'hongkong-gray',
    targetHostSha256: HOST_SHA,
    clamdHostSha256: CLAMD_HOST_SHA,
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

function parseInstream(input) {
  const chunks = [];
  let offset = 0;
  while (offset + 4 <= input.length) {
    const length = input.readUInt32BE(offset);
    offset += 4;
    if (length === 0) return { complete: true, buffer: Buffer.concat(chunks) };
    if (offset + length > input.length) return { complete: false };
    chunks.push(input.subarray(offset, offset + length));
    offset += length;
  }
  return { complete: false };
}

function formatClamAvTimestamp(date) {
  const weekdays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return [
    weekdays[date.getUTCDay()],
    months[date.getUTCMonth()],
    String(date.getUTCDate()).padStart(2, '0'),
    [date.getUTCHours(), date.getUTCMinutes(), date.getUTCSeconds()]
      .map((value) => String(value).padStart(2, '0'))
      .join(':'),
    date.getUTCFullYear()
  ].join(' ');
}

function listenUnix(server, socketPath) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, resolve);
  });
}

function close(server) {
  if (!server.listening) return Promise.resolve();
  return new Promise((resolve) => server.close(resolve));
}
