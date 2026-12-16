import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readCaptchaCode } from '../../backend/tests/helpers/login-captcha.js';

const require = createRequire(import.meta.url);
const frontendRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const workspaceRoot = path.resolve(frontendRoot, '../..');
const backendRoot = process.env.T74D_BACKEND_ROOT || path.join(workspaceRoot, 'apps/backend');
const artifactDir = process.env.E2E_ARTIFACT_DIR || path.join(workspaceRoot, 'docs/reports/t74d-browser-evidence');
const { chromium, request: playwrightRequest } = require('playwright');
const browserErrors = [];
const networkFailures = [];
const processes = [];
let browser;
let apiContext;
let tempDir;

await fs.mkdir(artifactDir, { recursive: true });
try {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 't74d-browser-'));
  const backendPort = await freePort();
  const frontendPort = await freePort();
  const backendUrl = `http://127.0.0.1:${backendPort}`;
  const frontendUrl = `http://127.0.0.1:${frontendPort}`;
  processes.push(start(process.execPath, ['server/index.js'], backendRoot, {
    PORT: String(backendPort), HOST: '127.0.0.1', NODE_ENV: 'development',
    STORAGE_DRIVER: 'sqlite', SQLITE_DATABASE_PATH: path.join(tempDir, 't74d.sqlite'),
    ADMIN_INITIAL_PASSWORD: 'AdminT74DBrowser2026',
    PLATFORM_ADMIN_USERNAME: 'platform',
    PLATFORM_ADMIN_INITIAL_PASSWORD: 'PlatformT74DBrowser2026',
    TOKEN_SECRET: 't74d-browser-secret', RESET_INITIAL_PASSWORDS_ON_STARTUP: 'true',
    API_EXECUTION_ENABLED: 'false', SEARCH_EXECUTION_ENABLED: 'false',
    MODEL_PROVIDER: 'disabled', MODEL_GATEWAY_ENABLED: 'false', LOG_LEVEL: 'warn'
  }));
  await waitFor(`${backendUrl}/health/live`, processes[0]);
  processes.push(start(process.execPath, ['scripts/dev-server.mjs'], frontendRoot, {
    FRONTEND_PORT: String(frontendPort), FRONTEND_HOST: '127.0.0.1',
    BACKEND_ORIGIN: backendUrl, NODE_ENV: 'development'
  }));
  await waitFor(`${frontendUrl}/login`, processes[1]);
  apiContext = await playwrightRequest.newContext({ baseURL: frontendUrl });

  const admin = await loginApi(apiContext, 'admin', 'AdminT74DBrowser2026');
  const bootstrap = await apiGet(apiContext, admin.token, '/api/bootstrap');
  const customer = bootstrap.users.find((user) => user.role === 'customer');
  await api(apiContext, admin.token, '/api/memory/update', {
    userId: customer.id, enterpriseId: customer.enterpriseId,
    key: 'industry', value: '技术服务业 13800138000@example.com'
  });
  const governed = await api(apiContext, admin.token, '/api/memory/list', {
    scope: 'organization', page: 1, pageSize: 20
  });
  assert.match(governed.items[0].memory.profile.industry, /已脱敏邮箱/);
  assert.equal(governed.items[0].memory.profile.industry.includes('13800138000'), false);
  const draft = await api(apiContext, admin.token, '/api/approvals/drafts', {
    enterpriseId: customer.enterpriseId, businessType: 'invoice_issue',
    businessId: 'invoice_t74d_browser', idempotencyKey: 'invoice_t74d_browser'
  });
  await api(apiContext, admin.token, '/api/approvals/submit', {
    approvalId: draft.approval.id, version: draft.approval.version
  });

  browser = await chromium.launch({ headless: true });
  const organizationContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const organizationPage = await organizationContext.newPage();
  monitor(organizationPage);
  await loginUi(organizationPage, frontendUrl, 'admin', 'AdminT74DBrowser2026');
  await organizationPage.goto(`${frontendUrl}/app/internal/org-admin`, { waitUntil: 'networkidle' });
  await organizationPage.locator('[data-workspace-id="memory"]').click();
  await organizationPage.locator('[data-testid="memory-governance-center"]').waitFor();
  await organizationPage.getByText(governed.items[0].enterpriseName, { exact: true }).first().waitFor();
  await organizationPage.screenshot({ path: path.join(artifactDir, 'memory-governance-1440x900.png'), fullPage: true });
  await organizationPage.locator('[data-workspace-id="approvals"]').click();
  await organizationPage.locator('[data-testid="unified-approval-queue"]').waitFor();
  await organizationPage.getByText('开票审批', { exact: true }).waitFor();
  assert.equal(await organizationPage.getByText('查看业务详情', { exact: true }).count() >= 1, true);
  await organizationPage.screenshot({ path: path.join(artifactDir, 'unified-approvals-1440x900.png'), fullPage: true });

  const platformContext = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const platformPage = await platformContext.newPage();
  monitor(platformPage);
  await loginUi(platformPage, frontendUrl, 'platform', 'PlatformT74DBrowser2026');
  await platformPage.goto(`${frontendUrl}/app/platform`, { waitUntil: 'networkidle' });
  await platformPage.locator('[data-workspace-id="imports"]').click();
  await platformPage.getByRole('button', { name: '成本规则', exact: true }).click();
  await platformPage.locator('[data-testid="cost-rule-governance"]').waitFor();
  await platformPage.getByLabel('模型标识').fill('deepseek-chat');
  await platformPage.getByLabel('输入价格（元/百万计量单位）').fill('1');
  await platformPage.getByLabel('输出价格（元/百万计量单位）').fill('2');
  await platformPage.getByLabel('生效时间').fill('2026-08-01T00:00');
  await platformPage.getByLabel('来源依据').fill('DeepSeek 官方公开价格页');
  await platformPage.getByRole('button', { name: '保存草稿', exact: true }).click();
  await platformPage.getByText('成本规则草稿已保存。', { exact: true }).waitFor();
  await platformPage.getByRole('button', { name: '提交审批', exact: true }).click();
  await platformPage.getByText('待独立审批', { exact: true }).first().waitFor();
  await platformPage.screenshot({ path: path.join(artifactDir, 'cost-rule-pending-review-1280x800.png'), fullPage: true });

  assert.deepEqual(browserErrors, []);
  assert.deepEqual(networkFailures, []);
  await fs.writeFile(path.join(artifactDir, 'evidence.json'), `${JSON.stringify({
    ok: true, browser: 'chromium', storage: 'isolated_sqlite',
    scenarios: ['organization_memory_masking', 'unified_approval_entry', 'cost_rule_draft_and_submit'],
    formalAccountingWrite: false, searchProviderEnabled: false,
    consoleErrors: 0, network5xx: 0
  }, null, 2)}\n`);
  console.log(`T74-D browser acceptance passed: 3/3. Evidence: ${artifactDir}`);
} finally {
  await apiContext?.dispose().catch(() => {});
  await browser?.close().catch(() => {});
  for (const processHandle of processes.reverse()) await stop(processHandle);
  if (tempDir) await fs.rm(tempDir, { recursive: true, force: true });
}

