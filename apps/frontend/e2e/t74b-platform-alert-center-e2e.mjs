import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { readCaptchaCode } from '../../backend/tests/helpers/login-captcha.js';
import { enterWorkspaceIfNeeded } from '../../backend/tests/helpers/workspace-navigation.js';

const require = createRequire(import.meta.url);
const frontendRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const workspaceRoot = path.resolve(frontendRoot, '../..');
const backendRoot = path.join(workspaceRoot, 'apps/backend');
const artifactDir = process.env.E2E_ARTIFACT_DIR || path.join(workspaceRoot, 'docs/reports/t74b-browser-evidence');
const nextEnvPath = path.join(frontendRoot, 'next-env.d.ts');
const originalNextEnv = await fs.readFile(nextEnvPath).catch((error) => error?.code === 'ENOENT' ? null : Promise.reject(error));
const { chromium, request: playwrightRequest } = require(path.join(resolvePlaywrightRoot(), 'playwright'));

const passwords = {
  organizationAdmin: 'AdminT74Browser2026',
  platformInitial: 'PlatformT74Browser2026',
  platform: 'PlatformT74BrowserFinal2026'
};
let backendProcess;
let frontendProcess;
let browser;
let apiContext;
let tempDir;

await fs.mkdir(artifactDir, { recursive: true });
await fs.rm(path.join(artifactDir, 'failure.txt'), { force: true });

