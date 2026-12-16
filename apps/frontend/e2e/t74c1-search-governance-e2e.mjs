import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readCaptchaCode } from '../../backend/tests/helpers/login-captcha.js';
import { enterWorkspaceIfNeeded } from '../../backend/tests/helpers/workspace-navigation.js';

const require = createRequire(import.meta.url);
const frontendRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const workspaceRoot = path.resolve(frontendRoot, '../..');
const backendRoot = path.join(workspaceRoot, 'apps/backend');
const artifactDir = process.env.E2E_ARTIFACT_DIR
  || path.join(workspaceRoot, 'docs/reports/t74c1-browser-evidence');
const nextEnvPath = path.join(frontendRoot, 'next-env.d.ts');
const originalNextEnv = await fs.readFile(nextEnvPath).catch(
  (error) => error?.code === 'ENOENT' ? null : Promise.reject(error)
);
const { chromium } = require(path.join(resolvePlaywrightRoot(), 'playwright'));

const password = 'AdminT74C1Browser2026';
const searchSecret = 't74c1-browser-only-search-secret';
let backendProcess;
let frontendProcess;
let browser;
let searchServer;
let tempDir;
const browserErrors = [];
const networkFailures = [];
const searchRequests = [];

await fs.mkdir(artifactDir, { recursive: true });
await fs.rm(path.join(artifactDir, 'failure.txt'), { force: true });

try {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 't74c1-browser-'));
  const backendPort = await reserveFreePort();
  const frontendPort = await reserveFreePort();
  const searchPort = await reserveFreePort();
  const backendUrl = `http://127.0.0.1:${backendPort}`;
  const frontendUrl = `http://127.0.0.1:${frontendPort}`;

  searchServer = await startSearchStub(searchPort, searchRequests, searchSecret);
  backendProcess = startProcess(process.execPath, ['server/index.js'], backendRoot, {
    PORT: String(backendPort),
    HOST: '127.0.0.1',
    NODE_ENV: 'development',
    STORAGE_DRIVER: 'sqlite',
    SQLITE_DATABASE_PATH: path.join(tempDir, 't74c1.sqlite'),
    PRODUCTION_READINESS_REQUIRED: 'false',
    ZHANGLING_DEPLOYMENT_TARGET: 'local',
    ADMIN_INITIAL_PASSWORD: password,
    TOKEN_SECRET: 't74c1-browser-only-token-secret',
    RESET_INITIAL_PASSWORDS_ON_STARTUP: 'true',
    API_EXECUTION_ENABLED: 'false',
    SEARCH_EXECUTION_ENABLED: 'true',
    POLICY_COLLECTION_SCHEDULER_ENABLED: 'false',
    SEARCH_API_URL: `http://127.0.0.1:${searchPort}/v1/web-search`,
    SEARCH_API_METHOD: 'POST',
    SEARCH_API_KEY: searchSecret,
    SEARCH_API_KEY_HEADER: 'Authorization',
    SEARCH_API_TIMEOUT_MS: '3000',
    PROVIDER_EXECUTION_ENV: 'sandbox',
    MODEL_PROVIDER: 'disabled',
    MODEL_GATEWAY_ENABLED: 'false',
    LOG_LEVEL: 'warn'
  });
  await waitForHttp(`${backendUrl}/health/live`, backendProcess, 'backend', 60_000);

  frontendProcess = startProcess(process.execPath, ['scripts/dev-server.mjs'], frontendRoot, {
    FRONTEND_PORT: String(frontendPort),
    FRONTEND_HOST: '127.0.0.1',
    BACKEND_ORIGIN: backendUrl,
    NODE_ENV: 'development'
  });
  await waitForHttp(`${frontendUrl}/login`, frontendProcess, 'frontend', 60_000);

  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  page.on('console', (message) => {
    if (message.type() === 'error') {
      const location = message.location();
      browserErrors.push(`${message.text()}${location.url ? ` @ ${location.url}` : ''}`);
    }
  });
  page.on('response', (response) => {
    if (response.status() >= 400) {
      networkFailures.push(`${response.request().method()} ${response.status()} ${response.url()}`);
    }
  });

  await login(page, frontendUrl, 'admin', password);
  await enterWorkspaceIfNeeded(page, {
    workspace: 'admin',
    expectedPath: '/app/internal/org-admin'
  });
  await page.locator('[data-workspace-id="knowledge"]').click();
  await page.locator('[data-testid="professional-governance-center"]').waitFor({ state: 'visible' });
  await page.getByRole('button', { name: '联网检索', exact: true }).click();
  await page.locator('[data-testid="search-integration-center"]').waitFor({ state: 'visible' });
  await page.getByText('等待验证', { exact: true }).waitFor({ state: 'visible' });

  const pageTextBefore = await page.locator('body').innerText();
  assert.equal(pageTextBefore.includes(searchSecret), false, 'search credential leaked into the page');
  assert.equal(await page.getByLabel(/API|密钥|Key/i).count(), 0, 'credential input must not exist');

  await page.getByLabel('校验公开政策问题').fill('2026年小微企业增值税优惠政策');
  await page.getByRole('button', { name: '验证搜索服务', exact: true }).click();
  await page.getByText('验证通过', { exact: true }).first().waitFor({ state: 'visible' });
  await page.getByRole('link', { name: '国家税务总局公开政策' }).waitFor({ state: 'visible' });
  assert.equal(
    searchRequests.length,
    1,
    `expected one provider request: ${JSON.stringify(searchRequests)}`
  );
  assert.equal(searchRequests[0].authorization, `Bearer ${searchSecret}`);
  assert.match(searchRequests[0].body, /小微企业增值税优惠政策/);

  await assertNoHorizontalOverflow(page);
  await hideDevelopmentTools(page);
  await page.screenshot({
    path: path.join(artifactDir, 't74c1-search-verified-1440x900.png'),
    fullPage: true
  });

  await page.setViewportSize({ width: 1280, height: 720 });
  await assertNoHorizontalOverflow(page);
  await page.screenshot({
    path: path.join(artifactDir, 't74c1-search-verified-1280x720.png'),
    fullPage: true
  });

  assert.deepEqual(browserErrors, []);
  assert.deepEqual(networkFailures, []);
  await fs.writeFile(path.join(artifactDir, 'evidence.json'), `${JSON.stringify({
    ok: true,
    browser: 'chromium',
    backendContract: 'real',
    storage: 'isolated_sqlite',
    searchProvider: 'isolated_synthetic_stub',
    productionSuccessSimulated: false,
    providerRequests: searchRequests.length,
    automaticProviderRequests: 0,
    credentialsRendered: false,
    officialSourcesOnly: true,
    externalAccountingWrite: false,
    scenarios: ['unverified_status', 'explicit_manual_test', 'verified_government_source'],
    viewports: ['1440x900', '1280x720'],
    horizontalOverflow: false,
    consoleErrors: 0,
    networkFailures: 0
  }, null, 2)}\n`);
  console.log(`T74-C1 search governance browser E2E passed: 3/3\nEvidence: ${artifactDir}`);
} catch (error) {
  await fs.writeFile(
    path.join(artifactDir, 'failure.txt'),
    `${error?.stack || error}\n${diagnostics()}\n`
  ).catch(() => {});
  throw error;
} finally {
  await browser?.close().catch(() => {});
  await stopProcess(frontendProcess);
  await stopProcess(backendProcess);
  await closeServer(searchServer);
  if (originalNextEnv === null) {
    await fs.rm(nextEnvPath, { force: true });
  } else {
    await fs.writeFile(nextEnvPath, originalNextEnv);
  }
  if (tempDir) await fs.rm(tempDir, { recursive: true, force: true });
}

