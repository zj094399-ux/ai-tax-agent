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

const require = createRequire(import.meta.url);
const frontendRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const workspaceRoot = path.resolve(frontendRoot, '../..');
const backendRoot = path.join(workspaceRoot, 'apps/backend');
const playwrightRoot = resolvePlaywrightRoot();
const { chromium, request: playwrightRequest } = require(path.join(playwrightRoot, 'playwright'));
const artifactDir = process.env.E2E_ARTIFACT_DIR || path.join(os.tmpdir(), 'zhangling-t81-credit-ui-evidence');
const nextEnvPath = path.join(frontendRoot, 'next-env.d.ts');
const originalNextEnv = await fs.readFile(nextEnvPath).catch((error) => error?.code === 'ENOENT' ? null : Promise.reject(error));
const passwords = {
  customer: 'CustomerT81E2E2026',
  service: 'ServiceT81E2E2026',
  admin: 'AdminT81E2E2026',
  platform: 'PlatformT81E2E2026'
};

let backendProcess;
let frontendProcess;
let apiContext;
let browser;
let tempDir;
const pageErrors = [];

try {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'zhangling-t81-credit-ui-'));
  await fs.mkdir(artifactDir, { recursive: true });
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
    SQLITE_DATABASE_PATH: path.join(tempDir, 't81-credit-ui.sqlite'),
    CUSTOMER_INITIAL_PASSWORD: passwords.customer,
    SERVICE_INITIAL_PASSWORD: passwords.service,
    ADMIN_INITIAL_PASSWORD: passwords.admin,
    PLATFORM_ADMIN_USERNAME: 'platform_admin',
    PLATFORM_ADMIN_INITIAL_PASSWORD: passwords.platform,
    RESET_INITIAL_PASSWORDS_ON_STARTUP: 'true',
    TOKEN_SECRET: 't81-credit-ui-secret-not-for-production',
    API_EXECUTION_ENABLED: 'false',
    PROVIDER_EXECUTION_ENV: 'sandbox',
    MODEL_PROVIDER: 'disabled',
    MODEL_GATEWAY_ENABLED: 'false',
    LOG_LEVEL: 'error'
  });
  await waitForHttp(`${backendUrl}/health/live`, backendProcess, 'backend');
  frontendProcess = startProcess(process.execPath, ['scripts/dev-server.mjs'], frontendRoot, {
    FRONTEND_PORT: String(frontendPort),
    FRONTEND_HOST: '127.0.0.1',
    BACKEND_ORIGIN: backendUrl,
    NODE_ENV: 'development'
  });
  await waitForHttp(`${frontendUrl}/login`, frontendProcess, 'frontend', 60000);

  apiContext = await playwrightRequest.newContext({ baseURL: frontendUrl });
  const admin = await apiLogin(apiContext, 'admin', passwords.admin);
  const service = await apiLogin(apiContext, 'service', passwords.service);
  const organizationId = service.organizationId;
  assert.ok(organizationId, 'service fixture must expose trusted organization id');

  browser = await chromium.launch({ headless: true });

  const platformPage = await login(browser, frontendUrl, 'platform_admin', passwords.platform, '/app/platform');
  await platformPage.getByRole('button', { name: '商业化', exact: true }).click();
  const planManager = platformPage.locator('[data-testid="platform-plan-manager"]');
  await planManager.getByRole('button', { name: '新增套餐', exact: true }).click();
  await platformPage.locator('[data-testid="formal-plan-tier-select"]').selectOption('Pro');
  await platformPage.locator('[data-testid="formal-plan-organization-select"]').selectOption(organizationId);
  await assertInputValue(platformPage, '每个滚动周期积分', '5000');
  await platformPage.getByRole('button', { name: '保存套餐', exact: true }).click();
  await planManager.getByText('Pro', { exact: true }).waitFor({ state: 'visible' });

  const platformCenter = platformPage.locator('[data-testid="platform-credit-center"]');
  await platformCenter.waitFor({ state: 'visible' });
  await platformCenter.getByText('机构积分', { exact: true }).waitFor({ state: 'visible' });
  await platformCenter.getByText('Pro', { exact: false }).first().waitFor({ state: 'visible' });
  await platformCenter.getByText('5000', { exact: true }).first().waitFor({ state: 'visible' });
  await planManager.getByRole('button', { name: '编辑', exact: true }).first().click();
  await assertLocatorValue(platformPage.locator('[data-testid="formal-plan-tier-select"]'), 'Pro');
  await assertLocatorValue(platformPage.locator('[data-testid="formal-plan-organization-select"]'), organizationId);
  await assertInputValue(platformPage, '每个滚动周期积分', '5000');
  await assertInputValue(platformPage, '财税人员上限', '5');
  await assertInputValue(platformPage, '企业客户上限', '100');
  assert.equal(await platformPage.getByLabel('周期积分不结转（平台冻结规则）').isDisabled(), true);
  await platformPage.getByRole('button', { name: '取消', exact: true }).click();
  await platformCenter.getByLabel('补充原因').fill('正式运营额度补充');
  await platformCenter.getByRole('button', { name: '确认补充', exact: true }).click();
  await platformCenter.getByText('已补充 100 积分。', { exact: true }).waitFor({ state: 'visible' });
  await platformCenter.getByText('5100', { exact: true }).first().waitFor({ state: 'visible' });
  await assertNoHorizontalOverflow(platformPage);
  await platformPage.screenshot({ path: path.join(artifactDir, 'platform-credit-center.png'), fullPage: true });

  await api(apiContext, admin.token, '/api/org/credits/user-limit', { userId: service.id, limit: 20 });

  const organizationProviderCostRequests = [];
  const adminPage = await login(browser, frontendUrl, 'admin', passwords.admin, '/app/internal/org-admin', 'admin', (page) => {
    page.on('request', (request) => {
      if (request.url().includes('/api/org/provider-costs/list')) organizationProviderCostRequests.push(request.url());
    });
  });
  await adminPage.locator('[data-workspace-id="billing"]').click();
  const orgCenter = adminPage.locator('[data-testid="organization-credit-center"]');
  await orgCenter.waitFor({ state: 'visible' });
  await orgCenter.getByText('当前套餐', { exact: true }).waitFor({ state: 'visible' });
  await orgCenter.getByText('Pro', { exact: true }).waitFor({ state: 'visible' });
  await orgCenter.getByText('人员任务上限', { exact: true }).waitFor({ state: 'visible' });
  await orgCenter.getByText('企业归属', { exact: true }).first().waitFor({ state: 'visible' });
  await orgCenter.getByText('操作人', { exact: true }).first().waitFor({ state: 'visible' });
  assert.doesNotMatch(await orgCenter.innerText(), /外部供应商成本|累计外部成本|机构成本事实/);
  assert.deepEqual(organizationProviderCostRequests, [], 'organization surface must not request provider costs');
  await assertNoHorizontalOverflow(adminPage);
  await adminPage.screenshot({ path: path.join(artifactDir, 'organization-credit-center.png'), fullPage: true });

  const servicePage = await login(browser, frontendUrl, 'service', passwords.service, '/app/internal', 'workbench');
  const ownSummary = servicePage.locator('[data-testid="operator-credit-summary"]');
  await ownSummary.waitFor({ state: 'visible' });
  await ownSummary.locator('summary').click();
  await ownSummary.getByText('本人上限', { exact: true }).waitFor({ state: 'visible' });
  await ownSummary.getByText('20', { exact: true }).first().waitFor({ state: 'visible' });
  assert.doesNotMatch(await ownSummary.innerText(), /机构余额|补充积分|外部供应商成本/);
  await servicePage.screenshot({ path: path.join(artifactDir, 'operator-own-credit-summary.png'), fullPage: false });

  const customerCreditRequests = [];
  const customerPage = await login(browser, frontendUrl, 'customer', passwords.customer, '/app/customer', null, (page) => {
    page.on('request', (request) => {
      if (request.url().includes('/credits/')) customerCreditRequests.push(request.url());
    });
  });
  await customerPage.waitForLoadState('networkidle');
  const customerText = await customerPage.locator('body').innerText();
  assert.doesNotMatch(customerText, /积分|余额|扣分|购买|credits?/i);
  assert.deepEqual(customerCreditRequests, [], 'customer surface must not request credit endpoints');
  await customerPage.setViewportSize({ width: 390, height: 844 });
  await assertNoHorizontalOverflow(customerPage);
  await customerPage.screenshot({ path: path.join(artifactDir, 'customer-credit-isolation-mobile.png'), fullPage: true });

  assert.deepEqual(pageErrors, [], `browser page errors: ${JSON.stringify(pageErrors)}`);
  console.log(`T81 credit UI E2E passed: platform, organization, operator and customer boundaries; evidence=${artifactDir}`);
} finally {
  await apiContext?.dispose().catch(() => {});
  await browser?.close().catch(() => {});
  await stopProcess(frontendProcess);
  await stopProcess(backendProcess);
  if (originalNextEnv === null) await fs.rm(nextEnvPath, { force: true });
  else await fs.writeFile(nextEnvPath, originalNextEnv);
  if (tempDir) await fs.rm(tempDir, { recursive: true, force: true });
}

