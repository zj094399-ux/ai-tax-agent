import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readCaptchaCode } from '../../backend/tests/helpers/login-captcha.js';
import { enterWorkspaceIfNeeded } from '../../backend/tests/helpers/workspace-navigation.js';

const require = createRequire(import.meta.url);
const frontendRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const workspaceRoot = path.resolve(frontendRoot, '../..');
const backendRoot = path.join(workspaceRoot, 'apps/backend');
const artifactDir = process.env.E2E_ARTIFACT_DIR || path.join(workspaceRoot, 'docs/reports/t60-browser-evidence');
const nextEnvPath = path.join(frontendRoot, 'next-env.d.ts');
const originalNextEnv = await fs.readFile(nextEnvPath).catch((error) => error?.code === 'ENOENT' ? null : Promise.reject(error));
const { chromium, request: playwrightRequest } = require(path.join(resolvePlaywrightRoot(), 'playwright'));

if (!process.env.POSTGRES_HOST || !process.env.POSTGRES_DB || !process.env.POSTGRES_USER || !process.env.POSTGRES_PASSWORD) {
  throw new Error('T60_BROWSER_POSTGRES_REQUIRED');
}

const passwords = {
  adminInitial: 'AdminT60Browser2026',
  admin: 'AdminT60BrowserFinal2026',
  reviewer: 'ReviewerT60Browser2026',
  platformInitial: 'PlatformT60Browser2026',
  platform: 'PlatformT60BrowserFinal2026'
};
let backendProcess;
let frontendProcess;
let browser;
let apiContext;

await fs.mkdir(artifactDir, { recursive: true });
await fs.rm(path.join(artifactDir, 'failure.txt'), { force: true });

