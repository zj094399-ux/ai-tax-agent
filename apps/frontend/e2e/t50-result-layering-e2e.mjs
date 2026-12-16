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
  || path.join(workspaceRoot, 'docs/reports/t50-browser-evidence');
const nextEnvPath = path.join(frontendRoot, 'next-env.d.ts');
const originalNextEnv = await fs.readFile(nextEnvPath).catch((error) => {
  if (error?.code === 'ENOENT') return null;
  throw error;
});
const playwrightRoot = resolvePlaywrightRoot();
const { chromium, request: playwrightRequest } = require(path.join(playwrightRoot, 'playwright'));

const password = 'ServiceT50E2E2026';
let backendProcess;
let frontendProcess;
let browser;
let apiContext;
let tempDir;

await fs.mkdir(artifactDir, { recursive: true });
await fs.rm(path.join(artifactDir, 'failure.txt'), { force: true });

try {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'zhangling-t50-browser-'));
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
    SQLITE_DATABASE_PATH: path.join(tempDir, 't50-e2e.sqlite'),
    UPLOAD_ROOT: path.join(tempDir, 'uploads'),
    SERVICE_INITIAL_PASSWORD: password,
    TOKEN_SECRET: 't50-browser-e2e-secret-not-for-production',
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
  const serviceUser = await apiLogin(apiContext, 'service', password);
  const bootstrap = await api(apiContext, serviceUser.token, '/api/bootstrap', null, 'GET');
  const enterprise = bootstrap.enterprises[0];
  assert.ok(enterprise?.id, 'service workspace should include one enterprise');

  const scenarios = buildScenarios({
    organizationId: bootstrap.organization.id,
    enterpriseId: enterprise.id,
    reviewerId: serviceUser.id
  });
  let activeScenario = scenarios.bookkeeping;

  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();

  await page.route('**/api/health', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ ok: true, storage: 'postgres-contract-fixture' })
  }));
  await page.route('**/api/ai-artifacts/list', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      ok: true,
      artifacts: [activeScenario],
      total: 1,
      page: 1,
      pageSize: 100
    })
  }));
  await page.route('**/api/task-os/tasks/list', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ ok: true, tasks: [], total: 0, page: 1, pageSize: 100 })
  }));
  await page.route('**/api/task-os/queue/metrics', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ ok: true, metrics: { depth: 0, queued: 0, running: 0, succeeded: 0, failed: 0 } })
  }));

  await login(page, frontendUrl, 'service', password);
  await enterWorkspaceIfNeeded(page, { expectedPath: '/app/internal' });
  await page.waitForURL((url) => url.pathname.startsWith('/app/internal'), { timeout: 30000 });
  await page.addStyleTag({ content: 'nextjs-portal { display: none !important; }' });

  await openArtifact(page, 'results');
  await page.getByText('正式结果已形成', { exact: true }).waitFor({ state: 'visible' });
  await page.getByText('人工修改', { exact: true }).waitFor({ state: 'visible' });
  await page.getByText('正式账务服务', { exact: true }).waitFor({ state: 'visible' });
  await assertNoHorizontalOverflow(page);
  await hideDevelopmentTools(page);
  await page.screenshot({
    path: path.join(artifactDir, 't50-bookkeeping-1440x900.png'),
    fullPage: false
  });

  activeScenario = scenarios.invoice;
  await page.reload({ waitUntil: 'domcontentloaded' });
  await openArtifact(page, 'results');
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.getByText('沙箱验证', { exact: true }).first().waitFor({ state: 'visible' });
  await page.getByText('不是正式结果', { exact: false }).waitFor({ state: 'visible' });
  assert.equal(await page.getByText('正式结果已形成', { exact: true }).count(), 0);
  await assertNoHorizontalOverflow(page);
  await hideDevelopmentTools(page);
  await page.screenshot({
    path: path.join(artifactDir, 't50-invoice-1280x720.png'),
    fullPage: false
  });

  activeScenario = scenarios.filing;
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await openArtifact(page, 'ai_review');
  await page.getByText('等待人工确认', { exact: true }).waitFor({ state: 'visible' });
  await page.getByText('资料不足，需要补齐后再判断。', { exact: true }).first().waitFor({ state: 'visible' });
  assert.equal(await page.getByText('正式结果已形成', { exact: true }).count(), 0);
  await assertNoHorizontalOverflow(page);
  await hideDevelopmentTools(page);
  await page.screenshot({
    path: path.join(artifactDir, 't50-filing-1440x900.png'),
    fullPage: false
  });

  await fs.writeFile(path.join(artifactDir, 'evidence.json'), `${JSON.stringify({
    ok: true,
    browser: 'chromium',
    workbench: 'finance_operator',
    syntheticContractFixtures: true,
    productionSuccessSimulated: false,
    scenarios: {
      bookkeeping: 'Accounting Service 正式结果与人工修改差异',
      invoice: '沙箱验证，明确不是正式结果',
      filing: '资料不足，等待人工确认'
    },
    viewports: ['1440x900', '1280x720']
  }, null, 2)}\n`);

  console.log(`T50 result layering browser E2E passed: 3/3\nEvidence: ${artifactDir}`);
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

