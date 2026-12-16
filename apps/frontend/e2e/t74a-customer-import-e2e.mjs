import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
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
const artifactDir = process.env.E2E_ARTIFACT_DIR || path.join(workspaceRoot, 'docs/reports/t74a-browser-evidence');
const nextEnvPath = path.join(frontendRoot, 'next-env.d.ts');
const originalNextEnv = await fs.readFile(nextEnvPath).catch((error) => error?.code === 'ENOENT' ? null : Promise.reject(error));
const { chromium, request: playwrightRequest } = require(path.join(resolvePlaywrightRoot(), 'playwright'));

const adminPassword = 'AdminT74AFrontend2026';
const importedUsers = Array.from({ length: 12 }, (_, index) => `t74a_customer_${String(index + 1).padStart(3, '0')}`);
let backendProcess;
let frontendProcess;
let browser;
let apiContext;
let tempDir;

await fs.mkdir(artifactDir, { recursive: true });
await fs.rm(path.join(artifactDir, 'failure.txt'), { force: true });

try {
  tempDir = await fs.mkdtemp(path.join(workspaceRoot, '.tmp-t74a-browser-'));
  const backendPort = await reserveFreePort();
  const frontendPort = await reserveFreePort();
  const backendUrl = `http://127.0.0.1:${backendPort}`;
  const frontendUrl = `http://127.0.0.1:${frontendPort}`;

  backendProcess = startProcess(process.execPath, ['server/index.js'], backendRoot, {
    PORT: String(backendPort),
    HOST: '127.0.0.1',
    NODE_ENV: 'development',
    STORAGE_DRIVER: 'sqlite',
    SQLITE_DATABASE_PATH: path.join(tempDir, 't74a.sqlite'),
    PRODUCTION_READINESS_REQUIRED: 'false',
    ZHANGLING_DEPLOYMENT_TARGET: 'local',
    ADMIN_INITIAL_PASSWORD: adminPassword,
    TOKEN_SECRET: 't74a-frontend-browser-only-secret',
    RESET_INITIAL_PASSWORDS_ON_STARTUP: 'true',
    API_EXECUTION_ENABLED: 'false',
    PROVIDER_EXECUTION_ENV: 'sandbox',
    MODEL_PROVIDER: 'disabled',
    MODEL_GATEWAY_ENABLED: 'false',
    LOG_LEVEL: 'warn'
  });
  await waitForHttp(`${backendUrl}/health/live`, backendProcess, 'backend', 60_000);

  apiContext = await playwrightRequest.newContext({ baseURL: backendUrl });
  const admin = await apiLogin(apiContext, 'admin', adminPassword);

  frontendProcess = startProcess(process.execPath, ['scripts/dev-server.mjs'], frontendRoot, {
    FRONTEND_PORT: String(frontendPort),
    FRONTEND_HOST: '127.0.0.1',
    BACKEND_ORIGIN: backendUrl,
    NODE_ENV: 'development'
  });
  await waitForHttp(`${frontendUrl}/login`, frontendProcess, 'frontend', 60_000);

  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    acceptDownloads: true
  });
  const page = await context.newPage();
  const consoleErrors = [];
  const failedRequests = [];
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });
  page.on('requestfailed', (request) => {
    failedRequests.push(`${request.method()} ${request.url()} ${request.failure()?.errorText || ''}`.trim());
  });
  await login(page, frontendUrl, 'admin', adminPassword);
  await enterWorkspaceIfNeeded(page, { workspace: 'admin', expectedPath: '/app/internal/org-admin' });
  await page.locator('[data-workspace-id="customers"]').click();
  await page.getByRole('button', { name: '批量导入', exact: true }).click();
  await page.locator('[data-testid="customer-batch-import"]').waitFor({ state: 'visible' });

  const owner = page.getByLabel('选择统一负责人');
  await owner.selectOption({ index: 1 });

  await uploadCsv(page, [
    '企业名称,联系人,登录账号,初始密码',
    '重复账号企业,王经理,admin,'
  ].join('\n'), '含重复账号.csv');
  await page.getByRole('button', { name: '检查导入内容', exact: true }).click();
  await page.getByText('需要修改的内容', { exact: true }).waitFor({ state: 'visible' });
  await page.getByText(/已存在|重复/).first().waitFor({ state: 'visible' });
  assert.equal(await page.getByRole('button', { name: /确认导入 \d+ 家客户/ }).count(), 0, 'invalid rows must not expose the commit action');

  await uploadCsv(page, [
    '企业名称,联系人,登录账号,初始密码',
    ...importedUsers.map((username, index) => (
      `T74A 第${index + 1}企业有限公司,联系人${index + 1},${username},${index === 1 ? 'T74Asecure2026' : ''}`
    ))
  ].join('\n'), '客户批量导入.csv');
  await page.getByRole('button', { name: '检查导入内容', exact: true }).click();
  await page.getByText('导入预览', { exact: true }).waitFor({ state: 'visible' });
  await page.getByText('可导入').waitFor({ state: 'visible' });
  await page.getByText('第 1 / 2 页', { exact: true }).waitFor({ state: 'visible' });
  await page.getByRole('button', { name: '下一页', exact: true }).click();
  await page.getByText('第 2 / 2 页', { exact: true }).waitFor({ state: 'visible' });
  await page.getByText(importedUsers[10], { exact: true }).waitFor({ state: 'visible' });
  await page.getByLabel('确认文字').fill('确认导入');

  await assertNoHorizontalOverflow(page);
  await hideDevelopmentTools(page);
  await page.screenshot({ path: path.join(artifactDir, 't74a-import-preview-1440x900.png'), fullPage: true });

  await page.getByRole('button', { name: '确认导入 12 家客户', exact: true }).click();
  await page.getByText('客户账号已创建', { exact: true }).waitFor({ state: 'visible' });
  await page.getByText(importedUsers[0], { exact: true }).waitFor({ state: 'visible' });
  await page.getByText(importedUsers[1], { exact: true }).waitFor({ state: 'visible' });
  await page.getByText('初始密码只显示一次', { exact: false }).waitFor({ state: 'visible' });

  const downloadPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: '下载账号清单', exact: true }).click();
  const download = await downloadPromise;
  assert.match(download.suggestedFilename(), /^客户账号清单-\d{4}-\d{2}-\d{2}\.csv$/);

  const bootstrap = await apiGet(apiContext, admin.token, '/api/bootstrap');
  for (const company of ['T74A 第1企业有限公司', 'T74A 第12企业有限公司']) {
    assert.ok(bootstrap.enterprises.some((enterprise) => enterprise.name === company), `${company} was not created by the real backend`);
  }
  const jobs = await api(apiContext, admin.token, '/api/org/imports/list', { limit: 20 });
  assert.ok(jobs.jobs.some((job) => job.payloadSummary.importedRows === 12), 'completed import job was not persisted');

  await assertNoHorizontalOverflow(page);
  await page.screenshot({ path: path.join(artifactDir, 't74a-import-success-1440x900.png'), fullPage: true });

  await page.setViewportSize({ width: 1280, height: 720 });
  await assertNoHorizontalOverflow(page);
  await page.screenshot({ path: path.join(artifactDir, 't74a-import-success-1280x720.png'), fullPage: true });
  assert.deepEqual(consoleErrors, [], `browser console errors: ${JSON.stringify(consoleErrors)}`);
  assert.deepEqual(failedRequests, [], `browser network failures: ${JSON.stringify(failedRequests)}`);

  await fs.writeFile(path.join(artifactDir, 'evidence.json'), `${JSON.stringify({
    ok: true,
    browser: 'chromium',
    storage: 'isolated_sqlite',
    backendContract: 'real',
    productionSuccessSimulated: false,
    scenarios: [
      'authenticated_organization_admin',
      'duplicate_account_preflight_block',
      'explicit_confirmation',
      'atomic_customer_account_creation',
      'one_time_credentials',
      'credential_csv_download',
      'import_job_history'
    ],
    importedCustomerCount: 12,
    consoleErrors,
    failedRequests,
    viewports: ['1440x900', '1280x720'],
    horizontalOverflow: false
  }, null, 2)}\n`);
  console.log(`T74-A customer import browser E2E passed: 7/7\nEvidence: ${artifactDir}`);
} catch (error) {
  await fs.writeFile(path.join(artifactDir, 'failure.txt'), `${error?.stack || error}\n${diagnostics()}\n`).catch(() => {});
  throw error;
} finally {
  await apiContext?.dispose().catch(() => {});
  await browser?.close().catch(() => {});
  await stopProcess(frontendProcess);
  await stopProcess(backendProcess);
  if (originalNextEnv === null) await fs.rm(nextEnvPath, { force: true }); else await fs.writeFile(nextEnvPath, originalNextEnv);
  if (tempDir) await fs.rm(tempDir, { recursive: true, force: true });
}

async function uploadCsv(page, content, name) {
  await page.locator('#customer-import-file').setInputFiles({
    name,
    mimeType: 'text/csv',
    buffer: Buffer.from(`\uFEFF${content}\n`, 'utf8')
  });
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

async function apiGet(request, token, requestPath) {
  const response = await request.get(requestPath, {
    headers: token ? { Authorization: `Bearer ${token}` } : {}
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

function reserveFreePort() {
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
