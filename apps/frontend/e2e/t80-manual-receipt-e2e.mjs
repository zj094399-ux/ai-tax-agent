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

const require = createRequire(import.meta.url);
const frontendRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const workspaceRoot = path.resolve(frontendRoot, '../..');
const backendRoot = path.join(workspaceRoot, 'apps/backend');
const artifactDir = process.env.E2E_ARTIFACT_DIR
  || path.join(workspaceRoot, 'docs/reports/t80-browser-evidence');
const nextEnvPath = path.join(frontendRoot, 'next-env.d.ts');
const originalNextEnv = await fs.readFile(nextEnvPath).catch((error) => {
  if (error?.code === 'ENOENT') return null;
  throw error;
});
const { chromium, request: playwrightRequest } = require(
  path.join(resolvePlaywrightRoot(), 'playwright')
);

const passwords = {
  customer: 'CustomerT80E2E2026',
  service: 'ServiceT80E2E2026',
  admin: 'AdminT80E2E2026'
};
const browserMessages = [];
const pageErrors = [];
const apiFailures = [];
const apiResponses = [];
const pages = [];
let backendProcess;
let frontendProcess;
let browser;
let apiContext;
let tempDir;

await fs.mkdir(artifactDir, { recursive: true });
await fs.rm(path.join(artifactDir, 't80-receipt-failure.txt'), { force: true });
for (const name of await fs.readdir(artifactDir)) {
  if (name.startsWith('t80-receipt-failure-') && name.endsWith('.png')) {
    await fs.rm(path.join(artifactDir, name), { force: true });
  }
}

