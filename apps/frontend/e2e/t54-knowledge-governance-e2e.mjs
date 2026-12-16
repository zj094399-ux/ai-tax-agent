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
  || path.join(workspaceRoot, 'docs/reports/t54-browser-evidence');
const nextEnvPath = path.join(frontendRoot, 'next-env.d.ts');
const originalNextEnv = await fs.readFile(nextEnvPath).catch((error) => {
  if (error?.code === 'ENOENT') return null;
  throw error;
});
const { chromium, request: playwrightRequest } = require(
  path.join(resolvePlaywrightRoot(), 'playwright')
);

const adminPassword = 'AdminT54E2E2026';
let backendProcess;
let frontendProcess;
let browser;
let apiContext;
let tempDir;

await fs.mkdir(artifactDir, { recursive: true });
await fs.rm(path.join(artifactDir, 'failure.txt'), { force: true });

try {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'zhangling-t54-browser-'));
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
    SQLITE_DATABASE_PATH: path.join(tempDir, 't54-e2e.sqlite'),
    UPLOAD_ROOT: path.join(tempDir, 'uploads'),
    ADMIN_INITIAL_PASSWORD: adminPassword,
    TOKEN_SECRET: 't54-browser-e2e-secret-not-for-production',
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

  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  await login(page, frontendUrl, 'admin', adminPassword);
  const adminApi = await apiLogin(apiContext, 'admin', adminPassword);
  await enterWorkspaceIfNeeded(page, {
    workspace: 'admin',
    expectedPath: '/app/internal/org-admin'
  });
  await page.waitForURL((url) => url.pathname.startsWith('/app/internal/org-admin'), { timeout: 30000 });
  await page.getByText('机构管理后台', { exact: true }).waitFor({ state: 'visible' });
  const created = await api(apiContext, adminApi.token, '/api/knowledge-governance/sources', {
    sourceType: 'organization_sop',
    scope: 'tenant',
    knowledgeLayer: 'organization_policy',
    region: '中国大陆',
    taxTypes: ['增值税', '企业所得税'],
    industries: ['现代服务业'],
    enterpriseTypes: ['小规模纳税人'],
    responsibleUserId: '资料负责人',
    reviewerUserId: '财税主管',
    sensitivity: 'internal',
    allowedCapabilityIds: ['material_management'],
    humanConfirmationRequired: ['客户授权范围不明确', '资料存在冲突或大额异常'],
    category: '资料管理制度',
    title: 'T54 资料补充办理口径',
    summary: '资料不齐时先列出缺失清单，由财税人员确认后再通知客户补充。',
    sourceUri: '制度编号 SOP-MATERIAL-01',
    versionLabel: '受控来源首版',
    effectiveFrom: '2026-07-01',
    expiresAt: '2027-06-30'
  });
  const deniedPublish = await apiContext.post('/api/knowledge-governance/publish', {
    headers: { Authorization: `Bearer ${adminApi.token}` },
    data: {
      knowledgeSourceId: created.source.knowledgeSourceId,
      knowledgeVersionId: created.version.knowledgeVersionId,
      expectedLatestVersionNo: created.source.latestVersionNo
    }
  });
  assert.equal(deniedPublish.ok(), false);
  assert.equal((await deniedPublish.json()).error, 'KNOWLEDGE_SELF_PUBLISH_FORBIDDEN');

  await selectWorkspace(page, 'knowledge');
  await page.getByRole('heading', { name: '知识目录与版本', exact: true }).waitFor({ state: 'visible' });
  await page.getByText('T54 资料补充办理口径', { exact: true }).first().waitFor({ state: 'visible' });
  await page.getByText('待受控发布', { exact: true }).first().waitFor({ state: 'visible' });
  assert.equal(await page.locator('[data-knowledge-mode="catalog-only"] textarea').count(), 0);
  assert.equal(await page.getByRole('button', { name: /新增知识|新建版本|确认发布/ }).count(), 0);
  await assertNoHorizontalOverflow(page);
  await hideDevelopmentTools(page);
  await page.screenshot({
    path: path.join(artifactDir, 't54-governed-draft-1440x900.png'),
    fullPage: false
  });

  const list = await api(apiContext, adminApi.token, '/api/knowledge-governance/list', {});
  const source = list.sources.find((item) => item.title === 'T54 资料补充办理口径');
  assert.ok(source);
  const current = source.versions.find((item) => item.knowledgeVersionId === source.draftVersionId);
  assert.ok(current);
  const conflictResponse = await apiContext.post('/api/knowledge-governance/versions', {
    headers: { Authorization: `Bearer ${adminApi.token}` },
    data: {
    knowledgeSourceId: source.knowledgeSourceId,
    expectedLatestVersionNo: source.latestVersionNo - 1,
    sourceType: source.sourceType,
    scope: source.scope,
    knowledgeLayer: current.knowledgeLayer,
    region: current.region,
    taxTypes: current.taxTypes,
    industries: current.industries,
    enterpriseTypes: current.enterpriseTypes,
    responsibleUserId: current.responsibleUserId,
    reviewerUserId: current.reviewerUserId,
    sensitivity: current.sensitivity,
    allowedCapabilityIds: current.allowedCapabilityIds,
    humanConfirmationRequired: current.humanConfirmationRequired,
    category: source.category,
    title: current.title,
    summary: current.summary,
    sourceUri: current.sourceUri
    }
  });
  assert.equal(conflictResponse.ok(), false);
  assert.equal((await conflictResponse.json()).error, 'KNOWLEDGE_SOURCE_VERSION_CONFLICT');

  await page.reload({ waitUntil: 'domcontentloaded' });
  await selectWorkspace(page, 'knowledge');
  await page.getByRole('heading', { name: '知识目录与版本', exact: true }).waitFor({ state: 'visible' });
  await page.getByText('T54 资料补充办理口径', { exact: true }).first().waitFor({ state: 'visible' });
  await page.setViewportSize({ width: 1280, height: 720 });
  await assertNoHorizontalOverflow(page);
  await hideDevelopmentTools(page);
  await page.screenshot({
    path: path.join(artifactDir, 't54-governance-1280x720.png'),
    fullPage: false
  });

  await fs.writeFile(path.join(artifactDir, 'evidence.json'), `${JSON.stringify({
    ok: true,
    browser: 'chromium',
    workspace: 'organization_admin',
    serverBackedGovernance: true,
    selfPublishDenied: true,
    staleVersionConflictVerifiedByRealBackend: true,
    catalogOnlyUi: true,
    productionSuccessSimulated: false,
    accountingWriteEnabled: false,
    externalExecutionEnabled: false,
    scenarios: ['controlled_source_seed', 'catalog_only_ui', 'self_publish_denied', 'version_conflict'],
    viewports: ['1440x900', '1280x720']
  }, null, 2)}\n`);

  console.log(`T54 knowledge governance browser E2E passed: 4/4\nEvidence: ${artifactDir}`);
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