try {
  const backendPort = await reserveFreePort();
  const frontendPort = await reserveFreePort();
  const backendUrl = `http://127.0.0.1:${backendPort}`;
  const frontendUrl = `http://127.0.0.1:${frontendPort}`;
  const postgresEnv = {
    POSTGRES_HOST: process.env.POSTGRES_HOST, POSTGRES_PORT: process.env.POSTGRES_PORT || '5432',
    POSTGRES_DB: process.env.POSTGRES_DB, POSTGRES_USER: process.env.POSTGRES_USER, POSTGRES_PASSWORD: process.env.POSTGRES_PASSWORD
  };
  const selfHostedEnv = {
    ...postgresEnv,
    SELF_HOSTED_TENANT_ID: 'tenant_t60_browser', SELF_HOSTED_TENANT_NAME: 'T60 专业治理验收机构',
    SELF_HOSTED_ENTERPRISE_ID: 'enterprise_t60_browser', SELF_HOSTED_ENTERPRISE_NAME: 'T60 验收企业',
    SELF_HOSTED_ADMIN_USERNAME: 'admin_t60', SELF_HOSTED_ADMIN_INITIAL_PASSWORD: passwords.adminInitial,
    SELF_HOSTED_CUSTOMER_USERNAME: 'customer_t60', SELF_HOSTED_CUSTOMER_INITIAL_PASSWORD: 'CustomerT60Browser2026',
    PLATFORM_ADMIN_USERNAME: 'platform_t60', PLATFORM_ADMIN_INITIAL_PASSWORD: passwords.platformInitial
  };
  backendProcess = startProcess(process.execPath, ['server/index.js'], backendRoot, {
    PORT: String(backendPort), HOST: '127.0.0.1', NODE_ENV: 'development',
    STORAGE_DRIVER: 'postgres', PRODUCTION_READINESS_REQUIRED: 'false', ZHANGLING_DEPLOYMENT_TARGET: 'local',
    ...postgresEnv,
    ADMIN_INITIAL_PASSWORD: passwords.adminInitial, PLATFORM_ADMIN_USERNAME: 'platform_t60', PLATFORM_ADMIN_INITIAL_PASSWORD: passwords.platformInitial,
    TOKEN_SECRET: 't60-browser-only-secret', RESET_INITIAL_PASSWORDS_ON_STARTUP: 'true',
    API_EXECUTION_ENABLED: 'false', PROVIDER_EXECUTION_ENV: 'sandbox', MODEL_PROVIDER: 'disabled', MODEL_GATEWAY_ENABLED: 'false',
    UPLOAD_ROOT: path.join(workspaceRoot, '.tmp-t60-browser-uploads'), LOG_LEVEL: 'warn'
  });
  await waitForHttp(`${backendUrl}/health/live`, backendProcess, 'backend', 60000);
  const initialized = spawnSync(process.execPath, ['scripts/init-self-hosted-tenant.mjs'], {
    cwd: backendRoot,
    env: { ...process.env, ...selfHostedEnv },
    encoding: 'utf8'
  });
  if (initialized.status !== 0) throw new Error(`self-hosted initialization failed: ${initialized.stderr}`);
  frontendProcess = startProcess(process.execPath, ['scripts/dev-server.mjs'], frontendRoot, {
    FRONTEND_PORT: String(frontendPort), FRONTEND_HOST: '127.0.0.1', BACKEND_ORIGIN: backendUrl, NODE_ENV: 'development'
  });
  await waitForHttp(`${frontendUrl}/login`, frontendProcess, 'frontend', 60000);

  apiContext = await playwrightRequest.newContext({ baseURL: frontendUrl });
  const adminInitial = await apiLogin(apiContext, 'admin_t60', passwords.adminInitial);
  const admin = (await api(apiContext, adminInitial.token, '/api/auth/change-password', { newPassword: passwords.admin, confirmPassword: passwords.admin })).user;
  const platformInitial = await apiLogin(apiContext, 'platform_t60', passwords.platformInitial);
  await api(apiContext, platformInitial.token, '/api/auth/change-password', { newPassword: passwords.platform, confirmPassword: passwords.platform });
  await api(apiContext, admin.token, '/api/operators', {
    username: 'reviewer_t60', name: '独立发布人', initialPassword: passwords.reviewer,
    position: 'admin', positionLabel: '专业治理发布人'
  });

  browser = await chromium.launch({ headless: true });
  const adminContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const adminPage = await adminContext.newPage();
  await login(adminPage, frontendUrl, 'admin_t60', passwords.admin);
  await enterWorkspaceIfNeeded(adminPage, { workspace: 'admin', expectedPath: '/app/internal/org-admin' });
  await selectWorkspace(adminPage, 'knowledge');
  await adminPage.locator('[data-testid="professional-governance-center"]').waitFor({ state: 'visible' });
  await adminPage.getByRole('button', { name: '年度任务', exact: true }).click();
  await adminPage.getByLabel('选择标准套件').selectOption('enterprise_income_tax_settlement');
  assert.equal(await adminPage.locator('[data-configuration-mode="catalog-selection"] textarea').count(), 0);
  await adminPage.getByRole('button', { name: '保存草稿', exact: true }).click();
  await adminPage.getByText('年度任务草稿已保存。', { exact: true }).waitFor({ state: 'visible' });
  await adminPage.getByRole('button', { name: '提交独立审核', exact: true }).click();
  await adminPage.getByText('已提交独立审核。', { exact: true }).waitFor({ state: 'visible' });
  await assertNoHorizontalOverflow(adminPage);
  await hideDevelopmentTools(adminPage);
  await adminPage.screenshot({ path: path.join(artifactDir, 't60-agency-professional-1440x900.png'), fullPage: false });

  const reviewerContext = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  const reviewerPage = await reviewerContext.newPage();
  reviewerPage.on('dialog', (dialog) => dialog.accept());
  await login(reviewerPage, frontendUrl, 'reviewer_t60', passwords.reviewer);
  await enterWorkspaceIfNeeded(reviewerPage, { workspace: 'admin', expectedPath: '/app/internal/org-admin' });
  await selectWorkspace(reviewerPage, 'knowledge');
  await reviewerPage.getByRole('button', { name: '年度任务', exact: true }).click();
  await reviewerPage.locator('article').getByText('企业所得税汇算清缴', { exact: true }).first().waitFor({ state: 'visible' });
  await reviewerPage.getByRole('button', { name: '确认发布', exact: true }).click();
  await reviewerPage.getByText('已通过独立审核并发布。', { exact: true }).waitFor({ state: 'visible' });
  await assertNoHorizontalOverflow(reviewerPage);
  await hideDevelopmentTools(reviewerPage);
  await reviewerPage.screenshot({ path: path.join(artifactDir, 't60-agency-published-1280x720.png'), fullPage: false });

  const platformContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const platformPage = await platformContext.newPage();
  await login(platformPage, frontendUrl, 'platform_t60', passwords.platform);
  await enterWorkspaceIfNeeded(platformPage, { workspace: 'platform', expectedPath: '/app/platform' });
  await selectWorkspace(platformPage, 'ai');
  await platformPage.locator('[data-testid="platform-professional-quality"]').waitFor({ state: 'visible' });
  await platformPage.getByText('本页只展示跨机构聚合结果', { exact: false }).waitFor({ state: 'visible' });
  await assertNoHorizontalOverflow(platformPage);
  await hideDevelopmentTools(platformPage);
  await platformPage.screenshot({ path: path.join(artifactDir, 't60-platform-aggregate-1440x900.png'), fullPage: false });

  await fs.writeFile(path.join(artifactDir, 'evidence.json'), `${JSON.stringify({
    ok: true, browser: 'chromium', storage: 'real_postgresql', productionSuccessSimulated: false,
    accountingWriteEnabled: false, externalExecutionEnabled: false, independentPublisherVerified: true,
    platformAggregateOnly: true, customerAccountingDrilldown: false,
    scenarios: ['draft', 'submit_independent_review', 'publish_confirmation', 'aggregate_privacy_boundary'],
    viewports: ['1440x900', '1280x720']
  }, null, 2)}\n`);
  console.log(`T60 professional governance browser E2E passed: 4/4\nEvidence: ${artifactDir}`);
} catch (error) {
  await fs.writeFile(path.join(artifactDir, 'failure.txt'), `${error?.stack || error}\n${diagnostics()}\n`).catch(() => {});
  throw error;
} finally {
  await apiContext?.dispose().catch(() => {});
  await browser?.close().catch(() => {});
  await stopProcess(frontendProcess);
  await stopProcess(backendProcess);
  if (originalNextEnv === null) await fs.rm(nextEnvPath, { force: true }); else await fs.writeFile(nextEnvPath, originalNextEnv);
  await fs.rm(path.join(workspaceRoot, '.tmp-t60-browser-uploads'), { recursive: true, force: true });
}