async function loginApi(request, username, password) {
  const challenge = await (await request.get('/api/auth/captcha')).json();
  return (await api(request, '', '/api/auth/login', {
    username, password, captchaId: challenge.captchaId, captchaCode: readCaptchaCode(challenge.image)
  })).user;
}
async function loginUi(page, baseUrl, username, password) {
  const captcha = page.waitForResponse((response) => response.url().includes('/api/auth/captcha'));
  await page.goto(`${baseUrl}/login`, { waitUntil: 'domcontentloaded' });
  const challenge = await (await captcha).json();
  await page.locator('input[name="account"]').fill(username);
  await page.locator('input[name="password"]').fill(password);
  await page.locator('input[name="captchaCode"]').fill(readCaptchaCode(challenge.image));
  await page.getByRole('button', { name: '登录' }).click();
  await page.waitForLoadState('networkidle');
}
async function api(request, token, url, body) {
  const response = await request.post(url, { headers: token ? { Authorization: `Bearer ${token}` } : {}, data: body });
  const payload = await response.json();
  assert.equal(response.ok(), true, `${url}: ${response.status()} ${JSON.stringify(payload)}`);
  return payload;
}
async function apiGet(request, token, url) {
  const response = await request.get(url, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(response.ok(), true, `${url}: ${response.status()}`);
  return response.json();
}
function monitor(page) {
  page.on('console', (message) => { if (message.type() === 'error') browserErrors.push(message.text()); });
  page.on('response', (response) => { if (response.status() >= 500) networkFailures.push(`${response.status()} ${response.url()}`); });
}
function start(command, args, cwd, env) {
  const child = spawn(command, args, { cwd, env: { ...process.env, ...env }, stdio: 'ignore' });
  return child;
}
async function stop(child) {
  if (!child || child.exitCode !== null) return;
  child.kill('SIGTERM');
  await Promise.race([new Promise((resolve) => child.once('exit', resolve)), new Promise((resolve) => setTimeout(resolve, 3000))]);
  if (child.exitCode === null) child.kill('SIGKILL');
}
async function waitFor(url, child) {
  for (let attempt = 0; attempt < 240; attempt += 1) {
    if (child.exitCode !== null) throw new Error(`server exited: ${child.exitCode}`);
    try { if ((await fetch(url)).ok) return; } catch {}
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`server timeout: ${url}`);
}
async function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => resolve(address.port));
    });
  });
}
