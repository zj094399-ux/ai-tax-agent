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
const artifactDir = process.env.E2E_ARTIFACT_DIR || path.join(workspaceRoot, 'docs/reports/t102-responsive-accessibility');
const nextEnvPath = path.join(frontendRoot, 'next-env.d.ts');
const originalNextEnv = await fs.readFile(nextEnvPath).catch((error) => error?.code === 'ENOENT' ? null : Promise.reject(error));
const { chromium } = require(path.join(resolvePlaywrightRoot(), 'playwright'));
const passwords = {
  customer: 'CustomerT102Responsive2026',
  admin: 'AdminT102Responsive2026'
};
let backendProcess;
let frontendProcess;
let browser;
let tempDir;

await fs.mkdir(artifactDir, { recursive: true });
await fs.rm(path.join(artifactDir, 'failure.txt'), { force: true });

try {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 't102-responsive-'));
  const backendPort = await reserveFreePort();
  const frontendPort = await reserveFreePort();
  const backendUrl = `http://127.0.0.1:${backendPort}`;
  const frontendUrl = `http://127.0.0.1:${frontendPort}`;
  backendProcess = startProcess(process.execPath, ['server/index.js'], backendRoot, {
    PORT: String(backendPort),
    HOST: '127.0.0.1',
    NODE_ENV: 'development',
    STORAGE_DRIVER: 'sqlite',
    SQLITE_DATABASE_PATH: path.join(tempDir, 'responsive.sqlite'),
    PRODUCTION_READINESS_REQUIRED: 'false',
    ZHANGLING_DEPLOYMENT_TARGET: 'local',
    CUSTOMER_INITIAL_PASSWORD: passwords.customer,
    ADMIN_INITIAL_PASSWORD: passwords.admin,
    TOKEN_SECRET: 't102-responsive-browser-only-token-secret',
    RESET_INITIAL_PASSWORDS_ON_STARTUP: 'true',
    API_EXECUTION_ENABLED: 'false',
    SEARCH_EXECUTION_ENABLED: 'false',
    MODEL_PROVIDER: 'disabled',
    MODEL_GATEWAY_ENABLED: 'false',
    LOG_LEVEL: 'warn'
  });
  await waitForHttp(`${backendUrl}/health/live`, backendProcess, 'backend', 60_000);
  frontendProcess = startProcess(process.execPath, ['scripts/dev-server.mjs'], frontendRoot, {
    FRONTEND_PORT: String(frontendPort),
    FRONTEND_HOST: '127.0.0.1',
    BACKEND_ORIGIN: backendUrl,
    NODE_ENV: 'development'
  });
  await waitForHttp(`${frontendUrl}/login`, frontendProcess, 'frontend', 60_000);
  browser = await chromium.launch({ headless: true });

  const customerContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const customerPage = await customerContext.newPage();
  await login(customerPage, frontendUrl, 'customer', passwords.customer);
  await enterWorkspaceIfNeeded(customerPage, { workspace: 'customer', expectedPath: '/app/customer' });
  await customerPage.locator('[data-business-ready="true"]').waitFor({ state: 'visible' });
  await assertNoHorizontalOverflow(customerPage);
  await assertControlTargets(customerPage, 44);

  const progressTrigger = customerPage.locator('[data-action="customer-open-progress"]');
  await progressTrigger.focus();
  await progressTrigger.click();
  const progressDialog = customerPage.getByRole('dialog', { name: '服务进度' });
  await progressDialog.waitFor({ state: 'visible' });
  assert.equal(await progressDialog.evaluate((panel) => document.activeElement === panel), true, 'drawer panel must receive initial focus');
  await customerPage.keyboard.press('Shift+Tab');
  assert.equal(await progressDialog.evaluate((panel) => panel.contains(document.activeElement)), true, 'reverse tab from the panel must stay inside the drawer');
  await customerPage.keyboard.press('Escape');
  await progressDialog.waitFor({ state: 'hidden' });
  assert.equal(await progressTrigger.evaluate((trigger) => document.activeElement === trigger), true, 'closing the drawer must restore trigger focus');
  await customerPage.screenshot({ path: path.join(artifactDir, 'customer-390x844.png'), fullPage: false });
  await customerContext.close();

  const reducedContext = await browser.newContext({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' });
  const reducedPage = await reducedContext.newPage();
  await login(reducedPage, frontendUrl, 'customer', passwords.customer);
  await enterWorkspaceIfNeeded(reducedPage, { workspace: 'customer', expectedPath: '/app/customer' });
  await reducedPage.locator('[data-action="customer-open-progress"]').click();
  const reducedDialog = reducedPage.getByRole('dialog', { name: '服务进度' });
  await reducedDialog.waitFor({ state: 'visible' });
  const motion = await reducedDialog.evaluate((panel) => ({
    animationDuration: getComputedStyle(panel).animationDuration,
    transitionDuration: getComputedStyle(panel).transitionDuration
  }));
  assert.equal(durationMs(motion.animationDuration) <= 1, true, `reduced motion animation remains: ${JSON.stringify(motion)}`);
  assert.equal(durationMs(motion.transitionDuration) <= 1, true, `reduced motion transition remains: ${JSON.stringify(motion)}`);
  await reducedContext.close();

  const adminContext = await browser.newContext({ viewport: { width: 1024, height: 768 } });
  const adminPage = await adminContext.newPage();
  await login(adminPage, frontendUrl, 'admin', passwords.admin);
  await enterWorkspaceIfNeeded(adminPage, { workspace: 'admin', expectedPath: '/app/internal/org-admin' });
  await adminPage.locator('[data-business-ready="true"]').waitFor({ state: 'visible' });
  await assertNoHorizontalOverflow(adminPage);
  await assertControlTargets(adminPage, 40);
  await adminPage.setViewportSize({ width: 768, height: 1024 });
  await assertNoHorizontalOverflow(adminPage);
  await assertControlTargets(adminPage, 44);
  await adminPage.screenshot({ path: path.join(artifactDir, 'agency-768x1024.png'), fullPage: false });

  await adminPage.route('**/api/auth/logout', async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 750));
    await route.continue();
  });
  await adminPage.locator('[data-account-settings="top-right"] summary').click();
  const switchStartedAt = performance.now();
  await adminPage.getByRole('button', { name: '切换账号', exact: true }).click();
  const shield = adminPage.locator('[data-account-switching-shield="true"]');
  await shield.waitFor({ state: 'visible', timeout: 300 });
  const shieldRevealMs = Number((performance.now() - switchStartedAt).toFixed(2));
  const coverage = await shield.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return {
      top: Math.round(rect.top),
      left: Math.round(rect.left),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      backgroundColor: style.backgroundColor,
      zIndex: Number(style.zIndex)
    };
  });
  assert.deepEqual({ top: coverage.top, left: coverage.left, width: coverage.width, height: coverage.height }, {
    top: 0,
    left: 0,
    width: coverage.viewportWidth,
    height: coverage.viewportHeight
  });
  assert.ok(coverage.zIndex >= 1000, `account shield z-index is too low: ${coverage.zIndex}`);
  assert.doesNotMatch(coverage.backgroundColor, /rgba?\([^)]*,\s*0(?:\.0+)?\s*\)/);
  await adminPage.screenshot({ path: path.join(artifactDir, 'account-switching-shield-768x1024.png'), fullPage: false });
  await adminPage.waitForURL((url) => url.pathname.startsWith('/login'), { timeout: 30_000 });
  await adminPage.getByRole('button', { name: '登录' }).waitFor({ state: 'visible' });
  assert.equal(await adminPage.locator('.management-console').count(), 0, 'login page must not retain the previous account workspace');
  await adminContext.close();

  await fs.writeFile(path.join(artifactDir, 'evidence.json'), `${JSON.stringify({
    ok: true,
    baselineCommit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: workspaceRoot, encoding: 'utf8' }).trim(),
    environment: {
      browser: 'chromium-headless',
      frontendMode: 'development',
      storageDriver: 'sqlite',
      network: 'loopback',
      syntheticDataOnly: true,
      productionClaimed: false
    },
    viewports: ['390x844', '768x1024', '1024x768'],
    checks: ['touch-targets', 'drawer-initial-focus', 'focus-trap', 'escape-return-focus', 'reduced-motion', 'account-switching-shield', 'no-old-workspace-after-logout'],
    accountSwitch: { injectedLogoutDelayMs: 750, shieldRevealMs }
  }, null, 2)}\n`, 'utf8');
  console.log(`T102 responsive accessibility E2E passed\nEvidence: ${artifactDir}`);
} catch (error) {
  await fs.writeFile(path.join(artifactDir, 'failure.txt'), `${error?.stack || error}\n${diagnostics()}\n`).catch(() => {});
  throw error;
} finally {
  await browser?.close().catch(() => {});
  await stopProcess(frontendProcess);
  await stopProcess(backendProcess);
  if (originalNextEnv === null) await fs.rm(nextEnvPath, { force: true });
  else await fs.writeFile(nextEnvPath, originalNextEnv);
  if (tempDir) await fs.rm(tempDir, { recursive: true, force: true });
}

