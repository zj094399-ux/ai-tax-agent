import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { withLoginCaptcha } from '../tests/helpers/login-captcha.js';

const adminPassword = 'SearchAdminApiTest!';
const servicePassword = 'SearchServiceApiTest!';

test('search status and test endpoints enforce role permission and reject sensitive queries without provider calls', async () => {
  const fixture = await startServer();
  try {
    const adminToken = await login(fixture.baseUrl, 'admin', adminPassword);
    const status = await api(fixture.baseUrl, '/api/integrations/search/status', {
      token: adminToken,
      body: {}
    });
    assert.equal(status.response.status, 200);
    assert.equal(status.body.state, 'disabled');
    assert.equal(status.body.executionEnabled, false);
    assert.equal(JSON.stringify(status.body).includes('SEARCH_API_KEY'), false);

    const sensitive = await api(fixture.baseUrl, '/api/integrations/search/test', {
      token: adminToken,
      body: { query: '查询手机号 13800138000 的政策记录' }
    });
    assert.equal(sensitive.response.status, 200);
    assert.equal(sensitive.body.ok, false);
    assert.equal(sensitive.body.error, 'SEARCH_TEST_QUERY_SENSITIVE');
    assert.equal(sensitive.body.status.state, 'disabled');

    const serviceToken = await login(fixture.baseUrl, 'service', servicePassword);
    const denied = await api(fixture.baseUrl, '/api/integrations/search/status', {
      token: serviceToken,
      body: {}
    });
    assert.equal(denied.response.status, 403);
    assert.equal(denied.body.error, 'PERMISSION_DENIED');
  } finally {
    await fixture.stop();
  }
});

async function login(baseUrl, username, password) {
  const response = await api(baseUrl, '/api/auth/login', {
    body: await withLoginCaptcha(baseUrl, { username, password })
  });
  assert.equal(response.response.status, 200);
  return response.body.user.token;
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
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return { response, body: await response.json() };
}

async function startServer() {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'search-integration-api-'));
  const port = await reserveFreePort();
  const child = spawn(process.execPath, ['server/index.js'], {
    cwd: path.resolve('.'),
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      SQLITE_DATABASE_PATH: path.join(directory, 'search.sqlite'),
      CUSTOMER_INITIAL_PASSWORD: 'SearchCustomerApiTest!',
      SERVICE_INITIAL_PASSWORD: servicePassword,
      ADMIN_INITIAL_PASSWORD: adminPassword,
      TOKEN_SECRET: 'search-integration-api-token-secret',
      API_EXECUTION_ENABLED: 'false',
      SEARCH_EXECUTION_ENABLED: 'false',
      SEARCH_API_URL: '',
      SEARCH_API_KEY: '',
      BRAVE_SEARCH_API_KEY: '',
      LOG_LEVEL: 'info'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  await waitForServer(port, child);
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    async stop() {
      child.kill('SIGTERM');
      await new Promise((resolve) => child.once('exit', resolve));
      await fs.rm(directory, { recursive: true, force: true });
    }
  };
}

async function reserveFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : null;
      server.close(() => port ? resolve(port) : reject(new Error('free port unavailable')));
    });
  });
}

async function waitForServer(port, child) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < 10000) {
    if (child.exitCode !== null) throw new Error(`server exited with ${child.exitCode}`);
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`);
      if (response.ok) return;
    } catch {
      // Retry until the isolated test process is ready.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  child.kill('SIGTERM');
  throw new Error('server did not become ready');
}
