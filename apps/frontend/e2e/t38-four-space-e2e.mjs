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
import {
  confirmOnboardingFixture,
  confirmPostgresOnboardingFixture
} from '../../backend/tests/helpers/confirmed-onboarding-fixture.js';
import { seedT102PreparationFixture, seedT102QueueFixture } from '../../backend/tests/helpers/t102-queue-fixture.js';
import { enterWorkspaceIfNeeded } from '../../backend/tests/helpers/workspace-navigation.js';
import { summarizePerformanceSamples } from '../scripts/t102-performance.mjs';

const require = createRequire(import.meta.url);
const frontendRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const workspaceRoot = path.resolve(frontendRoot, '../..');
const backendRoot = path.join(workspaceRoot, 'apps/backend');
const nextEnvPath = path.join(frontendRoot, 'next-env.d.ts');
const originalNextEnv = await fs.readFile(nextEnvPath).catch((error) => {
  if (error?.code === 'ENOENT') return null;
  throw error;
});
const nextConfigSource = await fs.readFile(path.join(frontendRoot, 'next.config.mjs'), 'utf8');
assert.match(nextConfigSource, /devIndicators:\s*false/, '本地浏览器验收不得显示 Next.js 开发标识');
const artifactDir = process.env.E2E_ARTIFACT_DIR
  || path.join(workspaceRoot, 'docs/reports/t38-browser-evidence');
const acceptanceArtifactDir = String(process.env.E2E_ACCEPTANCE_ARTIFACT_DIR || '').trim();
const requestedScope = String(process.env.T38_E2E_SCOPE || '').trim();
const playwrightRoot = resolvePlaywrightRoot();
const { chromium, request: playwrightRequest } = require(path.join(playwrightRoot, 'playwright'));