async function login(browserInstance, baseUrl, username, password, expectedPath, workspace = null, beforeNavigate = null) {
  const context = await browserInstance.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  page.on('pageerror', (error) => pageErrors.push(`${username}: ${error?.stack || error}`));
  page.on('dialog', (dialog) => dialog.accept());
  if (beforeNavigate) beforeNavigate(page);
  await page.goto(`${baseUrl}/login`, { waitUntil: 'domcontentloaded' });
  await page.waitForLoadState('networkidle');
  const captchaImage = page.getByRole('img', { name: '登录验证码' });
  await captchaImage.waitFor({ state: 'visible' });
  const currentCaptchaImage = await captchaImage.getAttribute('src');
  assert.ok(currentCaptchaImage, `${username}: current captcha image is unavailable`);
  await page.locator('input[name="account"]').fill(username);
  await page.locator('input[name="password"]').fill(password);
  await page.locator('input[name="captchaCode"]').fill(readCaptchaCode(currentCaptchaImage));
  const loginButton = page.getByRole('button', { name: '登录', exact: true });
  await loginButton.waitFor({ state: 'visible' });
  await page.waitForFunction(() => {
    const button = document.querySelector('button[type="submit"]');
    return button instanceof HTMLButtonElement && !button.disabled;
  });
  const loginResponsePromise = page.waitForResponse((response) => (
    response.request().method() === 'POST'
      && response.url().includes('/api/auth/login')
  ));
  await loginButton.click();
  const loginResponse = await loginResponsePromise;
  if (!loginResponse.ok()) {
    throw new Error(`${username}: UI login failed ${loginResponse.status()} ${await loginResponse.text()}`);
  }
  if (workspace) {
    const choice = page.locator(`[data-workspace-option="${workspace}"]`);
    if (await choice.waitFor({ state: 'visible', timeout: 10000 }).then(() => true).catch(() => false)) await choice.click();
  }
  await page.waitForURL((url) => url.pathname.startsWith(expectedPath), { timeout: 30000 });
  await page.waitForLoadState('networkidle');
  return page;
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
  const payload = await response.json();
  if (!response.ok()) throw new Error(`${requestPath}: ${response.status()} ${JSON.stringify(payload)}`);
  return payload;
}

