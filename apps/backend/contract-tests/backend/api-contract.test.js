import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { withLoginCaptcha } from '../../tests/helpers/login-captcha.js';

const passwords = {
  customer: 'CustomerBackendContractTest!',
  service: 'ServiceBackendContractTest!',
  admin: 'AdminBackendContractTest!'
};

test('backend contract: authenticated APIs use trusted tenant scope and stable DTOs', {
  timeout: 30000
}, async () => {
  const fixture = await startServer();
  try {
    const unauthenticated = await api(fixture.baseUrl, '/api/bootstrap', { method: 'GET' });
    assert.equal(unauthenticated.response.status, 401);

    const customer = await login(fixture.baseUrl, 'customer');
    const admin = await login(fixture.baseUrl, 'admin');

    const bootstrap = await api(fixture.baseUrl, '/api/bootstrap', {
      token: customer.token,
      method: 'GET'
    });
    assert.equal(bootstrap.response.status, 200);
    assert.equal(Array.isArray(bootstrap.body.sessions), true);
    assert.equal(Array.isArray(bootstrap.body.taxTasks), true);
    assert.equal(Array.isArray(bootstrap.body.auditLogs), true);
    assert.equal(bootstrap.body.sessions.every((item) => item.organizationId === customer.organizationId), true);
    assert.equal(JSON.stringify(bootstrap.body).includes('passwordHash'), false);

    const deniedProviderUpdate = await api(fixture.baseUrl, '/api/integrations/sandbox/settings', {
      token: customer.token,
      body: { providers: providerSettings() }
    });
    assert.equal(deniedProviderUpdate.response.status, 403);

    const deniedKnowledgeSearch = await api(fixture.baseUrl, '/api/tools/knowledge-search', {
      token: customer.token,
      body: {
        query: '客户内部规则',
        enterpriseId: 'enterprise_forged',
        capabilityId: 'customer_service'
      }
    });
    assert.equal(deniedKnowledgeSearch.response.status, 403);
    assert.equal(deniedKnowledgeSearch.body.error, 'FORBIDDEN');

    const providers = providerSettings();
    providers.invoice.credentialRef = 'vault:contract/invoice-secret';
    const saved = await api(fixture.baseUrl, '/api/integrations/sandbox/settings', {
      token: admin.token,
      body: { providers }
    });
    assert.equal(saved.response.status, 200);
    assert.equal(saved.body.ok, true);
    assert.equal(saved.body.providers.invoice.credentialRef, '[configured-reference]');
    assert.equal(JSON.stringify(saved.body).includes('vault:contract/invoice-secret'), false);

    const audit = await api(fixture.baseUrl, '/api/audit-logs/list', {
      token: admin.token,
      body: {
        action: 'provider_config:updated',
        pageSize: 10
      }
    });
    assert.equal(audit.response.status, 200);
    assert.equal(audit.body.items.length, 1);
    assert.equal(audit.body.items[0].organizationId, admin.organizationId);
    assert.equal(audit.body.items[0].resourceType, 'sandbox_provider_configuration');
    assert.match(audit.body.items[0].detail, /credentialReferenceConfigured/);
    assert.equal(JSON.stringify(audit.body).includes('vault:contract/invoice-secret'), false);
  } finally {
    await fixture.stop();
  }
});

async function login(baseUrl, username) {
  const result = await api(baseUrl, '/api/auth/login', {
    body: await withLoginCaptcha(baseUrl, { username, password: passwords[username] })
  });
  assert.equal(result.response.status, 200);
  assert.equal(Boolean(result.body.user.token), true);
  return result.body.user;
}

async function api(baseUrl, requestPath, {
  token,
  body,
  method = 'POST'
} = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${baseUrl}${requestPath}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(5000)
  });
  return { response, body: await response.json() };
}

async function startServer() {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'backend-contract-api-'));
  const port = await reserveFreePort();
  let diagnostics = '';
  const child = spawn(process.execPath, ['server/index.js'], {
    cwd: path.resolve('.'),
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      SQLITE_DATABASE_PATH: path.join(directory, 'backend-contract.sqlite'),
      CUSTOMER_INITIAL_PASSWORD: passwords.customer,
      SERVICE_INITIAL_PASSWORD: passwords.service,
      ADMIN_INITIAL_PASSWORD: passwords.admin,
      TOKEN_SECRET: 'backend-contract-test-secret-not-for-production',
      API_EXECUTION_ENABLED: 'false',
      PROVIDER_EXECUTION_ENV: 'sandbox',
      MODEL_PROVIDER: 'disabled',
      MODEL_GATEWAY_ENABLED: 'false',
      LOG_LEVEL: 'info'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8');
    stream.on('data', (chunk) => {
      diagnostics = `${diagnostics}${chunk}`.slice(-4000);
    });
  }
  let stopPromise;
  const fixture = {
    baseUrl: `http://127.0.0.1:${port}`,
    async stop() {
      stopPromise ||= (async () => {
        try {
          await terminateChild(child);
        } finally {
          await fs.rm(directory, { recursive: true, force: true });
        }
      })();
      await stopPromise;
    }
  };
  try {
    await waitForServer(port, child, () => diagnostics);
    return fixture;
  } catch (error) {
    await fixture.stop();
    throw error;
  }
}

async function waitForServer(port, child, getDiagnostics) {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    if (child.exitCode !== null) {
      throw new Error(
        `server exited with code ${child.exitCode}: ${getDiagnostics().slice(-1000)}`
      );
    }
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health/live`, {
        signal: AbortSignal.timeout(1000)
      });
      await response.arrayBuffer();
      if (response.ok) return;
    } catch {
      // Wait for isolated server startup.
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`server did not start in time: ${getDiagnostics().slice(-1000)}`);
}

async function reserveFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : null;
      server.close(() => port ? resolve(port) : reject(new Error('free port unavailable')));
    });
  });
}

async function terminateChild(child) {
  if (child.exitCode !== null) return;
  const exited = new Promise((resolve) => child.once('exit', resolve));
  child.kill('SIGTERM');
  if (await waitForExit(exited, 5000)) return;
  if (child.exitCode === null) child.kill('SIGKILL');
  if (!await waitForExit(exited, 5000)) {
    throw new Error(`server process ${child.pid} did not exit after SIGKILL`);
  }
}

async function waitForExit(exited, timeoutMs) {
  let timer;
  try {
    return await Promise.race([
      exited.then(() => true),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function providerSettings() {
  return Object.fromEntries([
    'invoice',
    'vat',
    'corporate_income_tax',
    'personal_income_tax',
    'social_security',
    'housing_fund'
  ].map((domain) => [domain, {
    mode: 'local_mock',
    enabled: false,
    approvedHostnames: [],
    credentialRef: '',
    admissionApproved: false,
    sandboxNoLegalEffectConfirmed: false,
    killSwitchActive: true,
    credentialExpiresAt: ''
  }]));
}
