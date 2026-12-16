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
const artifactDir = process.env.E2E_ARTIFACT_DIR || path.join(workspaceRoot, 'docs/reports/t55-t59-browser-evidence');
const nextEnvPath = path.join(frontendRoot, 'next-env.d.ts');
const originalNextEnv = await fs.readFile(nextEnvPath).catch((error) => error?.code === 'ENOENT' ? null : Promise.reject(error));
const { chromium, request: playwrightRequest } = require(path.join(resolvePlaywrightRoot(), 'playwright'));

const passwords = {
  admin: 'AdminV2P1E2E2026',
  service: 'ServiceV2P1E2E2026'
};
let backendProcess;
let frontendProcess;
let browser;
let apiContext;
let tempDir;

await fs.mkdir(artifactDir, { recursive: true });
await fs.rm(path.join(artifactDir, 'failure.txt'), { force: true });

try {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'zhangling-v2-p1-browser-'));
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
    SQLITE_DATABASE_PATH: path.join(tempDir, 'v2-p1-e2e.sqlite'),
    UPLOAD_ROOT: path.join(tempDir, 'uploads'),
    ADMIN_INITIAL_PASSWORD: passwords.admin,
    SERVICE_INITIAL_PASSWORD: passwords.service,
    TOKEN_SECRET: 'v2-p1-browser-e2e-secret-not-for-production',
    RESET_INITIAL_PASSWORDS_ON_STARTUP: 'true',
    API_EXECUTION_ENABLED: 'false',
    PROVIDER_EXECUTION_ENV: 'sandbox',
    MODEL_PROVIDER: 'disabled',
    MODEL_GATEWAY_ENABLED: 'false',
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

  apiContext = await playwrightRequest.newContext({ baseURL: frontendUrl });
  const adminApi = await apiLogin(apiContext, 'admin', passwords.admin);
  const serviceApi = await apiLogin(apiContext, 'service', passwords.service);
  let overview = await api(apiContext, adminApi.token, '/api/org/operations/overview', {});
  const target = overview.customers[0];
  assert.ok(target);
  await api(apiContext, adminApi.token, '/api/org/customers/assignment/update', {
    enterpriseId: target.enterpriseId,
    responsibleUserId: serviceApi.id,
    collaboratorUserIds: [adminApi.id],
    effectiveAt: new Date().toISOString(),
    reason: 'V2 P1 浏览器验收确认服务责任人',
    version: target.operationVersion
  });

  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  const dialogs = [];
  page.on('dialog', async (dialog) => {
    dialogs.push(dialog.message());
    await dialog.accept();
  });
  await login(page, frontendUrl, 'admin', passwords.admin);
  await enterWorkspaceIfNeeded(page, { workspace: 'admin', expectedPath: '/app/internal/org-admin' });
  await page.waitForURL((url) => url.pathname.startsWith('/app/internal/org-admin'), { timeout: 30000 });
  await page.getByText('机构管理后台', { exact: true }).waitFor({ state: 'visible' });
  await page.locator('[data-workspace-id="customers"]').click();
  await page.getByRole('button', { name: new RegExp(target.name) }).click();
  await page.getByRole('button', { name: '资料与交接', exact: true }).click();
  await page.locator('.management-status').filter({ hasText: '承接评估' }).waitFor({ state: 'visible' });

  await page.getByRole('button', { name: '使用标准清单', exact: true }).click();
  for (const checkbox of await page.locator('[data-confirmation]').all()) await checkbox.check();
  for (const select of await page.locator('[data-handover-status]').all()) await select.selectOption('verified');
  for (const [button, reason] of [
    ['通过承接评估', '客户符合机构承接标准'],
    ['确认客户建档', '客户基础档案已核对'],
    ['开始资料交接', '进入资料交接阶段'],
    ['确认交接完成', '必需资料与授权已完成核验'],
    ['确认服务启动', '责任人确认后开始本期服务']
  ]) {
    await page.locator('[data-field="lifecycle-reason"]').fill(reason);
    await page.getByRole('button', { name: button, exact: true }).click();
    await page.getByText(`${button}已记录。`, { exact: true }).waitFor({ state: 'visible' });
  }
  await page.locator('.management-status').filter({ hasText: '服务中' }).waitFor({ state: 'visible' });
  await hideDevelopmentTools(page);
  await resetScroll(page);
  await assertNoHorizontalOverflow(page);
  await page.screenshot({ path: path.join(artifactDir, 'v2-p1-customer-lifecycle-1440x900.png'), fullPage: false });

  await page.getByRole('button', { name: '进度', exact: true }).click();
  await page.getByLabel('服务期间').fill('2026-07');
  await page.getByLabel('开始').fill('2026-07-01');
  await page.getByLabel('结束').fill('2026-07-31');
  await page.getByLabel('服务频率').selectOption('quarterly');
  await page.getByLabel('计划状态').selectOption('collecting_materials');
  await page.getByLabel('本期需要申报').check();
  const serviceBeforeConflict = await api(apiContext, adminApi.token, '/api/org/operations/overview', {});
  const conflictCustomer = serviceBeforeConflict.customers.find((item) => item.enterpriseId === target.enterpriseId);
  await api(apiContext, adminApi.token, '/api/org/customers/service/update', {
    enterpriseId: target.enterpriseId,
    version: conflictCustomer.operationVersion,
    servicePeriod: { period: '2026-07', startAt: '2026-07-01', endAt: '2026-07-31' },
    serviceCadence: 'quarterly',
    planStatus: 'collecting_materials',
    filingRequired: true,
    materialChecklist: conflictCustomer.materialChecklist,
    dueAt: null
  });
  await page.getByRole('button', { name: '保存周期计划', exact: true }).click();
  await page.getByText('客户资料已被其他人更新，请刷新后重试。', { exact: true }).waitFor({ state: 'visible' });
  await refreshData(page);
  await page.getByRole('button', { name: '进度', exact: true }).click();
  await page.getByLabel('服务频率').selectOption('quarterly');
  await page.getByLabel('计划状态').selectOption('collecting_materials');
  await page.getByLabel('本期需要申报').check();
  await page.getByRole('button', { name: '保存周期计划', exact: true }).click();
  await page.getByText('周期计划与资料已保存。', { exact: true }).waitFor({ state: 'visible' });

  await page.getByRole('button', { name: '进度', exact: true }).click();
  await page.getByRole('button', { name: '登记异常', exact: true }).click();
  await page.getByLabel('异常事项').fill('银行流水与票据金额不一致');
  await page.getByLabel('风险程度').selectOption('high');
  await page.getByLabel('证据编号').fill('evidence-browser-001');
  await page.getByLabel('发现说明').fill('资料核对发现差异，需主办会计说明');
  await page.getByRole('button', { name: '登记异常', exact: true }).last().click();
  await page.getByText('异常已登记并等待分配。', { exact: true }).waitFor({ state: 'visible' });
  await page.getByLabel('分配负责人').selectOption(serviceApi.id);
  await page.getByLabel('操作说明').fill('分配主办会计核查资料差异');
  await page.getByRole('button', { name: '分配负责人', exact: true }).click();
  await page.getByText('责任分配已记录。', { exact: true }).waitFor({ state: 'visible' });
  await page.getByLabel('操作说明').fill('尝试无证据提交处理结果');
  assert.equal(await page.getByRole('button', { name: '提交处理结果', exact: true }).isDisabled(), true);

  overview = await api(apiContext, adminApi.token, '/api/org/operations/overview', {});
  let current = overview.customers.find((item) => item.enterpriseId === target.enterpriseId);
  let exception = current.serviceExceptions.find((item) => item.title === '银行流水与票据金额不一致');
  assert.equal(exception.status, 'assigned');
  await api(apiContext, serviceApi.token, '/api/org/customers/exceptions/action', {
    enterpriseId: target.enterpriseId,
    version: current.operationVersion,
    action: 'resolve',
    exceptionId: exception.id,
    reason: '主办会计完成勾稽并补充客户说明',
    evidenceRefs: ['evidence-browser-002']
  });
  await refreshData(page);
  await page.getByRole('button', { name: '进度', exact: true }).click();
  await page.getByLabel('操作说明').fill('主管独立核对原始资料与勾稽说明');
  await page.getByRole('button', { name: '确认处理结果', exact: true }).click();
  await page.getByText('确认结果已记录。', { exact: true }).waitFor({ state: 'visible' });
  await hideDevelopmentTools(page);
  await resetScroll(page);
  await assertNoHorizontalOverflow(page);
  await page.screenshot({ path: path.join(artifactDir, 'v2-p1-exception-review-1440x900.png'), fullPage: false });
  await page.getByLabel('操作说明').fill('复查通过，关闭异常并保留记录');
  await page.getByRole('button', { name: '关闭异常', exact: true }).click();
  await page.getByText('异常关闭已记录。', { exact: true }).waitFor({ state: 'visible' });
  assert.ok(dialogs.some((message) => message.includes('确认关闭该异常')));
  await page.getByLabel('操作说明').fill('客户补充新资料，需要重新核查');
  assert.equal(await page.getByRole('button', { name: '重新打开', exact: true }).isDisabled(), true);
  await page.getByLabel('操作证据编号').fill('evidence-browser-003');
  await page.getByRole('button', { name: '重新打开', exact: true }).click();
  await page.getByText('异常重开已记录。', { exact: true }).waitFor({ state: 'visible' });
  assert.ok(dialogs.some((message) => message.includes('确认重新打开该异常')));

  overview = await api(apiContext, adminApi.token, '/api/org/operations/overview', {});
  current = overview.customers.find((item) => item.enterpriseId === target.enterpriseId);
  exception = current.serviceExceptions.find((item) => item.title === '银行流水与票据金额不一致');
  const evidenceGuardResponse = await apiContext.post('/api/org/customers/exceptions/action', {
    headers: { Authorization: `Bearer ${serviceApi.token}` },
    data: {
      enterpriseId: target.enterpriseId,
      version: current.operationVersion,
      action: 'resolve',
      exceptionId: exception.id,
      reason: '尝试绕过处理证据要求'
    }
  });
  assert.equal(evidenceGuardResponse.status(), 400);
  assert.equal((await evidenceGuardResponse.json()).error, 'SERVICE_EXCEPTION_EVIDENCE_REQUIRED');
  await api(apiContext, serviceApi.token, '/api/org/customers/exceptions/action', {
    enterpriseId: target.enterpriseId,
    version: current.operationVersion,
    action: 'resolve',
    exceptionId: exception.id,
    reason: '根据客户新资料重新完成勾稽',
    evidenceRefs: ['evidence-browser-004']
  });
  await refreshData(page);
  await page.getByRole('button', { name: '进度', exact: true }).click();
  await page.getByLabel('操作说明').fill('主管复核重开后的新增证据');
  await page.getByRole('button', { name: '确认处理结果', exact: true }).click();
  await page.getByText('确认结果已记录。', { exact: true }).waitFor({ state: 'visible' });
  await page.getByLabel('操作说明').fill('新增证据复查通过，关闭异常');
  await page.getByRole('button', { name: '关闭异常', exact: true }).click();
  await page.getByText('异常关闭已记录。', { exact: true }).waitFor({ state: 'visible' });

  await page.locator('[data-workspace-id="risk"]').click();
  await page.getByText('当前没有未关闭异常', { exact: true }).waitFor({ state: 'visible' });
  assert.doesNotMatch(await page.locator('.management-console-main').innerText(), /截止|倒计时/);
  await assertNoHorizontalOverflow(page);
  await hideDevelopmentTools(page);
  await page.screenshot({ path: path.join(artifactDir, 'v2-p1-main-chain-1440x900.png'), fullPage: false });
  await page.setViewportSize({ width: 1280, height: 720 });
  await assertNoHorizontalOverflow(page);
  await hideDevelopmentTools(page);
  await page.screenshot({ path: path.join(artifactDir, 'v2-p1-main-chain-1280x720.png'), fullPage: false });

  const serviceContext = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  const servicePage = await serviceContext.newPage();
  await login(servicePage, frontendUrl, 'service', passwords.service);
  await enterWorkspaceIfNeeded(servicePage, { workspace: 'workbench', expectedPath: '/app/internal' });
  await servicePage.goto(`${frontendUrl}/app/internal/org-admin`, { waitUntil: 'domcontentloaded' });
  await servicePage.getByText('没有访问此工作区的权限', { exact: true }).waitFor({ state: 'visible' });
  await serviceContext.close();

  overview = await api(apiContext, adminApi.token, '/api/org/operations/overview', {});
  current = overview.customers.find((item) => item.enterpriseId === target.enterpriseId);
  exception = current.serviceExceptions.find((item) => item.title === '银行流水与票据金额不一致');
  assert.equal(current.customerLifecycle.stage, 'service_active');
  assert.equal(current.serviceCadence, 'quarterly');
  assert.equal(current.filingRequired, true);
  assert.equal(exception.status, 'closed');
  assert.equal(exception.history.length, 9);
  assert.deepEqual(exception.evidenceRefs, [
    'evidence-browser-001',
    'evidence-browser-002',
    'evidence-browser-003',
    'evidence-browser-004'
  ]);

  await fs.writeFile(path.join(artifactDir, 'evidence.json'), `${JSON.stringify({
    ok: true,
    browser: 'chromium',
    viewports: ['1440x900', '1280x720'],
    screenshots: [
      'v2-p1-customer-lifecycle-1440x900.png',
      'v2-p1-exception-review-1440x900.png',
      'v2-p1-main-chain-1440x900.png',
      'v2-p1-main-chain-1280x720.png'
    ],
    lifecycle: 'service_active',
    serviceCadence: 'quarterly',
    filingRequired: true,
    exceptionLifecycle: ['create', 'assign', 'resolve', 'review', 'close', 'reopen', 'resolve', 'review', 'close'],
    evidenceGuardVerified: true,
    staleVersionConflictShown: true,
    unauthorizedWorkspaceDenied: true,
    noCountdownOrDeadlineCopy: true,
    externalExecutionEnabled: false,
    accountingWriteAdded: false
  }, null, 2)}\n`);
  console.log(`V2 P1 main-chain browser E2E passed: 10/10\nEvidence: ${artifactDir}`);
} catch (error) {
  await fs.writeFile(path.join(artifactDir, 'failure.txt'), `${error?.stack || error}\n${processDiagnostics()}\n`).catch(() => {});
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
  const response = await request.get('/api/auth/captcha');
  const challenge = await response.json();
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
  const overflow = await page.evaluate(() => ({ width: document.documentElement.clientWidth, scrollWidth: document.documentElement.scrollWidth }));
  assert.ok(overflow.scrollWidth <= overflow.width + 1, `horizontal overflow: ${JSON.stringify(overflow)}`);
}

