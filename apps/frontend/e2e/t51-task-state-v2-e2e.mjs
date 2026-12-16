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
  || path.join(workspaceRoot, 'docs/reports/t51-browser-evidence');
const nextEnvPath = path.join(frontendRoot, 'next-env.d.ts');
const originalNextEnv = await fs.readFile(nextEnvPath).catch((error) => {
  if (error?.code === 'ENOENT') return null;
  throw error;
});
const { chromium, request: playwrightRequest } = require(path.join(resolvePlaywrightRoot(), 'playwright'));

const password = 'ServiceT51E2E2026';
let backendProcess;
let frontendProcess;
let browser;
let apiContext;
let tempDir;

await fs.mkdir(artifactDir, { recursive: true });
await fs.rm(path.join(artifactDir, 'failure.txt'), { force: true });

try {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'zhangling-t51-browser-'));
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
    SQLITE_DATABASE_PATH: path.join(tempDir, 't51-e2e.sqlite'),
    UPLOAD_ROOT: path.join(tempDir, 'uploads'),
    SERVICE_INITIAL_PASSWORD: password,
    TOKEN_SECRET: 't51-browser-e2e-secret-not-for-production',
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
  const bootstrap = await api(apiContext, null, '/api/bootstrap', null, 'GET');
  const enterprise = bootstrap.enterprises[0];
  assert.ok(enterprise?.id, 'service workspace should include one enterprise');

  const scenarios = buildScenarios({
    organizationId: bootstrap.organization.id,
    enterpriseId: enterprise.id,
    ownerId: serviceUser.id
  });
  let activeTask = scenarios.v2Active;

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
    body: JSON.stringify({ ok: true, artifacts: [], total: 0, page: 1, pageSize: 100 })
  }));
  await page.route('**/api/task-os/tasks/list', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ ok: true, tasks: [activeTask], total: 1, page: 1, pageSize: 100 })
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

  await openTask(page);
  await page.getByText('状态已核验', { exact: true }).waitFor({ state: 'visible' });
  await page.getByText('回执复核 · 审核中', { exact: true }).waitFor({ state: 'visible' });
  await page.getByText('审核已通过 · 授权有效', { exact: true }).waitFor({ state: 'visible' });
  await page.getByText('尚未形成正式财税结果', { exact: true }).waitFor({ state: 'visible' });
  await assertNoHorizontalOverflow(page);
  await hideDevelopmentTools(page);
  await page.screenshot({
    path: path.join(artifactDir, 't51-v2-active-1440x900.png'),
    fullPage: false
  });

  activeTask = scenarios.legacy;
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await openTask(page);
  const legacySummary = page.locator('.operator-task-state-summary');
  await legacySummary.getByText('历史状态 · 待核验', { exact: true }).waitFor({ state: 'visible' });
  await legacySummary.getByText('历史审核与授权未核验', { exact: true }).waitFor({ state: 'visible' });
  await legacySummary.getByText('事项已完成 · 非正式财税结果', { exact: true }).waitFor({ state: 'visible' });
  await page.getByText('请先核验任务状态', { exact: true }).waitFor({ state: 'visible' });
  assert.equal(await page.getByText('正式结果已形成', { exact: true }).count(), 0);
  assert.equal(await page.getByText('回执已复核，等待客户确认结果。', { exact: true }).count(), 0);
  await assertNoHorizontalOverflow(page);
  await hideDevelopmentTools(page);
  await page.screenshot({
    path: path.join(artifactDir, 't51-legacy-unverified-1280x720.png'),
    fullPage: false
  });

  activeTask = scenarios.manualVerification;
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await openTask(page);
  const manualSummary = page.locator('.operator-task-state-summary');
  await manualSummary.getByText('状态需人工核验', { exact: true }).waitFor({ state: 'visible' });
  await manualSummary.getByText('已阻断，需人工处理', { exact: true }).waitFor({ state: 'visible' });
  assert.equal(await page.getByText('正式结果已形成', { exact: true }).count(), 0);
  await assertNoHorizontalOverflow(page);
  await hideDevelopmentTools(page);
  await page.screenshot({
    path: path.join(artifactDir, 't51-manual-verification-1440x900.png'),
    fullPage: false
  });

  await fs.writeFile(path.join(artifactDir, 'evidence.json'), `${JSON.stringify({
    ok: true,
    browser: 'chromium',
    workbench: 'finance_operator',
    syntheticContractFixtures: true,
    productionSuccessSimulated: false,
    scenarios: {
      v2Active: '回执复核中的 V2 状态，审核和授权独立显示',
      legacy: '历史完成状态仍明确为待核验且不是正式财税结果',
      manualVerification: '状态异常时转人工核验并显示阻断'
    },
    viewports: ['1440x900', '1280x720']
  }, null, 2)}\n`);

  console.log(`T51 task state V2 browser E2E passed: 3/3\nEvidence: ${artifactDir}`);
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

