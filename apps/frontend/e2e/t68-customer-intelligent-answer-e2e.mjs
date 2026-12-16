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
const artifactDir = path.join(workspaceRoot, 'docs/reports/t68/browser-evidence');
const nextEnvPath = path.join(frontendRoot, 'next-env.d.ts');
const originalNextEnv = await fs.readFile(nextEnvPath).catch((error) => {
  if (error?.code === 'ENOENT') return null;
  throw error;
});
const playwrightRoot = resolvePlaywrightRoot();
const { chromium } = require(path.join(playwrightRoot, 'playwright'));

const password = 'CustomerT68E2E2026';
const evidence = [];
const browserErrors = [];
const pageErrors = [];
const unexpectedApiFailures = [];
let backendProcess;
let frontendProcess;
let browser;
let context;
let page;
let tempDir;

await fs.rm(artifactDir, { recursive: true, force: true });
await fs.mkdir(artifactDir, { recursive: true });

try {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'zhangling-t68-browser-'));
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
    SQLITE_DATABASE_PATH: path.join(tempDir, 't68-e2e.sqlite'),
    UPLOAD_ROOT: path.join(tempDir, 'uploads'),
    CUSTOMER_INITIAL_PASSWORD: password,
    SERVICE_INITIAL_PASSWORD: 'ServiceT68E2E2026',
    ADMIN_INITIAL_PASSWORD: 'AdminT68E2E2026',
    PLATFORM_ADMIN_USERNAME: 'platform_t68',
    PLATFORM_ADMIN_INITIAL_PASSWORD: 'PlatformT68E2E2026',
    TOKEN_SECRET: 't68-browser-e2e-secret-not-for-production',
    RESET_INITIAL_PASSWORDS_ON_STARTUP: 'true',
    API_EXECUTION_ENABLED: 'false',
    PROVIDER_EXECUTION_ENV: 'sandbox',
    MODEL_PROVIDER: 'disabled',
    MODEL_GATEWAY_ENABLED: 'false',
    OBJECT_STORAGE_ENABLED: 'false',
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

  browser = await chromium.launch({ headless: true });
  context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  page = await context.newPage();
  let chatMode = 'real';
  let bootstrapMode = 'real';
  let chatRequestCount = 0;

  page.on('console', (message) => {
    const expectedHttpFailure = /Failed to load resource: the server responded with a status of (?:403|503)/.test(message.text());
    if (
      message.type() === 'error'
      && !message.text().includes('Download the React DevTools')
      && !expectedHttpFailure
    ) {
      browserErrors.push(message.text());
    }
  });
  page.on('pageerror', (error) => pageErrors.push(error?.stack || error?.message || String(error)));
  page.on('response', (response) => {
    if (response.status() < 400 || !response.url().includes('/api/')) return;
    const expectedChatFailure = response.url().includes('/api/chat/messages')
      && ['failure', 'forbidden'].includes(chatMode);
    const expectedUploadFailure = response.url().includes('/api/chat/attachments');
    if (!expectedChatFailure && !expectedUploadFailure) {
      unexpectedApiFailures.push(`${response.status()} ${response.url()}`);
    }
  });
  page.on('request', (request) => {
    if (request.method() === 'POST' && request.url().includes('/api/chat/messages')) {
      chatRequestCount += 1;
    }
  });

  await page.route('**/api/bootstrap', async (route) => {
    const response = await route.fetch();
    const payload = await response.json();
    if (bootstrapMode === 'empty') {
      payload.sessions = (payload.sessions || []).map((session) => ({ ...session, messages: [] }));
    }
    if (bootstrapMode === 'answer-metadata') {
      const session = payload.sessions?.[0];
      const answer = [...(session?.messages || [])].reverse().find((message) => message.role === 'assistant');
      if (answer) {
        answer.context = {
          ...(answer.context || {}),
          sources: [{
            title: '国家税务总局增值税政策说明与超长来源标题用于换行验收',
            url: 'https://www.chinatax.gov.cn/chinatax/n810341/n810755/c101202/c5166208/content.html?source=t68-browser-evidence-long-url',
            source: '国家税务总局',
            publishedAt: '2026-07-01'
          }],
          requiresHumanReview: true,
          ticketId: undefined
        };
      }
    }
    await route.fulfill({
      response,
      json: payload
    });
  });

  await page.route('**/api/chat/messages', async (route) => {
    if (chatMode === 'failure') {
      await route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'ANSWER_SERVICE_UNAVAILABLE', message: '回答服务暂不可用，请稍后重试。' })
      });
      return;
    }
    if (chatMode === 'forbidden') {
      await route.fulfill({
        status: 403,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'PERMISSION_DENIED', message: '当前账号无权使用智能问答。' })
      });
      return;
    }
    if (chatMode === 'timeout') {
      await new Promise((resolve) => setTimeout(resolve, 13_000));
    }
    await route.continue();
  });

  await page.route('**/api/chat/attachments', async (route) => {
    await route.fulfill({
      status: 503,
      contentType: 'application/json',
      body: JSON.stringify({ error: 'ATTACHMENT_STORAGE_NOT_ENABLED', message: '资料上传暂未开放。' })
    });
  });

  await login(page, frontendUrl);
  await page.getByText('咨询与提交资料', { exact: true }).waitFor({ state: 'visible' });

  bootstrapMode = 'empty';
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.getByText('请说出您要办理或咨询的事项，也可以直接上传资料。', { exact: true }).waitFor({ state: 'visible' });
  record('空会话状态可实际触发');

  bootstrapMode = 'real';
  await page.reload({ waitUntil: 'domcontentloaded' });
  const composer = page.getByLabel('咨询内容');
  await composer.fill('增值税税率有什么要求');
  const beforeKeyboardSend = chatRequestCount;
  await composer.press('Enter');
  await composer.press('Enter');
  await waitForSendIdle(page);
  assert.equal(chatRequestCount - beforeKeyboardSend, 1, 'double Enter must create one chat request');
  await page.getByText('增值税税率', { exact: false }).last().waitFor({ state: 'visible' });
  record('键盘发送一次性完整回答且连续提交只创建一个请求');

  bootstrapMode = 'answer-metadata';
  await page.reload({ waitUntil: 'domcontentloaded' });
  const source = page.locator('[data-answer-source]').first();
  await source.waitFor({ state: 'visible' });
  await source.getByRole('link').waitFor({ state: 'visible' });
  assert.match(await source.innerText(), /国家税务总局.*2026年07月01日/s);
  await page.locator('[data-action="customer-contact-accountant"]').click();
  await page.getByText('已转交会计，等待人工确认。', { exact: true }).waitFor({ state: 'visible' });
  record('来源可辨识且需复核回答可真实转交会计');

  bootstrapMode = 'real';
  chatMode = 'failure';
  await composer.fill('触发服务失败');
  await page.getByLabel('发送问题').click();
  await page.getByText('回答服务暂不可用，请稍后重试。', { exact: true }).waitFor({ state: 'visible' });
  await waitForSendIdle(page);
  record('回答失败状态可实际触发');

  chatMode = 'forbidden';
  await composer.fill('触发无权限');
  await page.getByLabel('发送问题').click();
  await page.getByText('当前账号无权使用智能问答。', { exact: true }).waitFor({ state: 'visible' });
  await waitForSendIdle(page);
  record('无权限状态可实际触发');

  chatMode = 'timeout';
  await composer.fill('测试长时间等待');
  const beforeTimeoutSend = chatRequestCount;
  await page.getByLabel('发送问题').click();
  await page.getByText('响应时间较长。您可以停止页面等待，本次问题不会重复提交。', { exact: true })
    .waitFor({ state: 'visible', timeout: 12_000 });
  await page.locator('[data-action="customer-cancel-wait"]').click();
  await page.getByText('已停止页面等待。本次问题仍只提交一次，稍后刷新即可查看回答。', { exact: true })
    .waitFor({ state: 'visible' });
  assert.equal(chatRequestCount - beforeTimeoutSend, 1);
  await waitForSendIdle(page, 25_000);
  record('超时与停止本地等待不会重复创建请求');

  chatMode = 'real';
  const uploadPath = path.join(tempDir, 't68-upload.png');
  await fs.writeFile(uploadPath, Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from('t68-browser-e2e')
  ]));
  await page.locator('input[type="file"]').setInputFiles(uploadPath);
  await page.getByLabel('发送问题').click();
  await page.getByText('资料上传暂未开放，请联系财税人员人工提交。', { exact: true }).waitFor({ state: 'visible' });
  await waitForSendIdle(page);
  record('附件失败状态可实际触发');

  bootstrapMode = 'answer-metadata';
  await page.reload({ waitUntil: 'domcontentloaded' });
  for (const viewport of [
    { width: 390, height: 844 },
    { width: 768, height: 900 },
    { width: 1280, height: 900 },
    { width: 1440, height: 1000 }
  ]) {
    await page.setViewportSize(viewport);
    await page.getByText('咨询与提交资料', { exact: true }).waitFor({ state: 'visible', timeout: 20_000 });
    await page.locator('[data-answer-source]').first().waitFor({ state: 'visible', timeout: 20_000 });
    await assertNoHorizontalOverflow(page);
    await page.screenshot({
      path: path.join(artifactDir, `customer-answer-${viewport.width}.png`),
      fullPage: true
    });
  }
  record('390、768、1280、1440 四种宽度无横向溢出');

  assert.deepEqual(browserErrors, []);
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(unexpectedApiFailures, []);
  await fs.writeFile(path.join(artifactDir, 'report.json'), `${JSON.stringify({
    generatedAt: new Date().toISOString(),
    evidence
  }, null, 2)}\n`);
  console.log(`T68 browser E2E passed: ${evidence.length}/${evidence.length}`);
  console.log(`Evidence: ${artifactDir}`);
} catch (error) {
  if (page && !page.isClosed()) {
    await page.screenshot({ path: path.join(artifactDir, 'failure.png'), fullPage: true }).catch(() => {});
  }
  await fs.writeFile(
    path.join(artifactDir, 'failure.txt'),
    `${error?.stack || error}\n${processDiagnostics()}\n`
  );
  throw error;
} finally {
  await context?.close().catch(() => {});
  await browser?.close().catch(() => {});
  await stopProcess(frontendProcess);
  await stopProcess(backendProcess);
  if (originalNextEnv === null) await fs.rm(nextEnvPath, { force: true });
  else await fs.writeFile(nextEnvPath, originalNextEnv);
  if (tempDir) await fs.rm(tempDir, { recursive: true, force: true });
}