async function login(page, frontendUrl, username, password) {
  await page.goto(`${frontendUrl}/login`, { waitUntil: 'domcontentloaded' });
  await page.waitForLoadState('networkidle');
  const captchaImage = page.getByRole('img', { name: '登录验证码' });
  const currentCaptchaImage = await captchaImage.getAttribute('src');
  assert.ok(currentCaptchaImage);
  await page.locator('input[name="account"]').fill(username);
  await page.locator('input[name="password"]').fill(password);
  await page.locator('input[name="captchaCode"]').fill(readCaptchaCode(currentCaptchaImage));
  const loginResponse = page.waitForResponse((response) => response.request().method() === 'POST' && response.url().includes('/api/auth/login'));
  await page.getByRole('button', { name: '登录' }).click();
  const response = await loginResponse;
  if (!response.ok()) throw new Error(`UI login failed: ${response.status()} ${await response.text()}`);
}

async function apiLogin(request, username, password) {
  const challenge = await (await request.get('/api/auth/captcha')).json();
  return (await api(request, null, '/api/auth/login', { username, password, captchaId: challenge.captchaId, captchaCode: readCaptchaCode(challenge.image) })).user;
}
async function api(request, token, requestPath, body) {
  const response = await request.post(requestPath, { headers: token ? { Authorization: `Bearer ${token}` } : {}, data: body });
  const payload = await response.json().catch(async () => ({ raw: await response.text() }));
  if (!response.ok()) throw new Error(`${requestPath}: ${response.status()} ${JSON.stringify(payload)}`);
  return payload;
}
async function assertNoHorizontalOverflow(page) {
  const size = await page.evaluate(() => ({ width: document.documentElement.clientWidth, scrollWidth: document.documentElement.scrollWidth }));
  assert.ok(size.scrollWidth <= size.width + 1, `horizontal overflow: ${JSON.stringify(size)}`);
}

async function selectWorkspace(page, target) {
  const primary = page.locator(`[data-navigation-level="primary"] [data-navigation-targets~="${target}"]`);
  await primary.click();
  const secondary = page.locator(`[data-navigation-level="secondary"] [data-workspace-id="${target}"]`);
  await secondary.click();
}
async function hideDevelopmentTools(page) { await page.evaluate(() => document.querySelectorAll('nextjs-portal').forEach((node) => node.remove())); }
function startProcess(command, args, cwd, env) {
  const output = [];
  const child = spawn(command, args, { cwd, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  child.output = output;
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { output.push(chunk.toString()); if (output.length > 300) output.shift(); });
  return child;
}
async function stopProcess(child) {
  if (!child || child.exitCode !== null) return;
  child.kill('SIGTERM');
  await Promise.race([new Promise((resolve) => child.once('exit', resolve)), new Promise((resolve) => setTimeout(resolve, 3000))]);
  if (child.exitCode === null) child.kill('SIGKILL');
}
async function waitForHttp(url, handle, label, timeout = 30000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (handle.exitCode !== null) throw new Error(`${label} exited early:\n${handle.output.join('')}`);
    try { const response = await fetch(url); if (response.ok) return; } catch {}
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`${label} did not become ready:\n${handle.output.join('')}`);
}
async function reserveFreePort() {
  return new Promise((resolve, reject) => { const server = net.createServer(); server.unref(); server.on('error', reject); server.listen(0, '127.0.0.1', () => { const address = server.address(); const port = typeof address === 'object' && address ? address.port : null; server.close(() => port ? resolve(port) : reject(new Error('free port unavailable'))); }); });
}
function resolvePlaywrightRoot() {
  for (const candidate of [process.env.PLAYWRIGHT_NODE_MODULES, ...(process.env.NODE_PATH || '').split(path.delimiter), path.join(workspaceRoot, 'node_modules'), process.env.PLAYWRIGHT_FALLBACK_MODULES].filter(Boolean)) {
    if (existsSync(path.join(candidate, 'playwright/package.json'))) return candidate;
  }
  throw new Error('Playwright runtime is not available.');
}
function diagnostics() { return [backendProcess ? `backend:\n${backendProcess.output.join('')}` : '', frontendProcess ? `frontend:\n${frontendProcess.output.join('')}` : ''].filter(Boolean).join('\n'); }
