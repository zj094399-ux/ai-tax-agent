import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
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
  || path.join(workspaceRoot, 'docs/reports/t52-browser-evidence');
const nextEnvPath = path.join(frontendRoot, 'next-env.d.ts');
const originalNextEnv = await fs.readFile(nextEnvPath).catch((error) => {
  if (error?.code === 'ENOENT') return null;
  throw error;
});
const { chromium, request: playwrightRequest } = require(
  path.join(resolvePlaywrightRoot(), 'playwright')
);

const initialPassword = 'PlatformT52E2E2026';
let backendProcess;
let frontendProcess;
let browser;
let apiContext;
let tempDir;

await fs.mkdir(artifactDir, { recursive: true });
await fs.rm(path.join(artifactDir, 'failure.txt'), { force: true });

try {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'zhangling-t52-browser-'));
  const backendPort = await reserveFreePort();
  const frontendPort = await reserveFreePort();
  const backendUrl = `http://127.0.0.1:${backendPort}`;
  const frontendUrl = `http://127.0.0.1:${frontendPort}`;

  backendProcess = startProcess(process.execPath, ['server/index.js'], backendRoot, {
    PORT: String(backendPort),
    HOST: '127.0.0.1',
    NODE_ENV: 'development',
    PRODUCTION_READINESS_REQUIRED: 'false',
    ZHANGLING_DEPLOYMENT_TARGET: 'local',
    STORAGE_DRIVER: 'sqlite',
    SQLITE_DATABASE_PATH: path.join(tempDir, 't52-e2e.sqlite'),
    UPLOAD_ROOT: path.join(tempDir, 'uploads'),
    PLATFORM_ADMIN_USERNAME: 'platform_t52',
    PLATFORM_ADMIN_INITIAL_PASSWORD: initialPassword,
    TOKEN_SECRET: 't52-browser-e2e-secret-not-for-production',
    RESET_INITIAL_PASSWORDS_ON_STARTUP: 'true',
    API_EXECUTION_ENABLED: 'false',
    PROVIDER_EXECUTION_ENV: 'sandbox',
    MODEL_PROVIDER: 'disabled',
    MODEL_GATEWAY_ENABLED: 'false',
    TASK_STATE_V2_CAPABILITY_WHITELIST: '',
    LOG_LEVEL: 'warn'
  });
  await waitForHttp(`${backendUrl}/health/live`, backendProcess, 'backend');

  frontendProcess = startProcess(process.execPath, ['scripts/dev-server.mjs'], frontendRoot, {
    FRONTEND_PORT: String(frontendPort),
    FRONTEND_HOST: '127.0.0.1',
    BACKEND_ORIGIN: backendUrl,
    NODE_ENV: 'development'
  });
  await waitForHttp(`${frontendUrl}/login`, frontendProcess, 'frontend', 60000);

  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  await login(page, frontendUrl);
  await enterWorkspaceIfNeeded(page, { expectedPath: '/app/platform' });
  await page.waitForURL((url) => url.pathname.startsWith('/app/platform'), { timeout: 30000 });

  apiContext = await playwrightRequest.newContext({ baseURL: frontendUrl });
  const platformUser = await apiLogin(apiContext, 'platform_t52', initialPassword);
  await api(apiContext, platformUser.token, '/api/platform/tenants/upsert', {
    organizationId: 'org_t52_internal_pilot',
    name: 'T52 内部试点机构'
  });

  await page.reload({ waitUntil: 'domcontentloaded' });
  await selectWorkspace(page, 'audit');
  await page.locator('.t84-advanced-audit summary').click();
  await page.locator('[data-action="platform-open-advanced-governance"]').click();
  await page.getByRole('heading', { name: '内部演练记录', exact: true }).waitFor({ state: 'visible' });
  await page.getByLabel('选择试点机构').selectOption('org_t52_internal_pilot');
  await page.getByRole('button', { name: '生成状态体检', exact: true }).click();
  await page.getByText('暂不进入内部试点', { exact: true }).waitFor({ state: 'visible' });
  await page.getByText('缺少可对照任务', { exact: true }).waitFor({ state: 'visible' });
  assert.equal(await page.getByText('启用生产', { exact: false }).count(), 0);
  await assertNoHorizontalOverflow(page);
  await hideDevelopmentTools(page);
  await page.screenshot({
    path: path.join(artifactDir, 't52-pilot-blocked-1440x900.png'),
    fullPage: false
  });

  await page.setViewportSize({ width: 1280, height: 720 });
  await page.getByRole('button', { name: '运行安全演练', exact: true }).click();
  await page.getByText('AI 不能成为任务责任人', { exact: true }).waitFor({ state: 'visible' });
  await page.getByText('演练完成不代表允许生产启用。', { exact: true }).waitFor({ state: 'visible' });
  assert.equal(await page.getByText('未通过', { exact: true }).count(), 0);
  await assertNoHorizontalOverflow(page);
  await page.getByRole('heading', { name: '安全演练', exact: true }).evaluate(
    (element) => element.scrollIntoView({ block: 'center' })
  );
  await hideDevelopmentTools(page);
  await page.screenshot({
    path: path.join(artifactDir, 't52-pilot-rehearsal-1280x720.png'),
    fullPage: false
  });

  await page.route('**/api/platform/task-state-pilot/report', (route) => route.fulfill({
    status: 503,
    contentType: 'application/json',
    body: JSON.stringify({ error: 'SYSTEM_CAPACITY_BUSY', message: '系统繁忙，请稍后重试。' })
  }));
  await page.getByLabel('业务辅助能力').selectOption('invoice_processing');
  await page.getByRole('button', { name: '生成状态体检', exact: true }).click();
  await page.getByText('状态体检未完成', { exact: true }).waitFor({ state: 'visible' });

  await page.unroute('**/api/platform/task-state-pilot/report');
  await page.route('**/api/platform/task-state-pilot/report', (route) => route.fulfill({
    status: 403,
    contentType: 'application/json',
    body: JSON.stringify({ error: 'PERMISSION_DENIED', message: '仅平台超级管理员可以访问' })
  }));
  await page.getByLabel('业务辅助能力').selectOption('risk_monitoring');
  await page.getByRole('button', { name: '生成状态体检', exact: true }).click();
  await page.getByText('当前账号无权查看内部试点', { exact: true }).waitFor({ state: 'visible' });

  await fs.writeFile(path.join(artifactDir, 'evidence.json'), `${JSON.stringify({
    ok: true,
    browser: 'chromium',
    workspace: 'platform',
    realBackendReportAndRehearsal: true,
    productionSuccessSimulated: false,
    externalExecutionEnabled: false,
    accountingWriteEnabled: false,
    scenarios: ['blocked_report', 'safe_rehearsal', 'request_failure', 'permission_denied'],
    viewports: ['1440x900', '1280x720']
  }, null, 2)}\n`);

  console.log(`T52 task state pilot browser E2E passed: 4/4\nEvidence: ${artifactDir}`);
} catch (error) {
  await fs.writeFile(
    path.join(artifactDir, 'failure.txt'),
    `${error?.stack || error}\n${processDiagnostics()}\n`
  ).catch(() => {});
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

async function login(page, frontendUrl) {
  await page.goto(`${frontendUrl}/login`, { waitUntil: 'domcontentloaded' });
  await page.waitForLoadState('networkidle');
  const captchaImage = page.getByRole('img', { name: '登录验证码' });
  const currentCaptchaImage = await captchaImage.getAttribute('src');
  assert.ok(currentCaptchaImage);
  await page.locator('input[name="account"]').fill('platform_t52');
  await page.locator('input[name="password"]').fill(initialPassword);
  await page.locator('input[name="captchaCode"]').fill(readCaptchaCode(currentCaptchaImage));
  const response = page.waitForResponse((candidate) => candidate.request().method() === 'POST' && candidate.url().includes('/api/auth/login'));
  await page.getByRole('button', { name: '登录' }).click();
  assert.equal((await response).ok(), true);
}

async function apiLogin(request, username, accountPassword) {
  const response = await request.get('/api/auth/captcha');
  const challenge = await response.json();
  return (await api(request, null, '/api/auth/login', {
    username,
    password: accountPassword,
    captchaId: challenge.captchaId,
    captchaCode: readCaptchaCode(challenge.image)
  })).user;
}

async function api(request, token, requestPath, body = null, method = 'POST') {
  const response = await request.fetch(requestPath, {
    method,
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    data: body ?? undefined
  });
  const payload = await response.json().catch(async () => ({ raw: await response.text() }));
  if (!response.ok()) throw new Error(`${requestPath}: ${response.status()} ${JSON.stringify(payload)}`);
  return payload;
}

async function selectWorkspace(page, target) {
  const primary = page.locator(`[data-navigation-level="primary"] [data-navigation-targets~="${target}"]`);
  await primary.click();
  const secondary = page.locator(`[data-navigation-level="secondary"] [data-workspace-id="${target}"]`);
  await secondary.click();
}

async function assertNoHorizontalOverflow(page) {
  const overflow = await page.evaluate(() => ({
    width: document.documentElement.clientWidth,
    scrollWidth: document.documentElement.scrollWidth
  }));
  assert.ok(overflow.scrollWidth <= overflow.width + 1, `horizontal overflow: ${JSON.stringify(overflow)}`);
}

async function hideDevelopmentTools(page) {
  await page.evaluate(() => {
    for (const element of document.querySelectorAll('nextjs-portal, [data-next-badge-root]')) {
      element.remove();
    }
  });
}

function resolvePlaywrightRoot() {
  const candidates = [
    process.env.PLAYWRIGHT_NODE_MODULES,
    ...(process.env.NODE_PATH || '').split(path.delimiter),
    path.join(workspaceRoot, 'node_modules'),
    process.env.PLAYWRIGHT_FALLBACK_MODULES
  ].filter(Boolean);
  const found = candidates.find((candidate) => existsSync(path.join(candidate, 'playwright/package.json')));
  if (!found) throw new Error('Playwright runtime is not available.');
  return found;
}

function startProcess(command, args, cwd, environment) {
  const output = [];
  const child = spawn(command, args, {
    cwd,
    env: { ...process.env, ...environment },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  child.stdout.on('data', (chunk) => output.push(String(chunk)));
  child.stderr.on('data', (chunk) => output.push(String(chunk)));
  child.output = output;
  return child;
}

async function waitForHttp(url, child, label, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`${label} exited: ${child.output.slice(-20).join('')}`);
    try {
      const response = await fetch(url);
      if (response.ok) return;
    } catch {
      // The isolated process is still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`${label} did not become ready: ${child.output.slice(-20).join('')}`);
}

async function reserveFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => resolve(address.port));
    });
  });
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

function processDiagnostics() {
  return [
    '--- backend ---',
    ...(backendProcess?.output || []).slice(-30),
    '--- frontend ---',
    ...(frontendProcess?.output || []).slice(-30)
  ].join('\n');
}
