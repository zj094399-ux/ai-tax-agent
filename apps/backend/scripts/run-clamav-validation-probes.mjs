#!/usr/bin/env node
import crypto from 'node:crypto';
import net from 'node:net';
import {
  createClamAvScannerAdapter,
  getClamAvEndpointIdentity
} from '../server/providers/clamav-scanner-adapter.js';

const COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/;
const RUN_ID_PATTERN = /^[1-9][0-9]{0,19}$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const ENVIRONMENTS = new Set(['production', 'hongkong-gray', 'hk-gray']);

async function main() {
  requireExact('CLAMAV_VALIDATION_ALLOW_REAL_PROBES', 'true');
  const releaseSha = required('T77_COMMIT_SHA', COMMIT_SHA_PATTERN);
  const workflowRunId = required('T77_WORKFLOW_RUN_ID', RUN_ID_PATTERN);
  const workflowRunAttempt = Number(required('T77_WORKFLOW_RUN_ATTEMPT', /^[1-9][0-9]{0,2}$/));
  const environment = required('T77_RELEASE_ENVIRONMENT');
  if (!ENVIRONMENTS.has(environment)) fail('ENVIRONMENT_INVALID');
  const targetHostSha256 = required('T77_TARGET_HOST_SHA256', SHA256_PATTERN);
  const clamAvSocketPath = required('CLAMAV_SOCKET_PATH');
  const testSocketAllowed = process.env.NODE_ENV === 'test'
    && process.env.CLAMAV_ALLOW_TEST_SOCKET_PATH === 'true';
  if (!/^\/run\/clamav\/[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(clamAvSocketPath)
    && !(testSocketAllowed
      && /^\/(?:private\/)?tmp\/clamav-test-[A-Za-z0-9._/-]+$/.test(clamAvSocketPath)
      && !clamAvSocketPath.includes('/../'))) {
    fail('CLAMAV_SOCKET_PATH_INVALID');
  }
  if (String(process.env.CLAMAV_HOST || '').trim()
    || String(process.env.CLAMAV_PORT || '').trim()) {
    fail('CLAMAV_TCP_TRANSPORT_FORBIDDEN');
  }

  const startedAt = new Date().toISOString();
  const cleanBuffer = Buffer.from('zhangling-clamav-validation-clean-v1', 'utf8');
  const eicarBuffer = Buffer.from([
    'X5O!P%@AP[4',
    String.raw`\PZX54(P^)7CC)7}`,
    '$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!',
    '$H+H*'
  ].join(''), 'ascii');
  const liveAdapter = createClamAvScannerAdapter({
    env: {
      NODE_ENV: testSocketAllowed ? 'test' : 'production',
      CLAMAV_ALLOW_TEST_SOCKET_PATH: testSocketAllowed ? 'true' : 'false',
      CLAMAV_SOCKET_PATH: clamAvSocketPath,
      CLAMAV_SOCKET_TIMEOUT_MS: process.env.CLAMAV_SOCKET_TIMEOUT_MS || '8000',
      CLAMAV_MAX_STREAM_BYTES: '1048576'
    }
  });

  const cleanStarted = Date.now();
  const clean = await liveAdapter.scan({ buffer: cleanBuffer });
  ensureDuration(cleanStarted, 30000, 'CLEAN_PROBE_TIMEOUT');
  if (clean.verdict !== 'clean') fail('CLEAN_PROBE_NOT_CLEAN');

  const eicarStarted = Date.now();
  const eicar = await liveAdapter.scan({ buffer: eicarBuffer });
  ensureDuration(eicarStarted, 30000, 'EICAR_PROBE_TIMEOUT');
  if (eicar.verdict !== 'malicious' || !String(eicar.ruleVersion || '').trim()) {
    fail('EICAR_PROBE_NOT_BLOCKED');
  }
  if (clean.engineVersion !== eicar.engineVersion
    || clean.signatureVersion !== eicar.signatureVersion
    || clean.signatureUpdatedAt !== eicar.signatureUpdatedAt) {
    fail('CLAMAV_VERSION_CHANGED_DURING_PROBE');
  }

  const timeout = await runTimeoutProbe();
  const unavailable = await runUnavailableProbe();
  const completedAt = new Date().toISOString();
  const evidence = {
    schemaVersion: 1,
    provider: 'clamav',
    evidenceId: `clamav-probe-${crypto.randomUUID()}`,
    releaseSha,
    workflowRunId,
    workflowRunAttempt,
    environment,
    targetHostSha256,
    clamdHostSha256: sha256(getClamAvEndpointIdentity({
      NODE_ENV: testSocketAllowed ? 'test' : 'production',
      CLAMAV_ALLOW_TEST_SOCKET_PATH: testSocketAllowed ? 'true' : 'false',
      CLAMAV_SOCKET_PATH: clamAvSocketPath
    })),
    engineVersion: clean.engineVersion,
    signatureVersion: clean.signatureVersion,
    signatureUpdatedAt: clean.signatureUpdatedAt,
    startedAt,
    completedAt,
    probeTransport: 'clamav_instream',
    applicationStorageWrites: 0,
    businessStorageWrites: 0,
    clean: scanEvidence(clean, cleanBuffer, completedAt),
    eicar: {
      ...scanEvidence(eicar, eicarBuffer, completedAt),
      signature: safeVersion(eicar.ruleVersion)
    },
    timeout: {
      errorCode: timeout,
      completedAt
    },
    unavailable: {
      errorCode: unavailable,
      completedAt
    }
  };
  cleanBuffer.fill(0);
  eicarBuffer.fill(0);
  process.stdout.write(`${JSON.stringify(evidence)}\n`);
}

async function runTimeoutProbe() {
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await listen(server);
  try {
    const address = server.address();
    const adapter = createClamAvScannerAdapter({
      env: {
        CLAMAV_HOST: '127.0.0.1',
        CLAMAV_PORT: String(address.port),
        CLAMAV_SOCKET_TIMEOUT_MS: '100',
        CLAMAV_MAX_STREAM_BYTES: '1048576'
      }
    });
    return await expectedFailure(adapter, 'CLAMAV_TIMEOUT');
  } finally {
    for (const socket of sockets) socket.destroy();
    await close(server);
  }
}

async function runUnavailableProbe() {
  const server = net.createServer();
  await listen(server);
  const address = server.address();
  await close(server);
  const adapter = createClamAvScannerAdapter({
    env: {
      CLAMAV_HOST: '127.0.0.1',
      CLAMAV_PORT: String(address.port),
      CLAMAV_SOCKET_TIMEOUT_MS: '250',
      CLAMAV_MAX_STREAM_BYTES: '1048576'
    }
  });
  return expectedFailure(adapter, 'CLAMAV_UNAVAILABLE');
}

async function expectedFailure(adapter, expectedCode) {
  try {
    await adapter.scan({ buffer: Buffer.from('bounded-probe', 'utf8') });
  } catch (error) {
    if (error?.code === expectedCode) return expectedCode;
    fail(`${expectedCode}_PROBE_RETURNED_${safeVersion(error?.code || 'UNKNOWN')}`);
  }
  fail(`${expectedCode}_PROBE_DID_NOT_FAIL`);
}

function scanEvidence(result, buffer, completedAt) {
  return {
    verdict: result.verdict,
    contentSha256: sha256(buffer),
    scannedBytes: result.scannedBytes,
    completedAt
  };
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
}

function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

function ensureDuration(startedAt, maximumMs, code) {
  if (Date.now() - startedAt > maximumMs) fail(code);
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function required(name, pattern = null) {
  const value = String(process.env[name] || '').trim();
  if (!value || (pattern && !pattern.test(value))) fail(`${name}_INVALID`);
  return value;
}

function requireExact(name, expected) {
  if (String(process.env[name] || '').trim() !== expected) fail(`${name}_INVALID`);
}

function safeVersion(value) {
  return String(value || '').trim().replace(/[^A-Za-z0-9_.:/+-]/g, '_').slice(0, 80);
}

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

main().catch((error) => {
  process.stderr.write(`CLAMAV_LIVE_PROBE_FAILED:${error?.code || 'PROBE_FAILED'}\n`);
  process.exitCode = 1;
});
