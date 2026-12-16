import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const [styles, tailwind, operator, agency, platform, publicWebsite, login] = await Promise.all([
  read('app/globals.css'),
  read('tailwind.config.ts'),
  read('src/components/workbench/operator-server-workspace.tsx'),
  read('src/components/admin/agency-server-workspace.tsx'),
  read('src/components/platform/platform-workspace-shell.tsx'),
  read('src/components/public/public-website-home.tsx'),
  read('app/login/page.tsx')
]);

const checks = [];

check('三个后台使用独立作用域的同一套明亮设计变量', [
  '--console-canvas: #fbfcfe',
  '--console-rail: #f7faff',
  '--console-surface: #ffffff',
  '--console-soft: #f3f7ff',
  '--console-brand: #2f7df6',
  '--console-brand-soft: #eef5ff',
  '--console-ink: #172033',
  '--console-muted: #667085',
  '--console-line: #e7edf5'
].every((token) => styles.includes(token))
  && tailwind.includes("canvas: '#F5F7FA'"));

check('三个后台共享同一主色、浅底、主文字和边框', [
  '--management-brand: var(--console-brand)',
  '--management-brand-soft: var(--console-brand-soft)',
  '--management-ink: var(--console-ink)',
  '--management-line: var(--console-line)',
  '--workbench-canvas: var(--console-canvas)',
  '--workbench-rail: var(--console-rail)',
  '--workbench-soft: var(--console-soft)',
  '--workbench-line: var(--console-line)',
  '--workbench-ink: var(--console-ink)',
  '--workbench-indigo: var(--console-brand)'
].every((token) => styles.includes(token)));

check('财税工作台改用浏览器整页滚动', [
  '.operator-workbench-v51 {\n',
  'height: auto;',
  'min-height: 100vh;',
  '.operator-workbench-detail {\n',
  'overflow: visible;'
].every((token) => styles.includes(token))
  && !/\.operator-workbench-v51\s*\{[^}]*height:\s*100vh;[^}]*overflow:\s*hidden;/s.test(styles));

check('机构与平台后台继续使用共享管理控制台', [
  'className="management-console"',
  'management-console-rail',
  'management-console-main'
].every((token) => agency.includes(token) && platform.includes(token)));

check('常用后台文字和按钮达到可读基线', [
  '.management-console-nav-item',
  'font-size: 14px;',
  '.management-data-row',
  '.management-button-primary',
  '.operator-task-title',
  '.operator-task-meta',
  '.operator-top-action'
].every((token) => styles.includes(token)));

check('导航和按钮具备手型、悬停、焦点及禁用反馈', [
  '.management-console button,\n.management-console a {\n  cursor: pointer;',
  '.operator-workbench-v51 button,\n.operator-workbench-v51 summary {\n  cursor: pointer;',
  ':focus-visible',
  'button:disabled'
].every((token) => styles.includes(token)));

check('官网与登录页组件不纳入视觉刷新', publicWebsite.length > 0 && login.length > 0
  && !operator.includes('public-site')
  && !agency.includes('login-page')
  && !platform.includes('login-page'));

const managementBaseIndex = styles.indexOf('/* T44：机构管理与平台运营后台共用的浅色管理控制台。 */');
const finalVisualLayerIndex = styles.indexOf('/* T69-R：三个工作区最终明亮视觉层。 */');
const finalVisualLayer = finalVisualLayerIndex >= 0 ? styles.slice(finalVisualLayerIndex) : '';

check('三个工作区最终视觉层位于所有管理后台基础样式之后', managementBaseIndex >= 0
  && finalVisualLayerIndex > managementBaseIndex);

check('最终生效配色使用浅冷灰画布、白色层级和清晰蓝色', [
  '--console-canvas: #f1f5f9',
  '--console-rail: #ffffff',
  '--console-soft: #f8fafc',
  '--console-brand: #1170ff',
  '--console-brand-soft: #eff6ff',
  '--console-ink: #020817',
  '--console-copy: #334155',
  '--console-muted: #64748b',
  '--console-line: #e2e8f0',
  'background: var(--console-canvas)',
  'background: var(--console-rail)',
  'background: var(--console-surface)'
].every((token) => finalVisualLayer.includes(token)));

check('最终视觉层使用克制圆角、扁平表面和统一控件高度', [
  'border-radius: 6px;',
  'min-height: 40px;',
  'box-shadow: none;'
].every((token) => finalVisualLayer.includes(token)));

const failed = checks.filter((item) => !item.passed);
if (failed.length) {
  console.error('T69 light visual refresh validation failed:');
  for (const item of failed) console.error(`- ${item.name}`);
  process.exit(1);
}

console.log(`T69 light visual refresh validation passed: ${checks.length}/${checks.length}`);

function read(relativePath) {
  return fs.readFile(path.join(root, relativePath), 'utf8');
}

function check(name, passed) {
  checks.push({ name, passed: Boolean(passed) });
}
