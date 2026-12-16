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
const artifactDir = process.env.E2E_ARTIFACT_DIR || path.join(workspaceRoot, 'docs/reports/t61-browser-evidence');
const nextEnvPath = path.join(frontendRoot, 'next-env.d.ts');
const originalNextEnv = await fs.readFile(nextEnvPath).catch((error) => error?.code === 'ENOENT' ? null : Promise.reject(error));
const { chromium, request: playwrightRequest } = require(path.join(resolvePlaywrightRoot(), 'playwright'));

if (!process.env.POSTGRES_HOST || !process.env.POSTGRES_DB || !process.env.POSTGRES_USER || !process.env.POSTGRES_PASSWORD) {
  throw new Error('T61_BROWSER_POSTGRES_REQUIRED');
}

const passwords = { adminInitial: 'AdminT61Browser2026', platformInitial: 'PlatformT61Browser2026', platform: 'PlatformT61BrowserFinal2026' };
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
  backendProcess = startProcess(process.execPath, ['server/index.js'], backendRoot, {
    PORT: String(backendPort), HOST: '127.0.0.1', NODE_ENV: 'development', STORAGE_DRIVER: 'postgres',
    PRODUCTION_READINESS_REQUIRED: 'false', ZHANGLING_DEPLOYMENT_TARGET: 'local', ...postgresEnv,
    ADMIN_INITIAL_PASSWORD: passwords.adminInitial, PLATFORM_ADMIN_USERNAME: 'platform_t61', PLATFORM_ADMIN_INITIAL_PASSWORD: passwords.platformInitial,
    TOKEN_SECRET: 't61-browser-only-secret', RESET_INITIAL_PASSWORDS_ON_STARTUP: 'true',
    API_EXECUTION_ENABLED: 'false', PROVIDER_EXECUTION_ENV: 'sandbox', MODEL_PROVIDER: 'disabled', MODEL_GATEWAY_ENABLED: 'false',
    UPLOAD_ROOT: path.join(workspaceRoot, '.tmp-t61-browser-uploads'), LOG_LEVEL: 'warn'
  });
  await waitForHttp(`${backendUrl}/health/live`, backendProcess, 'backend', 60000);
  const initialized = spawnSync(process.execPath, ['scripts/init-self-hosted-tenant.mjs'], {
    cwd: backendRoot,
    env: {
      ...process.env, ...postgresEnv,
      SELF_HOSTED_TENANT_ID: 'tenant_t61_browser', SELF_HOSTED_TENANT_NAME: 'T61 外部治理验收机构',
      SELF_HOSTED_ENTERPRISE_ID: 'enterprise_t61_browser', SELF_HOSTED_ENTERPRISE_NAME: 'T61 验收企业',
      SELF_HOSTED_ADMIN_USERNAME: 'admin_t61', SELF_HOSTED_ADMIN_INITIAL_PASSWORD: passwords.adminInitial,
      SELF_HOSTED_CUSTOMER_USERNAME: 'customer_t61', SELF_HOSTED_CUSTOMER_INITIAL_PASSWORD: 'CustomerT61Browser2026',
      PLATFORM_ADMIN_USERNAME: 'platform_t61', PLATFORM_ADMIN_INITIAL_PASSWORD: passwords.platformInitial
    },
    encoding: 'utf8'
  });
  if (initialized.status !== 0) throw new Error(`self-hosted initialization failed: ${initialized.stderr}`);

  frontendProcess = startProcess(process.execPath, ['scripts/dev-server.mjs'], frontendRoot, {
    FRONTEND_PORT: String(frontendPort), FRONTEND_HOST: '127.0.0.1', BACKEND_ORIGIN: backendUrl, NODE_ENV: 'development'
  });
  await waitForHttp(`${frontendUrl}/login`, frontendProcess, 'frontend', 60000);

  apiContext = await playwrightRequest.newContext({ baseURL: frontendUrl });
  const platformInitial = await apiLogin(apiContext, 'platform_t61', passwords.platformInitial);
  const platform = (await api(apiContext, platformInitial.token, '/api/auth/change-password', { newPassword: passwords.platform, confirmPassword: passwords.platform })).user;
  await api(apiContext, platform.token, '/api/platform/tenants/upsert', {
    name: 'T61 受限灰度机构',
    adminName: 'T61 机构管理员',
    adminUsername: 'agency_admin_t61',
    adminInitialPassword: 'AgencyAdminT61Browser2026'
  });

  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  await login(page, frontendUrl, 'platform_t61', passwords.platform);
  await enterWorkspaceIfNeeded(page, { workspace: 'platform', expectedPath: '/app/platform' });
  await page.locator('[data-workspace-id="imports"]').click();
  await page.locator('[data-testid="external-governance-center"]').waitFor({ state: 'visible' });
  await page.getByText('生产外部调用', { exact: true }).waitFor({ state: 'visible' });

  await page.getByRole('button', { name: '新增候选', exact: true }).first().click();
  await page.getByLabel('供应商名称').fill('T61 票据识别候选服务方');
  await page.getByLabel('负责人').fill('平台服务运营');
  await page.getByLabel('下一步').fill('补齐真实服务验证证据');
  await page.getByRole('button', { name: '确认保存', exact: true }).click();
  await page.getByText('供应商治理记录已由服务端保存。', { exact: true }).waitFor({ state: 'visible' });
  await page.getByText('T61 票据识别候选服务方', { exact: true }).first().waitFor({ state: 'visible' });

  await page.getByRole('button', { name: '准入审批', exact: true }).click();
  await page.getByRole('button', { name: '新建准入', exact: true }).first().click();
  await page.getByLabel('T61 受限灰度机构', { exact: true }).check();
  for (const label of ['安全评估', '隐私评估', '成本确认', '容量验证', '健康检查', '降级方案', '回滚方案', '人工接管']) {
    await page.getByLabel(label, { exact: true }).fill(`T61-${label}-证据`);
  }
  const admissionSave = page.getByRole('button', { name: '保存草稿', exact: true });
  if (await admissionSave.isDisabled()) {
    throw new Error(`admission form unexpectedly disabled: ${JSON.stringify({
      suppliers: await page.getByLabel('候选服务方').locator('option').allTextContents(),
      checkedOrganizations: await page.locator('dialog input[type="checkbox"]:checked').count(),
      owner: await page.getByLabel('负责人').inputValue(),
      reviewer: await page.getByLabel('独立审批人').inputValue()
    })}`);
  }
  await admissionSave.click();
  await page.getByText('准入草稿已保存。', { exact: true }).waitFor({ state: 'visible' });
  await page.getByRole('button', { name: '检查准入条件', exact: true }).click();
  await page.getByText('外部服务尚未完成真实可用性验证', { exact: false }).waitFor({ state: 'visible' });
  await assertNoHorizontalOverflow(page);
  await hideDevelopmentTools(page);
  await page.screenshot({ path: path.join(artifactDir, 't61-admission-disabled-1440x900.png'), fullPage: false });

  await page.getByRole('button', { name: '地区政策', exact: true }).click();
  await page.getByRole('button', { name: '新建政策包', exact: true }).first().click();
  await page.getByLabel('政策包名称').fill('T61 浙江政策验收包');
  await page.getByRole('button', { name: '保存草稿', exact: true }).click();
  await page.getByText('地区政策草稿已保存。', { exact: true }).waitFor({ state: 'visible' });
  await page.getByRole('button', { name: '提交独立审批', exact: true }).click();
  await page.getByRole('button', { name: '提交政策审批', exact: true }).click();
  await page.getByText('提交政策审批已提交。', { exact: true }).waitFor({ state: 'visible' });
  await page.getByRole('button', { name: '独立审批并发布', exact: true }).click();
  await page.getByRole('button', { name: '发布政策包', exact: true }).click();
  await page.getByText('政策包创建人或提交人不能发布自己的政策包。', { exact: true }).waitFor({ state: 'visible' });
  await page.setViewportSize({ width: 1280, height: 720 });
  await assertNoHorizontalOverflow(page);
  await hideDevelopmentTools(page);
  await page.screenshot({ path: path.join(artifactDir, 't61-policy-independent-review-1280x720.png'), fullPage: false });

  await fs.writeFile(path.join(artifactDir, 'evidence.json'), `${JSON.stringify({
    ok: true, browser: 'chromium', storage: 'real_postgresql', productionSuccessSimulated: false,
    providerState: 'disabled', credentialsStored: false, externalCallsExecuted: false, accountingWriteEnabled: false,
    independentApprovalEnforced: true, horizontalOverflow: false,
    scenarios: ['supplier_candidate', 'admission_evidence', 'disabled_provider_block', 'regional_policy_draft', 'independent_publish_denial'],
    viewports: ['1440x900', '1280x720']
  }, null, 2)}\n`);
  console.log(`T61 external governance browser E2E passed: 5/5\nEvidence: ${artifactDir}`);
} catch (error) {
  await fs.writeFile(path.join(artifactDir, 'failure.txt'), `${error?.stack || error}\n${diagnostics()}\n`).catch(() => {});
  throw error;
} finally {
  await apiContext?.dispose().catch(() => {});
  await browser?.close().catch(() => {});
  await stopProcess(frontendProcess);
  await stopProcess(backendProcess);
  if (originalNextEnv === null) await fs.rm(nextEnvPath, { force: true }); else await fs.writeFile(nextEnvPath, originalNextEnv);
  await fs.rm(path.join(workspaceRoot, '.tmp-t61-browser-uploads'), { recursive: true, force: true });
}