async function assertNoHorizontalOverflow(page) {
  const size = await page.evaluate(() => ({ width: document.documentElement.clientWidth, scrollWidth: document.documentElement.scrollWidth }));
  assert.ok(size.scrollWidth <= size.width + 1, `horizontal overflow: ${JSON.stringify(size)}`);
}

async function assertInputValue(page, label, value) {
  const input = page.getByLabel(label, { exact: true });
  await input.waitFor({ state: 'visible' });
  assert.equal(await input.inputValue(), value);
}

async function assertLocatorValue(locator, value) {
  await locator.waitFor({ state: 'visible' });
  assert.equal(await locator.inputValue(), value);
}

function resolvePlaywrightRoot() {
  const candidates = [
    process.env.PLAYWRIGHT_NODE_MODULES,
    ...(process.env.NODE_PATH || '').split(path.delimiter),
    path.join(workspaceRoot, 'node_modules'),
    process.env.PLAYWRIGHT_FALLBACK_MODULES
  ].filter(Boolean);
  const found = candidates.find((candidate) => existsSync(path.join(candidate, 'playwright/package.json')));
  if (!found) throw new Error('Playwright runtime is unavailable');
  return found;
}

function startProcess(command, args, cwd, environment) {
  const output = [];
  const child = spawn(command, args, { cwd, env: { ...process.env, ...environment }, stdio: ['ignore', 'pipe', 'pipe'] });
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
      if ((await fetch(url)).ok) return;
    } catch {}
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
  await Promise.race([new Promise((resolve) => child.once('exit', resolve)), new Promise((resolve) => setTimeout(resolve, 3000))]);
  if (child.exitCode === null) child.kill('SIGKILL');
}
