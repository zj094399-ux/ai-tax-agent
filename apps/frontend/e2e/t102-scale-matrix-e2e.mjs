import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { readCaptchaCode } from '../../backend/tests/helpers/login-captcha.js';
import { enterWorkspaceIfNeeded } from '../../backend/tests/helpers/workspace-navigation.js';
import {
  buildT102ScaleMatrix,
  cleanupT102ScaleCase,
  seedT102ScaleCase
} from '../../backend/tests/helpers/t102-scale-matrix.js';

const require = createRequire(import.meta.url);
const frontendRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const workspaceRoot = path.resolve(frontendRoot, '../..');
const backendRoot = path.join(workspaceRoot, 'apps/backend');
const artifactDir = process.env.E2E_ARTIFACT_DIR || path.join(workspaceRoot, 'docs/reports/t102-scale-matrix-browser');
const nextEnvPath = path.join(frontendRoot, 'next-env.d.ts');
const originalNextEnv = await fs.readFile(nextEnvPath).catch((error) => error?.code === 'ENOENT' ? null : Promise.reject(error));
const { chromium, request: playwrightRequest } = require(path.join(resolvePlaywrightRoot(), 'playwright'));

const passwords = {
  customer: 'CustomerT102Scale2026',
  service: 'ServiceT102Scale2026',
  admin: 'AdminT102Scale2026'
};
let backendProcess;
let frontendProcess;
let browser;
let apiContext;
let tempDir;
const browserErrors = [];
const networkFailures = [];

await fs.mkdir(artifactDir, { recursive: true });
await fs.rm(path.join(artifactDir, 'failure.txt'), { force: true });

