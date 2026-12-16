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
  || path.join(workspaceRoot, 'docs/reports/t53-browser-evidence');
const nextEnvPath = path.join(frontendRoot, 'next-env.d.ts');
const originalNextEnv = await fs.readFile(nextEnvPath).catch((error) => {
  if (error?.code === 'ENOENT') return null;
  throw error;
});
const { chromium, request: playwrightRequest } = require(
  path.join(resolvePlaywrightRoot(), 'playwright')
);

const initialPassword = 'PlatformT53E2E2026';
let backendProcess;
let frontendProcess;
let browser;
let apiContext;
let tempDir;

await fs.mkdir(artifactDir, { recursive: true });
await fs.rm(path.join(artifactDir, 'failure.txt'), { force: true });

try {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'zhangling-t53-browser-'));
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
    SQLITE_DATABASE_PATH: path.join(tempDir, 't53-e2e.sqlite'),
    UPLOAD_ROOT: path.join(tempDir, 'uploads'),
    PLATFORM_ADMIN_USERNAME: 'platform_t53',
    PLATFORM_ADMIN_INITIAL_PASSWORD: initialPassword,
    TOKEN_SECRET: 't53-browser-e2e-secret-not-for-production',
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
  const platformUser = await apiLogin(apiContext, 'platform_t53', initialPassword);
  await api(apiContext, platformUser.token, '/api/platform/tenants/upsert', {
    organizationId: 'org_t53_internal_pilot',
    name: 'T53 内部试点机构'
  });

  await page.reload({ waitUntil: 'domcontentloaded' });
  await selectWorkspace(page, 'audit');
  await page.getByRole('heading', { name: '功能灰度与机构白名单', exact: true }).waitFor({ state: 'visible' });
  await page.getByRole('button', { name: '新建灰度', exact: true }).first().click();
  await page.getByLabel('业务功能').selectOption('task_state_v2_bookkeeping_preparation');
  await assertV2PilotScope(page);
  await page.getByLabel('灰度名称').fill('T53 做账准备状态试点');
  await page.getByLabel('灰度原因').fill('仅验证单机构新任务的多维状态，不办理真实业务。');
  await page.getByRole('radio', { name: 'T53 内部试点机构' }).check();
  await page.getByRole('button', { name: '保存草稿', exact: true }).click();
  await page.getByText('灰度草稿已由服务端保存。', { exact: true }).waitFor({ state: 'visible' });

  await page.getByRole('button', { name: '校验', exact: true }).click();
  await page.getByText('灰度范围和安全边界校验通过。', { exact: true }).waitFor({ state: 'visible' });
  await page.getByRole('button', { name: '提交审核', exact: true }).click();
  await page.getByText('灰度计划已提交，等待另一名管理员发布。', { exact: true }).waitFor({ state: 'visible' });
  await page.getByText('待另一名管理员发布', { exact: true }).first().waitFor({ state: 'visible' });
  await assertNoHorizontalOverflow(page);

  const publishButton = page.getByRole('button', { name: '等待另一名管理员', exact: true });
  assert.equal(await publishButton.isDisabled(), true);
  await page.getByText('当前账号是灰度创建人', { exact: false }).waitFor({ state: 'visible' });
  await hideDevelopmentTools(page);
  await page.screenshot({
    path: path.join(artifactDir, 't53-publish-confirmation-1440x900.png'),
    fullPage: false
  });

  const report = await api(
    apiContext,
    platformUser.token,
    '/api/platform/task-state-pilot/report',
    {
      organizationId: 'org_t53_internal_pilot',
      capabilityId: 'bookkeeping_preparation'
    }
  );
  assert.equal(report.internalPilotEnrollment, 'inactive');
  assert.equal(report.capabilityWhitelist, 'empty');
  assert.equal(report.externalExecutionEnabled, false);
  assert.equal(report.accountingWriteEnabled, false);

  const rollouts = await api(apiContext, platformUser.token, '/api/platform/rollouts/list', {});
  const rollout = rollouts.rollouts.find((item) => item.name === 'T53 做账准备状态试点');
  assert.equal(rollout?.status, 'pending_review');
  assert.deepEqual(rollout?.organizationIds, ['org_t53_internal_pilot']);
  assert.equal(rollout?.taskStateV2CapabilityId, 'bookkeeping_preparation');

  await page.setViewportSize({ width: 1280, height: 720 });
  await page.locator('.t84-advanced-audit summary').click();
  await page.locator('[data-action="platform-open-advanced-governance"]').click();
  await page.getByLabel('选择试点机构').selectOption('org_t53_internal_pilot');
  await page.getByRole('button', { name: '生成状态体检', exact: true }).click();
  await page.getByText('尚未启用内部试点', { exact: true }).waitFor({ state: 'visible' });
  await page.getByText('当前仅可查看聚合状态和运行安全演练，不会改变任何任务。', { exact: true }).waitFor({ state: 'visible' });
  await assertNoHorizontalOverflow(page);
  await hideDevelopmentTools(page);
  await page.screenshot({
    path: path.join(artifactDir, 't53-enrollment-inactive-1280x720.png'),
    fullPage: false
  });

  await fs.writeFile(path.join(artifactDir, 'evidence.json'), `${JSON.stringify({
    ok: true,
    browser: 'chromium',
    workspace: 'platform',
    realBackendDraftAndSubmit: true,
    selfPublishDenied: true,
    independentPublisherRequired: true,
    productionSuccessSimulated: false,
    internalPilotEnrollment: 'inactive',
    externalExecutionEnabled: false,
    accountingWriteEnabled: false,
    scenarios: ['single_tenant_scope', 'draft_validation', 'submit_review', 'self_publish_denied', 'inactive_observation'],
    viewports: ['1440x900', '1280x720']
  }, null, 2)}\n`);

  console.log(`T53 controlled V2 pilot browser E2E passed: 5/5\nEvidence: ${artifactDir}`);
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

async function assertV2PilotScope(page) {
  const scope = page.getByLabel('发布范围');
  assert.equal(await scope.inputValue(), 'whitelist');
  assert.equal(await scope.isDisabled(), true);
  assert.equal(await scope.locator('option[value="all"]').count(), 0);
  await page.getByText('V2 内部试点必须且只能选择一个机构，且机构必须处于启用状态。', { exact: true }).waitFor({ state: 'visible' });
  await page.getByText('只影响发布后新创建的任务', { exact: false }).waitFor({ state: 'visible' });
  await page.getByText('不会启用外部服务', { exact: false }).waitFor({ state: 'visible' });
}

async function login(page, frontendUrl) {
  await page.goto(`${frontendUrl}/login`, { waitUntil: 'domcontentloaded' });
  await page.waitForLoadState('networkidle');
  const captchaImage = page.getByRole('img', { name: '登录验证码' });
  const currentCaptchaImage = await captchaImage.getAttribute('src');
  assert.ok(currentCaptchaImage);
  await page.locator('input[name="account"]').fill('platform_t53');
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