async function login(page, frontendUrl, username, password) {
  await page.goto(`${frontendUrl}/login`, { waitUntil: 'domcontentloaded' });
  await page.waitForLoadState('networkidle');
  const captchaImage = page.getByRole('img', { name: '登录验证码' });
  await captchaImage.waitFor({ state: 'visible' });
  const currentCaptchaImage = await captchaImage.getAttribute('src');
  assert.ok(currentCaptchaImage);
  await page.locator('input[name="account"]').fill(username);
  await page.locator('input[name="password"]').fill(password);
  await page.locator('input[name="captchaCode"]').fill(readCaptchaCode(currentCaptchaImage));
  await page.waitForFunction(() => {
    const button = document.querySelector('button[type="submit"]');
    return button instanceof HTMLButtonElement && !button.disabled;
  });
  const loginResponse = page.waitForResponse((response) => response.request().method() === 'POST' && response.url().includes('/api/auth/login'));
  await page.getByRole('button', { name: '登录' }).click();
  const response = await loginResponse;
  if (!response.ok()) throw new Error(`UI login failed: ${response.status()} ${await response.text()}`);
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
    document.querySelectorAll('nextjs-portal').forEach((node) => node.remove());
  });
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

async function waitForHttp(url, processHandle, label, timeout = 30000) {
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