async function login(page, frontendUrl, username, password) {
  const captchaResponse = page.waitForResponse((response) => response.url().includes('/api/auth/captcha') && response.request().method() === 'GET');
  await page.goto(`${frontendUrl}/login`, { waitUntil: 'domcontentloaded' });
  const challenge = await (await captchaResponse).json();
  await page.locator('input[name="account"]').fill(username);
  await page.locator('input[name="password"]').fill(password);
  await page.locator('input[name="captchaCode"]').fill(readCaptchaCode(challenge.image));
  await page.getByRole('button', { name: '登录' }).click();
}
async function apiLogin(request, username, password) { const challenge = await (await request.get('/api/auth/captcha')).json(); return (await api(request, null, '/api/auth/login', { username, password, captchaId: challenge.captchaId, captchaCode: readCaptchaCode(challenge.image) })).user; }
async function api(request, token, requestPath, body) { const response = await request.post(requestPath, { headers: token ? { Authorization: `Bearer ${token}` } : {}, data: body }); const payload = await response.json().catch(async () => ({ raw: await response.text() })); if (!response.ok()) throw new Error(`${requestPath}: ${response.status()} ${JSON.stringify(payload)}`); return payload; }
async function assertNoHorizontalOverflow(page) { const size = await page.evaluate(() => ({ width: document.documentElement.clientWidth, scrollWidth: document.documentElement.scrollWidth })); assert.ok(size.scrollWidth <= size.width + 1, `horizontal overflow: ${JSON.stringify(size)}`); }
async function hideDevelopmentTools(page) { await page.evaluate(() => document.querySelectorAll('nextjs-portal').forEach((node) => node.remove())); }
function startProcess(command, args, cwd, env) { const output = []; const child = spawn(command, args, { cwd, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] }); child.output = output; for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { output.push(chunk.toString()); if (output.length > 300) output.shift(); }); return child; }
async function stopProcess(child) { if (!child || child.exitCode !== null) return; child.kill('SIGTERM'); await Promise.race([new Promise((resolve) => child.once('exit', resolve)), new Promise((resolve) => setTimeout(resolve, 3000))]); if (child.exitCode === null) child.kill('SIGKILL'); }
async function waitForHttp(url, handle, label, timeout = 30000) { const deadline = Date.now() + timeout; while (Date.now() < deadline) { if (handle.exitCode !== null) throw new Error(`${label} exited early:\n${handle.output.join('')}`); try { const response = await fetch(url); if (response.ok) return; } catch {} await new Promise((resolve) => setTimeout(resolve, 250)); } throw new Error(`${label} did not become ready:\n${handle.output.join('')}`); }
async function reserveFreePort() { return new Promise((resolve, reject) => { const server = net.createServer(); server.unref(); server.on('error', reject); server.listen(0, '127.0.0.1', () => { const address = server.address(); const port = typeof address === 'object' && address ? address.port : null; server.close(() => port ? resolve(port) : reject(new Error('free port unavailable'))); }); }); }
function resolvePlaywrightRoot() { for (const candidate of [process.env.PLAYWRIGHT_NODE_MODULES, ...(process.env.NODE_PATH || '').split(path.delimiter), path.join(workspaceRoot, 'node_modules'), process.env.PLAYWRIGHT_FALLBACK_MODULES].filter(Boolean)) { if (existsSync(path.join(candidate, 'playwright/package.json'))) return candidate; } throw new Error('Playwright runtime is not available.'); }
function diagnostics() { return [backendProcess ? `backend:\n${backendProcess.output.join('')}` : '', frontendProcess ? `frontend:\n${frontendProcess.output.join('')}` : ''].filter(Boolean).join('\n'); }