function buildScenarios({ organizationId, enterpriseId, ownerId }) {
  const base = {
    organizationId,
    enterpriseId,
    type: 'bookkeeping',
    reviewedBy: ownerId,
    createdAt: '2026-07-20T08:00:00.000Z',
    updatedAt: '2026-07-20T09:00:00.000Z',
    version: 2
  };
  const state = (patch = {}) => ({
    schemaVersion: '2026-07-20.task-state.v2',
    lifecycleType: 'periodic_service',
    businessStage: 'receipt_review',
    mainStatus: 'reviewing',
    waitingReason: 'waiting_review',
    reviewStatus: 'approved',
    authorizationStatus: 'approved',
    exceptionStatus: 'none',
    executionMode: 'manual_external',
    owner: {
      actorType: 'human',
      userId: ownerId,
      role: 'finance_operator',
      organizationId
    },
    evidence: [
      { resourceType: 'manual_receipt', resourceId: 'receipt-t51', version: 1 },
      { resourceType: 'authorization_record', resourceId: 'authorization-t51', version: 1 }
    ],
    isFormalResult: false,
    legacy: null,
    version: 2,
    ...patch
  });
  return {
    v2Active: {
      ...base,
      id: 'task-t51-v2-active',
      title: '复核本期做账回执',
      summary: '人工办理回执等待独立复核。',
      status: 'receipt_reviewing',
      stateModelVersion: 'v2',
      stateProjectionStatus: 'v2_active',
      stateV2: state()
    },
    legacy: {
      ...base,
      id: 'task-t51-legacy',
      title: '核验历史做账任务',
      summary: '历史任务已完成，但审核、授权和正式结果尚未核验。',
      status: 'completed_with_evidence',
      stateModelVersion: 'legacy',
      stateProjectionStatus: 'legacy_unverified',
      stateV2: state({
        businessStage: 'archived',
        mainStatus: 'completed',
        waitingReason: null,
        reviewStatus: 'not_started',
        authorizationStatus: 'not_required',
        executionMode: 'ai_preparation',
        owner: null,
        evidence: [],
        legacy: {
          sourceFamily: 'tax_tasks',
          sourceStatus: 'completed_with_evidence',
          verificationRequired: true,
          projectionReason: 'legacy_status_projection'
        }
      })
    },
    manualVerification: {
      ...base,
      id: 'task-t51-manual-verification',
      title: '人工核验异常任务状态',
      summary: '状态数据需要人工核对后才能继续。',
      status: 'blocked',
      stateModelVersion: 'v2',
      stateProjectionStatus: 'manual_verification_required',
      stateProjectionErrors: ['TASK_STATE_EVIDENCE_REQUIRED'],
      stateV2: state({
        businessStage: 'receipt_review',
        mainStatus: 'paused',
        waitingReason: 'waiting_manual_operation',
        reviewStatus: 'pending',
        authorizationStatus: 'pending',
        exceptionStatus: 'blocked',
        executionMode: 'manual_intervention',
        evidence: []
      })
    }
  };
}

async function openTask(page) {
  await page.locator('.operator-workbench-v51').waitFor({ state: 'visible' });
  await page.getByRole('button', { name: '团队', exact: true }).click();
  await page.locator('.operator-secondary-workspaces > summary').click();
  await page.locator('[data-workspace-id="all"]').click();
  const row = page.locator('[data-queue-kind="tax_task"]').first();
  await row.waitFor({ state: 'visible' });
  await row.click();
  await page.locator('.operator-task-state-summary').waitFor({ state: 'visible' });
}

async function login(page, frontendUrl, username, accountPassword) {
  const captchaResponse = page.waitForResponse((response) => (
    response.url().includes('/api/auth/captcha') && response.request().method() === 'GET'
  ));
  await page.goto(`${frontendUrl}/login`, { waitUntil: 'domcontentloaded' });
  const challenge = await (await captchaResponse).json();
  await page.locator('input[name="account"]').fill(username);
  await page.locator('input[name="password"]').fill(accountPassword);
  await page.locator('input[name="captchaCode"]').fill(readCaptchaCode(challenge.image));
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