async function login(page, frontendUrl, username, password) {
  await page.goto(`${frontendUrl}/login`, { waitUntil: 'domcontentloaded' });
  const captchaImage = page.getByRole('img', { name: '登录验证码' });
  await captchaImage.waitFor({ state: 'visible' });
  const source = await captchaImage.getAttribute('src');
  assert.ok(source);
  await page.locator('input[name="account"]').fill(username);
  await page.locator('input[name="password"]').fill(password);
  await page.locator('input[name="captchaCode"]').fill(readCaptchaCode(source));
  await page.getByRole('button', { name: '登录' }).click();
}

async function assertNoHorizontalOverflow(page) {
  const size = await page.evaluate(() => ({ width: document.documentElement.clientWidth, scrollWidth: document.documentElement.scrollWidth }));
  assert.ok(size.scrollWidth <= size.width + 1, `horizontal overflow: ${JSON.stringify(size)}`);
}

async function assertControlTargets(page, minimumHeight) {
  const undersized = await page.evaluate((targetHeight) => [...document.querySelectorAll('button, summary, input, select, textarea')]
    .filter((element) => {
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
    })
    .map((element) => ({ tag: element.tagName, text: element.getAttribute('aria-label') || element.textContent?.trim().slice(0, 40) || '', height: Math.round(element.getBoundingClientRect().height) }))
    .filter((item) => item.height < targetHeight), minimumHeight);
  assert.deepEqual(undersized, [], `controls below ${minimumHeight}px: ${JSON.stringify(undersized)}`);
}

function durationMs(value) {
  return String(value).split(',').reduce((maximum, entry) => {
    const token = entry.trim();
    const milliseconds = token.endsWith('ms') ? Number.parseFloat(token) : Number.parseFloat(token) * 1000;
    return Math.max(maximum, Number.isFinite(milliseconds) ? milliseconds : 0);
  }, 0);
}

function startProcess(command, args, cwd, env) {
  const output = [];
  const child = spawn(command, args, { cwd, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  child.output = output;
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => {
    output.push(chunk.toString());
    if (output.length > 300) output.shift();
  });
  return child;
}

async function stopProcess(child) {
  if (!child || child.exitCode !== null) return;
  child.kill('SIGTERM');
  await Promise.race([new Promise((resolve) => child.once('exit', resolve)), new Promise((resolve) => setTimeout(resolve, 3000))]);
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

async function reserveFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once('error', reject);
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
  return [backendProcess ? `backend:\n${backendProcess.output.join('')}` : '', frontendProcess ? `frontend:\n${frontendProcess.output.join('')}` : ''].filter(Boolean).join('\n');
}