function buildScenarios({ organizationId, enterpriseId, reviewerId }) {
  const base = {
    organizationId,
    enterpriseId,
    accountBookId: 'book-t50',
    agentType: 'bookkeeping',
    businessCapabilityId: 'bookkeeping_preparation',
    confidenceBasisPoints: 8600,
    riskLevel: 'L2',
    linkedBusinessCommandId: '',
    linkedApprovalRequestId: '',
    linkedExecutionRecordId: '',
    createdBy: 'user-ai-preparer',
    createdAt: '2026-07-20T08:00:00.000Z',
    updatedAt: '2026-07-20T09:00:00.000Z'
  };
  const source = (taskId, resourceType, resourceId, version = 1) => resultLayer({
    layerType: 'source_basis',
    sourceType: 'customer_provided',
    displayStatus: 'source_available',
    taskId,
    organizationId,
    enterpriseId,
    evidenceRefs: [{ resourceType, resourceId, version }]
  });
  const ai = (taskId, layerType, evidenceRefs, safeFailure = null) => resultLayer({
    layerType,
    sourceType: 'ai_generated',
    displayStatus: safeFailure ? 'pending_human_confirmation' : 'ai_output_pending_review',
    taskId,
    organizationId,
    enterpriseId,
    evidenceRefs,
    requiresHumanConfirmation: true,
    safeFailure
  });

  const bookkeepingTaskId = 'task-t50-bookkeeping';
  const bookkeepingSource = source(bookkeepingTaskId, 'bank_statement', 'bank-statement-t50');
  const bookkeepingAi = ai(
    bookkeepingTaskId,
    'ai_draft',
    bookkeepingSource.provenance.evidenceRefs
  );
  const bookkeepingReview = resultLayer({
    layerType: 'human_review_result',
    sourceType: 'human_reviewed',
    displayStatus: 'approved',
    taskId: bookkeepingTaskId,
    organizationId,
    enterpriseId,
    version: 2,
    evidenceRefs: [{ resourceType: 'ai_artifact', resourceId: 'artifact-t50-bookkeeping', version: 1 }],
    humanReview: {
      status: 'approved',
      reviewerId,
      comment: '金额与银行流水一致',
      modificationReason: '补充业务摘要',
      changedFields: ['summary']
    }
  });
  const bookkeepingAuthorization = resultLayer({
    layerType: 'authorized_instruction',
    sourceType: 'human_reviewed',
    executionMode: 'accounting_service',
    displayStatus: 'authorized_for_controlled_execution',
    taskId: bookkeepingTaskId,
    organizationId,
    enterpriseId,
    version: 3,
    evidenceRefs: [{ resourceType: 'ai_artifact', resourceId: 'artifact-t50-bookkeeping', version: 2 }],
    humanReview: { status: 'approved', reviewerId }
  });
  const bookkeepingFinal = resultLayer({
    layerType: 'final_result',
    sourceType: 'accounting_service',
    executionMode: 'accounting_service',
    displayStatus: 'formally_completed',
    taskId: bookkeepingTaskId,
    organizationId,
    enterpriseId,
    version: 4,
    evidenceRefs: [
      { resourceType: 'voucher_entry', resourceId: 'voucher-entry-t50', version: 1 },
      { resourceType: 'execution_record', resourceId: 'execution-record-t50', version: 1 }
    ],
    isFormalResult: true,
    legalEffect: true,
    execution: { completedBy: reviewerId, completedAt: '2026-07-20T09:00:00.000Z' }
  });

  const invoiceTaskId = 'task-t50-invoice';
  const invoiceSource = source(invoiceTaskId, 'invoice', 'invoice-source-t50');
  const invoiceAi = ai(invoiceTaskId, 'ai_draft', invoiceSource.provenance.evidenceRefs);
  const invoiceReview = resultLayer({
    layerType: 'human_review_result',
    sourceType: 'human_reviewed',
    displayStatus: 'approved',
    taskId: invoiceTaskId,
    organizationId,
    enterpriseId,
    version: 2,
    evidenceRefs: [{ resourceType: 'ai_artifact', resourceId: 'artifact-t50-invoice', version: 1 }],
    humanReview: { status: 'approved', reviewerId }
  });
  const invoiceSandbox = resultLayer({
    layerType: 'system_recognition',
    sourceType: 'sandbox_validation',
    executionMode: 'sandbox_validation',
    displayStatus: 'sandbox_validated',
    taskId: invoiceTaskId,
    organizationId,
    enterpriseId,
    version: 3,
    evidenceRefs: [{ resourceType: 'execution_attempt', resourceId: 'sandbox-attempt-t50', version: 1 }],
    requiresHumanConfirmation: true,
    execution: { completedBy: reviewerId, completedAt: '2026-07-20T09:00:00.000Z' }
  });

  const filingTaskId = 'task-t50-filing';
  const filingPending = ai(
    filingTaskId,
    'pending_human_confirmation',
    [],
    { code: 'MISSING_INFORMATION', handoffRequired: true }
  );

  return {
    bookkeeping: {
      ...base,
      artifactId: 'artifact-t50-bookkeeping',
      taskId: bookkeepingTaskId,
      contentVersion: 4,
      outputType: 'voucher_draft',
      status: 'approved',
      title: '银行手续费凭证审核',
      summary: '根据银行流水生成凭证草稿，人工补充摘要后已正式入账。',
      sourceRefs: bookkeepingSource.provenance.evidenceRefs,
      targetRef: { resourceType: 'account_book', resourceId: 'book-t50' },
      outputPayload: { period: '2026-07', summary: '银行手续费', amount: 120 },
      humanReviewedPayload: { period: '2026-07', summary: '支付银行账户管理费', amount: 120 },
      humanRevision: {
        before: { period: '2026-07', summary: '银行手续费', amount: 120 },
        after: { period: '2026-07', summary: '支付银行账户管理费', amount: 120 },
        changedFields: ['summary'],
        modifiedBy: reviewerId,
        modifiedAt: '2026-07-20T08:30:00.000Z',
        reason: '补充业务摘要'
      },
      reviewStatus: 'approved',
      reviewerId,
      reviewComment: '金额与银行流水一致',
      resultLayer: bookkeepingFinal,
      resultLayers: [
        bookkeepingSource,
        bookkeepingAi,
        bookkeepingReview,
        bookkeepingAuthorization,
        bookkeepingFinal
      ]
    },
    invoice: {
      ...base,
      artifactId: 'artifact-t50-invoice',
      agentType: 'invoice',
      businessCapabilityId: 'invoice_processing',
      taskId: invoiceTaskId,
      contentVersion: 3,
      outputType: 'invoice_draft',
      status: 'approved',
      title: '开票信息验证',
      summary: '开票资料仅在沙箱环境完成链路验证，未调用生产开票服务。',
      sourceRefs: invoiceSource.provenance.evidenceRefs,
      targetRef: { resourceType: 'invoice_application', resourceId: 'invoice-t50' },
      outputPayload: { period: '2026-07', invoiceType: '增值税普通发票', amount: 18640 },
      humanReviewedPayload: null,
      humanRevision: null,
      reviewStatus: 'approved',
      reviewerId,
      reviewComment: '资料格式已核对',
      resultLayer: invoiceSandbox,
      resultLayers: [invoiceSource, invoiceAi, invoiceReview, invoiceSandbox]
    },
    filing: {
      ...base,
      artifactId: 'artifact-t50-filing',
      agentType: 'declaration',
      businessCapabilityId: 'declaration_preparation',
      taskId: filingTaskId,
      contentVersion: 1,
      outputType: 'declaration_draft',
      status: 'pending_review',
      title: '增值税申报资料核对',
      summary: '本期银行回单尚未提供，无法形成确定性申报建议。',
      sourceRefs: [],
      targetRef: { resourceType: 'declaration_task', resourceId: 'filing-t50' },
      outputPayload: {
        period: '2026-07',
        missingInformation: ['银行回单', '销项发票汇总'],
        riskInformation: ['资料不完整，不能提交申报']
      },
      humanReviewedPayload: null,
      humanRevision: null,
      reviewStatus: 'pending_review',
      reviewerId: '',
      reviewComment: '',
      resultLayer: filingPending,
      resultLayers: [filingPending]
    }
  };
}