const passwords = {
  customer: 'CustomerT38E2E2026',
  service: 'ServiceT38E2E2026',
  admin: 'AdminT38E2E2026',
  platform_admin: 'PlatformT38E2E2026'
};
const expectUploadDisabled = process.env.E2E_EXPECT_UPLOAD_DISABLED === 'true';
const evidence = [];
const acceptanceScreenshots = [];
const apiFailures = [];
const browserErrors = [];
const pageErrors = [];
const debugPages = [];
const firstScreenMetrics = new WeakMap();
let backendProcess;
let frontendProcess;
let browser;
let apiContext;
let tempDir;
let databasePath;
let t102PerformanceEvidence = null;
const acceptanceGitSha = process.env.E2E_ACCEPTANCE_GIT_SHA
  || execFileSync('git', ['-C', workspaceRoot, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const acceptanceVersion = process.env.E2E_ACCEPTANCE_VERSION || 'unreleased-main';

await fs.mkdir(artifactDir, { recursive: true });
if (acceptanceArtifactDir) await fs.mkdir(acceptanceArtifactDir, { recursive: true });
await fs.rm(path.join(artifactDir, 'failure.txt'), { force: true });
for (const name of await fs.readdir(artifactDir)) {
  if (name.startsWith('failure-') && name.endsWith('.png')) {
    await fs.rm(path.join(artifactDir, name), { force: true });
  }
}

acceptanceRun: try {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'zhangling-t38-browser-'));
  const backendPort = process.env.E2E_BACKEND_PORT
    ? Number(process.env.E2E_BACKEND_PORT)
    : await reserveFreePort();
  const managedFrontendUrl = String(process.env.E2E_FRONTEND_URL || '').replace(/\/$/, '');
  const frontendPort = managedFrontendUrl ? null : await reserveFreePort();
  const backendUrl = `http://127.0.0.1:${backendPort}`;
  const frontendUrl = managedFrontendUrl || `http://127.0.0.1:${frontendPort}`;
  const publicWebsiteUrl = String(process.env.E2E_PUBLIC_WEBSITE_URL || frontendUrl).replace(/\/$/, '');
  const platformLoginPassword = passwords.platform_admin;

  if (!managedFrontendUrl) {
    databasePath = path.join(tempDir, 't38-e2e.sqlite');
    backendProcess = startProcess(process.execPath, ['server/index.js'], backendRoot, {
      PORT: String(backendPort),
      HOST: '127.0.0.1',
      NODE_ENV: 'development',
      PRODUCTION_READINESS_REQUIRED: 'false',
      ZHANGLING_DEPLOYMENT_TARGET: 'local',
      STORAGE_DRIVER: 'sqlite',
      SQLITE_DATABASE_PATH: databasePath,
      UPLOAD_ROOT: path.join(tempDir, 'uploads'),
      CUSTOMER_INITIAL_PASSWORD: passwords.customer,
      SERVICE_INITIAL_PASSWORD: passwords.service,
      ADMIN_INITIAL_PASSWORD: passwords.admin,
      PLATFORM_ADMIN_USERNAME: 'platform_admin',
      PLATFORM_ADMIN_INITIAL_PASSWORD: passwords.platform_admin,
      TOKEN_SECRET: 't38-browser-e2e-secret-not-for-production',
      LOCAL_ATTACHMENT_DOWNLOAD_SIGNING_KEY: 't38-local-download-key-not-for-production',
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
    await waitForHttp(`${frontendUrl}/login`, frontendProcess, 'frontend', 60000);
  } else {
    await waitForHttp(`${frontendUrl}/login`, { exitCode: null, output: [] }, 'external frontend', 15000);
  }

  apiContext = await playwrightRequest.newContext({ baseURL: frontendUrl });
  const customerApi = await apiLogin(apiContext, 'customer', passwords.customer);
  const serviceApi = await apiLogin(apiContext, 'service', passwords.service);
  const adminApi = await apiLogin(apiContext, 'admin', passwords.admin);

  const initial = await api(apiContext, customerApi.token, '/api/bootstrap', null, 'GET');
  const sessionId = initial.sessions[0].id;
  await api(apiContext, customerApi.token, '/api/chat/messages', {
    sessionId,
    message: '杭州云帆科技有限公司'
  });
  await api(apiContext, customerApi.token, '/api/chat/messages', {
    sessionId,
    message: '小规模，主要业务是服务，目前已有代账公司'
  });
  const onboardingFacts = await api(apiContext, serviceApi.token, '/api/bootstrap', null, 'GET');
  assert.deepEqual(
    new Set(onboardingFacts.taxTasks.map((task) => task.type)),
    new Set(['invoice', 'tax', 'risk']),
    'onboarding should create invoice, tax and risk server tasks'
  );
  for (const task of onboardingFacts.taxTasks) {
    const ownerRole = {
      invoice_application_review: 'invoice_operator',
      filing_authorization_receipt: 'accounting_operator',
      exception_resolution_recheck: 'client_service'
    }[task.t80Execution?.workflowId];
    assert.ok(ownerRole, `unexpected onboarding workflow ${task.t80Execution?.workflowId}`);
    let taskVersion = task.version;
    const transition = async (token, action, actorRole) => {
      const result = await api(apiContext, token, '/api/t80/workflow-executions/transition', {
        taskId: task.id,
        expectedVersion: taskVersion,
        action,
        actorRole,
        reason: `${action} T38 onboarding review`
      });
      taskVersion = result.task.version;
      return result;
    };
    await transition(serviceApi.token, 'assign', ownerRole);
    await transition(serviceApi.token, 'start', ownerRole);
    await transition(serviceApi.token, 'submit_review', ownerRole);
    const reviewed = await transition(adminApi.token, 'approve_review', 'reviewer');
    assert.equal(reviewed.execution.state.reviewStatus, 'approved');
  }
  const onboardingConfirmation = databasePath
    ? confirmOnboardingFixture(databasePath, customerApi.enterpriseId, sessionId)
    : await confirmPostgresOnboardingFixture({
      databaseUrl: process.env.E2E_POSTGRES_URL,
      enterpriseId: customerApi.enterpriseId,
      sessionId
    });
  assert.deepEqual(
    onboardingConfirmation,
    { enterpriseChanges: 1, sessionChanges: 1 }
  );
  record('客户初始化任务通过 T80 独立复核，隔离测试夹具建立已确认前置状态');

  browser = await chromium.launch({ headless: true });
  const websiteContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const websitePage = await websiteContext.newPage();
  await websitePage.goto(publicWebsiteUrl, { waitUntil: 'domcontentloaded' });
  await websitePage.getByRole('heading', { name: 'AI 财税员工，处理日常财税工作', exact: true }).waitFor({ state: 'visible' });
  assert.equal(await websitePage.locator('.public-v4-agent-node').count(), 8, '官网首屏应保留八类数字员工');
  assert.equal(await websitePage.locator('.public-v4-role').count(), 8, '官网数字员工区应复用八个岗位图标');
  assert.equal(await websitePage.getByRole('link', { name: '进入系统', exact: true }).count(), 3);
  await websitePage.getByRole('heading', { name: '财税任务，自动流转', exact: true }).waitFor({ state: 'visible' });
  await websitePage.getByRole('heading', { name: '财税工作台', exact: true }).waitFor({ state: 'visible' });
  await websitePage.getByRole('heading', { name: '开始使用', exact: true }).waitFor({ state: 'visible' });
  const desktopWebsiteLayout = await websitePage.evaluate(() => {
    const hero = document.querySelector('.public-v4-hero');
    const primaryHeading = document.querySelector('.public-v4-hero h1');
    const sectionHeadings = [...document.querySelectorAll('.public-site-v4 section h2')];
    const pickTypography = (element) => {
      const style = getComputedStyle(element);
      return {
        fontSize: style.fontSize,
        fontWeight: style.fontWeight,
        letterSpacing: style.letterSpacing,
        lineHeight: style.lineHeight
      };
    };
    return {
      heroBottom: hero?.getBoundingClientRect().bottom,
      viewportHeight: window.innerHeight,
      primaryTypography: primaryHeading ? pickTypography(primaryHeading) : null,
      sectionTypography: sectionHeadings.map(pickTypography)
    };
  });
  assert.ok(
    desktopWebsiteLayout.heroBottom <= desktopWebsiteLayout.viewportHeight + 1,
    '浏览器 100% 缩放、1440x900 视口下应完整显示首屏动画'
  );
  await websitePage.setViewportSize({ width: 1440, height: 720 });
  const compactDesktopHero = await websitePage.locator('.public-v4-hero').evaluate((hero) => ({
    bottom: hero.getBoundingClientRect().bottom,
    viewportHeight: window.innerHeight
  }));
  assert.ok(
    compactDesktopHero.bottom <= compactDesktopHero.viewportHeight + 1,
    '浏览器 100% 缩放、1440x720 视口下应完整显示首屏动画'
  );
  await screenshot(websitePage, '00-public-website-1440x720.png');
  await websitePage.setViewportSize({ width: 1440, height: 900 });
  assert.ok(desktopWebsiteLayout.sectionTypography.length >= 4, '官网各主要区块应具备主标题');
  for (const typography of desktopWebsiteLayout.sectionTypography) {
    assert.deepEqual(typography, desktopWebsiteLayout.primaryTypography, '官网各区块主标题格式应与首页一致');
  }
  assert.equal(await websitePage.locator('.public-v4-shot-user-mask').count(), 1, '正式产品截图应遮盖左下角用户标识与称谓');
  await websitePage.locator('.public-v4-nav-menu a[href="#workflow"]').click();
  await websitePage.locator('.public-v4-flow-stage.is-running').waitFor({ state: 'visible' });
  const websiteMotion = await websitePage.evaluate(() => ({
    logo: getComputedStyle(document.querySelector('.public-site-logo .bar-one')).animationName,
    node: getComputedStyle(document.querySelector('.public-v4-flow-node .public-v4-node-icon')).animationName,
    flow: document.querySelector('.public-v4-flow-stage')?.classList.contains('is-running')
  }));
  assert.match(websiteMotion.logo, /public-v4-logo-wave/);
  assert.match(websiteMotion.node, /public-v4-node-glow/);
  assert.equal(websiteMotion.flow, true);
  await websitePage.goto(publicWebsiteUrl, { waitUntil: 'domcontentloaded' });
  await assertNoHorizontalOverflow(websitePage);
  await screenshot(websitePage, '00-public-website-desktop.png');
  await websitePage.setViewportSize({ width: 390, height: 844 });
  await assertNoHorizontalOverflow(websitePage);
  await websitePage.locator('.public-v4-brand .public-site-logo').waitFor({ state: 'visible' });
  const mobileHeadingTypography = await websitePage.evaluate(() => {
    const pickTypography = (element) => {
      const style = getComputedStyle(element);
      return {
        fontSize: style.fontSize,
        fontWeight: style.fontWeight,
        letterSpacing: style.letterSpacing,
        lineHeight: style.lineHeight
      };
    };
    return {
      primary: pickTypography(document.querySelector('.public-v4-hero h1')),
      sections: [...document.querySelectorAll('.public-site-v4 section h2')].map(pickTypography)
    };
  });
  for (const typography of mobileHeadingTypography.sections) {
    assert.deepEqual(typography, mobileHeadingTypography.primary, '移动端区块主标题格式应与首页一致');
  }
  await screenshot(websitePage, '00-public-website-mobile.png');
  await websiteContext.close();

  const reducedMotionContext = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    reducedMotion: 'reduce'
  });
  const reducedMotionPage = await reducedMotionContext.newPage();
  await reducedMotionPage.goto(publicWebsiteUrl, { waitUntil: 'domcontentloaded' });
  const reducedMotionDuration = await reducedMotionPage.locator('.public-site-logo .bar-one').first().evaluate((element) => (
    Number.parseFloat(getComputedStyle(element).animationDuration)
  ));
  assert.ok(reducedMotionDuration <= 0.001, '减少动效偏好下官网不得保留长时间循环动画');
  await reducedMotionContext.close();
  record('官网浅色科技首屏、真实能力证明、响应式与减少动效偏好可用');

  const customer = await openRolePage(browser, frontendUrl, 'customer', passwords.customer, '/app/customer');
  const customerPage = customer.page;
  await assertVisible(customerPage, '咨询与提交资料');
  await assertVisible(customerPage, '咨询问题');
  await assertVisible(customerPage, '上传资料');
  assert.equal(await customerPage.locator('[data-action="customer-progress"]').count(), 0, '客户首屏不应重复展示进度入口');
  await assertFourSpaceControlConsistency(customerPage, { kind: 'customer' });
  await assertDeepOperationSimplification(customerPage, { kind: 'customer' });
  await assertAiSaasRefinement(customerPage, { kind: 'customer', allowNoGuidance: true });
  await assertRoleOperationSystem(customerPage, { kind: 'customer', allowNoCockpit: true });
  await assertTopRightAccountSettings(customerPage);
  await assertBusinessLanguage(customerPage, 'customer');
  await customerPage.locator('[data-action="customer-open-todos"]').click();
  await customerPage.getByRole('dialog', { name: '我的待办' }).waitFor({ state: 'visible' });
  assert.ok(
    await customerPage.getByRole('dialog', { name: '我的待办' }).locator('[data-action="customer-upload-replacement"], [data-action="customer-confirm"], p').count() > 0,
    'customer todo should be reachable within two primary clicks'
  );
  await assertDeepWorkspaceVisual(customerPage, { kind: 'customer' });
  await screenshot(customerPage, 'customer-inner-todos.png');
  await customerPage.keyboard.press('Escape');
  await customerPage.getByRole('dialog', { name: '我的待办' }).waitFor({ state: 'hidden' });
  await customerPage.locator('[data-action="customer-open-progress"]').click();
  await customerPage.getByRole('dialog', { name: '服务进度' }).waitFor({ state: 'visible' });
  await assertVisible(customerPage, '事项进度');
  assert.equal(await customerPage.locator('[data-component="progress-timeline"]').count(), 1, 'customer progress should use the progress-timeline component');
  await assertDeepWorkspaceVisual(customerPage, { kind: 'customer' });
  await screenshot(customerPage, 'customer-inner-progress.png');
  await customerPage.keyboard.press('Escape');
  record('客户登录后首屏可找到咨询、上传资料和唯一服务进度入口');

  await customerPage.locator('[data-action="customer-prompt-我要开票"]').click();
  await customerPage.locator('[data-action="customer-send"]').click();
  await customerPage.getByText('我要办理开票，请告诉我需要提交哪些资料。', { exact: true }).waitFor({ state: 'visible' });
  await waitForActionIdle(customerPage, 'customer-send', '发送');
  const customerAfterMessage = await api(apiContext, customerApi.token, '/api/bootstrap', null, 'GET');
  const invoiceCase = newest(customerAfterMessage.businessCases.filter((item) => item.businessType === 'invoice'));
  assert.ok(invoiceCase?.sourceTaskId, 'customer message should create a business case and task id');
  assert.equal(customerAfterMessage.taxTasks.length, 0, 'customer bootstrap must hide internal tax tasks');
  record('客户消息创建同一 Business Case/Task ID 且不泄露内部任务');

  const ticketIdsBeforeUnknown = new Set(customerAfterMessage.tickets.map((item) => item.id));
  await customerPage.locator('textarea[placeholder="输入咨询、开票要求或资料说明"]').fill('完全陌生的内部审批暗号是什么');
  await customerPage.locator('[data-action="customer-send"]').click();
  await customerPage.getByText('我暂时没有找到准确答案', { exact: false }).waitFor({ state: 'visible', timeout: 60000 });
  await customerPage.getByText('已转交会计，等待人工确认', { exact: false }).waitFor({ state: 'visible', timeout: 60000 });
  await waitForActionIdle(customerPage, 'customer-send', '发送');
  const afterUnknown = await api(apiContext, serviceApi.token, '/api/bootstrap', null, 'GET');
  const unknownTicket = afterUnknown.tickets.find((item) => !ticketIdsBeforeUnknown.has(item.id));
  assert.ok(unknownTicket, 'unknown customer question should create a server handoff ticket');
  record('AI 知识不足时创建真实人工接管 Ticket');

  const customerUploadFilename = managedFrontendUrl
    ? 't38-customer-upload.png'
    : 't38-receipt.png';
  const pngPath = path.join(tempDir, customerUploadFilename);
  await fs.writeFile(pngPath, Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from('t38-browser-e2e')
  ]));
  const downloadableAttachmentCountBefore = await customerPage
    .getByRole('button', { name: '下载附件', exact: true })
    .count();
  await customerPage.locator('input[type="file"]').setInputFiles(pngPath);
  await customerPage.locator('[data-action="customer-send"]').click();
  if (expectUploadDisabled) {
    await customerPage.getByText('资料上传暂未开放，请联系财税人员人工提交。', { exact: true })
      .waitFor({ state: 'visible' });
    assert.equal(
      await customerPage.getByRole('button', { name: '下载附件', exact: true }).count(),
      downloadableAttachmentCountBefore,
      'disabled upload must not create a downloadable server attachment'
    );
    await customerPage.getByRole('button', { name: '移除', exact: true }).click();
  } else {
    await customerPage.getByText(customerUploadFilename, { exact: true }).waitFor({ state: 'visible' });
    await customerPage
      .getByRole('button', { name: '下载附件', exact: true })
      .nth(downloadableAttachmentCountBefore)
      .waitFor({ state: 'visible' });
  }
  await waitForActionIdle(customerPage, 'customer-send', '发送');
  record(expectUploadDisabled
    ? '未配置对象存储时客户上传稳定禁用并提示人工提交'
    : '客户通过网页上传资料并看到服务端成功状态');

  await customerPage.locator('[data-action="customer-handoff"]').click();
  try {
    await customerPage.getByText('已转交会计，等待人工确认。', { exact: true }).waitFor({ state: 'visible' });
  } catch (error) {
    throw new Error(`customer handoff UI failed: ${await customerPage.locator('body').innerText()}`, { cause: error });
  }
  await waitForActionIdle(customerPage, 'customer-send', '发送');
  assert.equal(await customerPage.getByText('租户编号', { exact: false }).count(), 0);
  assert.equal(await customerPage.getByText('企业编号', { exact: false }).count(), 0);
  assert.doesNotMatch(await customerPage.locator('body').innerText(), /(?:business_case|attachment|ticket)_[a-z0-9-]+/i);
  assert.equal(await customerPage.locator('[data-action="customer-send"]').isDisabled(), true);
  record('客户主动转人工创建真实 Ticket');
  await assertNoHorizontalOverflow(customerPage);
  await screenshot(customerPage, '01-customer-workspace.png');
  await customerPage.setViewportSize({ width: 390, height: 844 });
  await assertNoHorizontalOverflow(customerPage);
  await assertWorkspaceVisualContract(customerPage, { touch: true });
  await assertT95FirstScreenContract(customerPage, { touch: true });
  await assertModernWorkbenchVisual(customerPage, { kind: 'customer', touch: true });
  await customerPage.locator('[data-action="customer-open-progress"]').click();
  const mobileDrawer = customerPage.locator('.zl-workspace-overlay[data-kind="drawer"] .zl-workspace-overlay-panel');
  await mobileDrawer.waitFor({ state: 'visible' });
  const mobileDrawerPosition = await mobileDrawer.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return { bottomGap: Math.round(window.innerHeight - rect.bottom), width: Math.round(rect.width), height: Math.round(rect.height) };
  });
  assert.equal(mobileDrawerPosition.bottomGap, 0, 'customer mobile drawer should attach to the viewport bottom');
  assert.ok(mobileDrawerPosition.width >= 389, 'customer mobile drawer should use the available width');
  assert.ok(mobileDrawerPosition.height <= Math.round(844 * .8) + 1, 'customer mobile drawer should not exceed 80vh');
  await assertDeepWorkspaceVisual(customerPage, { kind: 'customer', touch: true });
  await screenshotViewport(customerPage, 'customer-inner-mobile-progress.png');
  await customerPage.keyboard.press('Escape');
  const customerComposerPosition = await customerPage.locator('[data-ui="customer-composer"]').evaluate((element) => {
    const style = globalThis.getComputedStyle(element);
    return { position: style.position, bottom: style.bottom };
  });
  assert.deepEqual(
    customerComposerPosition,
    { position: 'sticky', bottom: '0px' },
    'customer composer should stay available at the bottom of the mobile conversation'
  );
  await screenshot(customerPage, '02-customer-mobile.png');
  await customerPage.setViewportSize({ width: 768, height: 1024 });
  await assertNoHorizontalOverflow(customerPage);
  await customerPage.setViewportSize({ width: 1280, height: 720 });
  await assertNoHorizontalOverflow(customerPage);
  await customerPage.setViewportSize({ width: 1440, height: 1000 });
  await customerPage.goto(`${frontendUrl}/app/internal`, { waitUntil: 'domcontentloaded' });
  await customerPage.getByText('没有访问此工作区的权限', { exact: true }).waitFor({ state: 'visible' });
  assert.equal(await customerPage.locator('.operator-workbench-v51').count(), 0);
  await customerPage.getByRole('button', { name: '返回可访问工作区', exact: true }).click();
  await customerPage.waitForURL((url) => url.pathname.startsWith('/app/customer'), { timeout: 30000 });
  record('无权限账号不会加载财税工作区数据并可返回授权空间');

  const service = await openRolePage(browser, frontendUrl, 'service', passwords.service, '/app/internal');
  const servicePage = service.page;
  assert.equal(await servicePage.locator('.operator-current-user > span[aria-hidden="true"]').count(), 0);
  await assertVisible(servicePage, '今日任务');
  await servicePage.locator('.operator-workbench-queue').waitFor({ state: 'visible' });
  await servicePage.locator('.operator-workbench-v51').waitFor({ state: 'visible' });
  await servicePage.locator('.operator-task-heading strong').first().waitFor({ state: 'visible' });
  const queueCustomer = await servicePage.locator('.operator-task-heading strong').first().innerText();
  await servicePage.getByLabel('筛选客户', { exact: true }).selectOption({ label: queueCustomer });
  assert.ok((await servicePage.locator('.operator-task-heading strong').allTextContents()).every((name) => name === queueCustomer), 'T102 customer filter must exclude other customers');
  await servicePage.getByRole('button', { name: '清除客户与所属期筛选', exact: true }).click();
  await servicePage.getByLabel('事项排列', { exact: true }).selectOption('customer_period');
  await servicePage.getByLabel('事项排列', { exact: true }).selectOption('recent');
  record('T102 客户与所属期筛选入口可操作，客户筛选不混入其他企业');

  await assertAiSaasRefinement(servicePage, { kind: 'operator', allowNoGuidance: true });
  assert.equal(await servicePage.locator('.operator-task-recommendation').count(), 1, 'T102 recommendation belongs to one actual task row');
  await assertRoleOperationSystem(servicePage, { kind: 'operator', allowNoCockpit: true });
  await assertFourSpaceControlConsistency(servicePage, { kind: 'operator' });
  await assertDeepOperationSimplification(servicePage, { kind: 'operator', workspace: 'today' });
  await assertTopRightAccountSettings(servicePage);
  assert.doesNotMatch(await servicePage.locator('.operator-workbench-v51').innerText(), /倒计时/);
  await servicePage.getByPlaceholder('搜索企业、任务、凭证或回执').fill('杭州云帆');
  await servicePage.locator('[data-queue-kind]').first().waitFor({ state: 'visible' });
  await servicePage.getByPlaceholder('搜索企业、任务、凭证或回执').fill('不存在的验收事项');
  await servicePage.getByText('没有匹配的事项，可清除搜索后继续查看。', { exact: true }).waitFor({ state: 'visible' });
  assert.equal(await servicePage.locator('.operator-queue-pagination').count(), 0, 'T102 F06 empty queue must not render pagination');
  assert.equal(await servicePage.locator('.operator-workbench-detail').count(), 0, 'T102 F06 empty queue must not render an empty detail column');
  await servicePage.getByRole('button', { name: '清除搜索', exact: true }).click();
  await servicePage.locator('[data-queue-kind]').first().waitFor({ state: 'visible' });
  await servicePage.getByPlaceholder('搜索企业、任务、凭证或回执').fill('');
  await servicePage.getByRole('button', { name: '我的', exact: true }).click();
  await servicePage.getByRole('button', { name: '团队', exact: true }).click();
  await servicePage.locator('[data-primary-navigation-id="exception"]').click();
  await servicePage.locator('[data-primary-navigation-id="today"]').click();
  await servicePage.route('**/api/bootstrap', (route) => route.abort());
  await servicePage.reload({ waitUntil: 'domcontentloaded' });
  await servicePage.getByText('网络连接失败，请重试。', { exact: true }).waitFor({ state: 'visible' });
  await servicePage.unroute('**/api/bootstrap');
  await servicePage.getByRole('button', { name: '重新加载', exact: true }).click();
  await assertVisible(servicePage, '今日任务');
  record('工作台网络失败显示中文原因并可刷新恢复');
  await servicePage.locator('[data-queue-kind="ticket"]').first().waitFor({ state: 'visible' });
  record('财税人员今日队列可见 AI 转交的人工 Ticket');
  await servicePage.setViewportSize({ width: 1280, height: 720 });
  await servicePage.locator('[data-queue-kind="ticket"]').first().click();
  await servicePage.evaluate(() => window.scrollTo(0, 0));
  const startAction = servicePage.locator('[data-action="ticket-start"], [data-action="ticket-claim"]').first();
  const startBox = await startAction.boundingBox();
  assert.ok(startBox && startBox.y >= 0 && startBox.y + startBox.height <= 720, 'T102 F01 start action must fit the real 1280x720 first screen');
  assert.equal(await startAction.innerText(), '开始处理', 'T102 F05 shared ticket must start with a single action');
  await startAction.click();
  await servicePage.locator('[data-action="ticket-resolve"]').waitFor({ state: 'visible' });
  assert.equal(await servicePage.locator('[data-action="ticket-start"]').count(), 0, 'T102 started ticket must not ask to start again');
  record('T102 待办选择与开始共两次点击，开始后直接回复和处理');
  await servicePage.setViewportSize({ width: 1440, height: 1000 });

  assert.deepEqual(
    await servicePage.locator('.workspace-primary-navigation > .operator-workbench-nav-item > span:first-child').allTextContents(),
    ['今日任务', '待复核', '异常', '全部'],
    'operator primary navigation should expose the four T84 task entries'
  );
  assert.equal(
    await servicePage.locator('.workspace-navigation [aria-current="page"]').count(),
    1,
    'operator navigation should expose exactly one current workspace'
  );
  await servicePage.locator('.operator-task-focus').waitFor({ state: 'visible' });
  await assertVisible(servicePage, '当前要做');
  await assertVisible(servicePage, '必须核对');
  await assertVisible(servicePage, '风险与缺失');
  const visiblePrimaryActions = await servicePage.locator(
    '.operator-operation-content .operator-primary-button, .operator-operation-content .operator-submit-button'
  ).evaluateAll((elements) => elements.filter((element) => {
    const style = globalThis.getComputedStyle(element);
    return style.display !== 'none' && style.visibility !== 'hidden';
  }).length);
  assert.ok(visiblePrimaryActions <= 1, 'a task detail should expose at most one visual primary action');
  const operatorMoreDetails = servicePage.locator('.operator-more-details');
  if (await operatorMoreDetails.count()) {
    assert.equal(await operatorMoreDetails.getAttribute('open'), null, 'operator more details should be collapsed by default');
    await operatorMoreDetails.locator('summary').click();
    assert.notEqual(await operatorMoreDetails.getAttribute('open'), null, 'operator more details should be expandable');
  }
  for (const workspace of ['today', 'ai_review', 'exceptions', 'all', 'books', 'results', 'posting', 'records']) {
    await selectWorkspace(servicePage, workspace);
    await servicePage.waitForTimeout(100);
    await assertDeepWorkspaceVisual(servicePage, { kind: 'operator' });
    await assertBusinessLanguage(servicePage, `operator:${workspace}`);
    await assertDeepOperationSimplification(servicePage, { kind: 'operator', workspace });
    await screenshot(servicePage, `operator-inner-${workspace}.png`);
  }
  await selectWorkspace(servicePage, 'all');
  assert.equal(await servicePage.locator('[data-navigation-level="primary"] > button').count(), 4, 'operator should expose exactly four primary workspaces');
  assert.equal(await servicePage.locator('[data-navigation-level="secondary"]').count(), 0, 'operator should not expose low-frequency pages as secondary navigation');
  assert.equal(await servicePage.getByText('任务信息', { exact: true }).count(), 0, 'operator should not repeat task information in the top bar');
  await assertPrimaryNavigationState(servicePage, 'all');
  record('财税工作台收敛为四个一级入口且全部低频能力仍可到达');
  await servicePage.setViewportSize({ width: 1440, height: 900 });
  await assertNoHorizontalOverflow(servicePage);
  await assertWorkspaceVisualContract(servicePage);
  await assertT95FirstScreenContract(servicePage);
  await assertModernWorkbenchVisual(servicePage, { kind: 'operator' });
  await assertCoreTextFits(servicePage, '.operator-workbench-nav-item, .operator-queue-summary button');
  await acceptanceScreenshot(servicePage, {
    name: '03-operator-1440x900.png',
    role: '财税人员',
    pageName: '财税工作台'
  });
  await servicePage.setViewportSize({ width: 1920, height: 1080 });
  await assertNoHorizontalOverflow(servicePage);
  await acceptanceScreenshot(servicePage, {
    name: '03-operator-1920x1080.png',
    role: '财税人员',
    pageName: '财税工作台'
  });
  await servicePage.setViewportSize({ width: 1366, height: 768 });
  await assertNoHorizontalOverflow(servicePage);
  await assertCoreTextFits(servicePage, '.operator-workbench-nav-item, .operator-queue-summary button');
  await acceptanceScreenshot(servicePage, {
    name: '03-operator-1366x768.png',
    role: '财税人员',
    pageName: '财税工作台'
  });
  await servicePage.setViewportSize({ width: 1280, height: 720 });
  await assertNoHorizontalOverflow(servicePage);
  await assertCoreTextFits(servicePage, '.operator-workbench-nav-item, .operator-queue-summary button');
  const operatorLayoutFits = await servicePage.evaluate(() => {
    const root = document.querySelector('.operator-workbench-v51');
    if (!(root instanceof HTMLElement)) return false;
    const controls = [...document.querySelectorAll('.operator-workbench-nav-item, .operator-queue-summary button')];
    return root.scrollWidth <= root.clientWidth + 1
      && controls.every((control) => control instanceof HTMLElement && control.scrollWidth <= control.clientWidth + 1);
  });
  assert.equal(operatorLayoutFits, true, 'operator controls should stay inside their regions at 1280px');
  await acceptanceScreenshot(servicePage, {
    name: '03-operator-1280x720.png',
    role: '财税人员',
    pageName: '财税工作台'
  });
  await servicePage.setViewportSize({ width: 390, height: 844 });
  await assertNoHorizontalOverflow(servicePage);
  await servicePage.getByText('设置', { exact: true }).waitFor({ state: 'visible' });
  assert.equal(
    await servicePage.locator('.workspace-navigation [aria-current="page"]').count(),
    1,
    'operator mobile navigation should retain the current workspace'
  );
  await screenshot(servicePage, '03-operator-mobile.png');
  await servicePage.setViewportSize({ width: 1440, height: 900 });
  await selectWorkspace(servicePage, 'ai_review');
  const suggestionRows = servicePage.locator('[data-queue-kind="suggestion"]');
  await suggestionRows.first().waitFor({ state: 'visible' });
  await suggestionRows.first().click();
  const suggestionSubmit = servicePage.locator('[data-action="suggestion-submit"]');
  assert.equal(await suggestionSubmit.isDisabled(), true, '未完成核对时不能提交主管复核');
  const reviewChecks = servicePage.getByRole('button', { name: '标记已核对', exact: true });
  assert.equal(await reviewChecks.count(), 2);
  await reviewChecks.first().click();
  await reviewChecks.last().click();
  await servicePage.locator('[data-action="suggestion-modify"]').click();
  const summaryInput = servicePage.getByLabel('摘要');
  await summaryInput.fill(`${await summaryInput.inputValue()}（人工复核）`);
  const currentAccountingBooks = await api(
    apiContext,
    serviceApi.token,
    '/api/accounting/account-books/list',
    {}
  );
  assert.equal(
    currentAccountingBooks.accountBooks.length,
    1,
    'T38 should use one isolated account book'
  );
  const currentAccountingPeriod = currentAccountingBooks.accountBooks[0].currentPeriod;
  assert.match(currentAccountingPeriod, /^\d{4}-(?:0[1-9]|1[0-2])$/);
  await servicePage.getByLabel('业务日期').fill(`${currentAccountingPeriod}-01`);
  await servicePage.getByLabel('借方金额').fill('100.00');
  await servicePage.getByLabel('借方科目编码').fill('1002');
  await servicePage.getByLabel('借方科目', { exact: true }).fill('银行存款');
  await servicePage.getByLabel('贷方科目编码').fill('6001');
  await servicePage.getByLabel('贷方科目', { exact: true }).fill('主营业务收入');
  await servicePage.getByLabel('贷方金额').fill('100.00');
  await servicePage.getByLabel('税额').fill('0.00');
  await assertNoHorizontalOverflow(servicePage);
  await screenshot(servicePage, '03-operator-workspace.png');
  const [bookkeepingReviewResponse] = await Promise.all([
    servicePage.waitForResponse((response) => (
      new URL(response.url()).pathname === '/api/accounting/voucher-drafts/from-bookkeeping-review'
      && response.request().method() === 'POST'
    )),
    servicePage.locator('[data-action="suggestion-submit"]').click()
  ]);
  assert.equal(bookkeepingReviewResponse.status(), 200);
  const bookkeepingReview = await bookkeepingReviewResponse.json();
  assert.equal(bookkeepingReview.accountingVoucherDraft?.period, currentAccountingPeriod);
  const createdDraftId = bookkeepingReview.accountingVoucherDraft?.voucherDraftId;
  assert.match(createdDraftId, /^voucher_draft_[a-z0-9-]+$/);
  await assertVisible(servicePage, '已提交主管审核，当前状态为待主管审核。');
  record('财税人员修改真实分录并提交主管审核');
  await selectWorkspace(servicePage, 'ai_review');
  const creatorDraft = servicePage.locator(`[data-queue-key="draft:${createdDraftId}"]`);
  await creatorDraft.waitFor({ state: 'visible' });
  await creatorDraft.click();
  assert.equal(await servicePage.locator('[data-action="draft-review-submit"]').count(), 0);
  assert.match(await servicePage.locator('.operator-operation-content').innerText(), /等待有权限的负责人确认/);
  record('制单人只能查看本人草稿且不能自审');

  const admin = await openRolePage(browser, frontendUrl, 'admin', passwords.admin, '/app/internal', 'workbench');
  const adminPage = admin.page;
  assert.equal(await adminPage.locator('.management-account-avatar').count(), 0);
  await selectWorkspace(adminPage, 'ai_review');
  const draftRows = adminPage.locator('[data-queue-kind="draft"]');
  await draftRows.first().waitFor({ state: 'visible' });
  await draftRows.first().click();
  await adminPage.locator('[data-action="draft-approve"]').click();
  await adminPage.locator('[data-action="draft-review-submit"]').click();
  await assertVisible(adminPage, '草稿已批准，尚未正式入账。');
  await adminPage.locator('[data-action="posting-request"]').waitFor({ state: 'visible' });
  await adminPage.locator('[data-action="posting-request"]').click();
  await assertVisible(adminPage, '正式入账申请已提交，等待执行前确认。');
  record('主管独立批准草稿并发起 L3 入账审批');

  await servicePage.reload({ waitUntil: 'domcontentloaded' });
  await selectWorkspace(servicePage, 'posting');
  const postingRows = servicePage.locator('[data-queue-kind="posting"]');
  await postingRows.first().waitFor({ state: 'visible' });
  await postingRows.first().click();
  await servicePage.locator('[data-action="posting-approve"]').click();
  await servicePage.getByLabel('审批意见').fill('独立复核通过，允许正式入账');
  await servicePage.locator('[data-action="posting-review-submit"]').click();
  await assertVisible(servicePage, '入账审批已批准，等待正式入账。');
  await servicePage.locator('input[type="checkbox"]').last().check();
  await servicePage.locator('[data-action="posting-confirm"]').click();
  await assertVisible(servicePage, '正式入账成功，凭证、总账和报表已刷新。');
  await servicePage.locator('[data-action="posting-confirm"]').waitFor({ state: 'hidden' });
  record('独立审批后 Accounting Service 写入正式凭证、总账和报表');
  await screenshot(servicePage, '04-accounting-posted.png');

  await selectWorkspace(servicePage, 'books');
  const bookRows = servicePage.locator('[data-queue-kind="book"]');
  await bookRows.first().waitFor({ state: 'visible' });
  await bookRows.first().click();
  await assertVisible(servicePage, '报表与申报结果链');
  await assertVisible(servicePage, '不会提交税务申报');
  await servicePage.getByRole('button', { name: '生成试算平衡', exact: true }).click();
  await assertVisible(servicePage, '试算平衡已由正式账务系统生成并留痕。');
  await assertVisible(servicePage, '借贷平衡');

  await servicePage.getByRole('button', { name: '生成三大报表', exact: true }).click();
  await assertVisible(servicePage, '三大报表已生成，可继续核对或执行申报准备检查。');
  await assertVisible(servicePage, '3/3 已生成');

  const [reportDownload] = await Promise.all([
    servicePage.waitForEvent('download'),
    servicePage.getByRole('button', { name: '导出报表数据', exact: true }).click()
  ]);
  assert.match(reportDownload.suggestedFilename(), /\.json$/);
  await assertVisible(servicePage, '报表数据已从正式账务系统导出。');

  await servicePage.getByRole('button', { name: '检查申报准备', exact: true }).click();
  await assertVisible(servicePage, '申报准备检查已完成，不代表已经提交申报。');
  await assertVisible(servicePage, '归档申报回执');
  await servicePage.getByLabel('回执资料').selectOption({ label: 't38-receipt.png' });
  await servicePage.getByLabel('归档说明').fill(`${currentAccountingPeriod} 增值税申报已由人工在外部系统办理并核对`);
  await servicePage.getByRole('button', { name: '归档申报回执', exact: true }).click();
  await assertVisible(servicePage, '真实申报回执已归档并留痕。');
  await assertVisible(servicePage, '回执归档结果');
  await servicePage.getByText('正在加载服务端事项', { exact: true }).waitFor({ state: 'hidden' });
  await assertNoHorizontalOverflow(servicePage);
  await screenshot(servicePage, '04-accounting-results-chain.png');
  await screenshotViewport(servicePage, '04-accounting-results-chain-viewport.png');
  record('财税人员在真实网页生成试算平衡和三大报表、导出数据、检查申报准备并归档人工回执');

  const invoiceTask = (await api(apiContext, serviceApi.token, '/api/bootstrap', null, 'GET')).taxTasks
    .find((item) => item.id === invoiceCase.sourceTaskId);
  assert.ok(invoiceTask?.t80Execution, 'service should see the customer T80 invoice task');
  let invoiceTaskVersion = invoiceTask.version;
  const transitionInvoice = async (token, action, actorRole, extra = {}) => {
    const result = await api(apiContext, token, '/api/t80/workflow-executions/transition', {
      taskId: invoiceTask.id,
      expectedVersion: invoiceTaskVersion,
      action,
      actorRole,
      reason: `${action} T38 invoice flow`,
      ...extra
    });
    invoiceTaskVersion = result.task.version;
    return result;
  };
  await transitionInvoice(serviceApi.token, 'assign', 'invoice_operator');
  await transitionInvoice(serviceApi.token, 'start', 'invoice_operator');
  await transitionInvoice(serviceApi.token, 'submit_review', 'invoice_operator');
  await transitionInvoice(adminApi.token, 'approve_review', 'reviewer');
  await transitionInvoice(adminApi.token, 'authorize_external', 'reviewer', {
    authorizationId: `authorization-t38-${invoiceTask.id}`
  });
  const receiptAttachment = await api(apiContext, serviceApi.token, '/api/chat/attachments', {
    purpose: 'execution_receipt',
    taskId: invoiceTask.id,
    idempotencyKey: `t38-receipt-attachment-${invoiceTask.id}`,
    name: 't38-browser-invoice-receipt.pdf',
    mimeType: 'application/pdf',
    contentBase64: Buffer.from('%PDF-1.4\nT38 fictional invoice receipt\n%%EOF\n').toString('base64')
  });
  const receipt = await api(apiContext, serviceApi.token, '/api/manual-executions/receipt', {
    taskId: invoiceTask.id,
    version: invoiceTaskVersion,
    idempotencyKey: `t38-receipt-${invoiceTask.id}`,
    externalSystem: '电子税务局',
    externalTaskId: `external-${invoiceTask.id}`,
    businessResult: 'succeeded',
    legalEffect: true,
    receiptSummary: {
      invoice_number: 'INV-T38-BROWSER-001',
      invoice_date: `${currentAccountingPeriod}-01`,
      buyer_name: '企业客户',
      amount_cents: 128000,
      tax_cents: 7245
    },
    receiptFileRefs: [receiptAttachment.attachment.id]
  });
  const receiptDownloadAuthorization = await api(
    apiContext,
    adminApi.token,
    `/api/chat/attachments/${receiptAttachment.attachment.id}/download-authorization`,
    {}
  );
  const inspectedReceipt = await apiContext.get(receiptDownloadAuthorization.downloadUrl, {
    headers: {
      Authorization: `Bearer ${adminApi.token}`,
      'x-attachment-download-grant': receiptDownloadAuthorization.downloadGrant
    }
  });
  assert.equal(inspectedReceipt.ok(), true, 'independent reviewer must download the exact receipt');
  await inspectedReceipt.body();
  const reviewed = await api(apiContext, adminApi.token, '/api/manual-executions/review', {
    taskId: invoiceTask.id,
    evidenceId: receipt.evidence.id,
    version: receipt.rawTask.version,
    decision: 'approve',
    idempotencyKey: `t38-review-${invoiceTask.id}`
  });
  assert.equal(reviewed.businessCase.status, 'customer_confirming');
  record('人工办理回执经独立主管复核后进入客户确认');

  await customerPage.reload({ waitUntil: 'domcontentloaded' });
  await customerPage.locator('[data-action="customer-open-todos"]').click();
  await customerPage.getByTestId('customer-dispute-preset').waitFor({ state: 'visible' });
  await assertAiSaasRefinement(customerPage, { kind: 'customer', expectSelectionFirst: true });
  assert.ok(await customerPage.locator('[data-choice-preset]').count() >= 3, 'customer-dispute-preset should offer common reasons before free text');
  await customerPage.locator('[data-action="customer-confirm"]').click();
  await customerPage.getByRole('dialog', { name: '我的待办' }).waitFor({ state: 'hidden' });
  await customerPage.locator('[data-action="customer-open-progress"]').click();
  const confirmedMatter = customerPage.locator(`[data-matter-id="${reviewed.businessCase.id}"]`);
  try {
    await confirmedMatter.getByText('已确认', { exact: true }).waitFor({ state: 'visible' });
  } catch (error) {
    throw new Error(`customer confirmation UI failed: ${await customerPage.locator('body').innerText()}`, { cause: error });
  }
  record('客户通过网页确认服务结果');
  await screenshot(customerPage, '05-customer-confirmed.png');

  const scopeOperator = managedFrontendUrl
    ? (await api(apiContext, adminApi.token, '/api/org/operations/overview', {}))
      .team.find((item) => item.name === '范围验收会计')
    : { userId: (await api(apiContext, adminApi.token, '/api/operators', {
        username: 't38_scope_operator',
        name: '范围验收会计',
        initialPassword: 'ScopeOperator2026',
        position: 'accounting',
        positionLabel: '会计'
      })).operator?.id };
  assert.ok(scopeOperator?.userId);
  await adminPage.goto(`${frontendUrl}/app/internal/org-admin`, { waitUntil: 'domcontentloaded' });
  await assertVisible(adminPage, '机构管理后台');
  await assertTopRightAccountSettings(adminPage);
  await selectWorkspace(adminPage, 'customers');
  await adminPage.locator('[data-action="agency-create-customer"]').waitFor({ state: 'visible' });
  await assertFourSpaceControlConsistency(adminPage, { kind: 'agency' });
  await assertDeepOperationSimplification(adminPage, { kind: 'agency', workspace: 'customers' });
  await adminPage.getByRole('button', { name: '新增客户', exact: true }).click();
  const customerWizard = adminPage.getByRole('region', { name: '新建客户向导' });
  await customerWizard.getByLabel('企业名称').fill('T84 三步向导客户');
  await customerWizard.getByLabel('联系人').fill('向导客户联系人');
  await customerWizard.getByRole('button', { name: '下一步', exact: true }).click();
  await customerWizard.getByLabel('登录账号').fill('t84_wizard_customer');
  const t102AdminContext = await api(apiContext, adminApi.token, '/api/bootstrap', null, 'GET');
  assert.equal(await customerWizard.getByLabel('负责人').inputValue(), t102AdminContext.currentUser.id);
  await customerWizard.getByLabel('负责人').selectOption(scopeOperator.userId);
  await customerWizard.getByRole('button', { name: '确认创建', exact: true }).click();
  await customerWizard.getByRole('button', { name: '我已保存，完成', exact: true }).waitFor({ state: 'visible' });
  assert.equal(await customerWizard.locator('[data-customer-wizard-step="3"]').count(), 1, 'customer wizard should finish within three screens including credential delivery');
  await customerWizard.getByRole('button', { name: '我已保存，完成', exact: true }).click();
  record('机构管理员三步内创建客户并取得一次性账号交付结果');
  try {
    await assertVisible(adminPage, '杭州云帆科技有限公司');
  } catch (error) {
    throw new Error(`agency console failed: ${await adminPage.locator('body').innerText()}`, { cause: error });
  }
  await assertVisible(adminPage, '负责人');
  for (const tabName of ['服务概况', '资料与交接', '进度', '合同与收费']) {
    assert.equal(await adminPage.getByRole('button', { name: tabName, exact: true }).count(), 1, `客户详情应显示${tabName}`);
  }
  await adminPage.getByRole('button', { name: '资料与交接', exact: true }).click();
  await assertVisible(adminPage, '服务启动确认');
  await adminPage.getByRole('button', { name: '进度', exact: true }).click();
  assert.equal(await adminPage.getByLabel('服务期间', { exact: true }).count(), 1);
  await adminPage.getByRole('button', { name: '合同与收费', exact: true }).click();
  assert.equal(await adminPage.getByLabel('年度合同金额', { exact: true }).count(), 1);
  await adminPage.getByRole('button', { name: '服务概况', exact: true }).click();
  record('机构客户详情按服务概况、资料与交接、进度、合同与收费组织，并复用实际业务表单');
  const staleSnapshot = await api(apiContext, adminApi.token, '/api/org/operations/overview', {});
  const staleCustomer = staleSnapshot.customers.find((item) => item.enterpriseId === invoiceCase.enterpriseId);
  assert.ok(staleCustomer);
  await api(apiContext, adminApi.token, '/api/org/customers/assignment/update', {
    enterpriseId: staleCustomer.enterpriseId,
    responsibleUserId: staleCustomer.responsibleUserId,
    collaboratorUserIds: staleCustomer.collaboratorUserIds,
    effectiveAt: new Date().toISOString(),
    reason: '并发版本冲突验收',
    version: staleCustomer.operationVersion
  });
  await adminPage.locator('[data-field="responsible-user"]').selectOption(scopeOperator.userId);
  await adminPage.locator('[data-field="assignment-reason"]').fill('调整给范围验收会计');
  await adminPage.getByRole('button', { name: '保存分配', exact: true }).click();
  await assertVisible(adminPage, '客户资料已被其他人更新，请刷新后重试。');
  await adminPage.getByRole('button', { name: '重新加载', exact: true }).click();
  await adminPage.getByText('客户资料已被其他人更新，请刷新后重试。', { exact: true }).waitFor({ state: 'hidden' });
  await adminPage.locator('[data-field="responsible-user"]').selectOption(scopeOperator.userId);
  await adminPage.locator('[data-field="assignment-reason"]').fill('调整给范围验收会计');
  await adminPage.getByRole('button', { name: '保存分配', exact: true }).click();
  await assertVisible(adminPage, '负责人已更新并立即生效。');
  const deniedServiceBooks = await api(apiContext, serviceApi.token, '/api/accounting/account-books/list', {});
  assert.equal(deniedServiceBooks.accountBooks.length, 0);
  await servicePage.reload({ waitUntil: 'domcontentloaded' });
  await selectWorkspace(servicePage, 'books');
  await servicePage.getByText('当前没有待办', { exact: true }).waitFor({ state: 'visible' });
  record('机构调整具体负责人后原会计工作范围立即收窄');

  const restoreSnapshot = await api(apiContext, adminApi.token, '/api/org/operations/overview', {});
  const restoreCustomer = restoreSnapshot.customers.find((item) => item.enterpriseId === invoiceCase.enterpriseId);
  await api(apiContext, adminApi.token, '/api/org/customers/assignment/update', {
    enterpriseId: restoreCustomer.enterpriseId,
    responsibleUserId: serviceApi.id,
    collaboratorUserIds: [adminApi.id],
    effectiveAt: new Date().toISOString(),
    reason: '完成范围验收后恢复原负责人',
    version: restoreCustomer.operationVersion
  });
  const restoredServiceBooks = await api(apiContext, serviceApi.token, '/api/accounting/account-books/list', {});
  assert.equal(restoredServiceBooks.accountBooks.length, 1);
  await adminPage.route('**/api/org/operations/overview', (route) => route.abort('failed'));
  await adminPage.reload({ waitUntil: 'domcontentloaded' });
  await assertVisible(adminPage, '网络连接失败，请重试。');
  await adminPage.unroute('**/api/org/operations/overview');
  await adminPage.getByRole('button', { name: '重新加载', exact: true }).click();
  await adminPage.getByText('网络连接失败，请重试。', { exact: true }).waitFor({ state: 'hidden' });
  record('机构经营台版本冲突和网络中断均可刷新恢复');

  await selectWorkspace(adminPage, 'settings_home');
  await assertVisible(adminPage, '完成机构基础设置');
  for (const label of ['选择 AI 协助范围', '补充机构服务内容', '连接企业微信（可选）', '查看套餐、额度和客户收费']) await assertVisible(adminPage, label);
  assert.equal(await adminPage.getByText('今日建议', { exact: true }).count(), 0, '机构设置不应重复经营建议');
  await screenshot(adminPage, '06-agency-settings-guide.png');
  record('机构设置先用四步配置向导说明待办、当前状态和修改入口');

  await selectWorkspace(adminPage, 'rules');
  await assertVisible(adminPage, '项目与价格');
  await adminPage.getByRole('button', { name: '新增', exact: true }).click();
  await adminPage.getByLabel('新增项目与价格').getByRole('button', { name: /小规模纳税人基础代账/ }).click();
  await adminPage.getByRole('button', { name: '确认发布', exact: true }).click();
  await assertVisible(adminPage, '内容已发布，本机构现在可以使用。');
  await adminPage.getByRole('button', { name: '服务流程', exact: true }).click();
  await assertVisible(adminPage, '标准服务流程');
  await assertVisible(adminPage, '智能服务');
  assert.doesNotMatch(
    await adminPage.locator('.management-console-main').innerText(),
    /\bAgent\b|T80|并发版本|workflowVersionId|configurationVersionId/,
    '机构日常规则界面不应暴露技术版本和审计字段'
  );
  const advancedAudit = adminPage.locator('.t84-advanced-audit').first();
  assert.equal(await advancedAudit.getAttribute('open'), null, '安全边界应默认折叠');
  await advancedAudit.locator('summary').click();
  await assertVisible(adminPage, '始终保留的执行规则');
  await assertVisible(adminPage, '风险动作执行前确认');
  await adminPage.locator('label').filter({ hasText: '提醒频率' }).locator('select').selectOption('daily');
  await adminPage.getByRole('button', { name: '保存设置', exact: true }).click();
  await assertVisible(adminPage, '设置已保存，执行前确认和数据范围保持不变。');
  await adminPage.locator('label').filter({ hasText: '调整说明' }).locator('select').selectOption('调整负责人、提醒与服务期限');
  await adminPage.getByRole('button', { name: '确认应用', exact: true }).click();
  await assertVisible(adminPage, '当前设置已应用，仅供之后创建的新任务使用。');
  await adminPage.getByRole('button', { name: '应用记录', exact: true }).click();
  await assertVisible(adminPage, '第 1 次应用 · 当前生效');
  await screenshot(adminPage, '06-agency-work-rules.png');
  record('机构工作规则日常只展示业务配置，技术版本与历史仅在只读高级审计中展开');

  await adminPage.getByRole('button', { name: '智能服务', exact: true }).click();
  for (const label of ['服务职责', '服务依据', '平台标准 · 自动使用', '机构补充 · 可选择', '使用额度', '可协助事项', '需要人员处理']) {
    await assertVisible(adminPage, label);
  }
  assert.equal(await adminPage.locator('[data-config-section="knowledge"] textarea').count(), 0);
  assert.equal(await adminPage.locator('[data-config-section="assistance"] textarea').count(), 0);
  assert.equal(await adminPage.locator('[data-config-section="handoff"] textarea').count(), 0);
  await assertBusinessLanguage(adminPage, 'agency:smart-service-configuration');
  await screenshot(adminPage, '06-agency-smart-service.png');
  record('机构智能服务按服务职责、服务依据、使用额度、可协助事项和人工接管配置，不暴露节点编排');

  await adminPage.getByRole('button', { name: '常用知识', exact: true }).click();
  await assertVisible(adminPage, '平台财税知识自动可用，这里只补充本机构的服务经验。');
  await adminPage.locator('[data-knowledge-catalog]').waitFor({ state: 'visible' });
  assert.equal(
    await adminPage.locator('[data-knowledge-catalog] .management-alert[data-tone="error"]').count(),
    0,
    '知识目录不应继承其他页签的错误状态'
  );
  await assertVisible(adminPage, '新增');
  await assertVisible(adminPage, '导入');
  await adminPage.getByText('正在准备内容', { exact: true }).waitFor({ state: 'hidden' }).catch(() => {});
  assert.equal(await adminPage.getByRole('button', { name: /新增知识|编辑正文/ }).count(), 0);
  assert.equal(await adminPage.getByRole('button', { name: '刷新目录', exact: true }).count(), 0);
  await adminPage.getByText(/可用内容|快速开始/, { exact: true }).first().waitFor({ state: 'visible' });
  await screenshot(adminPage, '06-agency-knowledge.png');
  record('机构常用知识默认使用平台内容，机构可从示例或文件补充');

  await adminPage.route('**/api/knowledge-workflow/list', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ ok: true, items: [], total: 0 })
  }));
  await adminPage.route('**/api/knowledge-governance/list', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ ok: true, sources: [], total: 0 })
  }));
  await adminPage.getByRole('button', { name: '项目与价格', exact: true }).click();
  await adminPage.getByRole('button', { name: '常用知识', exact: true }).click();
  await assertVisible(adminPage, '快速开始');
  await assertVisible(adminPage, '选择常用内容，核对后即可发布');
  await assertVisible(adminPage, '客户资料命名与归档');
  await assertVisible(adminPage, '服务沟通约定');
  assert.equal(await adminPage.locator('[data-knowledge-mode="unavailable"]').count(), 0);
  await adminPage.unroute('**/api/knowledge-workflow/list');
  await adminPage.unroute('**/api/knowledge-governance/list');
  record('机构暂无内容时仍提供示例和导入入口');

  await selectWorkspace(adminPage, 'ai');
  for (const capabilityName of [
    '客户服务',
    '资料管理',
    '做账准备',
    '开票办理',
    '申报准备',
    '审核中心',
    '风险监控',
    '服务协调',
    '收费管理'
  ]) {
    await assertVisible(adminPage, capabilityName);
  }
  const materialCapability = adminPage.locator('.management-data-grid > div').filter({ hasText: '资料管理' });
  assert.match(await materialCapability.innerText(), /由您直接办理/);
  const t102Capabilities = await api(apiContext, adminApi.token, '/api/agents/list', {});
  const t102CustomerCapability = t102Capabilities.businessCapabilities.find((item) => item.id === 'customer_service');
  assert.equal(t102CustomerCapability.aiReadiness, 'safely_disabled_pending_published_knowledge');

  assert.match(await materialCapability.innerText(), /暂不支持 AI 协助/);
  assert.equal(await materialCapability.locator('button').count(), 0);
  assert.doesNotMatch(await adminPage.locator('.management-console-main').innerText(), /\bAgent\b/);
  await screenshot(adminPage, '06-agency-business-capabilities.png');
  record('机构后台按九项业务服务展示人工责任与安全可用状态');

  await selectWorkspace(adminPage, 'wecom');
  if (await adminPage.getByText('企业微信连接暂未开放', { exact: true }).count()) {
    assert.equal(await adminPage.getByRole('button', { name: '开始连接', exact: true }).count(), 0, '后端未开放时不应提供虚假入口');
  } else {
    await assertVisible(adminPage, '是否需要连接企业微信？');
    await assertVisible(adminPage, '暂不连接');
    await assertVisible(adminPage, '开始连接');
    assert.equal(await adminPage.getByLabel('企业编号').count(), 0, '未选择连接前不应展示专业字段');
  }
  await selectWorkspace(adminPage, 'data');
  assert.equal(await adminPage.getByRole('button', { name: /刷新/ }).count(), 0, '数据与收费常态页不应提供刷新按钮');

  for (const workspace of ['customers', 'team', 'risk', 'approvals', 'settings_home', 'ai', 'rules', 'wecom', 'data']) {
    await selectWorkspace(adminPage, workspace);
    await adminPage.waitForTimeout(120);
    await assertDeepWorkspaceVisual(adminPage, { kind: 'agency' });
    await assertBusinessLanguage(adminPage, `agency:${workspace}`);
    await screenshot(adminPage, `agency-inner-${workspace}.png`);
  }
  await selectWorkspace(adminPage, 'rules');
  await adminPage.getByRole('button', { name: '常用知识', exact: true }).click();
  await assertDeepWorkspaceVisual(adminPage, { kind: 'agency' });
  await selectWorkspace(adminPage, 'data');
  await adminPage.getByRole('button', { name: '收费与额度', exact: true }).click();
  await assertDeepWorkspaceVisual(adminPage, { kind: 'agency' });
  record('机构后台常用内页与组合设置均可进入，并通过统一详情页视觉契约');
  await selectWorkspace(adminPage, 'overview');
  await assertAiSaasRefinement(adminPage, { kind: 'agency', allowNoGuidance: true });
  await assertRoleOperationSystem(adminPage, { kind: 'agency', expectActionList: true, allowNoCockpit: true });
  await assertVisible(adminPage, '机构行动队列');
  await assertVisible(adminPage, '需要关注的客户');
  await assertPrimaryNavigationState(adminPage, 'overview');
  await adminPage.setViewportSize({ width: 1440, height: 900 });
  await assertNoHorizontalOverflow(adminPage);
  await assertWorkspaceVisualContract(adminPage);
  await assertT95FirstScreenContract(adminPage, { expectWorkspaceSwitch: true });
  await assertModernWorkbenchVisual(adminPage, { kind: 'agency' });
  await assertCoreTextFits(adminPage, '.management-console-nav-item, .management-console-header button');
  await acceptanceScreenshot(adminPage, {
    name: '06-agency-1440x900.png',
    role: '机构管理员（支持单人办理与确认）',
    pageName: '机构管理后台'
  });
  await adminPage.setViewportSize({ width: 1920, height: 1080 });
  await assertNoHorizontalOverflow(adminPage);
  await acceptanceScreenshot(adminPage, {
    name: '06-agency-1920x1080.png',
    role: '机构管理员（支持单人办理与确认）',
    pageName: '机构管理后台'
  });
  await adminPage.setViewportSize({ width: 1366, height: 768 });
  await assertNoHorizontalOverflow(adminPage);
  await assertCoreTextFits(adminPage, '.management-console-nav-item, .management-console-header button');
  await acceptanceScreenshot(adminPage, {
    name: '06-agency-1366x768.png',
    role: '机构管理员（支持单人办理与确认）',
    pageName: '机构管理后台'
  });
  await adminPage.setViewportSize({ width: 1280, height: 720 });
  await assertNoHorizontalOverflow(adminPage);
  await assertCoreTextFits(adminPage, '.management-console-nav-item, .management-console-header button');
  await acceptanceScreenshot(adminPage, {
    name: '06-agency-1280x720.png',
    role: '机构管理员（支持单人办理与确认）',
    pageName: '机构管理后台'
  });
  await adminPage.setViewportSize({ width: 390, height: 844 });
  await assertNoHorizontalOverflow(adminPage);
  await adminPage.getByRole('button', { name: '打开机构管理导航', exact: true }).click();
  await adminPage.locator('.management-console-navigation').waitFor({ state: 'visible' });
  assert.equal(
    await adminPage.locator('.workspace-navigation [aria-current="page"]').count(),
    1,
    'organization navigation should expose exactly one current workspace'
  );
  await assertTopRightAccountSettings(adminPage);
  await screenshot(adminPage, '06-agency-mobile.png');
  await adminPage.setViewportSize({ width: 1440, height: 900 });
  await adminPage.route('**/api/org/operations/overview', async (route) => {
    const response = await route.fetch();
    const snapshot = await response.json();
    snapshot.customers = [];
    for (const key of ['pendingTaskCount', 'riskCustomerCount', 'pendingApprovalCount', 'unassignedCustomerCount', 'overdueCustomerCount']) snapshot.metrics[key] = 0;
    await route.fulfill({ response, json: snapshot });
  });
  await adminPage.reload({ waitUntil: 'domcontentloaded' });
  await selectWorkspace(adminPage, 'overview');
  await adminPage.getByText('当前没有待处理事项', { exact: true }).waitFor({ state: 'visible' });
  assert.equal(await adminPage.locator('[data-operation-action]').count(), 0, '空机构不得生成零值行动任务');
  await adminPage.getByRole('button', { name: '全部客户', exact: true }).waitFor({ state: 'visible' });
  await adminPage.unroute('**/api/org/operations/overview');
  await adminPage.reload({ waitUntil: 'domcontentloaded' });
  record('T102 机构空首页无假待办，保留客户、团队和收费入口');


  const unauthorizedPlatformKnowledgeRequests = [];
  const captureUnauthorizedPlatformKnowledgeRequest = (request) => {
    if (new URL(request.url()).pathname.startsWith('/api/platform/global-knowledge/')) {
      unauthorizedPlatformKnowledgeRequests.push({
        method: request.method(),
        url: request.url()
      });
    }
  };
  adminPage.on('request', captureUnauthorizedPlatformKnowledgeRequest);
  await adminPage.goto(`${frontendUrl}/app/platform`, { waitUntil: 'domcontentloaded' });
  await adminPage
    .getByText('没有访问此工作区的权限', { exact: true })
    .waitFor({ state: 'visible' });
  await adminPage.waitForTimeout(200);
  assert.equal(
    await adminPage.getByText('平台通用知识', { exact: true }).count(),
    0,
    'organization admin must not render platform knowledge center'
  );
  assert.equal(
    await adminPage.locator('[data-workspace-id="knowledge"]').count(),
    0,
    'organization admin must not render platform knowledge navigation'
  );
  assert.deepEqual(
    unauthorizedPlatformKnowledgeRequests,
    [],
    'denied platform route must not trigger any global-knowledge API'
  );
  adminPage.off('request', captureUnauthorizedPlatformKnowledgeRequest);

  const deniedGlobalKnowledge = await apiContext.post('/api/platform/global-knowledge/list', {
    headers: {
      Authorization: `Bearer ${adminApi.token}`
    },
    data: {}
  });
  assert.equal(deniedGlobalKnowledge.status(), 403);
  const deniedGlobalKnowledgeBody = await deniedGlobalKnowledge.json();
  assert.equal(deniedGlobalKnowledgeBody.error, 'PLATFORM_PERMISSION_DENIED');
  await screenshot(adminPage, 't79-platform-access-denied.png');
  record('非平台角色直达平台工作区只显示无权限页，不加载知识中心且服务端拒绝全局知识接口');
  if (requestedScope === 'platform-access-denial') {
    await fs.writeFile(path.join(artifactDir, 'platform-access-denial.json'), `${JSON.stringify({
      ok: true,
      role: 'organization_admin',
      route: '/app/platform',
      deniedPageVisible: true,
      platformKnowledgeVisible: false,
      globalKnowledgeRequestsFromPage: 0,
      directGlobalKnowledgeApiStatus: deniedGlobalKnowledge.status(),
      directGlobalKnowledgeApiError: deniedGlobalKnowledgeBody.error,
      screenshot: 't79-platform-access-denied.png',
      completedAt: new Date().toISOString()
    }, null, 2)}\n`);
    console.log('T38 platform access denial E2E passed: 3/3');
    console.log(`Evidence: ${artifactDir}`);
    break acceptanceRun;
  }

  const platform = await openRolePage(
    browser,
    frontendUrl,
    'platform_admin',
    passwords.platform_admin,
    '/app/platform',
    null
  );
  const platformPage = platform.page;
  await assertVisible(platformPage, '平台运营中心');
  await assertVisible(platformPage, '今日经营');
  await assertVisible(platformPage, '机构总数');
  await assertVisible(platformPage, '企业客户');
  await assertTopRightAccountSettings(platformPage);
  await assertRoleOperationSystem(platformPage, { kind: 'platform', expectActionList: true, allowNoCockpit: true });
  await assertDeepOperationSimplification(platformPage, { kind: 'platform', workspace: 'overview' });
  t102PerformanceEvidence = await measureT102Performance({
    browser,
    frontendUrl,
    servicePage,
    roleCases: [
      { username: 'customer', password: passwords.customer, expectedPath: '/app/customer' },
      { username: 'service', password: passwords.service, expectedPath: '/app/internal' },
      { username: 'admin', password: passwords.admin, expectedPath: '/app/internal', workspace: 'workbench' },
      { username: 'platform_admin', password: passwords.platform_admin, expectedPath: '/app/platform' }
    ]
  });
  record(`T102 性能实测：冷登录20次框架p95 ${t102PerformanceEvidence.coldShell.p95Ms}ms、首屏数据p95 ${t102PerformanceEvidence.coldBusiness.p95Ms}ms；热切换20次p95 ${t102PerformanceEvidence.hotSwitch.p95Ms}ms；错误率均为0`);
  assert.equal(await platformPage.getByText('暂无可核算数据', { exact: true }).count(), 0);
  assert.equal(await platformPage.getByText('统计口径', { exact: true }).count(), 0);
  assert.equal(await platformPage.locator('.management-account-avatar').count(), 0);
  assert.equal(await platformPage.getByText('运行探针', { exact: true }).count(), 0);
  assert.equal(await platformPage.getByText('创建导入任务', { exact: true }).count(), 0);
  await platformPage.route('**/api/platform/tenants/list', async (route) => {
    const response = await route.fetch();
    const payload = await response.json();
    await route.fulfill({ response, json: { ...payload, tenants: [] } });
  });
  await platformPage.route('**/api/platform/operations/pending', async (route) => {
    const response = await route.fetch();
    const payload = await response.json();
    await route.fulfill({ response, json: { ...payload, summary: { ...payload.summary, announcementsPendingReview: 0, rolloutsPendingReview: 0, suppliersNeedFollowUp: 0 } } });
  });
  await platformPage.reload({ waitUntil: 'domcontentloaded' });
  await platformPage.getByText('当前没有待处理的运营事项', { exact: true }).waitFor({ state: 'visible' });
  assert.equal(await platformPage.locator('[data-operation-action]').count(), 0, '平台空队列没有零值或配置假待办');
  await platformPage.getByRole('button', { name: '查看机构', exact: true }).waitFor({ state: 'visible' });
  await platformPage.unroute('**/api/platform/tenants/list');
  await platformPage.unroute('**/api/platform/operations/pending');
  await platformPage.reload({ waitUntil: 'domcontentloaded' });
  await assertVisible(platformPage, '今日经营');
  record('T102 平台空首页仅显示状态和常用入口');
  const platformApi = await apiLogin(apiContext, 'platform_admin', platformLoginPassword);
  if (requestedScope === 'platform-knowledge-current') {
    const initialized = await api(
      apiContext,
      platformApi.token,
      '/api/platform/global-knowledge/initialize-v1',
      {}
    );
    assert.equal(initialized.totalEntryCount, 124);
    assert.equal(initialized.totalDomainCount, 10);
    assert.equal(initialized.allDomainsPresent, true);
    assert.equal(initialized.publicationRequired, true);

    await selectWorkspace(platformPage, 'knowledge');
    await assertVisible(platformPage, '财税知识');
    await assertVisible(platformPage, '当前结果 124 / 全部 124');
    await platformPage.getByLabel('搜索知识').fill('数电发票红字办理与开票差错更正');
    await assertVisible(platformPage, '当前结果 1 / 全部 124');
    await assertVisible(platformPage, '数电发票红字办理与开票差错更正');
    await assertVisible(platformPage, '待人工核验 · 当前不可使用');
    assert.equal(await platformPage.locator('[data-knowledge-mode="catalog-only"] textarea').count(), 0);
    assert.equal(await platformPage.getByRole('button', { name: /新增知识|编辑草稿/ }).count(), 0);
    await platformPage.reload({ waitUntil: 'domcontentloaded' });
    await selectWorkspace(platformPage, 'knowledge');
    await platformPage.getByLabel('搜索知识').fill('数电发票红字办理与开票差错更正');
    await assertVisible(platformPage, '当前结果 1 / 全部 124');
    await platformPage.getByRole('button', { name: '清除筛选', exact: true }).click();
    await platformPage.getByLabel('内容状态筛选').selectOption('draft');
    await assertVisible(platformPage, '当前结果 124 / 全部 124');
    await platformPage.setViewportSize({ width: 1280, height: 720 });
    await assertNoHorizontalOverflow(platformPage);
    await screenshot(platformPage, 't79-platform-knowledge-current.png');

    const currentKnowledge = await api(
      apiContext,
      platformApi.token,
      '/api/platform/global-knowledge/list',
      {}
    );
    assert.equal(currentKnowledge.total, 124);
    assert.equal(currentKnowledge.items.every((entry) => entry.status === 'draft'), true);
    assert.equal(
      currentKnowledge.items.every(
        (entry) => entry.sourceStatus === 'current_pending_human_verification'
      ),
      true
    );
    const platformKnowledgeApiFailures = apiFailures.filter((failure) => (
      failure.username === 'platform_admin'
      && failure.url.includes('/api/platform/global-knowledge/')
    ));
    const platformKnowledgeBrowserErrors = browserErrors.filter(
      (entry) => entry.username === 'platform_admin'
    );
    const platformKnowledgePageErrors = pageErrors.filter(
      (entry) => entry.username === 'platform_admin'
    );
    assert.deepEqual(platformKnowledgeApiFailures, []);
    assert.deepEqual(platformKnowledgeBrowserErrors, []);
    assert.deepEqual(platformKnowledgePageErrors, []);

    await fs.writeFile(path.join(artifactDir, 't79-platform-knowledge-current.json'), `${JSON.stringify({
      ok: true,
      role: 'system_admin',
      route: '/app/platform',
      totalEntries: currentKnowledge.total,
      totalDomains: initialized.totalDomainCount,
      allEntriesDraft: true,
      allSourcesPendingHumanVerification: true,
      exactSearchResultCount: 1,
      sourceStatusFilterResultCount: 124,
      catalogReadOnlyRefreshVerified: true,
      unexpectedKnowledgeApiFailures: platformKnowledgeApiFailures.length,
      browserConsoleErrors: platformKnowledgeBrowserErrors.length,
      pageErrors: platformKnowledgePageErrors.length,
      screenshot: 't79-platform-knowledge-current.png',
      completedAt: new Date().toISOString()
    }, null, 2)}\n`);
    console.log('T79 current platform knowledge E2E passed: 8/8');
    console.log(`Evidence: ${artifactDir}`);
    break acceptanceRun;
  }
  await api(apiContext, platformApi.token, '/api/platform/plans/upsert', {
    id: 'plan_t38_platform',
    name: 'T38 标准套餐',
    target: '受限验收机构',
    enabledAgentIds: ['customer-agent', 'invoice-agent', 'bookkeeping-agent', 'tax-supervisor-agent'],
    customerLimit: 100,
    monthlyPriceCents: 168000,
    aiCallQuotaMonthly: 0,
    status: 'active'
  });
  await platformPage.reload({ waitUntil: 'domcontentloaded' });
  await assertVisible(platformPage, '今日经营');
  const deniedAccounting = await apiContext.post('/api/accounting/account-books/list', {
    headers: { Authorization: `Bearer ${platformApi.token}` },
    data: {}
  });
  assert.equal(deniedAccounting.status(), 403);
  record('超级管理员直接调用 Accounting 接口返回 403');
  await selectWorkspace(platformPage, 'tenants');
  await platformPage.locator('[data-action="platform-create-tenant"]').waitFor({ state: 'visible' });
  await assertVisible(platformPage, '首发开放');
  await assertVisible(platformPage, '机构概况');
  await assertVisible(platformPage, '服务额度');
  await assertVisible(platformPage, '服务能力');
  await assertFourSpaceControlConsistency(platformPage, { kind: 'platform' });
  await platformPage.getByPlaceholder('搜索机构名称').fill('不存在的机构');
  await assertVisible(platformPage, '没有符合条件的机构');
  await platformPage.getByRole('button', { name: '清除筛选', exact: true }).click();
  await assertVisible(platformPage, '机构概况');
  record('机构运营支持快速筛选并只展示当前机构聚合详情');
  await platformPage.getByRole('button', { name: '新增机构', exact: true }).click();
  await platformPage.getByLabel('机构名称').fill('T38 新增机构验收');
  await platformPage.getByLabel('机构管理员姓名').fill('新增机构管理员');
  await platformPage.getByLabel('管理员登录账号').fill('t38_new_org_admin');
  await platformPage.getByLabel('登录密码').fill('Agency1234');
  await platformPage.getByLabel('确认密码').fill('Agency1234');
  await platformPage.getByRole('button', { name: '确认新增', exact: true }).click();
  await assertVisible(platformPage, '机构及管理员账号已创建。');
  await assertVisible(platformPage, 'T38 新增机构验收');
  await platformPage.getByPlaceholder('搜索机构名称').fill('T38 新增机构验收');
  await platformPage.getByRole('button', { name: /T38 新增机构验收/ }).click();
  const freezeOrganizationButton = platformPage.getByRole('button', { name: '冻结机构', exact: true });
  if (managedFrontendUrl || await freezeOrganizationButton.count()) {
    await freezeOrganizationButton.click();
    await assertVisible(platformPage, '影响范围');
    const freezeDialog = platformPage.getByRole('dialog', { name: '冻结“T38 新增机构验收”', exact: true });
    const confirmFreezeButton = freezeDialog.getByRole('button', { name: '确认冻结机构', exact: true });
    assert.equal(await confirmFreezeButton.isDisabled(), true);
    await freezeDialog.getByRole('textbox', { name: '操作原因', exact: true }).fill('T38 四工作区验收：验证机构冻结与会话撤销');
    assert.equal(await confirmFreezeButton.isEnabled(), true);
    await confirmFreezeButton.click();
    await platformPage.locator('[data-tenant-detail-status="frozen"]').waitFor({ state: 'visible' });
    await platformPage.getByRole('button', { name: '恢复机构', exact: true }).click();
    const restoreDialog = platformPage.getByRole('dialog', { name: '恢复“T38 新增机构验收”', exact: true });
    const confirmRestoreButton = restoreDialog.getByRole('button', { name: '确认恢复机构', exact: true });
    assert.equal(await confirmRestoreButton.isDisabled(), true);
    await restoreDialog.getByRole('textbox', { name: '操作原因', exact: true }).fill('T38 四工作区验收：恢复已验证机构');
    assert.equal(await confirmRestoreButton.isEnabled(), true);
    await confirmRestoreButton.click();
    await platformPage.locator('[data-tenant-detail-status="active"]').waitFor({ state: 'visible' });
    record('超级管理员创建机构并填写可审计原因完成冻结和恢复');
  } else {
    await assertVisible(platformPage, '机构账号状态暂时不可用');
    assert.equal(await platformPage.getByText('API_NOT_FOUND', { exact: true }).count(), 0);
    record('缺少机构生命周期能力时显示可重试的业务失败状态，不暴露内部错误码');
  }
  await screenshot(platformPage, '09-platform-create-organization.png');

  const newOrganizationAdmin = await openRolePage(
    browser,
    frontendUrl,
    't38_new_org_admin',
    'Agency1234',
    '/app/internal/org-admin',
    'admin'
  );
  await assertVisible(newOrganizationAdmin.page, '机构管理后台');
  await assertVisible(newOrganizationAdmin.page, 'T38 新增机构验收');
  record('上级设置的机构管理员账号密码可直接登录且无需首次改密');

  await platformPage.locator('[data-action="platform-open-tenant-billing"]').click();
  const platformTenantContext = platformPage.getByTestId('platform-billing-tenant-context');
  assert.equal(await platformTenantContext.getByLabel('选择机构').locator('option:checked').textContent(), 'T38 新增机构验收', 'platform billing should preserve selected tenant context');
  await assertVisible(platformPage, '套餐维护');
  await assertVisible(platformPage, '机构额度');
  await platformPage.getByRole('button', { name: '流水', exact: true }).click();
  assert.equal(await platformTenantContext.getByLabel('选择机构').locator('option:checked').textContent(), 'T38 新增机构验收');
  await platformPage.getByRole('button', { name: '概览', exact: true }).click();
  await selectWorkspace(platformPage, 'tenants');
  await platformPage.locator('[data-action="platform-open-tenant-billing"]').click();
  assert.equal(await platformTenantContext.getByLabel('选择机构').locator('option:checked').textContent(), 'T38 新增机构验收');
  record('T102 平台机构上下文跨流水与返回机构保持一致');
  await platformPage.getByRole('button', { name: '编辑', exact: true }).first().click();
  const planDialog = platformPage.locator('dialog');
  await planDialog.getByLabel('套餐名称').selectOption('Plus');
  await planDialog.getByLabel('适用机构').selectOption({ label: 'T38 新增机构验收' });
  const serviceScopeFieldset = planDialog.locator('fieldset').filter({ hasText: '服务范围' });
  assert.equal(await serviceScopeFieldset.locator('input[type="checkbox"]').count(), 9);
  for (const capabilityName of [
    '客户服务',
    '资料管理',
    '做账准备',
    '开票办理',
    '申报准备',
    '审核中心',
    '风险监控',
    '服务协调',
    '收费管理'
  ]) {
    await planDialog.getByText(capabilityName, { exact: true }).waitFor({ state: 'visible' });
  }
  const materialPlanCapability = planDialog.locator('label').filter({ hasText: '资料管理' });
  assert.match(await materialPlanCapability.innerText(), /基础能力 · 人工办理/);
  assert.equal(await materialPlanCapability.locator('input[type="checkbox"]').isDisabled(), true);
  await screenshot(platformPage, '09-platform-plan-business-capabilities.png');
  record('平台套餐使用同一九项业务服务目录且资料管理固定人工办理');
  await platformPage.getByRole('button', { name: '保存套餐', exact: true }).click();
  await assertVisible(platformPage, '套餐已保存。');
  await assertVisible(platformPage, 'Plus');
  await platformPage.getByRole('button', { name: '额度调整', exact: true }).click();
  await assertVisible(platformPage, '固定额度补充');
  await platformPage.getByRole('button', { name: '流水', exact: true }).click();
  await assertVisible(platformPage, '额度流水');
  await platformPage.getByRole('button', { name: '账单', exact: true }).click();
  await platformPage.getByRole('button', { name: '登记账单', exact: true }).first().click();
  await platformPage.getByLabel('账单机构').selectOption({ label: 'T38 新增机构验收' });
  await platformPage.getByLabel('账单月份').fill(currentAccountingPeriod);
  await platformPage.getByLabel('账单金额').fill('1680');
  await platformPage.getByRole('button', { name: '继续登记', exact: true }).click();
  await platformPage.getByRole('button', { name: '确认登记账单', exact: true }).click();
  await assertVisible(platformPage, '账单已登记');
  await platformPage.getByRole('button', { name: '登记收款', exact: true }).click();
  await platformPage.getByRole('button', { name: '确认登记收款', exact: true }).click();
  await assertVisible(platformPage, '收款已登记');
  record('商业化使用真实套餐和账单接口完成套餐、账单与收款闭环');

  for (const workspace of ['tenants', 'billing', 'channels', 'tenant_config', 'templates', 'knowledge', 'health', 'audit']) {
    await selectWorkspace(platformPage, workspace);
    await platformPage.waitForTimeout(80);
  }
  await selectWorkspace(platformPage, 'tenants');
  await platformPage.getByRole('button', { name: '只读查看机构', exact: true }).first().click();
  await platformPage.getByLabel('访问原因').fill('试点验收只读巡检');
  await platformPage.getByRole('button', { name: '进入预览', exact: true }).click();
  await assertVisible(platformPage, '超级管理员预览');
  await assertVisible(platformPage, '只读');
  assert.equal(await platformPage.getByText('platform_admin', { exact: false }).count(), 0);
  assert.equal(await platformPage.getByRole('button', { name: /保存|批准|驳回|正式入账|新增/ }).count(), 0);
  await platformPage.getByRole('button', { name: '财税工作台', exact: true }).click();
  await waitForInspectionTarget(platformPage, '财税工作台');
  await platformPage.getByRole('button', { name: '企业客户', exact: true }).click();
  await assertVisible(platformPage, '当前机构没有可预览的企业客户');
  record('无企业客户的机构巡检明确拒绝切换客户视图');
  await platformPage.getByRole('button', { name: '标准知识', exact: true }).click();
  await assertVisible(platformPage, '标准知识临时抽查');
  await assertVisible(platformPage, '标准知识发布信息');
  await assertVisible(platformPage, '不含知识正文 · 最长 15 分钟 · 全程留痕');
  await assertVisible(platformPage, '平台管理员不能在此编辑、发布、回滚或停用机构知识。');
  assert.equal(await platformPage.getByText('T38 机构服务口径', { exact: true }).count(), 0);
  assert.equal(await platformPage.getByRole('button', { name: /编辑|发布|回滚|停用|新增/ }).count(), 0);
  await platformPage.setViewportSize({ width: 1280, height: 720 });
  await assertNoHorizontalOverflow(platformPage);
  await screenshot(platformPage, '08-platform-read-only-inspection.png');
  await platformPage.setViewportSize({ width: 1440, height: 900 });
  await platformPage.getByRole('button', { name: '返回平台管理', exact: true }).click();
  await assertVisible(platformPage, '平台运营中心');
  record('超级管理员机构、财税与标准知识抽查保持只读，知识抽查仅展示发布信息');

  const inspectionTenants = (await api(apiContext, platformApi.token, '/api/platform/tenants/list', {})).tenants;
  const customerInspectionTenant = inspectionTenants.find((tenant) => tenant.enterprises.some((enterprise) => enterprise.status !== 'disabled'));
  assert.ok(customerInspectionTenant, 'customer inspection requires an organization with an active enterprise');
  await selectWorkspace(platformPage, 'tenants');
  await platformPage.getByPlaceholder('搜索机构名称').fill(customerInspectionTenant.name);
  await platformPage.locator('.management-customer-row').filter({ hasText: customerInspectionTenant.name }).first().click();
  await platformPage.getByRole('button', { name: '只读查看机构', exact: true }).click();
  await platformPage.getByLabel('访问原因').fill('验证企业客户只读脱敏巡检');
  await platformPage.getByRole('button', { name: '进入预览', exact: true }).click();
  await platformPage.getByRole('button', { name: '企业客户', exact: true }).click();
  await waitForInspectionTarget(platformPage, '企业客户');
  assert.doesNotMatch(await platformPage.locator('body').innerText(), /customer_confirmed|completed_with_evidence|human_handoff|tax_filing/);
  await platformPage.getByRole('button', { name: '返回平台管理', exact: true }).click();
  await assertVisible(platformPage, '平台运营中心');
  record('平台选择有客户的机构后完成企业客户只读脱敏巡检');

  await selectWorkspace(platformPage, 'channels');
  await assertVisible(platformPage, '系统内部运行告警');
  await assertVisible(platformPage, '外部告警服务未启用');
  await assertVisible(platformPage, '运行记录服务未启用');
  if (managedFrontendUrl) {
    await platformPage.getByText('四空间合成运行告警', { exact: true }).first().click();
    await platformPage.getByRole('button', { name: '认领告警', exact: true }).click();
    await platformPage.getByRole('button', { name: '确认认领', exact: true }).click();
    await assertVisible(platformPage, '告警已认领。');
    await platformPage.getByRole('button', { name: '关闭告警', exact: true }).click();
    await platformPage.getByLabel('处置结论').fill('四空间验收已完成运行告警核查。');
    await platformPage.getByRole('button', { name: '确认关闭告警', exact: true }).click();
    await assertVisible(platformPage, '告警已关闭并保留处置结论。');
    await platformPage.getByRole('button', { name: '重新打开', exact: true }).click();
    await platformPage.getByLabel('重新打开原因').fill('四空间验收继续验证真实告警状态流转。');
    await platformPage.getByRole('button', { name: '确认重新打开', exact: true }).click();
    await assertVisible(platformPage, '告警已重新打开。');
    const operationalAlerts = await api(apiContext, platformApi.token, '/api/alerts/list', {});
    const syntheticAlert = operationalAlerts.alerts.find((alert) => alert.id === 'alert_t38_synthetic_runtime');
    assert.equal(syntheticAlert?.status, 'open');
    assert.deepEqual(
      syntheticAlert.events.slice(0, 4).map((event) => event.action),
      ['reopened', 'closed', 'claimed', 'created']
    );
  } else {
    await assertVisible(platformPage, '当前筛选条件下没有运行告警。');
  }
  assert.equal(await platformPage.getByText('确认正式入账').count(), 0, 'risk center must not expose accounting actions');
  record(managedFrontendUrl
    ? '平台风险中心通过 PostgreSQL 完成告警认领、关闭、重开并诚实展示外部服务禁用状态'
    : '平台风险中心诚实展示空状态和外部服务禁用状态');

  await selectWorkspace(platformPage, 'audit');
  await platformPage.locator('summary').filter({ hasText: '更多管理' }).click();
  await platformPage.getByRole('button', { name: '外部服务状态', exact: true }).click();
  await assertVisible(platformPage, '外部服务状态');
  await assertVisible(platformPage, '智能处理服务');
  await assertVisible(platformPage, '票据识别服务');
  await assertVisible(platformPage, '安全禁用');
  await assertVisible(platformPage, '服务成本');
  await assertVisible(platformPage, '服务方管理');
  await platformPage.getByRole('button', { name: '新增候选', exact: true }).first().click();
  await platformPage.getByLabel('供应商名称').fill('T38 票据识别候选服务');
  await platformPage.getByLabel('负责人').fill('平台运营');
  await platformPage.getByLabel('下一步').fill('完成候选评估');
  await platformPage.getByRole('button', { name: '确认保存', exact: true }).click();
  await assertVisible(platformPage, '服务方记录已保存');
  await assertVisible(platformPage, 'T38 票据识别候选服务');
  await assertVisible(platformPage, '非财务确认');
  assert.doesNotMatch(await platformPage.locator('body').innerText(), /MODEL_[A-Z_]+|OCR_[A-Z_]+|PROVIDER_[A-Z_]+/);
  await screenshot(platformPage, '10-platform-p2-supplier.png');
  record('供应商中心使用真实就绪状态并持久化无凭据治理记录');

  await selectWorkspace(platformPage, 'tenant_config');
  await assertVisible(platformPage, '机构品牌');
  await platformPage.getByLabel('选择机构').selectOption({ label: 'T38 新增机构验收' });
  await platformPage.getByLabel('对外服务名称').fill('T38 财税服务中心');
  await platformPage.getByText('需要不同表达？自定义欢迎语', { exact: true }).click();
  await platformPage.getByLabel('自定义欢迎语', { exact: true }).fill('您好，已收到您的财税事项。');
  await platformPage.getByRole('button', { name: '保存品牌信息', exact: true }).click();
  await assertVisible(platformPage, '机构品牌信息已保存。');
  await screenshot(platformPage, '10-platform-tenant-configuration.png');
  record('平台按机构维护品牌与渠道入口，默认不读取客户正式账务');

  await selectWorkspace(platformPage, 'templates');
  await assertVisible(platformPage, '全部流程');
  await assertVisible(platformPage, '新客户承接');
  await assertVisible(platformPage, '会计档案归档与移交');
  await platformPage.getByRole('button', { name: '确认发布', exact: true }).click();
  await assertVisible(platformPage, '服务流程已发布。');
  await screenshot(platformPage, '10-platform-service-templates.png');
  record('平台标准服务模板完成草稿、安全校验和受控发布');

  await selectWorkspace(platformPage, 'knowledge');
  await assertVisible(platformPage, '平台统一更新通用财税知识，确认后供所有符合条件的机构使用。');
  await platformPage.getByRole('button', { name: '同步标准内容', exact: true }).click();
  await assertVisible(platformPage, '标准知识包已同步；新增条目仍保持草稿状态。');
  assert.equal(await platformPage.locator('[data-knowledge-mode="catalog-only"] textarea').count(), 0);
  assert.equal(await platformPage.getByRole('button', { name: /新增知识|编辑草稿/ }).count(), 0);
  await platformPage.getByLabel('知识领域筛选').selectOption('invoice_management');
  assert.equal(await platformPage.getByLabel('知识领域筛选').inputValue(), 'invoice_management');
  await platformPage.getByText(/当前结果 \d+ \/ 全部 \d+/).waitFor({ state: 'visible' });
  await screenshot(platformPage, '10-platform-knowledge-governance.png');
  record('平台知识治理仅同步受控标准知识包，并保留专业审核、独立复核和发布分离');

  await selectWorkspace(platformPage, 'health');
  await assertVisible(platformPage, '公告列表');
  await platformPage.getByRole('button', { name: '新建公告', exact: true }).first().click();
  await platformPage.getByLabel('公告标题').fill('T38 服务维护安排');
  await platformPage.getByLabel('公告内容').fill('本周六进行例行维护，期间不影响已归档业务资料。');
  await platformPage.getByRole('button', { name: '保存草稿', exact: true }).click();
  await assertVisible(platformPage, '公告草稿已由服务端保存');
  await platformPage.getByRole('button', { name: '提交审核', exact: true }).click();
  await assertVisible(platformPage, '等待另一名管理员发布');
  const announcementPublishButton = platformPage.getByRole('button', { name: '等待另一名管理员', exact: true });
  assert.equal(await announcementPublishButton.isDisabled(), true);
  await assertVisible(platformPage, '当前账号是公告创建人');
  await screenshot(platformPage, '11-platform-p2-announcement.png');
  record('平台公告完成服务端草稿和送审，并阻止编辑人自行发布');

  await api(apiContext, platformApi.token, '/api/platform/policies/upsert', {
    globalPolicies: {
      highRiskHumanHandoff: { enabled: true },
      manualApprovalRequired: { enabled: true },
      groundedAnswerRequired: { enabled: false },
      sandboxExecution: { enabled: true }
    }
  });
  await platformPage.reload({ waitUntil: 'domcontentloaded' });
  await selectWorkspace(platformPage, 'audit');
  await assertVisible(platformPage, '完成平台基础设置');
  for (const label of ['设置机构页面', '管理服务标准', '查看本月内容', '发布通知']) await assertVisible(platformPage, label);
  assert.equal(await platformPage.getByText('今日建议', { exact: true }).count(), 0, '平台设置不应重复经营建议');
  const platformMoreManagement = platformPage.locator('details.t84-advanced-audit');
  await platformMoreManagement.locator('summary').click();
  await platformPage.getByRole('button', { name: '系统安全保护', exact: true }).click();
  await assertVisible(platformPage, '业务结果必须说明依据');
  await assertVisible(platformPage, '需要恢复');
  await platformPage.getByRole('button', { name: '恢复安全要求', exact: true }).click();
  await assertVisible(platformPage, '此操作只会提高安全约束');
  await platformPage.getByRole('button', { name: '确认恢复安全要求', exact: true }).click();
  await platformPage.getByText('业务结果必须说明依据').locator('..').locator('..').getByText('已生效').waitFor();
  await platformPage.getByRole('button', { name: '返回基础设置', exact: true }).click();
  if (await platformMoreManagement.getAttribute('open') === null) await platformMoreManagement.locator('summary').click();
  await platformPage.getByRole('button', { name: '操作记录', exact: true }).click();
  await assertVisible(platformPage, '每页 8 条');
  const nextAuditPage = platformPage.getByRole('button', { name: '下一页', exact: true });
  if (await nextAuditPage.isEnabled()) {
    await nextAuditPage.click();
    await assertVisible(platformPage, '2 /');
  }
  await screenshot(platformPage, '11-platform-p2-settings.png');
  record('平台基础设置、安全保护和操作记录分层呈现，安全恢复保留二次确认');

  if (await platformMoreManagement.getAttribute('open') === null) await platformMoreManagement.locator('summary').click();
  await platformPage.getByRole('button', { name: '内部测试记录', exact: true }).click();
  await assertVisible(platformPage, '功能分批开放');
  await platformPage.getByRole('button', { name: '新建开放计划', exact: true }).first().click();
  await platformPage.getByLabel('计划名称').fill('T38 知识建议分批开放');
  await platformPage.getByLabel('开放原因').fill('验证通用知识建议的可理解性');
  await platformPage.getByLabel('发布范围').selectOption('all');
  await platformPage.getByRole('button', { name: '保存草稿', exact: true }).click();
  await assertVisible(platformPage, '开放计划草稿已由服务端保存');
  await platformPage.getByRole('button', { name: '提交审核', exact: true }).click();
  await assertVisible(platformPage, '等待另一名管理员发布');
  const rolloutPublishButton = platformPage.getByRole('button', { name: '等待另一名管理员', exact: true });
  assert.equal(await rolloutPublishButton.isDisabled(), true);
  await assertVisible(platformPage, '当前账号是计划创建人');
  await screenshot(platformPage, 'platform-inner-pilot.png');
  record('功能开放计划只在更多管理的内部测试记录中使用');

  for (const workspace of ['tenants', 'billing', 'channels', 'tenant_config', 'templates', 'knowledge', 'health', 'audit']) {
    await selectWorkspace(platformPage, workspace);
    await platformPage.waitForTimeout(150);
    await platformPage.locator('[data-console="platform"][data-business-ready="true"]').waitFor({ state: 'visible' });
    await platformPage.getByText('正在准备当前页面数据…', { exact: true }).waitFor({ state: 'hidden' });
    if (workspace !== 'audit') await assertAiSaasRefinement(platformPage, { kind: 'platform', expectSelectionFirst: workspace === 'tenant_config', allowNoGuidance: true });
    await assertDeepWorkspaceVisual(platformPage, { kind: 'platform' });
    await assertBusinessLanguage(platformPage, `platform:${workspace}`);
    await assertDeepOperationSimplification(platformPage, { kind: 'platform', workspace });
    await screenshot(platformPage, `platform-inner-${workspace}.png`);
  }
  await platformPage.locator('summary').filter({ hasText: '更多管理' }).click();
  await platformPage.getByRole('button', { name: '内部测试记录', exact: true }).click();
  await assertDeepWorkspaceVisual(platformPage, { kind: 'platform' });
  await screenshot(platformPage, 'platform-inner-pilot.png');
  record('平台运营中心常用设置与更多管理均通过详情页字体、按钮、表单、表面层级和溢出保护');

  await selectWorkspace(platformPage, 'overview');
  await assertPrimaryNavigationState(platformPage, 'overview');
  await platformPage.setViewportSize({ width: 1440, height: 900 });
  await assertNoHorizontalOverflow(platformPage);
  await assertWorkspaceVisualContract(platformPage);
  await assertT95FirstScreenContract(platformPage);
  await assertModernWorkbenchVisual(platformPage, { kind: 'platform' });
  await assertCoreTextFits(platformPage, '.management-console-nav-item, .management-console-header button');
  await acceptanceScreenshot(platformPage, {
    name: '07-platform-1440x900.png',
    role: '平台运营与平台超级管理员',
    pageName: '平台运营后台'
  });
  await platformPage.setViewportSize({ width: 1920, height: 1080 });
  await assertNoHorizontalOverflow(platformPage);
  await acceptanceScreenshot(platformPage, {
    name: '07-platform-1920x1080.png',
    role: '平台运营与平台超级管理员',
    pageName: '平台运营后台'
  });
  await platformPage.setViewportSize({ width: 1366, height: 768 });
  await assertNoHorizontalOverflow(platformPage);
  await assertCoreTextFits(platformPage, '.management-console-nav-item, .management-console-header button');
  await acceptanceScreenshot(platformPage, {
    name: '07-platform-1366x768.png',
    role: '平台运营与平台超级管理员',
    pageName: '平台运营后台'
  });
  await platformPage.setViewportSize({ width: 1280, height: 720 });
  await assertNoHorizontalOverflow(platformPage);
  await assertCoreTextFits(platformPage, '.management-console-nav-item, .management-console-header button');
  await acceptanceScreenshot(platformPage, {
    name: '07-platform-1280x720.png',
    role: '平台运营与平台超级管理员',
    pageName: '平台运营后台'
  });
  await platformPage.setViewportSize({ width: 390, height: 844 });
  await assertNoHorizontalOverflow(platformPage);
  await platformPage.getByRole('button', { name: '打开平台运营导航', exact: true }).click();
  await platformPage.locator('.management-console-navigation').waitFor({ state: 'visible' });
  assert.equal(
    await platformPage.locator('.workspace-navigation [aria-current="page"]').count(),
    1,
    'platform navigation should expose exactly one current workspace'
  );
  await assertTopRightAccountSettings(platformPage);
  await screenshot(platformPage, '07-platform-mobile.png');
  await platformPage.setViewportSize({ width: 1440, height: 900 });

  const expectedVersionConflicts = apiFailures.filter((failure) => (
    failure.username === 'admin'
    && failure.status === 409
    && failure.url.endsWith('/api/org/customers/assignment/update')
  ));
  assert.equal(expectedVersionConflicts.length, 1, 'E2E should exercise one recoverable assignment version conflict');
  const expectedUploadFailures = apiFailures.filter((failure) => (
    expectUploadDisabled
    && failure.username === 'customer'
    && failure.status === 503
    && failure.url.endsWith('/api/chat/attachments')
  ));
  assert.equal(expectedUploadFailures.length, expectUploadDisabled ? 1 : 0,
    'limited production should fail one real upload closed');
  const expectedIndependentApprovalFailures = apiFailures.filter((failure) => (
    failure.username === 'platform_admin'
    && failure.status === 403
    && (
      failure.url.endsWith('/api/platform/announcements/publish')
      || failure.url.endsWith('/api/platform/rollouts/publish')
    )
  ));
  assert.equal(expectedIndependentApprovalFailures.length, 0,
    'front-end should disable announcement and rollout self-publication before sending a request');
  // T60 专业治理和 V2 数据生命周期只在 PostgreSQL 原生存储中开放；本地 SQLite
  // 兼容回归接受这些明确的未迁移响应。Docker 与受管环境必须使用 PostgreSQL，
  // 所有资源均应正常返回，不能把 404 计为预期结果。
  const expectedPostgresOnlyFailures = apiFailures.filter((failure) => (
    !managedFrontendUrl
    && failure.status === 404
    && (
      failure.url.endsWith('/api/professional-governance/list')
      || failure.url.endsWith('/api/platform/professional-quality')
      || failure.url.includes('/api/lifecycle/')
      || failure.url.endsWith('/api/managed-accounts/list')
      || failure.url.endsWith('/api/agency/wecom/connections/list')
    )
  ));
  if (managedFrontendUrl) {
    assert.equal(expectedPostgresOnlyFailures.length, 0,
      'PostgreSQL four-space validation must not accept T60 resources as unavailable');
  } else {
    assert.ok(expectedPostgresOnlyFailures.length >= 2,
      'SQLite regression should expose the two PostgreSQL-only T60 resources as unavailable');
  }
  const expectedApiFailures = [...expectedVersionConflicts, ...expectedUploadFailures, ...expectedIndependentApprovalFailures, ...expectedPostgresOnlyFailures];
  const unexpectedApiFailures = apiFailures.filter((failure) => !expectedApiFailures.includes(failure));
  assert.deepEqual(unexpectedApiFailures, [], `unexpected API error responses: ${JSON.stringify(unexpectedApiFailures)}`);
  const expectedAdminConflictErrors = browserErrors.filter((entry) => (
    entry.username === 'admin' && entry.message.includes('status of 409 (Conflict)')
  ));
  const expectedAdminNetworkErrors = browserErrors.filter((entry) => (
    entry.username === 'admin' && entry.message.includes('net::ERR_FAILED')
  ));
  assert.equal(expectedAdminConflictErrors.length, 1, 'E2E should exercise one version-conflict recovery state');
  assert.ok(
    expectedAdminNetworkErrors.length >= 1 && expectedAdminNetworkErrors.length <= 2,
    'E2E should exercise one offline recovery action, including a possible development-mode duplicate request'
  );
  const expectedOperatorRecoveryConsoleErrors = browserErrors.filter((entry) => (
    entry.username === 'service'
    && entry.message.includes('net::ERR_FAILED')
  ));
  assert.ok(
    expectedOperatorRecoveryConsoleErrors.length >= 1 && expectedOperatorRecoveryConsoleErrors.length <= 2,
    'E2E should exercise only the recoverable operator bootstrap failure, including a possible development-mode duplicate request'
  );
  const expectedUploadConsoleErrors = browserErrors.filter((entry) => (
    expectUploadDisabled
    && entry.username === 'customer'
    && entry.message.includes('status of 503 (Service Unavailable)')
  ));
  const expectedIndependentApprovalConsoleErrors = browserErrors.filter((entry) => (
    entry.username === 'platform_admin'
    && entry.message.includes('status of 403 (Forbidden)')
  ));
  assert.equal(expectedIndependentApprovalConsoleErrors.length, 0,
    'disabled self-publication controls should avoid independent-approval network errors');
  const t102Operator = await api(apiContext, serviceApi.token, '/api/bootstrap', null, 'GET');
  const t102FixtureOptions = { databasePath, databaseUrl: process.env.E2E_POSTGRES_URL, organizationId: t102Operator.currentUser.organizationId || t102Operator.organization.id, operatorId: t102Operator.currentUser.id, customerId: initial.currentUser.id };
  const t102SingleIds = await seedT102QueueFixture({ ...t102FixtureOptions, sampleLabel: '逐项' });
  await servicePage.reload({ waitUntil: 'domcontentloaded' });
  await selectWorkspace(servicePage, 'today');
  let t102SingleClicks = 0;
  const t102SingleStarted = Date.now();
  for (let index = 0; index < 50; index += 1) {
    await servicePage.getByPlaceholder('搜索企业、任务、凭证或回执').fill(`T102 逐项客户 ${String(index).padStart(3, '0')}`);
    await servicePage.locator('[data-queue-kind="ticket"]').first().click();
    t102SingleClicks += 1;
    await servicePage.locator('[data-action="ticket-start"]').click();
    t102SingleClicks += 1;
    await servicePage.locator('[data-action="ticket-resolve"]').waitFor({ state: 'visible' });
  }
  const t102SingleDuration = Date.now() - t102SingleStarted;
  const t102SingleAfter = await api(apiContext, serviceApi.token, '/api/bootstrap', null, 'GET');
  assert.equal(t102SingleAfter.tickets.filter((ticket) => t102SingleIds.includes(ticket.id) && ticket.status === 'in_progress' && ticket.assignedTo === t102Operator.currentUser.id).length, 50);
  const t102TicketIds = await seedT102QueueFixture({ databasePath, databaseUrl: process.env.E2E_POSTGRES_URL, organizationId: t102Operator.currentUser.organizationId || t102Operator.organization.id, operatorId: t102Operator.currentUser.id });
  await servicePage.reload({ waitUntil: 'domcontentloaded' });
  await servicePage.getByPlaceholder('搜索企业、任务、凭证或回执').fill('T102 合成');
  const batchPanel = servicePage.locator('.operator-batch-panel');
  let t102TransitionCalls = 0;
  let t102InjectedFailure = false;
  await servicePage.route('**/api/tickets/transition', async (route) => {
    const payload = route.request().postDataJSON();
    if (t102TicketIds.includes(payload.ticketId)) {
      t102TransitionCalls += 1;
      if (!t102InjectedFailure && payload.ticketId === t102TicketIds[7]) {
        t102InjectedFailure = true;
        await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'T102_SYNTHETIC_RETRY', message: '合成临时故障，请重试' }) });
        return;
      }
    }
    await route.continue();
  });
  const t102BatchStarted = Date.now();
  await batchPanel.locator('summary').click();
  await batchPanel.getByRole('button', { name: '选择当前范围 50 项', exact: true }).click();
  await batchPanel.getByRole('button', { name: '开始处理 50 项', exact: true }).click();
  await batchPanel.getByRole('button', { name: '结束本批次', exact: true }).waitFor({ state: 'visible', timeout: 60000 });
  assert.equal(await batchPanel.locator('[aria-label="批量处理结果"] li').count(), 50);
  assert.equal((await batchPanel.locator('[aria-label="批量处理结果"] li').allTextContents()).filter((text) => text.endsWith('已完成')).length, 49);
  await batchPanel.getByRole('button', { name: '仅重试失败项', exact: true }).click();
  await batchPanel.getByRole('button', { name: '结束本批次', exact: true }).waitFor({ state: 'visible' });
  await servicePage.waitForFunction(() => [...document.querySelectorAll('[aria-label="批量处理结果"] li')].every((item) => item.textContent.endsWith('已完成')));
  assert.equal(t102TransitionCalls, 51, '已成功的49项不得因重试重复发起');
  await servicePage.unroute('**/api/tickets/transition');
  assert.ok((await batchPanel.locator('[aria-label="批量处理结果"] li').allTextContents()).every((text) => text.endsWith('已完成')));
  const t102After = await api(apiContext, serviceApi.token, '/api/bootstrap', null, 'GET');
  assert.equal(t102After.tickets.filter((ticket) => t102TicketIds.includes(ticket.id) && ticket.status === 'in_progress' && ticket.assignedTo === t102Operator.currentUser.id).length, 50);
  assert.equal(t102SingleClicks, 100);
  record(`T102 50 客户实测：逐项 ${t102SingleClicks} 次点击、50 次搜索输入、${t102SingleDuration}ms；批量含一次失败重试共4次点击、1次搜索输入、${Date.now() - t102BatchStarted}ms；操作点击减少96%（隔离浏览器，非生产性能）`);
  const expectedPostgresOnlyConsoleErrors = browserErrors.filter((entry) => (
    !managedFrontendUrl
    && entry.message.includes('status of 404 (Not Found)')
  ));
  const teamBatchIds = await seedT102QueueFixture({ ...t102FixtureOptions, sampleLabel: '团队分配' });
  const teamAdmin = await api(apiContext, adminApi.token, '/api/bootstrap', null, 'GET');
  await servicePage.reload({ waitUntil: 'domcontentloaded' });
  await servicePage.getByPlaceholder('搜索企业、任务、凭证或回执').fill('T102 团队分配');
  await batchPanel.locator('summary').click();
  await batchPanel.getByLabel('批量处理方式').selectOption('assign');
  assert.equal(await batchPanel.getByLabel('批量负责人', { exact: true }).count(), 1, '批量分配必须可选择团队负责人');
  await batchPanel.getByLabel('批量负责人', { exact: true }).selectOption(teamAdmin.currentUser.id);
  await batchPanel.getByRole('button', { name: '选择当前范围 50 项', exact: true }).click();
  await batchPanel.getByRole('button', { name: '分配 50 项', exact: true }).click();
  await batchPanel.getByRole('button', { name: '结束本批次', exact: true }).waitFor({ state: 'visible', timeout: 60000 });
  const teamAfter = await api(apiContext, adminApi.token, '/api/bootstrap', null, 'GET');
  assert.equal(teamAfter.tickets.filter((ticket) => teamBatchIds.includes(ticket.id) && ticket.assignedTo === teamAdmin.currentUser.id && ticket.status === 'open').length, 50);
  assert.equal(await batchPanel.getByLabel('批量负责人', { exact: true }).isDisabled(), true, '已执行批次不能在重试时偷换负责人');
  record('T102 批量将50项分配给其他团队成员，保持待处理状态并锁定本批负责人');
  const preparationTaskIds = await seedT102PreparationFixture({ ...t102FixtureOptions });
  await servicePage.reload({ waitUntil: 'domcontentloaded' });
  await servicePage.getByPlaceholder('搜索企业、任务、凭证或回执').fill('T102 批量准备');
  await batchPanel.locator('summary').click();
  await batchPanel.getByLabel('批量处理方式').selectOption('prepare');
  let preparationCalls = 0;
  let preparationFailureInjected = false;
  await servicePage.route('**/api/approval/action', async (route) => {
    const payload = route.request().postDataJSON();
    if (preparationTaskIds.includes(payload.taskId)) {
      preparationCalls += 1;
      if (!preparationFailureInjected && payload.taskId === preparationTaskIds[7]) {
        preparationFailureInjected = true;
        await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'T102_SYNTHETIC_PREPARATION_RETRY', message: '合成准备任务临时故障，请重试' }) });
        return;
      }
    }
    await route.continue();
  });
  await batchPanel.getByRole('button', { name: '选择当前范围 50 项', exact: true }).click();
  await batchPanel.getByRole('button', { name: '启动资料收集 50 项', exact: true }).click();
  await batchPanel.getByRole('button', { name: '结束本批次', exact: true }).waitFor({ state: 'visible', timeout: 60000 });
  assert.equal((await batchPanel.locator('[aria-label="批量处理结果"] li').allTextContents()).filter((text) => text.endsWith('已完成')).length, 49);
  await batchPanel.getByRole('button', { name: '仅重试失败项', exact: true }).click();
  await batchPanel.getByRole('button', { name: '结束本批次', exact: true }).waitFor({ state: 'visible' });
  await servicePage.unroute('**/api/approval/action');
  assert.equal(preparationCalls, 51, '准备任务重试不得重复启动已成功的49项');
  const preparationAfter = await api(apiContext, serviceApi.token, '/api/bootstrap', null, 'GET');
  assert.equal(preparationAfter.taxTasks.filter((task) => (
    preparationTaskIds.includes(task.id)
      && task.status === 'processing'
      && task.version === 2
      && task.stateProjectionStatus === 'v2_active'
      && task.stateV2?.mainStatus === 'processing'
      && task.stateV2?.businessStage === 'material_collection'
      && task.stateV2?.owner?.userId === t102Operator.currentUser.id
      && task.stateV2?.isFormalResult === false
  )).length, 50, '50项准备任务必须保持旧状态与V2状态一致，并由当前经办人承接');
  const stalePreparation = await apiContext.post('/api/approval/action', {
    headers: { Authorization: `Bearer ${serviceApi.token}` },
    data: { taskId: preparationTaskIds[0], action: 'approve', approvalType: 'finance', version: 1 }
  });
  assert.equal(stalePreparation.status(), 409);
  assert.equal((await stalePreparation.json()).error, 'TASK_VERSION_CONFLICT');
  record('T102 批量启动50项资料收集，单项失败只重试该项，旧版本请求被拒绝且不执行正式申报或入账');
  await batchPanel.getByRole('button', { name: '结束本批次', exact: true }).click();
  await batchPanel.getByLabel('批量处理方式').selectOption('remind');
  let reminderCalls = 0;
  let reminderFailureInjected = false;
  await servicePage.route('**/api/task-os/material-reminders/send', async (route) => {
    const payload = route.request().postDataJSON();
    if (preparationTaskIds.includes(payload.taskId)) {
      reminderCalls += 1;
      if (!reminderFailureInjected && payload.taskId === preparationTaskIds[7]) {
        reminderFailureInjected = true;
        await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'T102_SYNTHETIC_REMINDER_RETRY', message: '合成提醒临时故障，请重试' }) });
        return;
      }
    }
    await route.continue();
  });
  await batchPanel.getByRole('button', { name: '选择当前范围 50 项', exact: true }).click();
  await batchPanel.getByRole('button', { name: '发送站内资料提醒 50 项', exact: true }).click();
  await batchPanel.getByRole('button', { name: '结束本批次', exact: true }).waitFor({ state: 'visible', timeout: 60000 });
  assert.equal((await batchPanel.locator('[aria-label="批量处理结果"] li').allTextContents()).filter((text) => text.endsWith('已完成')).length, 49);
  await batchPanel.getByRole('button', { name: '仅重试失败项', exact: true }).click();
  await batchPanel.getByRole('button', { name: '结束本批次', exact: true }).waitFor({ state: 'visible' });
  await servicePage.unroute('**/api/task-os/material-reminders/send');
  assert.equal(reminderCalls, 51, '提醒重试不得重复发送已送达的49项');
  const reminderAfter = await api(apiContext, serviceApi.token, '/api/bootstrap', null, 'GET');
  const reminderMessages = reminderAfter.sessions.flatMap((session) => session.messages || []).filter((message) => preparationTaskIds.includes(message.taskId) && message.source === 'material_reminder');
  assert.equal(reminderMessages.length, 50);
  assert.equal(reminderAfter.taxTasks.filter((task) => preparationTaskIds.includes(task.id) && task.version === 3 && task.stateV2?.businessStage === 'material_collection' && task.stateV2?.isFormalResult === false).length, 50);
  const firstSyntheticCustomerUsername = preparationTaskIds[0].replace('_task_', '_customer_');
  const syntheticCustomerApi = await apiLogin(apiContext, firstSyntheticCustomerUsername, passwords.customer);
  const customerReminderBootstrap = await api(apiContext, syntheticCustomerApi.token, '/api/bootstrap', null, 'GET');
  const firstReminderSession = customerReminderBootstrap.sessions.find((session) => (session.messages || []).some((message) => message.source === 'material_reminder' && message.taskId === preparationTaskIds[0]));
  assert.ok(firstReminderSession, '客户工作台必须加载其获授权企业的站内资料提醒');
  const customerReminder = await api(apiContext, syntheticCustomerApi.token, `/api/sessions/${firstReminderSession.id}`, null, 'GET');
  assert.equal(customerReminder.session.messages.some((message) => message.source === 'material_reminder' && message.taskId === preparationTaskIds[0]), true);
  record('T102 批量向50个客户工作台发送资料提醒，单项失败只重试该项；客户可见提醒，任务仍停留资料收集且无正式结果');
  const t102SyntheticFailures = browserErrors.filter((entry) => entry.message.includes('status of 503 (Service Unavailable)'));
  assert.equal(t102SyntheticFailures.length, 3, '只允许本测试明确注入的三次503');
  const expectedBrowserErrors = [
    ...expectedAdminConflictErrors,
    ...expectedAdminNetworkErrors,
    ...expectedOperatorRecoveryConsoleErrors,
    ...expectedUploadConsoleErrors,
    ...expectedIndependentApprovalConsoleErrors,
    ...expectedPostgresOnlyConsoleErrors,
    ...t102SyntheticFailures
  ];
  const unexpectedBrowserErrors = browserErrors.filter((entry) => !expectedBrowserErrors.includes(entry));
  assert.deepEqual(unexpectedBrowserErrors, [], `unexpected browser console errors: ${JSON.stringify(unexpectedBrowserErrors)}`);
  assert.ok(evidence.length >= 21, 'E2E should cover at least twenty-one T38 acceptance facts');
  const managedEvidence = Boolean(managedFrontendUrl);
  const evidenceName = managedEvidence ? 'production-four-space-latest.json' : 'evidence.json';
  await fs.writeFile(path.join(artifactDir, evidenceName), `${JSON.stringify(managedEvidence ? {
    ok: true,
    workspaces: ['customer', 'finance_operator', 'organization_admin', 'platform_operations'],
    checkCount: evidence.length,
    checks: evidence.map((item) => item.name),
    storageDriver: 'postgres',
    syntheticDataOnly: true,
    productionDatabaseConnected: false,
    externalProvidersEnabled: false,
    temporaryResourcesCleaned: false,
    completedAt: new Date().toISOString()
  } : {
    ok: true,
    generatedAt: new Date().toISOString(),
    acceptanceVersion,
    acceptanceGitSha,
    frontendUrl,
    roleCoverage: [
      { role: '财税人员', accountType: 'finance_operator' },
      { role: '审核人员或财税主管', accountType: 'reviewer' },
      { role: '机构管理员', accountType: 'organization_admin' },
      { role: '平台运营', accountType: 'system_admin', scope: '平台经营与运营工作区' },
      { role: '平台超级管理员', accountType: 'system_admin', scope: '平台高风险治理边界' }
    ],
    screenshots: acceptanceScreenshots,
    performance: t102PerformanceEvidence,
    checks: evidence
  }, null, 2)}\n`);
  if (acceptanceArtifactDir) {
    await fs.writeFile(path.join(acceptanceArtifactDir, 'manifest.json'), `${JSON.stringify({
      ok: true,
      generatedAt: new Date().toISOString(),
      acceptanceVersion,
      acceptanceGitSha,
      roleCoverage: [
        { role: '财税人员', accountType: 'finance_operator' },
        { role: '审核人员或财税主管', accountType: 'reviewer' },
        { role: '机构管理员', accountType: 'organization_admin' },
        { role: '平台运营', accountType: 'system_admin', scope: '平台经营与运营工作区' },
        { role: '平台超级管理员', accountType: 'system_admin', scope: '平台高风险治理边界' }
      ],
      screenshots: acceptanceScreenshots,
      browserConsoleUnexpectedErrors: 0,
      pageErrors: 0,
      unexpectedNetworkFailures: 0,
      checks: evidence
    }, null, 2)}\n`);
  }
  console.log(`T38 four-space browser E2E passed: ${evidence.length}/${evidence.length}`);
  console.log(`Evidence: ${artifactDir}`);
} catch (error) {
  const pageDiagnostics = [];
  for (const entry of debugPages) {
    if (entry.page.isClosed()) continue;
    const screenshotPath = path.join(artifactDir, `failure-${entry.username}.png`);
    await entry.page.screenshot({ path: screenshotPath, fullPage: true }).catch(() => {});
    pageDiagnostics.push({
      username: entry.username,
      url: entry.page.url(),
      screenshotPath,
      text: await entry.page.locator('body').innerText().catch(() => ''),
      pendingRequests: [...entry.pendingRequests.values()],
      recentResponses: entry.recentResponses.slice(-40)
    });
  }
  await fs.writeFile(path.join(artifactDir, 'failure.txt'), `${error?.stack || error}\n${JSON.stringify({ pageDiagnostics, browserErrors, pageErrors }, null, 2)}\n${processDiagnostics()}\n`);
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

async function openRolePage(browserInstance, frontendUrl, username, password, expectedPath, workspace = null) {
  const context = await browserInstance.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  const pendingRequests = new Map();
  const recentResponses = [];
  debugPages.push({ username, page, pendingRequests, recentResponses });
  page.on('request', (request) => {
    if (!request.url().includes('/api/')) return;
    pendingRequests.set(request, {
      method: request.method(),
      url: request.url(),
      startedAt: new Date().toISOString()
    });
  });
  page.on('console', (message) => {
    if (message.type() === 'error' && !message.text().includes('Download the React DevTools')) {
      browserErrors.push({ username, message: message.text() });
    }
  });
  page.on('pageerror', (error) => {
    pageErrors.push({ username, message: error?.stack || error?.message || String(error) });
  });
  page.on('response', (response) => {
    if (!response.url().includes('/api/')) return;
    const request = response.request();
    pendingRequests.delete(request);
    recentResponses.push({ method: request.method(), url: response.url(), status: response.status(), completedAt: Date.now() });
    if (response.status() >= 400) apiFailures.push({ username, url: response.url(), status: response.status() });
  });
  page.on('requestfailed', (request) => {
    if (!request.url().includes('/api/')) return;
    pendingRequests.delete(request);
    recentResponses.push({
      method: request.method(),
      url: request.url(),
      status: 'failed',
      error: request.failure()?.errorText || 'unknown'
    });
  });
  page.on('dialog', (dialog) => dialog.accept());
  await page.goto(`${frontendUrl}/login`, { waitUntil: 'domcontentloaded' });
  await page.waitForLoadState('networkidle');
  const captchaImage = page.getByRole('img', { name: '登录验证码' });
  await captchaImage.waitFor({ state: 'visible' });
  const currentCaptchaImage = await captchaImage.getAttribute('src');
  assert.ok(currentCaptchaImage, `${username}: current captcha image is unavailable`);
  const captchaCode = readCaptchaCode(currentCaptchaImage);
  assert.match(captchaCode, /^\d{4}$/);
  await page.locator('input[name="account"]').fill(username);
  await page.locator('input[name="password"]').fill(password);
  await page.locator('input[name="captchaCode"]').fill(captchaCode);
  const loginButton = page.getByRole('button', { name: '登录' });
  await page.waitForFunction(() => {
    const button = document.querySelector('button[type="submit"]');
    return button instanceof HTMLButtonElement && !button.disabled;
  });
  const loginStartedAt = Date.now();
  const loginResponsePromise = page.waitForResponse((response) => (
    response.request().method() === 'POST'
      && response.url().includes('/api/auth/login')
  ));
  await loginButton.click();
  const loginResponse = await loginResponsePromise;
  if (!loginResponse.ok()) {
    throw new Error(`${username}: UI login failed ${loginResponse.status()} ${await loginResponse.text()}`);
  }
  await enterWorkspaceIfNeeded(page, { workspace, expectedPath });
  await page.waitForURL((url) => url.pathname.startsWith(expectedPath), { timeout: 30000 });
  await page.waitForLoadState('domcontentloaded');
  await page.locator('[data-progressive-workspace]').first().waitFor({ state: 'visible', timeout: 30000 });
  const shellReadyMs = Date.now() - loginStartedAt;
  await page.locator('[data-progressive-workspace][data-business-ready="true"]').first().waitFor({ state: 'visible', timeout: 45000 });
  const businessReadyMs = Date.now() - loginStartedAt;
  const rawFirstScreenRequests = recentResponses.filter((entry) => (
    entry.completedAt >= loginStartedAt
    && !entry.url.includes('/api/auth/')
    && !entry.url.includes('/api/session/context')
  ));
  const firstScreenRequests = [...new Map(rawFirstScreenRequests.map((entry) => {
    const url = new URL(entry.url);
    return [`${entry.method}:${url.pathname}`, entry];
  })).values()];
  firstScreenMetrics.set(page, {
    shellReadyMs,
    businessReadyMs,
    businessRequestCount: firstScreenRequests.length,
    firstScreenRequests: firstScreenRequests.map((entry) => new URL(entry.url).pathname)
  });
  return { context, page };
}

async function measureT102Performance({ browser: browserInstance, frontendUrl, servicePage, roleCases }) {
  const coldShellSamples = [];
  const coldBusinessSamples = [];
  for (let index = 0; index < 20; index += 1) {
    const role = roleCases[index % roleCases.length];
    const opened = await openRolePage(
      browserInstance,
      frontendUrl,
      role.username,
      role.password,
      role.expectedPath,
      role.workspace || null
    );
    const metrics = firstScreenMetrics.get(opened.page);
    assert.ok(metrics, `T102 cold-login sample ${index + 1} should record first-screen metrics`);
    coldShellSamples.push({ durationMs: metrics.shellReadyMs, requestCount: metrics.businessRequestCount, ok: true });
    coldBusinessSamples.push({ durationMs: metrics.businessReadyMs, requestCount: metrics.businessRequestCount, ok: true });
    const debugIndex = debugPages.findIndex((entry) => entry.page === opened.page);
    if (debugIndex >= 0) debugPages.splice(debugIndex, 1);
    await opened.context.close();
  }

  const serviceDebug = debugPages.find((entry) => entry.page === servicePage);
  assert.ok(serviceDebug, 'T102 hot-switch samples should use the tracked finance workspace');
  const hotSwitchSamples = [];
  for (let index = 0; index < 20; index += 1) {
    const target = index % 2 === 0 ? 'today' : 'all';
    const startedAt = Date.now();
    await selectWorkspace(servicePage, target);
    await servicePage.waitForFunction((workspaceId) => (
      document.querySelector(`[data-active-workspace="${workspaceId}"]`) !== null
    ), target);
    const finishedAt = Date.now();
    hotSwitchSamples.push({
      durationMs: finishedAt - startedAt,
      requestCount: serviceDebug.recentResponses.filter((entry) => (
        entry.completedAt >= startedAt && entry.completedAt <= finishedAt
      )).length,
      ok: true
    });
  }
  const evidence = {
    environment: {
      browser: 'chromium-headless',
      viewport: '1440x1000',
      frontendMode: 'development',
      storageDriver: databasePath ? 'sqlite' : 'postgres',
      network: 'loopback',
      syntheticDataOnly: true
    },
    coldShell: summarizePerformanceSamples(coldShellSamples),
    coldBusiness: summarizePerformanceSamples(coldBusinessSamples),
    hotSwitch: summarizePerformanceSamples(hotSwitchSamples),
    targets: { coldShellP95Ms: 1500, coldBusinessP95Ms: 3000, hotSwitchP95Ms: 1000 }
  };
  assert.ok(evidence.coldShell.p95Ms <= evidence.targets.coldShellP95Ms, `cold shell p95 missed target: ${JSON.stringify(evidence)}`);
  assert.ok(evidence.coldBusiness.p95Ms <= evidence.targets.coldBusinessP95Ms, `cold business p95 missed target: ${JSON.stringify(evidence)}`);
  assert.ok(evidence.hotSwitch.p95Ms <= evidence.targets.hotSwitchP95Ms, `hot switch p95 missed target: ${JSON.stringify(evidence)}`);
  await fs.writeFile(path.join(artifactDir, 't102-performance.json'), `${JSON.stringify(evidence, null, 2)}\n`);
  return evidence;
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
  if (!response.ok()) throw new Error(`${requestPath}: ${response.status()} ${JSON.stringify(payload)}`);
  return payload;
}

async function assertVisible(page, text) {
  await page.getByText(text, { exact: false }).first().waitFor({ state: 'visible', timeout: 20000 });
}

async function waitForInspectionTarget(page, label) {
  try {
    await page.waitForFunction((targetLabel) => {
      const target = Array.from(document.querySelectorAll('button')).find((button) => button.textContent?.trim() === targetLabel);
      const exit = Array.from(document.querySelectorAll('button')).find((button) => button.textContent?.trim() === '返回平台管理');
      return target?.getAttribute('aria-current') === 'page' && Boolean(exit) && !exit.disabled;
    }, label, { timeout: 45000 });
  } catch (error) {
    throw new Error(`inspection target did not become ready: ${label}; page=${(await page.locator('body').innerText()).slice(0, 2000)}`, { cause: error });
  }
}

async function selectWorkspace(page, target) {
  const primary = page.locator(`[data-navigation-level="primary"] [data-navigation-targets~="${target}"]`);
  const more = page.locator('.operator-low-frequency-menu');
  if (['books', 'results', 'posting', 'records'].includes(target)) {
    await more.waitFor({ state: 'visible' });
    if (await more.getAttribute('open') === null) await more.locator('summary').click();
    await more.locator(`[data-workspace-id="${target}"]`).click();
    return;
  }
  await primary.waitFor({ state: 'visible' });
  await primary.click();
  const defaultTarget = await primary.getAttribute('data-default-workspace-id');
  if (defaultTarget === target) return;
  const secondary = page.locator(`[data-navigation-level="secondary"] [data-workspace-id="${target}"]`);
  if (await secondary.count()) {
    await secondary.waitFor({ state: 'visible' });
    await secondary.click();
    return;
  }
  const lowFrequencyMenu = page.locator('.operator-low-frequency-menu');
  if (await lowFrequencyMenu.count()) {
    if (await lowFrequencyMenu.getAttribute('open') === null) {
      await lowFrequencyMenu.locator('summary').click();
    }
    const lowFrequencyTarget = lowFrequencyMenu.locator(`[data-workspace-id="${target}"]`);
    await lowFrequencyTarget.waitFor({ state: 'visible' });
    await lowFrequencyTarget.click();
    return;
  }
  throw new Error(`workspace ${target} is not reachable from the active primary navigation`);
}

async function assertNoHorizontalOverflow(page) {
  const overflow = await page.evaluate(() => {
    const width = document.documentElement.clientWidth;
    const overflowingElements = [...document.querySelectorAll('body *')]
      .map((element) => ({
        element,
        rect: element.getBoundingClientRect()
      }))
      .filter(({ rect }) => rect.right > width + 1 || rect.left < -1)
      .slice(0, 8)
      .map(({ element, rect }) => ({
        tag: element.tagName.toLowerCase(),
        className: element instanceof HTMLElement ? element.className : '',
        left: Math.round(rect.left),
        right: Math.round(rect.right),
        width: Math.round(rect.width)
      }));
    return {
      width,
      scrollWidth: document.documentElement.scrollWidth,
      scrollX: window.scrollX,
      overflowingElements
    };
  });
  assert.ok(overflow.scrollWidth <= overflow.width + 1, `page should have no horizontal overflow: ${JSON.stringify(overflow)}`);
  assert.equal(overflow.scrollX, 0, `page should reset horizontal scroll position: ${JSON.stringify(overflow)}`);
}

async function assertPrimaryNavigationState(page, expectedTarget) {
  const activeItems = page.locator('[data-navigation-level="primary"] > button[data-active="true"]');
  assert.equal(await activeItems.count(), 1, 'primary navigation should expose exactly one active group');
  assert.ok(
    (await activeItems.first().getAttribute('data-navigation-targets'))?.split(' ').includes(expectedTarget),
    `primary navigation should keep ${expectedTarget} active`
  );
}

async function assertFourSpaceControlConsistency(page, { kind }) {
  const expectedSelectors = {
    customer: ['[data-action="customer-handoff"]', '[data-action="customer-upload"]', '[data-action="customer-send"]'],
    operator: ['[data-action="operator-notifications"]'],
    agency: ['[data-action="agency-import-customers"]', '[data-action="agency-create-customer"]'],
    platform: ['[data-action="platform-create-tenant"]']
  }[kind];
  assert.ok(expectedSelectors, `unknown workspace kind: ${kind}`);
  const result = await page.evaluate(({ selectors, workspaceKind }) => {
    const controls = selectors.flatMap((selector) => [...document.querySelectorAll(selector)]);
    return {
      count: controls.length,
      invalid: controls.map((element) => {
        const style = getComputedStyle(element);
        return {
          action: element.getAttribute('data-action'),
          component: element.classList.contains('zl-workspace-button'),
          variant: element.getAttribute('data-variant'),
          size: element.getAttribute('data-size'),
          height: Math.round(element.getBoundingClientRect().height),
          fontSize: style.fontSize
        };
      }).filter((control) => (
        !control.component
        || !control.variant
        || !control.size
        || control.fontSize !== '14px'
        || (workspaceKind === 'customer' ? control.height !== 44 : ![32, 40, 44].includes(control.height))
      )),
      duplicateCustomerProgress: workspaceKind === 'customer'
        ? document.querySelectorAll('[data-action="customer-progress"]').length
        : 0,
      duplicateOperatorException: workspaceKind === 'operator'
        ? document.querySelectorAll('.operator-overdue-action').length
        : 0,
      normalRefresh: workspaceKind === 'platform'
        ? [...document.querySelectorAll('button')].filter((button) => button.textContent?.trim() === '刷新状态').length
        : 0
    };
  }, { selectors: expectedSelectors, workspaceKind: kind });
  assert.equal(result.count, expectedSelectors.length, `${kind} workspace should render the expected shared controls`);
  assert.deepEqual(result.invalid, [], `${kind} workspace controls should share component, type, height and typography: ${JSON.stringify(result)}`);
  assert.equal(result.duplicateCustomerProgress, 0, 'customer workspace should keep one progress entry');
  assert.equal(result.duplicateOperatorException, 0, 'operator workspace should not duplicate the exception entry');
  assert.equal(result.normalRefresh, 0, 'platform normal state should not expose manual status refresh');
}

async function assertDeepOperationSimplification(page, { kind, workspace = '' }) {
  const guidanceSelector = `.workspace-intelligence-bar[data-guidance-space="${kind}"]`;
  if (kind === 'customer') {
    const result = await page.evaluate(() => {
      const counts = [...document.querySelectorAll('.customer-service-actions > button strong')]
        .map((element) => Number(element.textContent || 0));
      return {
        pending: counts[0] || 0,
        guidance: document.querySelectorAll('.customer-current-todo').length
      };
    });
    assert.equal(result.guidance, result.pending > 0 ? 1 : 0, 'customer-idle-guidance should only appear for a real pending action');
    return;
  }
  const guidanceCount = await page.locator(guidanceSelector).count();
  if (kind === 'agency') {
    assert.equal(guidanceCount, 0, 'agency-inner-guidance should not repeat on task pages');
    if (workspace === 'customers') {
      const result = await page.evaluate(() => ({
        menus: document.querySelectorAll('[data-customer-account-actions]').length,
        exposedGroups: [...document.querySelectorAll('[aria-label="客户账号操作"]')]
          .filter((element) => !element.closest('[data-customer-account-actions]')).length,
        visibleMenuActions: [...document.querySelectorAll('[data-customer-account-actions] [aria-label="客户账号操作"] button')]
          .filter((element) => {
            const style = getComputedStyle(element);
            const rect = element.getBoundingClientRect();
            return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
          }).length
      }));
      assert.equal(result.exposedGroups, 0, 'customer account actions should use one low-frequency entry');
      assert.equal(result.visibleMenuActions, 0, `collapsed customer account actions should stay hidden: ${JSON.stringify(result)}`);
    }
    return;
  }
  if (kind === 'platform') {
    assert.equal(guidanceCount, 0, 'platform-inner-guidance should not repeat metric summaries');
    return;
  }
  if (kind === 'operator') {
    assert.equal(guidanceCount, 0, 'operator-inner-guidance should use the task row recommendation instead of a separate summary');
    const queueDensity = await page.evaluate(() => {
      const rows = [...document.querySelectorAll('.operator-queue-list .operator-workbench-task')]
        .map((element) => element.getBoundingClientRect())
        .filter((rect) => rect.width > 0 && rect.height > 0)
        .sort((left, right) => left.top - right.top);
      return {
        rowCount: rows.length,
        oversizedGaps: rows.slice(1).map((row, index) => Math.round(row.top - rows[index].bottom))
          .filter((gap) => gap > 12)
      };
    });
    assert.deepEqual(
      queueDensity.oversizedGaps,
      [],
      `operator-compact-queue should stack task cards without distributed blank space: ${JSON.stringify(queueDensity)}`
    );
  }
}

async function assertWorkspaceVisualContract(page, { touch = false } = {}) {
  const navTypography = await page.locator('.workspace-primary-navigation .workspace-navigation-label > span:last-child').evaluateAll((labels) => labels.map((label) => ({ text: label.textContent, size: getComputedStyle(label).fontSize })));
  assert.deepEqual(navTypography.filter((label) => label.size !== '16px'), [], 'T102 A01 actual navigation labels must be 16px with and without badges');
  const result = await page.evaluate(({ touchMode }) => {
    const visible = (element) => {
      const style = getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
    };
    const headings = [...document.querySelectorAll('.management-console h1, .customer-service-layout h1, .operator-workbench-v51 h1')]
      .filter(visible);
    const pageHeading = headings[0];
    const rowButtons = [...document.querySelectorAll('button[data-queue-kind], button[data-visual-role="row"], .management-customer-row > button')].filter(visible);
    const buttons = [...document.querySelectorAll('button')].filter((button) => visible(button) && !rowButtons.includes(button));
    const summaries = [...document.querySelectorAll('summary')].filter(visible);
    const controls = [...document.querySelectorAll('input:not([type="checkbox"]):not([type="radio"]):not([type="hidden"]), select')].filter(visible);
    const multilineControls = [...document.querySelectorAll('textarea')].filter(visible);
    const nestedSurfaces = [...document.querySelectorAll(
      '.management-card .management-card, .zl-workspace-surface .zl-workspace-surface, [data-ui="surface"] [data-ui="surface"]'
    )].filter(visible);
    const canvas = document.querySelector(
      '.management-console, .operator-workbench-v51, .customer-service-layout, .platform-shell'
    );
    const pageRoot = document.querySelector('main.min-h-screen.bg-canvas');
    const viewportArea = window.innerWidth * window.innerHeight;
    const largeSoftBlueSurfaces = [...document.querySelectorAll('body *')].filter((element) => {
      if (!visible(element)) return false;
      const rect = element.getBoundingClientRect();
      return getComputedStyle(element).backgroundColor === 'rgb(234, 242, 255)'
        && rect.width * rect.height > viewportArea * 0.2;
    }).map((element) => element instanceof HTMLElement ? element.className : element.tagName).slice(0, 8);
    const tinyText = [...document.querySelectorAll('body *')].filter((element) => {
      if (!visible(element) || element.children.length > 0 || !element.textContent?.trim()) return false;
      return Number.parseFloat(getComputedStyle(element).fontSize) < 12;
    }).map((element) => ({
      label: element.textContent?.trim().replace(/\s+/g, ' ').slice(0, 40),
      size: getComputedStyle(element).fontSize
    })).slice(0, 20);
    return {
      headingCount: headings.length,
      headingSize: pageHeading ? getComputedStyle(pageHeading).fontSize : '',
      headingLineHeight: pageHeading ? getComputedStyle(pageHeading).lineHeight : '',
      canvasBackground: canvas ? getComputedStyle(canvas).backgroundColor : '',
      pageRootBackground: pageRoot ? getComputedStyle(pageRoot).backgroundColor : '',
      nestedSurfaceCount: nestedSurfaces.length,
      largeSoftBlueSurfaces,
      tinyText,
      oversizedQueueRows: rowButtons.map((button) => ({
        label: button.textContent?.trim().replace(/\s+/g, ' ').slice(0, 60),
        height: Math.round(button.getBoundingClientRect().height)
      })).filter(({ height }) => height > 96),
      invalidButtons: buttons.map((button) => ({
        label: button.textContent?.trim().replace(/\s+/g, ' ').slice(0, 60),
        height: Math.round(button.getBoundingClientRect().height)
      })).filter(({ height }) => touchMode ? height < 44 : ![32, 40, 44].includes(height)).slice(0, 20),
      invalidSummaries: summaries.map((summary) => ({
        label: summary.textContent?.trim().replace(/\s+/g, ' ').slice(0, 60),
        height: Math.round(summary.getBoundingClientRect().height)
      })).filter(({ height }) => touchMode ? height < 44 : ![32, 40, 44].includes(height)).slice(0, 20),
      invalidButtonFonts: buttons.map((button) => ({
        label: button.textContent?.trim().replace(/\s+/g, ' ').slice(0, 60),
        size: getComputedStyle(button).fontSize,
        primaryNavigation: button.matches('[data-navigation-level="primary"] > button, .workspace-primary-navigation > button')
      })).filter(({ size, primaryNavigation }) => size !== (primaryNavigation ? '15px' : '14px')).slice(0, 20),
      invalidControls: controls.map((control) => ({
        label: control.getAttribute('aria-label') || control.getAttribute('name') || control.tagName.toLowerCase(),
        height: Math.round(control.getBoundingClientRect().height)
      })).filter(({ height }) => touchMode ? height < 44 : ![32, 40, 44].includes(height)).slice(0, 20),
      undersizedMultilineControls: multilineControls.map((control) => ({
        label: control.getAttribute('aria-label') || control.getAttribute('name') || 'textarea',
        height: Math.round(control.getBoundingClientRect().height)
      })).filter(({ height }) => height < 44).slice(0, 20)
    };
  }, { touchMode: touch });
  assert.equal(result.headingCount, 1, `page should expose exactly one h1: ${JSON.stringify(result)}`);
  assert.equal(result.headingSize, '24px', `workspace H1 should use 24px: ${JSON.stringify(result)}`);
  assert.equal(result.headingLineHeight, '32px', `workspace H1 should use 32px line height: ${JSON.stringify(result)}`);
  const expectedCanvas = 'rgb(245, 247, 250)';
  assert.equal(result.canvasBackground, expectedCanvas, `workspace canvas should use its governed canvas token: ${JSON.stringify(result)}`);
  assert.equal(result.pageRootBackground, expectedCanvas, `workspace page root should not retain the old gray canvas: ${JSON.stringify(result)}`);
  assert.equal(result.nestedSurfaceCount, 0, `workspace should not render nested card surfaces: ${JSON.stringify(result)}`);
  assert.deepEqual(result.largeSoftBlueSurfaces, [], `workspace should reserve pale blue for local selected states: ${JSON.stringify(result)}`);
  assert.deepEqual(result.tinyText, [], `workspace should not render text below the 12px metadata floor: ${JSON.stringify(result)}`);
  assert.deepEqual(result.oversizedQueueRows, [], `workspace queue rows should stay compact: ${JSON.stringify(result)}`);
  assert.deepEqual(result.invalidButtons, [], `workspace buttons should use approved heights: ${JSON.stringify(result)}`);
  assert.deepEqual(result.invalidSummaries, [], `workspace disclosure controls should use approved heights: ${JSON.stringify(result)}`);
  assert.deepEqual(result.invalidButtonFonts, [], `workspace buttons should use 15px primary navigation and 14px action labels: ${JSON.stringify(result)}`);
  assert.deepEqual(result.invalidControls, [], `workspace form controls should use approved heights: ${JSON.stringify(result)}`);
  assert.deepEqual(result.undersizedMultilineControls, [], `workspace multiline controls should keep a usable touch target: ${JSON.stringify(result)}`);
}

async function assertT95FirstScreenContract(page, { touch = false, expectWorkspaceSwitch = false } = {}) {
  // T95 first screen budget: production must render the shell within 800ms and business content within 3000ms.
  const metrics = firstScreenMetrics.get(page);
  assert.ok(metrics, 'T95 first screen budget should be recorded for every signed-in workspace');
  const strictBudget = process.env.E2E_FIRST_SCREEN_BUDGET_STRICT === 'true';
  assert.ok(
    metrics.shellReadyMs <= (strictBudget ? 800 : 15000),
    `workspace shell should meet the first screen budget: ${JSON.stringify(metrics)}`
  );
  assert.ok(
    metrics.businessReadyMs <= (strictBudget ? 3000 : 45000),
    `workspace business content should meet the first screen budget: ${JSON.stringify(metrics)}`
  );
  assert.ok(
    metrics.businessRequestCount <= 3,
    `first screen should use no more than three business requests: ${JSON.stringify(metrics)}`
  );

  const contract = await page.evaluate(({ touchMode }) => {
    const visible = (element) => {
      const style = getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
    };
    const primary = [...document.querySelectorAll('[data-navigation-level="primary"] > button')].find(visible);
    const secondary = [...document.querySelectorAll('[data-navigation-level="secondary"] > button')].find(visible);
    const headings = [...document.querySelectorAll('h1')].filter(visible);
    const touchControls = [...document.querySelectorAll('button, summary, input, select')]
      .filter(visible)
      .map((element) => ({
        label: element.textContent?.trim().replace(/\s+/g, ' ').slice(0, 50) || element.getAttribute('aria-label') || element.tagName,
        height: Math.round(element.getBoundingClientRect().height)
      }))
      .filter(({ height }) => touchMode && height < 44)
      .slice(0, 20);
    return {
      progressiveWorkspace: Boolean(document.querySelector('[data-progressive-workspace]')),
      headingCount: headings.length,
      primaryFont: primary ? getComputedStyle(primary).fontSize : null,
      secondaryFont: secondary ? getComputedStyle(secondary).fontSize : null,
      touchControls
    };
  }, { touchMode: touch });
  assert.equal(contract.progressiveWorkspace, true, 'data-progressive-workspace should identify the signed-in shell');
  assert.equal(contract.headingCount, 1, `workspace should expose one H1: ${JSON.stringify(contract)}`);
  if (contract.primaryFont) assert.equal(contract.primaryFont, '15px', `nav primary font should be 15px: ${JSON.stringify(contract)}`);
  if (contract.secondaryFont) assert.equal(contract.secondaryFont, '14px', `nav secondary font should be 14px: ${JSON.stringify(contract)}`);
  assert.deepEqual(contract.touchControls, [], `mobile touch target should be at least 44px: ${JSON.stringify(contract)}`);

  const settings = page.locator('[data-account-settings="top-right"]');
  await settings.locator('summary').click();
  assert.equal(await settings.getByRole('button', { name: '刷新当前页面', exact: true }).count(), 0);
  if (expectWorkspaceSwitch) {
    await settings.getByText('切换工作台', { exact: true }).waitFor({ state: 'visible' });
    await settings.getByRole('button', { name: '财税工作台', exact: true }).waitFor({ state: 'visible' });
  }
  await settings.locator('summary').click();
}

async function assertDeepWorkspaceVisual(page, { kind, touch = false }) {
  const result = await page.evaluate(({ workspaceKind, touchMode }) => {
    const visible = (element) => {
      const style = getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.display !== 'none'
        && style.visibility !== 'hidden'
        && Number.parseFloat(style.opacity || '1') > 0
        && rect.width > 0
        && rect.height > 0;
    };
    const rootSelector = {
      platform: '.management-platform-workspace[data-page-kind="detail"] .management-console-content',
      agency: '.management-console[data-console="agency"] .management-console-content[data-page-kind="detail"]',
      operator: '.operator-workbench-v51 [data-workspace-depth="detail"]',
      customer: '.customer-service-layout[data-workspace-depth="customer"]'
    }[workspaceKind];
    const root = rootSelector ? document.querySelector(rootSelector) : null;
    const overlays = [...document.querySelectorAll('.zl-workspace-overlay-panel, [role="dialog"]')].filter(visible);
    const regions = [root, ...overlays].filter(Boolean);
    const scoped = (selector) => [...new Set(regions.flatMap((region) => [...region.querySelectorAll(selector)]))].filter(visible);
    const headings = [...document.querySelectorAll('.management-console h1, .customer-service-layout h1, .operator-workbench-v51 h1')].filter(visible);
    const rowLike = (element) => element.matches('button[data-queue-kind], button[data-visual-role="row"], .management-customer-row')
      || Boolean(element.closest('.management-customer-row, .operator-workbench-task'));
    const buttons = scoped('button, summary').filter((element) => !rowLike(element));
    const controls = scoped('input:not([type="checkbox"]):not([type="radio"]):not([type="hidden"]):not([type="file"]):not([type="color"]), select');
    const textareas = scoped('textarea');
    const tinyText = scoped('*:not(svg):not(path)').filter((element) => (
      element.children.length === 0
      && element.textContent?.trim()
      && Number.parseFloat(getComputedStyle(element).fontSize) < 12
    )).map((element) => ({
      label: element.textContent?.trim().replace(/\s+/g, ' ').slice(0, 40),
      size: getComputedStyle(element).fontSize
    })).slice(0, 20);
    const invalidButtons = buttons.map((element) => ({
      label: element.textContent?.trim().replace(/\s+/g, ' ').slice(0, 50),
      height: Math.round(element.getBoundingClientRect().height)
    })).filter(({ height }) => touchMode ? height < 44 : ![32, 40, 44].includes(height)).slice(0, 30);
    const invalidControls = controls.map((element) => ({
      label: element.getAttribute('aria-label') || element.getAttribute('name') || element.tagName.toLowerCase(),
      height: Math.round(element.getBoundingClientRect().height)
    })).filter(({ height }) => touchMode ? height < 44 : height !== 40).slice(0, 30);
    const invalidTextareas = textareas.map((element) => ({
      label: element.getAttribute('aria-label') || element.getAttribute('name') || 'textarea',
      height: Math.round(element.getBoundingClientRect().height)
    })).filter(({ height }) => height < 88).slice(0, 20);
    const surfaceCandidates = scoped('.management-panel, .management-card, .zl-workspace-surface, [data-ui="surface"]');
    const isSurface = (element) => {
      const style = getComputedStyle(element);
      const hasBoundary = style.boxShadow !== 'none'
        || Number.parseFloat(style.borderTopWidth) > 0
        || Number.parseFloat(style.borderRightWidth) > 0
        || Number.parseFloat(style.borderBottomWidth) > 0
        || Number.parseFloat(style.borderLeftWidth) > 0;
      return hasBoundary && style.backgroundColor !== 'rgba(0, 0, 0, 0)' && style.backgroundColor !== 'transparent';
    };
    const nestedCardStacks = surfaceCandidates.filter((element) => {
      if (!isSurface(element)) return false;
      let ancestor = element.parentElement;
      let surfaceAncestors = 0;
      while (ancestor && ancestor !== root?.parentElement) {
        if (surfaceCandidates.includes(ancestor) && isSurface(ancestor)) surfaceAncestors += 1;
        ancestor = ancestor.parentElement;
      }
      return surfaceAncestors >= 2;
    }).map((element) => element instanceof HTMLElement ? element.className : element.tagName).slice(0, 12);
    const pageWidth = document.documentElement.clientWidth;
    const overflow = document.documentElement.scrollWidth - pageWidth;
    const heading = headings[0];
    return {
      rootExists: Boolean(root),
      headingCount: headings.length,
      headingSize: heading ? getComputedStyle(heading).fontSize : '',
      headingLineHeight: heading ? getComputedStyle(heading).lineHeight : '',
      headingWeight: heading ? Number.parseInt(getComputedStyle(heading).fontWeight, 10) : 0,
      overflow,
      invalidButtons,
      invalidControls,
      invalidTextareas,
      tinyText,
      nestedCardStacks
    };
  }, { workspaceKind: kind, touchMode: touch });
  assert.equal(result.rootExists, true, `deep workspace visual contract requires an explicit detail root: ${JSON.stringify(result)}`);
  assert.equal(result.headingCount, 1, `deep workspace visual contract requires exactly one H1: ${JSON.stringify(result)}`);
  assert.equal(result.headingSize, '24px', `deep workspace visual contract requires a 24px H1: ${JSON.stringify(result)}`);
  assert.equal(result.headingLineHeight, '32px', `deep workspace visual contract requires a 32px H1 line height: ${JSON.stringify(result)}`);
  assert.equal(result.headingWeight, 600, `deep workspace visual contract requires a 600-weight H1: ${JSON.stringify(result)}`);
  assert.ok(result.overflow <= 1, `deep workspace visual contract requires zero horizontal overflow: ${JSON.stringify(result)}`);
  assert.deepEqual(result.invalidButtons, [], `inner page buttons should use 32, 40 or 44px: ${JSON.stringify(result)}`);
  assert.deepEqual(result.invalidControls, [], `inner page fields should use 40px desktop controls and 44px touch controls: ${JSON.stringify(result)}`);
  assert.deepEqual(result.invalidTextareas, [], `inner page multiline fields should preserve usable writing space: ${JSON.stringify(result)}`);
  assert.deepEqual(result.tinyText, [], `inner page text should respect the 12px metadata floor: ${JSON.stringify(result)}`);
  assert.deepEqual(result.nestedCardStacks, [], `page should not expose nested card stacks: ${JSON.stringify(result)}`);
}

async function assertAiSaasRefinement(page, { kind, expectSelectionFirst = false, allowNoGuidance = false }) {
  if (expectSelectionFirst) {
    await page.locator('[data-selection-first]').first().waitFor({ state: 'visible' });
  }
  const result = await page.evaluate(({ workspaceKind }) => {
    const visible = (element) => {
      const style = getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
    };
    const bar = [...document.querySelectorAll(
      `.workspace-intelligence-bar[data-intelligence-source="deterministic"][data-guidance-space="${workspaceKind}"]`
    )].find(visible);
    const rect = bar?.getBoundingClientRect();
    return {
      barExists: Boolean(bar),
      sourceLabel: Boolean(bar?.querySelector('[data-evidence-label]')?.textContent?.trim()),
      overflow: rect ? Math.max(0, rect.right - document.documentElement.clientWidth, -rect.left) : 0,
      selectionFirstCount: [...document.querySelectorAll('[data-selection-first]')].filter(visible).length,
      primaryActionCount: bar
        ? [...bar.querySelectorAll('button[data-primary="true"]')].filter(visible).length
        : 0
    };
  }, { workspaceKind: kind });
  assert.equal(result.barExists || allowNoGuidance, true, `AI SaaS refinement contract requires a deterministic intelligence bar when guidance is useful: ${JSON.stringify(result)}`);
  if (result.barExists) assert.equal(result.sourceLabel, true, `AI SaaS refinement contract should disclose the suggestion source: ${JSON.stringify(result)}`);
  assert.ok(result.overflow <= 1, `intelligence bar should not overflow: ${JSON.stringify(result)}`);
  assert.ok(result.primaryActionCount <= 1, `AI SaaS refinement contract should keep one primary suggestion: ${JSON.stringify(result)}`);
  if (expectSelectionFirst) {
    assert.ok(result.selectionFirstCount > 0, `selection-first controls should be available: ${JSON.stringify(result)}`);
  }
}

async function assertRoleOperationSystem(page, { kind, expectActionList = false, allowNoCockpit = false }) {
  const result = await page.evaluate(({ workspaceKind }) => {
    const visible = (element) => {
      const style = getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
    };
    const cockpit = [...document.querySelectorAll('[data-operation-cockpit]')].find(visible);
    const journey = [...document.querySelectorAll(`[data-role-journey="${workspaceKind === 'platform' ? 'platform-operations' : workspaceKind === 'agency' ? 'agency-service' : workspaceKind === 'operator' ? 'operator-review' : 'customer-service'}"]`)].find(visible);
    const operationLists = [...document.querySelectorAll('[data-operation-list]')].filter(visible);
    const primaryCounts = [...document.querySelectorAll('[data-operation-card], [data-operation-list]')]
      .filter(visible)
      .map((card) => [...card.querySelectorAll('[data-primary="true"]')].filter(visible).length);
    const operatorDecision = [...document.querySelectorAll('[data-selection-first="operator-review-decision"]')].find(visible);
    return {
      cockpitExists: Boolean(cockpit),
      cockpitDisclosesEvidence: Boolean(cockpit?.querySelector('[data-evidence-label]')?.textContent?.trim()),
      journeyExists: Boolean(journey),
      operationListCount: operationLists.length,
      primaryCounts,
      operatorDecisionExists: Boolean(operatorDecision),
      operatorVisibleCommentCount: operatorDecision
        ? [...operatorDecision.querySelectorAll('textarea')].filter(visible).length
        : 0
    };
  }, { workspaceKind: kind });
  assert.equal(result.cockpitExists || allowNoCockpit, true, `T92 role operation system contract requires an operation cockpit when action guidance is useful: ${JSON.stringify(result)}`);
  if (result.cockpitExists) assert.equal(result.cockpitDisclosesEvidence, true, `T92 role operation system contract requires explicit evidence: ${JSON.stringify(result)}`);
  assert.equal(result.journeyExists, true, `T92 role operation system contract requires a role journey root: ${JSON.stringify(result)}`);
  assert.deepEqual(result.primaryCounts.filter((count) => count > 1), [], `operation cards should expose at most one primary action: ${JSON.stringify(result)}`);
  if (expectActionList) assert.ok(result.operationListCount > 0, `T92 role operation system contract requires a role action list: ${JSON.stringify(result)}`);
  if (kind === 'operator' && result.operatorDecisionExists) {
    assert.equal(result.operatorVisibleCommentCount, 0, `operator review comment should be progressive disclosure: ${JSON.stringify(result)}`);
  }
}

async function assertModernWorkbenchVisual(page, { kind, touch = false }) {
  const result = await page.evaluate(({ workspaceKind, touchMode }) => {
    const visible = (element) => {
      const style = getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
    };
    const iconCount = [...document.querySelectorAll('[data-workspace-icon]')].filter(visible).length;
    const workbenchSurface = document.querySelector(
      workspaceKind === 'operator'
        ? '.operator-workbench-main'
        : workspaceKind === 'customer'
          ? '[data-customer-primary-workspace]'
          : '.management-metric-band'
    );
    const surfaceStyle = workbenchSurface ? getComputedStyle(workbenchSurface) : null;
    const hero = document.querySelector(
      workspaceKind === 'customer'
        ? '.customer-conversation-hero'
        : workspaceKind === 'agency'
          ? '[aria-label="机构行动队列"]'
          : '[aria-label="平台行动队列"], .management-platform-overview [role="status"]'
    );
    const touchControls = touchMode
      ? [...document.querySelectorAll('.customer-service-layout button')]
        .filter(visible)
        .map((element) => ({ label: element.textContent?.trim().slice(0, 30), height: Math.round(element.getBoundingClientRect().height) }))
        .filter(({ height }) => height < 44)
      : [];
    return {
      iconCount,
      heroVisible: Boolean(hero && visible(hero)),
      surfaceRadius: surfaceStyle ? Number.parseFloat(surfaceStyle.borderRadius) : 0,
      surfaceShadow: surfaceStyle?.boxShadow || 'none',
      touchControls
    };
  }, { workspaceKind: kind, touchMode: touch });
  if (kind !== 'customer') assert.ok(result.iconCount >= 4, `modern workbench visual contract requires graphical navigation: ${JSON.stringify(result)}`);
  if (kind !== 'operator') assert.equal(result.heroVisible, true, `modern workbench visual contract requires a task-oriented hero: ${JSON.stringify(result)}`);
  assert.ok(result.surfaceRadius >= 16, `modern workbench visual contract requires contemporary surface radius: ${JSON.stringify(result)}`);
  assert.notEqual(result.surfaceShadow, 'none', `modern workbench visual contract requires restrained depth: ${JSON.stringify(result)}`);
  assert.deepEqual(result.touchControls, [], `touch controls should be at least 44px: ${JSON.stringify(result)}`);
}

async function assertCoreTextFits(page, selector) {
  const clipped = await page.locator(selector).evaluateAll((elements) => (
    elements
      .filter((element) => {
        if (!(element instanceof HTMLElement)) return false;
        const style = globalThis.getComputedStyle(element);
        return style.display !== 'none'
          && style.visibility !== 'hidden'
          && element.textContent?.trim()
          && (element.scrollWidth > element.clientWidth + 1 || element.scrollHeight > element.clientHeight + 1);
      })
      .slice(0, 10)
      .map((element) => ({
        text: element.textContent?.trim(),
        clientWidth: element.clientWidth,
        scrollWidth: element.scrollWidth,
        clientHeight: element.clientHeight,
        scrollHeight: element.scrollHeight
      }))
  ));
  assert.deepEqual(clipped, [], `core text should not be clipped: ${JSON.stringify(clipped)}`);
}

async function assertTopRightAccountSettings(page) {
  const settings = page.locator('[data-account-settings="top-right"]');
  await settings.waitFor({ state: 'visible' });
  assert.equal(await settings.count(), 1, 'each workspace should expose exactly one account settings menu');
  const position = await settings.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    const header = element.closest('.customer-service-header, .operator-workbench-header, .management-console-header, .management-console-main');
    const headerRect = header?.getBoundingClientRect();
    return {
      rightGap: Math.round(document.documentElement.clientWidth - rect.right),
      headerRightGap: headerRect ? Math.round(headerRect.right - rect.right) : null,
      top: Math.round(rect.top),
      headerTop: headerRect ? Math.round(headerRect.top) : null
    };
  });
  const rightAligned = position.headerRightGap === null
    ? position.rightGap <= 40 && position.rightGap >= 0
    : position.headerRightGap <= 40 && position.headerRightGap >= -1;
  assert.ok(rightAligned, `account settings should stay at the top-right of its header: ${JSON.stringify(position)}`);
  const topAligned = position.headerTop === null
    ? position.top <= 60
    : position.top - position.headerTop <= 40;
  assert.ok(topAligned, `account settings should stay in the top row of its header: ${JSON.stringify(position)}`);
  assert.equal(await page.locator('aside').getByRole('button', { name: /切换账号|退出并切换账号/ }).count(), 0);
  await settings.locator('summary').click();
  await settings.getByRole('button', { name: '切换账号', exact: true }).waitFor({ state: 'visible' });
  assert.equal(
    await settings.getByRole('button', { name: '刷新当前页面', exact: true }).count(),
    0,
    'account settings should not expose a page refresh action'
  );
  assert.equal(
    await page.getByRole('button', { name: '切换账号', exact: true }).count(),
    1,
    'switch account should exist only inside the top-right settings menu'
  );
  await settings.locator('summary').click();
}