try {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 't102-scale-browser-'));
  const databasePath = path.join(tempDir, 'matrix.sqlite');
  const backendPort = await reserveFreePort();
  const frontendPort = await reserveFreePort();
  const backendUrl = `http://127.0.0.1:${backendPort}`;
  const frontendUrl = `http://127.0.0.1:${frontendPort}`;
  const backendEnv = {
    PORT: String(backendPort),
    HOST: '127.0.0.1',
    NODE_ENV: 'development',
    STORAGE_DRIVER: 'sqlite',
    SQLITE_DATABASE_PATH: databasePath,
    PRODUCTION_READINESS_REQUIRED: 'false',
    ZHANGLING_DEPLOYMENT_TARGET: 'local',
    CUSTOMER_INITIAL_PASSWORD: passwords.customer,
    SERVICE_INITIAL_PASSWORD: passwords.service,
    ADMIN_INITIAL_PASSWORD: passwords.admin,
    TOKEN_SECRET: 't102-scale-browser-only-token-secret',
    RESET_INITIAL_PASSWORDS_ON_STARTUP: 'true',
    API_EXECUTION_ENABLED: 'false',
    SEARCH_EXECUTION_ENABLED: 'false',
    POLICY_COLLECTION_SCHEDULER_ENABLED: 'false',
    MODEL_PROVIDER: 'disabled',
    MODEL_GATEWAY_ENABLED: 'false',
    LOG_LEVEL: 'warn'
  };
  backendProcess = startProcess(process.execPath, ['server/index.js'], backendRoot, backendEnv);
  await waitForHttp(`${backendUrl}/health/live`, backendProcess, 'backend', 60_000);
  frontendProcess = startProcess(process.execPath, ['scripts/dev-server.mjs'], frontendRoot, {
    FRONTEND_PORT: String(frontendPort),
    FRONTEND_HOST: '127.0.0.1',
    BACKEND_ORIGIN: backendUrl,
    NODE_ENV: 'development'
  });
  await waitForHttp(`${frontendUrl}/login`, frontendProcess, 'frontend', 60_000);

  apiContext = await playwrightRequest.newContext({ baseURL: frontendUrl });
  const serviceApi = await apiLogin(apiContext, 'service', passwords.service);
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  monitor(page);
  await login(page, frontendUrl, 'service', passwords.service);
  await enterWorkspaceIfNeeded(page, { workspace: 'service', expectedPath: '/app/internal' });
  await selectWorkspace(page, 'today');
  await stopProcess(backendProcess);
  backendProcess = null;
  browserErrors.length = 0;
  networkFailures.length = 0;

  const results = [];
  for (const specification of buildT102ScaleMatrix()) {
    console.log(`Running ${specification.id}`);
    const manifest = await seedT102ScaleCase({
      databasePath,
      organizationId: 'tenant_demo',
      operatorId: 'user_service',
      staffCount: specification.staffCount,
      customerCount: specification.customerCount,
      queueState: specification.queueState
    });
    try {
      backendProcess = startProcess(process.execPath, ['server/index.js'], backendRoot, backendEnv);
      await waitForHttp(`${backendUrl}/health/live`, backendProcess, 'backend', 60_000);
      const loadStartedAt = Date.now();
      const bootstrapResponse = page.waitForResponse((response) => (
        response.request().method() === 'GET' && response.url().includes('/api/bootstrap') && response.ok()
      ));
      await page.reload({ waitUntil: 'domcontentloaded' });
      await bootstrapResponse;
      await selectWorkspace(page, 'today');
      await page.locator('[data-business-ready="true"]').waitFor({ state: 'visible', timeout: 60_000 });
      const loadDurationMs = Date.now() - loadStartedAt;
      const bootstrap = await getApi(apiContext, serviceApi.token, '/api/bootstrap');
      assert.equal(bootstrap.users.filter((item) => manifest.staffIds.includes(item.id)).length, specification.staffCount);
      assert.equal(bootstrap.enterprises.filter((item) => manifest.enterpriseIds.includes(item.id)).length, specification.customerCount);
      assert.equal(bootstrap.tickets.filter((item) => manifest.ticketIds.includes(item.id)).length, expectedTicketCount(specification));

      const search = page.getByPlaceholder('搜索企业、任务、凭证或回执');
      const filterStartedAt = Date.now();
      await search.fill(specification.searchLabel);
      const queueItems = page.locator('[data-queue-kind="ticket"]');
      const expectedQueueCount = specification.queueState === 'full' ? specification.customerCount : 0;
      const expectedRenderedQueueCount = Math.min(expectedQueueCount, 4);
      try {
        await page.waitForFunction(({ label, count }) => {
          const input = document.querySelector('input[placeholder="搜索企业、任务、凭证或回执"]');
          return input?.value === label && document.querySelectorAll('[data-queue-kind="ticket"]').length === count;
        }, { label: specification.searchLabel, count: expectedRenderedQueueCount });
      } catch (error) {
        const state = await page.evaluate(() => ({
          search: document.querySelector('input[placeholder="搜索企业、任务、凭证或回执"]')?.value,
          ticketCount: document.querySelectorAll('[data-queue-kind="ticket"]').length,
          queueText: document.querySelector('.operator-queue-list')?.textContent,
          pageText: document.querySelector('.operator-queue-pagination')?.textContent,
          errorText: document.querySelector('.operator-workbench-detail')?.textContent
        }));
        throw new Error(`${specification.id} queue mismatch: ${JSON.stringify(state)}`, { cause: error });
      }
      const filterDurationMs = Date.now() - filterStartedAt;
      const renderedQueueCount = await queueItems.count();
      assert.equal(renderedQueueCount, expectedRenderedQueueCount);
      if (expectedQueueCount > 4) {
        await page.locator('.operator-queue-pagination > span').getByText(`共 ${expectedQueueCount} 项`, { exact: true }).waitFor();
      }
      await assertNoHorizontalOverflow(page);

      let actualClicks = 0;
      let actualManualInputs = 0;
      const operationStartedAt = Date.now();
      if (expectedQueueCount === 1) {
        actualManualInputs = 1;
        await queueItems.first().click();
        actualClicks += 1;
        await page.locator('[data-action="ticket-start"]').click();
        actualClicks += 1;
        await page.locator('[data-action="ticket-resolve"]').waitFor({ state: 'visible' });
      } else if (expectedQueueCount > 1) {
        actualManualInputs = 1;
        const batch = page.locator('.operator-batch-panel');
        await batch.locator('summary').click();
        actualClicks += 1;
        await batch.getByRole('button', { name: `选择当前范围 ${expectedQueueCount} 项`, exact: true }).click();
        actualClicks += 1;
        await batch.getByRole('button', { name: `开始处理 ${expectedQueueCount} 项`, exact: true }).click();
        actualClicks += 1;
        await batch.getByRole('button', { name: '结束本批次', exact: true }).waitFor({ state: 'visible', timeout: 120_000 });
        assert.equal((await batch.locator('[aria-label="批量处理结果"] li').allTextContents()).filter((text) => text.endsWith('已完成')).length, expectedQueueCount);
      }
      assert.equal(actualClicks, specification.operation.efficientClicks);
      assert.equal(actualManualInputs, specification.operation.efficientManualInputs);
      const operationDurationMs = expectedQueueCount ? Date.now() - operationStartedAt : 0;

      if (specification.staffCount === 5 && specification.customerCount === 200) {
        await hideDevelopmentTools(page);
        await page.screenshot({
          path: path.join(artifactDir, `t102-${specification.queueState}-5staff-200customers-1440x1000.png`),
          fullPage: false
        });
      }
      results.push({
        id: specification.id,
        staffCount: specification.staffCount,
        customerCount: specification.customerCount,
        queueState: specification.queueState,
        expectedQueueCount,
        expectedRenderedQueueCount,
        renderedQueueCount,
        loadDurationMs,
        filterDurationMs,
        operationDurationMs,
        actualClicks,
        actualManualInputs,
        baselineClicks: specification.operation.baselineClicks,
        clickReductionRate: specification.operation.baselineClicks
          ? Number((1 - actualClicks / specification.operation.baselineClicks).toFixed(4))
          : 0,
        horizontalOverflow: false
      });
    } finally {
      await stopProcess(backendProcess);
      backendProcess = null;
      await cleanupT102ScaleCase({ databasePath, manifest });
    }
  }

  assert.equal(results.length, 12);
  assert.equal(results.every((item) => item.renderedQueueCount === item.expectedRenderedQueueCount), true);
  assert.equal(results.filter((item) => item.customerCount === 50 && item.queueState === 'full').every((item) => item.clickReductionRate >= 0.5), true);
  assert.deepEqual(browserErrors, []);
  assert.deepEqual(networkFailures, []);
  const evidence = {
    ok: true,
    baselineCommit: process.env.GITHUB_SHA || execFileSync('git', ['rev-parse', 'HEAD'], { cwd: workspaceRoot, encoding: 'utf8' }).trim(),
    environment: {
      browser: 'chromium-headless',
      viewport: '1440x1000',
      frontendMode: 'development',
      storageDriver: 'sqlite',
      network: 'loopback',
      syntheticDataOnly: true,
      isolatedCaseCleanup: true,
      productionPerformanceClaimed: false
    },
    cases: results,
    consoleErrors: browserErrors.length,
    networkFailures: networkFailures.length
  };
  await fs.writeFile(path.join(artifactDir, 'evidence.json'), `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');
  console.log(`T102 scale matrix browser E2E passed: ${results.length}/12\nEvidence: ${artifactDir}`);
} catch (error) {
  await fs.writeFile(path.join(artifactDir, 'failure.txt'), `${error?.stack || error}\n${diagnostics()}\n`).catch(() => {});
  throw error;
} finally {
  await apiContext?.dispose().catch(() => {});
  await browser?.close().catch(() => {});
  await stopProcess(frontendProcess);
  await stopProcess(backendProcess);
  if (originalNextEnv === null) await fs.rm(nextEnvPath, { force: true });
  else await fs.writeFile(nextEnvPath, originalNextEnv);
  if (tempDir) await fs.rm(tempDir, { recursive: true, force: true });
}

async function selectWorkspace(page, target) {
  const primary = page.locator(`[data-navigation-level="primary"] [data-navigation-targets~="${target}"]`);
  await primary.waitFor({ state: 'visible' });
  await primary.click();
  if (await primary.getAttribute('data-default-workspace-id') === target) return;
  const secondary = page.locator(`[data-navigation-level="secondary"] [data-workspace-id="${target}"]`);
  if (await secondary.count()) await secondary.click();
}

function monitor(page) {
  page.on('console', (message) => {
    if (message.type() === 'error') browserErrors.push(message.text());
  });
  page.on('response', (response) => {
    if (response.status() >= 400) networkFailures.push(`${response.request().method()} ${response.status()} ${response.url()}`);
  });
}

async function login(page, frontendUrl, username, password) {
  await page.goto(`${frontendUrl}/login`, { waitUntil: 'domcontentloaded' });
  const captchaImage = page.getByRole('img', { name: '登录验证码' });
  await captchaImage.waitFor({ state: 'visible' });
  const source = await captchaImage.getAttribute('src');
  assert.ok(source);
  await page.locator('input[name="account"]').fill(username);
  await page.locator('input[name="password"]').fill(password);
  await page.locator('input[name="captchaCode"]').fill(readCaptchaCode(source));
  await page.getByRole('button', { name: '登录' }).click();
}

async function apiLogin(request, username, password) {
  const challenge = await (await request.get('/api/auth/captcha')).json();
  return (await postApi(request, null, '/api/auth/login', {
    username,
    password,
    captchaId: challenge.captchaId,
    captchaCode: readCaptchaCode(challenge.image)
  })).user;
}

async function postApi(request, token, requestPath, body) {
  const response = await request.post(requestPath, { headers: token ? { Authorization: `Bearer ${token}` } : {}, data: body });
  const payload = await response.json();
  if (!response.ok()) throw new Error(`${requestPath}: ${response.status()} ${JSON.stringify(payload)}`);
  return payload;
}

async function getApi(request, token, requestPath) {
  const response = await request.get(requestPath, { headers: { Authorization: `Bearer ${token}` } });
  const payload = await response.json();
  if (!response.ok()) throw new Error(`${requestPath}: ${response.status()} ${JSON.stringify(payload)}`);
  return payload;
}

async function assertNoHorizontalOverflow(page) {
  const size = await page.evaluate(() => ({ width: document.documentElement.clientWidth, scrollWidth: document.documentElement.scrollWidth }));
  assert.ok(size.scrollWidth <= size.width + 1, `horizontal overflow: ${JSON.stringify(size)}`);
}

async function hideDevelopmentTools(page) {
  await page.evaluate(() => document.querySelectorAll('nextjs-portal').forEach((node) => node.remove()));
}

function startProcess(command, args, cwd, env) {
  const output = [];
  const child = spawn(command, args, { cwd, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  child.output = output;
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => {
    output.push(chunk.toString());
    if (output.length > 300) output.shift();
  });
  return child;
}

async function stopProcess(child) {
  if (!child || child.exitCode !== null) return;
  child.kill('SIGTERM');
  await Promise.race([new Promise((resolve) => child.once('exit', resolve)), new Promise((resolve) => setTimeout(resolve, 3000))]);
  if (child.exitCode === null) child.kill('SIGKILL');
}

async function waitForHttp(url, handle, label, timeout = 30_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (handle.exitCode !== null) throw new Error(`${label} exited early:\n${handle.output.join('')}`);
    try {
      const response = await fetch(url);
      if (response.ok) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`${label} did not become ready:\n${handle.output.join('')}`);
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
  return [backendProcess ? `backend:\n${backendProcess.output.join('')}` : '', frontendProcess ? `frontend:\n${frontendProcess.output.join('')}` : ''].filter(Boolean).join('\n');
}

function expectedTicketCount(specification) {
  return specification.queueState === 'full' ? specification.customerCount : 0;
}