function resultLayer({
  layerType,
  sourceType,
  executionMode = 'none',
  displayStatus,
  taskId,
  organizationId,
  enterpriseId,
  version = 1,
  evidenceRefs = [],
  isFormalResult = false,
  legalEffect = false,
  requiresHumanConfirmation = false,
  humanReview = null,
  execution = null,
  safeFailure = null
}) {
  return {
    schemaVersion: '2026-07-20.result-layer.v1',
    layerType,
    sourceType,
    executionMode,
    displayStatus,
    isFormalResult,
    legalEffect,
    requiresHumanConfirmation,
    provenance: {
      capabilityId: 't50-browser-contract',
      tenantId: organizationId,
      enterpriseId,
      taskId,
      version,
      evidenceRefs
    },
    humanReview,
    execution,
    safeFailure
  };
}

async function openArtifact(page, workspace) {
  await page.locator('.operator-workbench-v51').waitFor({ state: 'visible' });
  await page.getByRole('button', { name: '团队', exact: true }).click();
  await page.locator(`[data-workspace-id="${workspace}"]`).click();
  const row = page.locator('[data-queue-kind="ai_artifact"]').first();
  await row.waitFor({ state: 'visible' });
  await row.click();
  await page.locator('.operator-result-layer-view').waitFor({ state: 'visible' });
}