async function assertBusinessLanguage(page, scope) {
  const text = await page.locator('body').innerText();
  assert.doesNotMatch(
    text,
    /\b(?:Agent|SLA|API|PostgreSQL)\b|Accounting Service|工作流|流程节点|低风险内部节点|治理事实|会话记忆治理|organizationId|workflowVersionId|configurationVersionId|灰度|白名单|生命周期/,
    `visible UI should use business language in ${scope}`
  );
}

async function waitForActionIdle(page, action, text) {
  await page.waitForFunction(({ target, expected }) => {
    const button = document.querySelector(`[data-action="${target}"]`);
    return button instanceof HTMLButtonElement && button.textContent?.trim() === expected;
  }, { target: action, expected: text }, { timeout: 20000 });
}

async function screenshot(page, name) {
  await page.screenshot({ path: path.join(artifactDir, name), fullPage: true });
}

async function screenshotViewport(page, name) {
  await page.screenshot({ path: path.join(artifactDir, name), fullPage: false });
}

async function acceptanceScreenshot(page, { name, role, pageName }) {
  await screenshotViewport(page, name);
  if (acceptanceArtifactDir) {
    await page.screenshot({ path: path.join(acceptanceArtifactDir, name), fullPage: false });
  }
  const viewport = page.viewportSize();
  acceptanceScreenshots.push({
    file: name,
    role,
    page: pageName,
    resolution: viewport ? `${viewport.width}x${viewport.height}` : 'unknown',
    acceptanceVersion,
    acceptanceGitSha,
    capturedAt: new Date().toISOString()
  });
}

function newest(items) {
  return [...items].sort((left, right) => new Date(right.updatedAt || 0) - new Date(left.updatedAt || 0))[0];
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

async function waitForHttp(url, child, label, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`${label} exited: ${child.output.slice(-20).join('')}`);
    try {
      const response = await fetch(url);
      if (response.ok) return;
    } catch {
      // Isolated process is still starting.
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