try {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'zhangling-t80-receipt-'));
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
    SQLITE_DATABASE_PATH: path.join(tempDir, 't80-receipt.sqlite'),
    UPLOAD_ROOT: path.join(tempDir, 'uploads'),
    CUSTOMER_INITIAL_PASSWORD: passwords.customer,
    SERVICE_INITIAL_PASSWORD: passwords.service,
    ADMIN_INITIAL_PASSWORD: passwords.admin,
    TOKEN_SECRET: 't80-browser-e2e-secret-not-for-production',
    LOCAL_ATTACHMENT_DOWNLOAD_SIGNING_KEY: 't80-local-browser-download-key-1234567890',
    RESET_INITIAL_PASSWORDS_ON_STARTUP: 'true',
    API_EXECUTION_ENABLED: 'false',
    PROVIDER_EXECUTION_ENV: 'sandbox',
    MODEL_PROVIDER: 'disabled',
    MODEL_GATEWAY_ENABLED: 'false',
    DEEPSEEK_API_KEY: '',
    LOG_LEVEL: 'warn'
  });
  await waitForHttp(`${backendUrl}/health/live`, backendProcess, 'backend');

  frontendProcess = startProcess(process.execPath, ['scripts/dev-server.mjs'], frontendRoot, {
    FRONTEND_PORT: String(frontendPort),
    FRONTEND_HOST: '127.0.0.1',
    BACKEND_ORIGIN: backendUrl,
    NODE_ENV: 'development'
  });
  await waitForHttp(`${frontendUrl}/login`, frontendProcess, 'frontend', 60_000);

  apiContext = await playwrightRequest.newContext({ baseURL: frontendUrl });
  const customerApi = await apiLogin(apiContext, 'customer', passwords.customer);
  const serviceApi = await apiLogin(apiContext, 'service', passwords.service);
  const adminApi = await apiLogin(apiContext, 'admin', passwords.admin);
  await api(apiContext, customerApi.token, '/api/chat/messages', {
    message: '杭州云帆科技有限公司'
  });
  await api(apiContext, customerApi.token, '/api/chat/messages', {
    message: '小规模，主要业务是服务，目前已有代账公司'
  });
  const initial = await api(apiContext, adminApi.token, '/api/bootstrap', null, 'GET');
  const task = initial.taxTasks.find(
    (item) => item.t80Execution?.workflowId === 'invoice_application_review'
  );
  assert.ok(task?.t80Execution, 'invoice T80 task should be created by onboarding');
  let taskVersion = task.version;
  const transition = async (token, action, actorRole, extra = {}) => {
    const result = await api(
      apiContext,
      token,
      '/api/t80/workflow-executions/transition',
      {
        taskId: task.id,
        expectedVersion: taskVersion,
        action,
        actorRole,
        reason: `${action} T80 浏览器验收`,
        ...extra
      }
    );
    taskVersion = result.task.version;
    return result;
  };
  await transition(serviceApi.token, 'assign', 'invoice_operator');
  await transition(serviceApi.token, 'start', 'invoice_operator');
  await transition(serviceApi.token, 'submit_review', 'invoice_operator');
  await transition(adminApi.token, 'approve_review', 'reviewer');
  await transition(adminApi.token, 'authorize_external', 'reviewer', {
    authorizationId: 'authorization_t80_browser_receipt'
  });

  const receiptPath = path.join(tempDir, 't80-invoice-receipt.pdf');
  await fs.writeFile(
    receiptPath,
    Buffer.from('%PDF-1.4\nT80 fictional browser acceptance receipt\n%%EOF\n')
  );

  browser = await chromium.launch({ headless: true });
  const service = await openRolePage(
    browser,
    frontendUrl,
    'service',
    passwords.service,
    '/app/internal'
  );
  await selectTaxTask(service.page, task);
  const receiptSection = service.page.getByRole('heading', {
    name: '办理回执',
    exact: true
  }).locator('..');
  await receiptSection.getByLabel('外部业务编号（必填）').fill('invoice-browser-result-001');
  await receiptSection.getByLabel('发票号码').fill('INV-BROWSER-T80-001');
  await receiptSection.getByLabel('开票日期').fill('2026-08-01');
  await receiptSection.getByLabel('购买方名称').fill('脱敏测试企业');
  await receiptSection.getByLabel('价税合计（分）').fill('10000');
  await receiptSection.getByLabel('税额（分）').fill('600');
  await receiptSection.locator('input[type="file"]').setInputFiles(receiptPath);
  await receiptSection.getByText('已核对并确认该回执产生真实法律/业务效果', { exact: true }).click();
  await receiptSection.locator('[data-action="manual-receipt-submit"]').click();
  await service.page.getByText('办理回执已上传，等待确认。', { exact: true }).waitFor();
  await service.page.getByTestId('t80-receipt-review-evidence').waitFor();
  await service.page.getByText('当前账号是回执办理人', { exact: false }).waitFor();
  assert.equal(
    await service.page.locator('[data-action="manual-receipt-review"]').isDisabled(),
    true,
    'receipt operator must not review the same receipt'
  );
  await hideDevelopmentTools(service.page);
  await service.page.screenshot({
    path: path.join(artifactDir, '08-receipt-uploaded-self-review-blocked.png'),
    fullPage: true
  });

  const afterUpload = await api(apiContext, adminApi.token, '/api/bootstrap', null, 'GET');
  const uploadedTask = afterUpload.taxTasks.find((item) => item.id === task.id);
  const evidence = afterUpload.executionEvidenceRecords.find(
    (item) => item.id === uploadedTask.t80Execution.state.receiptId
  );
  assert.equal(evidence.operatorUserId, serviceApi.id);
  assert.equal(evidence.externalTaskId, 'invoice-browser-result-001');
  assert.equal(evidence.reviewStatus, 'uploaded');

  const admin = await openRolePage(
    browser,
    frontendUrl,
    'admin',
    passwords.admin,
    '/app/internal',
    'workbench'
  );
  await selectTaxTask(admin.page, task);
  const reviewSection = admin.page.getByRole('heading', {
    name: '独立复核',
    exact: true
  }).locator('..');
  await reviewSection.getByLabel('复核意见').fill('已下载并核对回执附件、外部编号与金额。');
  assert.equal(
    await reviewSection.locator('[data-action="manual-receipt-review"]').isDisabled(),
    true,
    'review must remain disabled until the attachment is inspected'
  );
  await reviewSection.getByRole('button', { name: '查看附件 1', exact: true }).click();
  await admin.page.getByText('回执附件已下载，请核对后再提交复核。', { exact: true }).waitFor();
  await reviewSection.getByRole('button', { name: '已查看附件 1', exact: true }).waitFor();
  const reviewButton = reviewSection.locator('[data-action="manual-receipt-review"]');
  await waitForCondition(
    () => reviewButton.isEnabled(),
    'independent review button did not become enabled after refresh'
  );
  assert.equal(
    await reviewButton.isEnabled(),
    true,
    'independent reviewer should be able to approve only after inspection'
  );
  await hideDevelopmentTools(admin.page);
  await admin.page.screenshot({
    path: path.join(artifactDir, '09-independent-review-evidence-inspected.png'),
    fullPage: true
  });
  await reviewButton.click();
  await admin.page.getByText('回执复核已通过，等待客户确认。', { exact: true }).waitFor();
  await admin.page.waitForLoadState('networkidle');

  await admin.page.reload({ waitUntil: 'domcontentloaded' });
  await selectTaxTask(admin.page, task);
  await admin.page.getByText('回执已复核，等待客户确认结果。', { exact: true }).waitFor();
  await hideDevelopmentTools(admin.page);
  await admin.page.screenshot({
    path: path.join(artifactDir, '10-review-persisted-customer-confirming.png'),
    fullPage: true
  });

  const finalBootstrap = await api(apiContext, adminApi.token, '/api/bootstrap', null, 'GET');
  const finalTask = finalBootstrap.taxTasks.find((item) => item.id === task.id);
  const finalEvidence = finalBootstrap.executionEvidenceRecords.find(
    (item) => item.id === evidence.id
  );
  const businessObject = finalBootstrap.businessObjects.find(
    (item) => item.sourceTaskId === task.id
  );
  const businessCase = finalBootstrap.businessCases.find(
    (item) => item.sourceTaskId === task.id
  );
  assert.equal(finalTask.t80Execution.state.mainStatus, 'completed');
  assert.equal(finalEvidence.reviewStatus, 'approved');
  assert.equal(finalEvidence.operatorUserId, serviceApi.id);
  assert.equal(finalEvidence.reviewerUserId, adminApi.id);
  assert.notEqual(finalEvidence.operatorUserId, finalEvidence.reviewerUserId);
  assert.equal(businessObject.status, 'customer_confirming');
  assert.equal(businessCase.status, 'customer_confirming');
  assert.ok(apiResponses.some((item) => (
    item.url.includes(`/api/chat/attachments/${evidence.receiptFileRefs[0]}/content`)
      && item.status === 200
  )), 'browser must download the exact receipt attachment');
  assert.deepEqual(apiFailures, [], `unexpected API failures: ${JSON.stringify(apiFailures)}`);
  assert.deepEqual(browserMessages, [], `browser console warnings/errors: ${JSON.stringify(browserMessages)}`);
  assert.deepEqual(pageErrors, [], `page errors: ${JSON.stringify(pageErrors)}`);

  await fs.writeFile(path.join(artifactDir, 't80-receipt-evidence.json'), `${JSON.stringify({
    ok: true,
    testedAt: new Date().toISOString(),
    gitSha: execFileSync('git', ['-C', workspaceRoot, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    browser: 'chromium',
    viewport: '1440x1000',
    storage: 'isolated_sqlite',
    productionSuccessSimulated: false,
    externalExecutionEnabled: false,
    operatorUserId: finalEvidence.operatorUserId,
    reviewerUserId: finalEvidence.reviewerUserId,
    identitiesSeparated: true,
    attachmentDownloaded: true,
    refreshPersistenceVerified: true,
    finalTaskStatus: finalTask.t80Execution.state.mainStatus,
    finalEvidenceStatus: finalEvidence.reviewStatus,
    businessObjectStatus: businessObject.status,
    businessCaseStatus: businessCase.status,
    consoleWarningsOrErrors: browserMessages.length,
    pageErrors: pageErrors.length,
    unexpectedApiFailures: apiFailures.length,
    screenshots: [
      '08-receipt-uploaded-self-review-blocked.png',
      '09-independent-review-evidence-inspected.png',
      '10-review-persisted-customer-confirming.png'
    ]
  }, null, 2)}\n`);
  console.log(`T80 manual receipt browser E2E passed: 3/3\nEvidence: ${artifactDir}`);
} catch (error) {
  for (const { username, page } of pages) {
    await page.screenshot({
      path: path.join(artifactDir, `t80-receipt-failure-${username}.png`),
      fullPage: true
    }).catch(() => {});
  }
  await fs.writeFile(
    path.join(artifactDir, 't80-receipt-failure.txt'),
    `${error?.stack || error}\n${JSON.stringify({ browserMessages, pageErrors, apiFailures }, null, 2)}\n${processDiagnostics()}\n`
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

async function selectTaxTask(page, task) {
  await page.locator('input[placeholder="搜索企业、任务、凭证或回执"]').waitFor({ timeout: 30_000 });
  const teamButton = page.getByRole('button', { name: '团队', exact: true });
  if (await teamButton.getAttribute('aria-pressed') !== 'true') await teamButton.click();
  const more = page.locator('details.operator-secondary-workspaces');
  if (await more.getAttribute('open') === null) await more.locator('summary').click();
  await more.locator('[data-workspace-id="all"]').click();
  await page.locator('input[placeholder="搜索企业、任务、凭证或回执"]').fill(task.title);
  const taskButton = page.locator(`[data-queue-key="tax:${task.id}"]`);
  await taskButton.waitFor({ state: 'visible', timeout: 30_000 });
  await taskButton.click();
}

async function openRolePage(browserInstance, frontendUrl, username, password, expectedPath, workspace = null) {
  const context = await browserInstance.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  pages.push({ username, page });
  page.on('console', (message) => {
    if (['warning', 'error'].includes(message.type())) {
      browserMessages.push({ username, type: message.type(), message: message.text() });
    }
  });
  page.on('pageerror', (error) => {
    pageErrors.push({ username, message: error?.stack || error?.message || String(error) });
  });
  page.on('response', (response) => {
    if (!response.url().includes('/api/')) return;
    const item = {
      username,
      method: response.request().method(),
      url: response.url(),
      status: response.status()
    };
    apiResponses.push(item);
    if (response.status() >= 400) apiFailures.push(item);
  });
  page.on('requestfailed', (request) => {
    if (!request.url().includes('/api/')) return;
    apiFailures.push({
      username,
      method: request.method(),
      url: request.url(),
      status: 'failed',
      error: request.failure()?.errorText || 'unknown'
    });
  });
  page.on('dialog', (dialog) => dialog.accept());
  const captchaResponse = page.waitForResponse((response) => (
    response.url().includes('/api/auth/captcha')
      && response.request().method() === 'GET'
  ));
  await page.goto(`${frontendUrl}/login`, { waitUntil: 'domcontentloaded' });
  const challenge = await (await captchaResponse).json();
  const captchaCode = readCaptchaCode(challenge.image);
  assert.match(captchaCode, /^\d{4}$/);
  await page.locator('input[name="account"]').fill(username);
  await page.locator('input[name="password"]').fill(password);
  await page.locator('input[name="captchaCode"]').fill(captchaCode);
  await page.getByRole('button', { name: '登录' }).click();
  await enterWorkspaceIfNeeded(page, { workspace, expectedPath });
  await page.waitForURL((url) => url.pathname.startsWith(expectedPath), { timeout: 30_000 });
  await page.waitForLoadState('domcontentloaded');
  return { context, page };
}

async function apiLogin(request, username, password) {
  const captchaResponse = await request.get('/api/auth/captcha');
  assert.equal(captchaResponse.ok(), true);
  const challenge = await captchaResponse.json();
  return (await api(request, null, '/api/auth/login', {
    username,
    password,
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
  if (!response.ok()) {
    throw new Error(`${requestPath}: ${response.status()} ${JSON.stringify(payload)}`);
  }
  return payload;
}

async function hideDevelopmentTools(page) {
  await page.evaluate(() => {
    document.querySelectorAll('nextjs-portal').forEach((node) => node.remove());
  });
}

async function waitForCondition(check, message, timeout = 15_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(message);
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
      if (output.length > 200) output.shift();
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

async function waitForHttp(url, processHandle, label, timeout = 30_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (processHandle.exitCode !== null) {
      throw new Error(`${label} exited early:\n${processHandle.output.join('')}`);
    }
    try {
      const response = await fetch(url);
      if (response.ok) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`${label} did not become ready:\n${processHandle.output.join('')}`);
}

async function reserveFreePort() {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : null;
      server.close(() => port
        ? resolve(port)
        : reject(new Error('free port unavailable')));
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
  for (const candidate of candidates) {
    if (existsSync(path.join(candidate, 'playwright/package.json'))) return candidate;
  }
  throw new Error('Playwright runtime is not available.');
}

function processDiagnostics() {
  return [
    backendProcess ? `backend:\n${backendProcess.output.join('')}` : '',
    frontendProcess ? `frontend:\n${frontendProcess.output.join('')}` : ''
  ].filter(Boolean).join('\n');
}