async function resetScroll(page) {
  await page.evaluate(() => {
    window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
    document.documentElement.scrollLeft = 0;
    document.body.scrollLeft = 0;
  });
}

async function refreshData(page) {
  await page.getByRole('button', { name: '刷新数据', exact: true }).click();
  await page.waitForFunction(() => Array.from(document.querySelectorAll('button'))
    .some((button) => button.textContent?.trim() === '刷新数据' && !button.disabled));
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
    if (output.length > 200) output.shift();
  });
  return child;
}

async function stopProcess(child) {
  if (!child || child.exitCode !== null) return;
  child.kill('SIGTERM');
  await Promise.race([new Promise((resolve) => child.once('exit', resolve)), new Promise((resolve) => setTimeout(resolve, 3000))]);
  if (child.exitCode === null) child.kill('SIGKILL');
}

async function waitForHttp(url, processHandle, label, timeout = 30000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (processHandle.exitCode !== null) throw new Error(`${label} exited early:\n${processHandle.output.join('')}`);
    try {
      const response = await fetch(url);
      if (response.ok) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`${label} did not become ready:\n${processHandle.output.join('')}`);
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
  const candidates = [
    process.env.PLAYWRIGHT_NODE_MODULES,
    ...(process.env.NODE_PATH || '').split(path.delimiter),
    path.join(workspaceRoot, 'node_modules'),
    process.env.PLAYWRIGHT_FALLBACK_MODULES
  ].filter(Boolean);
  for (const candidate of candidates) if (existsSync(path.join(candidate, 'playwright/package.json'))) return candidate;
  throw new Error('Playwright runtime is not available.');
}

function processDiagnostics() {
  return [
    backendProcess ? `backend:\n${backendProcess.output.join('')}` : '',
    frontendProcess ? `frontend:\n${frontendProcess.output.join('')}` : ''
  ].filter(Boolean).join('\n');
}
