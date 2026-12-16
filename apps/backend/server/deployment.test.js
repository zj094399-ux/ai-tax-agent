import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

test('standard health endpoint returns only the deployment contract', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'zhangling-health-'));
  const port = await getAvailablePort();
  const child = spawn(process.execPath, ['server/index.js'], {
    cwd: path.resolve('.'),
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      SQLITE_DATABASE_PATH: path.join(tempDir, 'health.sqlite'),
      CUSTOMER_INITIAL_PASSWORD: 'CustomerHealthTest!',
      SERVICE_INITIAL_PASSWORD: 'ServiceHealthTest!',
      ADMIN_INITIAL_PASSWORD: 'AdminHealthTest!',
      TOKEN_SECRET: 'health-test-token-secret',
      API_EXECUTION_ENABLED: 'false'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  try {
    await waitForServer(port, child);
    const response = await fetch(`http://127.0.0.1:${port}/health`, {
      headers: {
        'x-request-id': 'invalid request id',
        'x-trace-id': '../invalid-trace'
      }
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('x-request-id') || '', /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/);
    assert.notEqual(response.headers.get('x-request-id'), 'invalid request id');
    assert.equal(response.headers.get('x-trace-id'), response.headers.get('x-request-id'));
    assert.deepEqual(await response.json(), {
      status: 'ok',
      service: 'zhangling-ai'
    });

    const correlated = await fetch(`http://127.0.0.1:${port}/health`, {
      headers: {
        'x-request-id': 'req_deployment_t77',
        'x-trace-id': 'trace_deployment_t77'
      }
    });
    assert.equal(correlated.headers.get('x-request-id'), 'req_deployment_t77');
    assert.equal(correlated.headers.get('x-trace-id'), 'trace_deployment_t77');
  } finally {
    await stopChild(child);
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('explicit operations trace probe emits a searchable secret-free structured event', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'zhangling-operations-trace-'));
  const port = await getAvailablePort();
  const child = spawn(process.execPath, ['server/index.js'], {
    cwd: path.resolve('.'),
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      SQLITE_DATABASE_PATH: path.join(tempDir, 'operations-trace.sqlite'),
      CUSTOMER_INITIAL_PASSWORD: 'CustomerOperationsTraceTest!',
      SERVICE_INITIAL_PASSWORD: 'ServiceOperationsTraceTest!',
      ADMIN_INITIAL_PASSWORD: 'AdminOperationsTraceTest!',
      TOKEN_SECRET: 'operations-trace-test-token-secret',
      API_EXECUTION_ENABLED: 'false'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let stdout = '';
  child.stdout.on('data', (chunk) => {
    stdout += chunk.toString('utf8');
  });

  try {
    await waitForServer(port, child);
    const traceId = 'ops-trace-probe-1';
    const response = await fetch(`http://127.0.0.1:${port}/health/ready`, {
      headers: {
        'x-trace-id': traceId,
        'x-operations-trace-probe': '1'
      }
    });
    assert.equal(response.status, 200);
    for (let attempt = 0; attempt < 20 && !stdout.includes(traceId); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const event = stdout
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .find((line) => line.traceId === traceId);
    assert.deepEqual({
      event: event?.event,
      traceId: event?.traceId,
      operation: event?.operation,
      resultStatus: event?.resultStatus
    }, {
      event: 'operations_trace_probe',
      traceId,
      operation: 'GET /health/ready',
      resultStatus: 'ready'
    });
    assert.equal(JSON.stringify(event).includes('PASSWORD'), false);
  } finally {
    await stopChild(child);
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('production startup readiness gate exits before serving unsafe configuration', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'zhangling-prod-gate-bad-'));
  const port = await getAvailablePort();
  const secrets = productionTestSecrets({ tokenSecret: 'short' });
  const child = spawn(process.execPath, ['server/index.js'], {
    cwd: path.resolve('.'),
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      NODE_ENV: 'production',
      PRODUCTION_READINESS_REQUIRED: 'true',
      ZHANGLING_DEPLOYMENT_TARGET: 'hongkong-gray',
      STORAGE_DRIVER: 'sqlite',
      SQLITE_DATABASE_PATH: path.join(tempDir, 'bad.sqlite'),
      POSTGRES_HOST: 'postgres',
      POSTGRES_DB: 'zhangling',
      POSTGRES_USER: 'zhangling',
      POSTGRES_PASSWORD: secrets.postgresPassword,
      ENCRYPTION_KEY: secrets.encryptionKey,
      TOKEN_SECRET: secrets.tokenSecret,
      CUSTOMER_INITIAL_PASSWORD: '123456',
      SERVICE_INITIAL_PASSWORD: secrets.servicePassword,
      ADMIN_INITIAL_PASSWORD: secrets.adminPassword,
      PLATFORM_ADMIN_USERNAME: secrets.platformUsername,
      PLATFORM_ADMIN_INITIAL_PASSWORD: secrets.platformPassword,
      DEEPSEEK_API_KEY: secrets.deepseekApiKey,
      WECOM_CALLBACK_TOKEN: secrets.wecomToken,
      WECOM_CALLBACK_ENCODING_AES_KEY: 'abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG',
      WECOM_CORP_TENANT_MAP: '{"corpid":"tenant_demo"}',
      WECOM_GROUP_COMPANY_MAP: '{"chatid":{"tenantId":"tenant_demo","enterpriseId":"enterprise_demo"}}',
      IM_REPLAY_HMAC_SECRET: 't41-replay-hmac-secret-for-deployment-test',
      ENTERPRISE_MESSAGING_PROVIDER_PRODUCTION_VALIDATED: 'true',
      ENTERPRISE_MESSAGING_PROVIDER_VALIDATION_EVIDENCE_ID: 'run-message-test',
      TRUSTED_WEB_ORIGINS: 'https://app.tax.example',
      ALERT_WEBHOOK_URL_REF: 'file:alert-webhook-url',
      ALERT_WEBHOOK_APPROVED_HOSTNAMES: 'monitor.example',
      ALERT_PROVIDER_PRODUCTION_VALIDATED: 'true',
      ALERT_PROVIDER_VALIDATION_EVIDENCE_ID: 'run-alert-test',
      CENTRAL_LOGGING_PROVIDER: 'tencent_cls_loglistener',
      CENTRAL_LOGGING_PROVIDER_PRODUCTION_VALIDATED: 'true',
      CENTRAL_LOGGING_PROVIDER_VALIDATION_EVIDENCE_ID: 'run-log-test',
      DOCKER_LOGGING_DRIVER: 'json-file',
      AUDIT_RETENTION_DAYS: '2555',
      LOG_RETENTION_DAYS: '90',
      SECRET_ROTATION_DAYS: '90',
      API_EXECUTION_ENABLED: 'false',
      PROVIDER_EXECUTION_ENV: 'sandbox'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const output = await collectProcessOutput(child);
  await fs.rm(tempDir, { recursive: true, force: true });

  assert.equal(output.code, 1);
  assert.match(output.text, /startup_readiness_blocked/);
  assert.match(output.text, /PRODUCTION_STORAGE_DRIVER_NOT_POSTGRES/);
  assert.match(output.text, /TOKEN_SECRET_TOO_SHORT/);
  assert.match(output.text, /DEFAULT_CUSTOMER_INITIAL_PASSWORD/);
  for (const secret of [
    secrets.postgresPassword,
    secrets.encryptionKey,
    secrets.tokenSecret,
    '123456',
    secrets.servicePassword,
    secrets.adminPassword,
    secrets.platformPassword,
    secrets.deepseekApiKey,
    secrets.wecomToken
  ]) {
    assert.equal(output.text.includes(secret), false);
  }
});

test('production startup readiness gate allows complete configuration to serve liveness', async () => {
  const port = await getAvailablePort();
  const secrets = productionTestSecrets();
  const child = spawn(process.execPath, ['server/index.js'], {
    cwd: path.resolve('.'),
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      NODE_ENV: 'production',
      PRODUCTION_READINESS_REQUIRED: 'true',
      ZHANGLING_DEPLOYMENT_TARGET: 'hongkong-gray',
      PRODUCTION_CAPACITY_PROFILE: 'limited_2vcpu',
      HTTP_ADMISSION_TOTAL_ACTIVE: '10',
      HTTP_ADMISSION_STANDARD_ACTIVE: '8',
      HTTP_ADMISSION_QUEUE_MAX: '20',
      HTTP_ADMISSION_QUEUE_TIMEOUT_MS: '3000',
      HTTP_ADMISSION_RETRY_AFTER_SECONDS: '5',
      LAUNCH_MAX_ORGANIZATIONS: '5',
      LAUNCH_MAX_CUSTOMER_ACCOUNTS_PER_ORG: '100',
      LAUNCH_MAX_FINANCE_USERS_PER_ORG: '5',
      REAL_ATTACHMENT_UPLOAD_ENABLED: 'false',
      STORAGE_DRIVER: 'postgres',
      POSTGRES_HOST: '127.0.0.1',
      POSTGRES_PORT: '1',
      POSTGRES_DB: 'zhangling',
      POSTGRES_USER: 'zhangling',
      POSTGRES_PASSWORD: secrets.postgresPassword,
      ENCRYPTION_KEY: secrets.encryptionKey,
      TOKEN_SECRET: secrets.tokenSecret,
      CUSTOMER_INITIAL_PASSWORD: secrets.customerPassword,
      SERVICE_INITIAL_PASSWORD: secrets.servicePassword,
      ADMIN_INITIAL_PASSWORD: secrets.adminPassword,
      PLATFORM_ADMIN_USERNAME: secrets.platformUsername,
      PLATFORM_ADMIN_INITIAL_PASSWORD: secrets.platformPassword,
      DEEPSEEK_API_KEY: secrets.deepseekApiKey,
      WECOM_CALLBACK_TOKEN: secrets.wecomToken,
      WECOM_CALLBACK_ENCODING_AES_KEY: 'abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG',
      WECOM_CORP_TENANT_MAP: '{"corpid":"tenant_demo"}',
      WECOM_GROUP_COMPANY_MAP: '{"chatid":{"tenantId":"tenant_demo","enterpriseId":"enterprise_demo"}}',
      IM_REPLAY_HMAC_SECRET: 't41-replay-hmac-secret-for-deployment-test',
      ENTERPRISE_MESSAGING_PROVIDER_PRODUCTION_VALIDATED: 'true',
      ENTERPRISE_MESSAGING_PROVIDER_VALIDATION_EVIDENCE_ID: 'run-message-test',
      TRUSTED_WEB_ORIGINS: 'https://app.tax.example',
      ALERT_WEBHOOK_URL_REF: 'file:alert-webhook-url',
      ALERT_WEBHOOK_APPROVED_HOSTNAMES: 'monitor.example',
      ALERT_PROVIDER_PRODUCTION_VALIDATED: 'true',
      ALERT_PROVIDER_VALIDATION_EVIDENCE_ID: 'run-alert-test',
      CENTRAL_LOGGING_PROVIDER: 'tencent_cls_loglistener',
      CENTRAL_LOGGING_PROVIDER_PRODUCTION_VALIDATED: 'true',
      CENTRAL_LOGGING_PROVIDER_VALIDATION_EVIDENCE_ID: 'run-log-test',
      DOCKER_LOGGING_DRIVER: 'json-file',
      AUDIT_RETENTION_DAYS: '2555',
      LOG_RETENTION_DAYS: '90',
      SECRET_ROTATION_DAYS: '90',
      API_EXECUTION_ENABLED: 'false',
      PROVIDER_EXECUTION_ENV: 'sandbox'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  try {
    await waitForServer(port, child);
    const response = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      status: 'ok',
      service: 'zhangling-ai'
    });
  } finally {
    await stopChild(child);
  }
});

test('production deployment requires an approved immutable blue-green release', async () => {
  const [deploy, compose, centralLoggingCompose, dockerfile, nginx, productionGate, imageGate, update, rollback] = await Promise.all([
    fs.readFile(new URL('../deploy.sh', import.meta.url), 'utf8'),
    fs.readFile(new URL('../docker-compose.yml', import.meta.url), 'utf8'),
    fs.readFile(new URL('../docker-compose.cls-loglistener.yml', import.meta.url), 'utf8'),
    fs.readFile(new URL('../Dockerfile', import.meta.url), 'utf8'),
    fs.readFile(new URL('../deployment/nginx/tax.example.conf', import.meta.url), 'utf8'),
    fs.readFile(new URL('../../../scripts/production-gate.mjs', import.meta.url), 'utf8'),
    fs.readFile(new URL('../scripts/production-image-gate.sh', import.meta.url), 'utf8'),
    fs.readFile(new URL('../deployment/server/update.sh', import.meta.url), 'utf8'),
    fs.readFile(new URL('../deployment/server/rollback.sh', import.meta.url), 'utf8')
  ]);

  assert.match(deploy, /DIRECT_PRODUCTION_DEPLOY_DISABLED/);
  assert.doesNotMatch(deploy, /git pull|docker compose up/);

  assert.match(compose, /restart: unless-stopped/);
  assert.match(compose, /STORAGE_DRIVER: postgres/);
  assert.match(compose, /pgvector\/pgvector:pg17/);
  assert.match(compose, /BACKEND_IMAGE:-zhangling-ai/);
  assert.match(compose, /POSTGRES_PASSWORD.*POSTGRES_PASSWORD is required/);
  assert.doesNotMatch(compose, /CustomerTest2026|ServiceTest2026|AdminTest2026|123456/);
  assert.match(centralLoggingCompose, /driver: json-file/);
  assert.match(centralLoggingCompose, /max-size: \$\{LOCAL_LOG_MAX_SIZE:-20m\}/);
  assert.match(centralLoggingCompose, /max-file: \$\{LOCAL_LOG_MAX_FILE:-5\}/);
  assert.doesNotMatch(centralLoggingCompose, /fluentd|CENTRAL_LOGGING_ENDPOINT/);
  assert.match(dockerfile, /FROM node:24-alpine/);
  assert.match(dockerfile, /org\.opencontainers\.image\.revision/);
  assert.match(dockerfile, /USER node/);
  assert.match(dockerfile, /\/health\/ready/);

  assert.equal((nginx.match(/^server \{/gm) || []).length, 5);
  assert.match(nginx, /root \/srv\/tax-app\/current\/frontend;/);
  assert.match(nginx, /proxy_pass http:\/\/zhangling_backend/);
  assert.match(nginx, /server_name tax\.example;[\s\S]*return 301 https:\/\/www\.tax\.example\$request_uri;/);
  for (const domain of ['www.tax.example', 'app.tax.example', 'staging.tax.example']) {
    assert.ok(nginx.includes('server_name ' + domain + ';'));
  }

  for (const file of ['production-ci.yml', 'production-release.yml']) {
    await assert.rejects(fs.access(new URL('../../../.github/workflows/' + file, import.meta.url)), { code: 'ENOENT' });
  }
  assert.match(productionGate, /test:ci/);
  assert.match(productionGate, /e2e:frontend/);
  assert.match(productionGate, /docker:postgres-smoke/);
  assert.match(productionGate, /audit.*--omit=dev.*--audit-level=moderate/);
  assert.match(productionGate, /production-image-gate\.sh/);
  assert.match(imageGate, /aquasec\/trivy/);


  assert.match(update, /validate_release_manifest/);
  assert.match(update, /require_clean_source/);
  assert.match(update, /BACKEND_IMAGE_DIGEST_MISMATCH/);
  assert.match(update, /create_database_backup/);
  assert.match(update, /CENTRAL_LOGGING_PROVIDER/);
  assert.match(update, /docker-compose\.cls-loglistener\.yml/);
  assert.match(update, /CANDIDATE_SLOT/);
  assert.match(update, /start_availability_probe/);
  assert.match(update, /automatic_rollback/);
  assert.match(update, /CANDIDATE_READINESS_RESPONSE_BEGIN/);
  assert.match(update, /curl -sS --max-time 35/);
  assert.match(update, /start_backup_sidecar/);
  assert.match(update, /check_production_operations/);
  assert.match(update, /retire_legacy_containers/);
  assert.match(update, /zhangling-backend-upstream\.conf/);
  assert.doesNotMatch(update, /docker compose down|\$DOCKER compose down/);

  assert.match(rollback, /ROLLBACK_ACTIVE_SLOT/);
  assert.match(rollback, /ROLLBACK_ACTIVE_PORT/);
  assert.match(rollback, /zhangling_backend/);
  assert.match(rollback, /health\/ready/);
  assert.doesNotMatch(rollback, /docker compose down|\$DOCKER compose down/);

  for (const content of [deploy, compose, centralLoggingCompose, dockerfile, nginx, productionGate, imageGate, update, rollback]) {
    assert.doesNotMatch(content, /\bssh\b/i);
    assert.doesNotMatch(content, /watchtower|kubectl|kubernetes/i);
  }
});
async function collectProcessOutput(child) {
  let text = '';
  child.stdout.on('data', (chunk) => {
    text += chunk.toString('utf8');
  });
  child.stderr.on('data', (chunk) => {
    text += chunk.toString('utf8');
  });
  const code = await new Promise((resolve) => child.once('exit', resolve));
  return { code, text };
}

function productionTestSecrets(overrides = {}) {
  return {
    postgresPassword: randomSecret(),
    encryptionKey: randomSecret(),
    tokenSecret: randomSecret(),
    customerPassword: randomSecret(),
    servicePassword: randomSecret(),
    adminPassword: randomSecret(),
    platformUsername: 'platform-admin',
    platformPassword: randomSecret(),
    deepseekApiKey: randomSecret(),
    wecomToken: randomSecret(),
    ...overrides
  };
}

async function stopChild(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill('SIGTERM');
  await new Promise((resolve) => child.once('exit', resolve));
}

function randomSecret() {
  return crypto.randomBytes(24).toString('base64url');
}

async function waitForServer(port, child) {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (child.exitCode !== null) {
      throw new Error(`server exited before startup with code ${child.exitCode}`);
    }
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`);
      if (response.ok) return;
    } catch {
      // Retry while the isolated local process starts.
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('server did not start in time');
}

async function getAvailablePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => resolve(address.port));
    });
  });
}
