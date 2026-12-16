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
  || path.join(workspaceRoot, 'docs/reports/t74c2-browser-evidence');
const nextEnvPath = path.join(frontendRoot, 'next-env.d.ts');
const originalNextEnv = await fs.readFile(nextEnvPath).catch(
  (error) => error?.code === 'ENOENT' ? null : Promise.reject(error)
);
const { chromium, request: playwrightRequest } = require(path.join(resolvePlaywrightRoot(), 'playwright'));

const passwords = {
  admin: 'AdminT74C2Browser2026',
  reviewer: 'ReviewerT74C2Browser2026'
};
const searchSecret = 't74c2-browser-only-search-secret';
let backendProcess;
let frontendProcess;
let browser;
let apiContext;
let searchServer;
let tempDir;
const browserErrors = [];
const networkFailures = [];
const searchRequests = [];

await fs.mkdir(artifactDir, { recursive: true });
await fs.rm(path.join(artifactDir, 'failure.txt'), { force: true });

try {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 't74c2-browser-'));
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
    SQLITE_DATABASE_PATH: path.join(tempDir, 't74c2.sqlite'),
    PRODUCTION_READINESS_REQUIRED: 'false',
    ZHANGLING_DEPLOYMENT_TARGET: 'local',
    ADMIN_INITIAL_PASSWORD: passwords.admin,
    TOKEN_SECRET: 't74c2-browser-only-token-secret',
    RESET_INITIAL_PASSWORDS_ON_STARTUP: 'true',
    API_EXECUTION_ENABLED: 'false',
    SEARCH_EXECUTION_ENABLED: 'true',
    POLICY_SOURCE_FETCH_ENABLED: 'false',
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

  apiContext = await playwrightRequest.newContext({ baseURL: frontendUrl });
  const adminApi = await apiLogin(apiContext, 'admin', passwords.admin);
  await api(apiContext, adminApi.token, '/api/operators', {
    username: 'reviewer_t74c2',
    name: '独立政策发布人',
    initialPassword: passwords.reviewer,
    position: 'admin',
    positionLabel: '知识发布人'
  });

  browser = await chromium.launch({ headless: true });
  const adminContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const adminPage = await adminContext.newPage();
  monitor(adminPage);
  adminPage.on('dialog', (dialog) => dialog.accept());
  await login(adminPage, frontendUrl, 'admin', passwords.admin);
  await openProfessionalKnowledge(adminPage);

  await adminPage.getByRole('button', { name: '政策查询', exact: true }).click();
  await adminPage.getByLabel('校验公开政策问题').fill('2026年增值税优惠政策');
  await adminPage.getByRole('button', { name: '验证搜索服务', exact: true }).click();
  await adminPage.getByText('验证通过', { exact: true }).first().waitFor({ state: 'visible' });

  await adminPage.getByRole('button', { name: '政策复核', exact: true }).click();
  await adminPage.locator('[data-testid="policy-governance-center"]').waitFor({ state: 'visible' });
  await adminPage.getByText(/待(?:联网)?采集/, { exact: true }).first().waitFor({ state: 'visible' });
  await adminPage.getByRole('button', { name: '采集公开政策', exact: true }).click();
  await adminPage.getByText('政策检索已完成，请查看本次结果。', { exact: true }).waitFor({ state: 'visible' });
  await adminPage.getByText('待确认', { exact: true }).first().waitFor({ state: 'visible' });
  await adminPage.getByLabel('生效日期').fill('2026-07-01');
  assert.equal(await adminPage.getByRole('button', { name: '确认复核并发布', exact: true }).isEnabled(), true);
  await assertNoHorizontalOverflow(adminPage);
  await hideDevelopmentTools(adminPage);
  await adminPage.screenshot({
    path: path.join(artifactDir, 't102-single-publisher-ready-1440x900.png'),
    fullPage: true
  });

  const reviewerContext = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  const reviewerPage = await reviewerContext.newPage();
  monitor(reviewerPage);
  reviewerPage.on('dialog', (dialog) => dialog.accept());
  await login(reviewerPage, frontendUrl, 'reviewer_t74c2', passwords.reviewer);
  await openProfessionalKnowledge(reviewerPage);
  await reviewerPage.getByRole('button', { name: '政策复核', exact: true }).click();
  await reviewerPage.locator('[data-testid="policy-governance-center"]').waitFor({ state: 'visible' });
  await reviewerPage.getByText('待确认', { exact: true }).first().waitFor({ state: 'visible' });
  await reviewerPage.getByLabel('适用地区').selectOption('全国');
  await reviewerPage.getByLabel('适用税种或领域').selectOption({ index: 0 });
  await reviewerPage.getByLabel('生效日期').fill('2026-07-01');
  await reviewerPage.getByLabel('政策发布日期（选填）').fill('2026-07-01');
  assert.equal(await reviewerPage.locator('[data-review-mode="controlled-options"] textarea').count(), 0);
  await reviewerPage.getByLabel('相较现行做法的变化').selectOption({ index: 0 });
  await reviewerPage.getByLabel('人工整理后的政策摘要').selectOption({ label: '使用政府官网原文摘要' });
  await reviewerPage.getByLabel('复核意见').selectOption({ index: 0 });
  assert.equal(await reviewerPage.getByRole('button', { name: '确认复核并发布', exact: true }).isEnabled(), true);
  await reviewerPage.getByRole('button', { name: '确认复核并发布', exact: true }).click();
  await reviewerPage.getByText('政策参考已确认并发布。', { exact: true }).waitFor({ state: 'visible' });
  await reviewerPage.getByText('已发布参考内容', { exact: true }).waitFor({ state: 'visible' });
  await assertNoHorizontalOverflow(reviewerPage);
  await hideDevelopmentTools(reviewerPage);
  await reviewerPage.screenshot({
    path: path.join(artifactDir, 't102-independent-publisher-complete-1280x720.png'),
    fullPage: true
  });

  assert.ok(searchRequests.length >= 2, 'explicit verification and policy collection must both call the isolated provider');
  assert.equal(searchRequests.every((item) => item.authorization === `Bearer ${searchSecret}`), true);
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
    officialSourcesOnly: true,
    independentPublisherVerified: true,
    singlePersonPublisherSupported: true,
    formalRuleCreated: false,
    externalAccountingWrite: false,
    scenarios: ['explicit_search_verification', 'governed_policy_collection', 'single_person_publish_available', 'independent_structured_publish'],
    viewports: ['1440x900', '1280x720'],
    horizontalOverflow: false,
    consoleErrors: 0,
    networkFailures: 0
  }, null, 2)}\n`);
  console.log(`T74-C2 policy governance browser E2E passed: 4/4\nEvidence: ${artifactDir}`);
} catch (error) {
  await fs.writeFile(
    path.join(artifactDir, 'failure.txt'),
    `${error?.stack || error}\n${diagnostics()}\n`
  ).catch(() => {});
  throw error;
} finally {
  await apiContext?.dispose().catch(() => {});
  await browser?.close().catch(() => {});
  await stopProcess(frontendProcess);
  await stopProcess(backendProcess);
  await closeServer(searchServer);
  if (originalNextEnv === null) await fs.rm(nextEnvPath, { force: true });
  else await fs.writeFile(nextEnvPath, originalNextEnv);
  if (tempDir) await fs.rm(tempDir, { recursive: true, force: true });
}

async function startSearchStub(port, requests, expectedSecret) {
  const server = http.createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    requests.push({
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

async function openProfessionalKnowledge(page) {
  await enterWorkspaceIfNeeded(page, {
    workspace: 'admin',
    expectedPath: '/app/internal/org-admin'
  });
  await selectWorkspace(page, 'knowledge');
  await page.locator('[data-testid="professional-governance-center"]').waitFor({ state: 'visible' });
}

async function selectWorkspace(page, target) {
  const primary = page.locator(`[data-navigation-level="primary"] [data-navigation-targets~="${target}"]`);
  await primary.click();
  const secondary = page.locator(`[data-navigation-level="secondary"] [data-workspace-id="${target}"]`);
  await secondary.click();
}

function monitor(page) {
  page.on('console', (message) => {
    if (message.type() === 'error') browserErrors.push(message.text());
  });
  page.on('response', (response) => {
    if (response.status() >= 400) {
      networkFailures.push(`${response.request().method()} ${response.status()} ${response.url()}`);
    }
  });
}

async function login(page, frontendUrl, username, loginPassword) {
  await page.goto(`${frontendUrl}/login`, { waitUntil: 'domcontentloaded' });
  await page.waitForLoadState('networkidle');
  const captchaImage = page.getByRole('img', { name: '登录验证码' });
  await captchaImage.waitFor({ state: 'visible' });
  const currentCaptchaImage = await captchaImage.getAttribute('src');
  assert.ok(currentCaptchaImage);
  await page.locator('input[name="account"]').fill(username);
  await page.locator('input[name="password"]').fill(loginPassword);
  await page.locator('input[name="captchaCode"]').fill(readCaptchaCode(currentCaptchaImage));
  await page.waitForFunction(() => {
    const button = document.querySelector('button[type="submit"]');
    return button instanceof HTMLButtonElement && !button.disabled;
  });
  const loginResponse = page.waitForResponse((response) => response.request().method() === 'POST' && response.url().includes('/api/auth/login'));
  await page.getByRole('button', { name: '登录' }).click();
  const response = await loginResponse;
  if (!response.ok()) throw new Error(`UI login failed: ${response.status()} ${await response.text()}`);
}

async function apiLogin(request, username, password) {
  const challenge = await (await request.get('/api/auth/captcha')).json();
  return (await api(request, null, '/api/auth/login', {
    username,
    password,
    captchaId: challenge.captchaId,
    captchaCode: readCaptchaCode(challenge.image)
  })).user;
}

async function api(request, token, requestPath, body) {
  const response = await request.post(requestPath, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    data: body
  });
  const payload = await response.json().catch(async () => ({ raw: await response.text() }));
  if (!response.ok()) throw new Error(`${requestPath}: ${response.status()} ${JSON.stringify(payload)}`);
  return payload;
}

async function assertNoHorizontalOverflow(page) {
  const size = await page.evaluate(() => ({
    width: document.documentElement.clientWidth,
    scrollWidth: document.documentElement.scrollWidth
  }));
  assert.ok(size.scrollWidth <= size.width + 1, `horizontal overflow: ${JSON.stringify(size)}`);
}

async function hideDevelopmentTools(page) {
  await page.evaluate(() => document.querySelectorAll('nextjs-portal').forEach((node) => node.remove()));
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
    if (handle.exitCode !== null) throw new Error(`${label} exited early:\n${handle.output.join('')}`);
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