async function login(targetPage, frontendUrl) {
  const captchaResponse = targetPage.waitForResponse((response) => (
    response.url().includes('/api/auth/captcha') && response.request().method() === 'GET'
  ));
  await targetPage.goto(`${frontendUrl}/login`, { waitUntil: 'domcontentloaded' });
  const challenge = await (await captchaResponse).json();
  const captchaCode = readCaptchaCode(challenge.image);
  await targetPage.locator('input[name="account"]').fill('customer');
  await targetPage.locator('input[name="password"]').fill(password);
  await targetPage.locator('input[name="captchaCode"]').fill(captchaCode);
  await targetPage.getByRole('button', { name: '登录' }).click();
  await enterWorkspaceIfNeeded(targetPage, { expectedPath: '/app/customer' });
  await targetPage.waitForURL((url) => url.pathname.startsWith('/app/customer'), { timeout: 30_000 });
}

async function waitForSendIdle(targetPage, timeout = 20_000) {
  await targetPage.waitForFunction(() => {
    const button = document.querySelector('[data-action="customer-send"]');
    return button instanceof HTMLButtonElement && button.textContent?.trim() === '发送';
  }, null, { timeout });
}

async function assertNoHorizontalOverflow(targetPage) {
  const overflow = await targetPage.evaluate(() => ({
    width: document.documentElement.clientWidth,
    scrollWidth: document.documentElement.scrollWidth
  }));
  assert.ok(overflow.scrollWidth <= overflow.width + 1, `horizontal overflow: ${JSON.stringify(overflow)}`);
}

function record(name) {
  evidence.push({ name, passed: true });
}

function resolvePlaywrightRoot() {
  const candidates = [
    process.env.PLAYWRIGHT_NODE_MODULES,
    ...(process.env.NODE_PATH || '').split(path.delimiter),
    path.join(workspaceRoot, 'node_modules'),
    process.env.PLAYWRIGHT_FALLBACK_MODULES
  ].filter(Boolean);
  const found = candidates.find((candidate) => existsSync(path.join(candidate, 'playwright/package.json')));
  if (!found) throw new Error('Playwright runtime is not available. Set PLAYWRIGHT_NODE_MODULES.');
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

async function waitForHttp(url, child, label, timeoutMs = 30_000) {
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