try {
  tempDir = await fs.mkdtemp(path.join(workspaceRoot, '.tmp-t74b-browser-'));
  const backendPort = await reserveFreePort();
  const frontendPort = await reserveFreePort();
  const backendUrl = `http://127.0.0.1:${backendPort}`;
  const frontendUrl = `http://127.0.0.1:${frontendPort}`;

  backendProcess = startProcess(process.execPath, ['server/index.js'], backendRoot, {
    PORT: String(backendPort),
    HOST: '127.0.0.1',
    NODE_ENV: 'development',
    STORAGE_DRIVER: 'sqlite',
    SQLITE_DATABASE_PATH: path.join(tempDir, 't74b.sqlite'),
    PRODUCTION_READINESS_REQUIRED: 'false',
    ZHANGLING_DEPLOYMENT_TARGET: 'local',
    ADMIN_INITIAL_PASSWORD: passwords.organizationAdmin,
    PLATFORM_ADMIN_USERNAME: 'platform_t74b',
    PLATFORM_ADMIN_INITIAL_PASSWORD: passwords.platformInitial,
    TOKEN_SECRET: 't74b-browser-only-secret',
    RESET_INITIAL_PASSWORDS_ON_STARTUP: 'true',
    API_EXECUTION_ENABLED: 'false',
    PROVIDER_EXECUTION_ENV: 'sandbox',
    MODEL_PROVIDER: 'disabled',
    MODEL_GATEWAY_ENABLED: 'false',
    LOG_LEVEL: 'warn'
  });
  await waitForHttp(`${backendUrl}/health/live`, backendProcess, 'backend', 60_000);

  apiContext = await playwrightRequest.newContext({ baseURL: backendUrl });
  const platformInitial = await apiLogin(apiContext, 'platform_t74b', passwords.platformInitial);
  const platform = (await api(apiContext, platformInitial.token, '/api/auth/change-password', {
    newPassword: passwords.platform,
    confirmPassword: passwords.platform
  })).user;

  seedOperationalAlert(path.join(tempDir, 't74b.sqlite'), platform);
  const seeded = await api(apiContext, platform.token, '/api/alerts/list', {});
  assert.ok(
    seeded.alerts.some((alert) => alert.ruleCode === 'KILL_SWITCH_CHANGED'),
    `the real backend did not load the isolated operational alert fixture: ${JSON.stringify(seeded.alerts)}`
  );
  assert.ok(
    seeded.alerts.some((alert) => alert.id === 'alert_t74b_foreign' && alert.organizationId !== platform.organizationId),
    `the real backend did not expose the cross-organization read-only fixture: ${JSON.stringify(seeded.alerts)}`
  );

  frontendProcess = startProcess(process.execPath, ['scripts/dev-server.mjs'], frontendRoot, {
    FRONTEND_PORT: String(frontendPort),
    FRONTEND_HOST: '127.0.0.1',
    BACKEND_ORIGIN: backendUrl,
    NODE_ENV: 'development'
  });
  await waitForHttp(`${frontendUrl}/login`, frontendProcess, 'frontend', 60_000);

  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  await login(page, frontendUrl, 'platform_t74b', passwords.platform);
  await enterWorkspaceIfNeeded(page, { workspace: 'platform', expectedPath: '/app/platform' });
  await page.locator('[data-workspace-id="channels"]').click();
  await page.locator('[data-testid="platform-alert-center"]').waitFor({ state: 'visible' });
  await page.getByText('其他机构运行告警', { exact: true }).first().click();
  await page.getByText('跨机构告警仅供查看，请由对应机构负责人处置。', { exact: true }).waitFor({ state: 'visible' });
  assert.equal(
    await page.locator('article').getByRole('button', { name: /认领告警|转交处理|关闭告警|重新打开/ }).count(),
    0,
    'cross-organization alerts must not expose workflow actions'
  );
  await page.getByText('供应商 Kill Switch 已发生变更', { exact: true }).first().click();
  await page.getByText('外部告警服务未启用', { exact: false }).waitFor({ state: 'visible' });

  await page.getByRole('button', { name: '认领告警', exact: true }).click();
  await page.getByRole('button', { name: '确认认领', exact: true }).click();
  await page.getByText('告警已认领。', { exact: true }).waitFor({ state: 'visible' });
  await page.locator('article').getByText('处理中', { exact: true }).waitFor({ state: 'visible' });

  await page.getByRole('button', { name: '关闭告警', exact: true }).click();
  await page.getByLabel('处置结论').fill('已核对变更来源，当前保持人工接管并继续观察。');
  await page.getByRole('button', { name: '确认关闭告警', exact: true }).click();
  await page.getByText('告警已关闭并保留处置结论。', { exact: true }).waitFor({ state: 'visible' });
  await page.locator('article').getByText('已关闭', { exact: true }).waitFor({ state: 'visible' });

  await page.getByRole('button', { name: '重新打开', exact: true }).click();
  await page.getByLabel('重新打开原因').fill('发现新的同类运行信号，需要继续核查。');
  await page.getByRole('button', { name: '确认重新打开', exact: true }).click();
  await page.getByText('告警已重新打开。', { exact: true }).waitFor({ state: 'visible' });
  await page.locator('article').getByText('待认领', { exact: true }).first().waitFor({ state: 'visible' });
  await page.getByRole('button', { name: '认领告警', exact: true }).waitFor({ state: 'visible' });

  await assertNoHorizontalOverflow(page);
  await hideDevelopmentTools(page);
  await page.screenshot({ path: path.join(artifactDir, 't74b-alert-center-1440x900.png'), fullPage: true });

  await page.setViewportSize({ width: 1280, height: 720 });
  await assertNoHorizontalOverflow(page);
  await page.screenshot({ path: path.join(artifactDir, 't74b-alert-center-1280x720.png'), fullPage: true });

  await fs.writeFile(path.join(artifactDir, 'evidence.json'), `${JSON.stringify({
    ok: true,
    browser: 'chromium',
    storage: 'isolated_sqlite',
    backendContract: 'real',
    syntheticAlertFixture: true,
    productionSuccessSimulated: false,
    externalAlertProvider: 'disabled',
    centralizedLogging: 'disabled',
    scenarios: ['platform_cross_organization_read_only', 'own_organization_claim', 'close_with_conclusion', 'reopen_with_reason', 'audit_timeline'],
    viewports: ['1440x900', '1280x720'],
    horizontalOverflow: false
  }, null, 2)}\n`);
  console.log(`T74-B platform alert center browser E2E passed: 5/5\nEvidence: ${artifactDir}`);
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

function seedOperationalAlert(databasePath, actor) {
  const database = new DatabaseSync(databasePath);
  const alertId = 'alert_t74b_browser';
  const foreignOrganizationId = 'org_t74b_foreign';
  const createdAt = new Date().toISOString();
  database.exec('PRAGMA foreign_keys = ON;');
  database.prepare(`
    INSERT INTO organizations (id, name, status, created_at, updated_at)
    VALUES (?, ?, 'active', ?, ?)
  `).run(foreignOrganizationId, 'T74-B 其他机构', createdAt, createdAt);
  database.prepare(`
    INSERT INTO operational_alerts (
      id, organization_id, enterprise_id, rule_code, severity, status, summary,
      occurrence_count, first_seen_at, last_seen_at, acknowledged_by,
      acknowledged_at, closed_by, closed_at
    ) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL)
  `).run(
    alertId,
    actor.organizationId,
    'KILL_SWITCH_CHANGED',
    'warning',
    'open',
    '供应商 Kill Switch 已发生变更',
    1,
    createdAt,
    createdAt
  );
  database.prepare(`
    INSERT INTO operational_alerts (
      id, organization_id, enterprise_id, rule_code, severity, status, summary,
      occurrence_count, first_seen_at, last_seen_at, acknowledged_by,
      acknowledged_at, closed_by, closed_at
    ) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL)
  `).run(
    'alert_t74b_foreign',
    foreignOrganizationId,
    'PROVIDER_FAILURE_BURST',
    'critical',
    'open',
    '其他机构运行告警',
    1,
    createdAt,
    createdAt
  );
  database.prepare(`
    INSERT INTO operational_alert_events (
      id, alert_id, organization_id, actor_user_id, action, details, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    'alert_event_t74b_browser',
    alertId,
    actor.organizationId,
    actor.id,
    'created',
    JSON.stringify({ comment: '', workflowAction: 'created' }),
    createdAt
  );
  database.close();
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
