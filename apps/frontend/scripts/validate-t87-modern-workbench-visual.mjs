import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const read = (relativePath) => fs.readFile(path.join(root, relativePath), 'utf8');

const [styles, primitives, icons, managementPrimitives, agency, agencyOverview, platformShell, platformWorkspaces, operator, customer, e2e, globals] = await Promise.all([
  read('app/workspace-foundation.css'),
  read('src/components/workspace/workspace-shell-primitives.tsx'),
  read('src/components/workspace/workspace-icons.tsx'),
  read('src/components/workspace/management-workbench-primitives.tsx'),
  read('src/components/admin/agency-server-workspace.tsx'),
  read('src/components/admin/agency-overview-workspace.tsx'),
  read('src/components/platform/platform-workspace-shell.tsx'),
  read('src/components/platform/platform-workspaces.tsx'),
  read('src/components/workbench/operator-server-workspace.tsx'),
  read('src/components/client/customer-workspace.tsx'),
  read('e2e/t38-four-space-e2e.mjs'),
  read('app/globals.css')
]);

const checks = [];
const check = (name, passed) => checks.push({ name, passed: Boolean(passed) });

check('共享工作区提供本地图形符号且不引入大型UI框架',
  icons.includes('export function WorkspaceIcon')
  && icons.includes('data-workspace-icon')
  && primitives.includes('<WorkspaceIcon')
  && !/lucide|antd|material-ui|@mui/.test(`${icons}\n${primitives}`));

check('三后台侧栏使用品牌标记和图形化一级导航',
  [agency, platformShell].every((source) => source.includes('management-console-brand-mark'))
  && operator.includes('operator-workbench-brand-mark')
  && primitives.includes('workspace-navigation-label'));

check('后台首页从旧式表格条重构为任务导向行动列表与现代指标带',
  agencyOverview.includes('<WorkspaceActionList')
  && agencyOverview.includes('management-metric-band')
  && agencyOverview.includes('data-role-journey="agency-service"')
  && platformWorkspaces.includes('<WorkspaceActionList')
  && platformWorkspaces.includes('data-role-journey="platform-operations"')
  && managementPrimitives.includes('management-overview-hero')
  && platformWorkspaces.includes('management-metric-band'));

check('财税首屏明确区分任务队列、当前作业与进度焦点',
  operator.includes('operator-command-header')
  && operator.includes('operator-task-context')
  && operator.includes('operator-progress-track')
  && operator.includes('data-density="operational"'));

check('客户端对话主体具备现代页头、轻量入口和专注输入区',
  customer.includes('customer-conversation-hero')
  && customer.includes('customer-service-orbit-actions')
  && customer.includes('data-customer-primary-workspace'));

check('现代视觉变量覆盖圆角、立体层级、图形容器与任务焦点', [
  '--zl-radius-surface: 16px;',
  '--zl-radius-panel: 20px;',
  '--zl-shadow-workbench:',
  '--zl-shadow-float:',
  '.workspace-navigation-icon',
  '.management-overview-hero',
  '.management-metric-band',
  '.operator-command-header',
  '.operator-progress-track',
  '.customer-conversation-hero'
].every((token) => styles.includes(token)));

check('桌面工作台不再把侧栏包成浮动旧式边框卡片',
  styles.includes('.management-console .management-console-rail')
  && styles.includes('.operator-workbench-v51 .operator-workbench-rail')
  && styles.includes('border-right: 1px solid var(--zl-line);')
  && /\.operator-workbench-v51 \.operator-workbench-rail\s*\{[^}]*border:\s*0;[^}]*border-right:\s*1px solid var\(--zl-line\);/s.test(styles.slice(styles.lastIndexOf('/* T87:'))));

check('浏览器回归加入现代视觉、唯一标题、溢出与触达面积保护', [
  'modern workbench visual contract',
  'data-workspace-icon',
  'page should expose exactly one h1',
  'page should have no horizontal overflow',
  'touch controls should be at least 44px'
].every((token) => e2e.includes(token)));

check('减少动效仍覆盖现代工作台新增组件',
  styles.includes('@media (prefers-reduced-motion: reduce)')
  && styles.includes('.customer-service-layout *'));

check('globals.css不增长且新视觉只进入工作区基础层', globals.trimEnd().split('\n').length <= 11291);

const failed = checks.filter((item) => !item.passed);
if (failed.length) {
  console.error('T87 modern workbench visual validation failed:');
  for (const item of failed) console.error(`- ${item.name}`);
  process.exit(1);
}

console.log(`T87 modern workbench visual validation passed: ${checks.length}/${checks.length}`);