async function startSearchStub(port, requests, expectedSecret) {
  const server = http.createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    requests.push({
      method: request.method,
      url: request.url,
      authorization: request.headers.authorization || '',
      body
    });
    if (request.headers.authorization !== `Bearer ${expectedSecret}`) {
      response.writeHead(401, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: 'UNAUTHORIZED' }));
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({
      data: {
        webPages: {
          value: [{
            name: '国家税务总局公开政策',
            snippet: '用于隔离浏览器验收的政府官网公开政策摘要。',
            url: 'https://www.chinatax.gov.cn/chinatax/n810341/index.html',
            siteName: '国家税务总局',
            datePublished: '2026-07-01'
          }]
        }
      }
    }));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  return server;
}

async function login(page, frontendUrl, username, loginPassword) {
  const captchaResponse = page.waitForResponse(
    (response) => response.url().includes('/api/auth/captcha')
      && response.request().method() === 'GET'
  );
  await page.goto(`${frontendUrl}/login`, { waitUntil: 'domcontentloaded' });
  const challenge = await (await captchaResponse).json();
  await page.locator('input[name="account"]').fill(username);
  await page.locator('input[name="password"]').fill(loginPassword);
  await page.locator('input[name="captchaCode"]').fill(readCaptchaCode(challenge.image));
  await page.getByRole('button', { name: '登录' }).click();
}

async function assertNoHorizontalOverflow(page) {
  const size = await page.evaluate(() => ({
    width: document.documentElement.clientWidth,
    scrollWidth: document.documentElement.scrollWidth
  }));
  assert.ok(size.scrollWidth <= size.width + 1, `horizontal overflow: ${JSON.stringify(size)}`);
}

async function hideDevelopmentTools(page) {
  await page.evaluate(
    () => document.querySelectorAll('nextjs-portal').forEach((node) => node.remove())
  );
}

function startProcess(command, args, cwd, env) {
  const output = [];
  const child = spawn(command, args, {
    cwd,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  child.output = output;
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', (chunk) => {
      output.push(chunk.toString());
      if (output.length > 300) output.shift();
    });
  }
  return child;
}

async function stopProcess(child) {
  if (!child || child.exitCode !== null) return;
  child.kill('SIGTERM');
  await Promise.race([
    new Promise((resolve) => child.once('exit', resolve)),
    new Promise((resolve) => setTimeout(resolve, 3000))
  ]);
  if (child.exitCode === null) child.kill('SIGKILL');
}

async function closeServer(server) {
  if (!server) return;
  await new Promise((resolve) => server.close(resolve));
}

async function waitForHttp(url, handle, label, timeout = 30_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (handle.exitCode !== null) {
      throw new Error(`${label} exited early:\n${handle.output.join('')}`);
    }
    try {
      const response = await fetch(url);
      if (response.ok) return;
    } catch {
      // Retry until the isolated process is ready.
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`${label} did not become ready:\n${handle.output.join('')}`);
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

function resolvePlaywrightRoot() {
  for (const candidate of [
    process.env.PLAYWRIGHT_NODE_MODULES,
    ...(process.env.NODE_PATH || '').split(path.delimiter),
    path.join(workspaceRoot, 'node_modules'),
    process.env.PLAYWRIGHT_FALLBACK_MODULES
  ].filter(Boolean)) {
    if (existsSync(path.join(candidate, 'playwright/package.json'))) return candidate;
  }
  throw new Error('Playwright runtime is not available.');
}

function diagnostics() {
  return [
    backendProcess ? `backend:\n${backendProcess.output.join('')}` : '',
    frontendProcess ? `frontend:\n${frontendProcess.output.join('')}` : ''
  ].filter(Boolean).join('\n');
}