async function login(page, frontendUrl, username, accountPassword) {
  const captchaResponse = page.waitForResponse((response) => (
    response.url().includes('/api/auth/captcha') && response.request().method() === 'GET'
  ));
  await page.goto(`${frontendUrl}/login`, { waitUntil: 'domcontentloaded' });
  const challenge = await (await captchaResponse).json();
  const captchaCode = readCaptchaCode(challenge.image);
  await page.locator('input[name="account"]').fill(username);
  await page.locator('input[name="password"]').fill(accountPassword);
  await page.locator('input[name="captchaCode"]').fill(captchaCode);
  await page.getByRole('button', { name: '登录' }).click();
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

async function assertNoHorizontalOverflow(page) {
  const overflow = await page.evaluate(() => ({
    viewportWidth: document.documentElement.clientWidth,
    documentWidth: document.documentElement.scrollWidth,
    workbenchOverflow: (() => {
      const element = document.querySelector('.operator-workbench-v51');
      return element instanceof HTMLElement ? element.scrollWidth - element.clientWidth : 0;
    })()
  }));
  assert.ok(overflow.documentWidth <= overflow.viewportWidth + 1, `document overflow: ${JSON.stringify(overflow)}`);
  assert.ok(overflow.workbenchOverflow <= 1, `workbench overflow: ${JSON.stringify(overflow)}`);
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
