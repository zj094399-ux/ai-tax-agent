import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const read = (relativePath) => fs.readFile(path.join(root, relativePath), 'utf8');

const [styles, operationStyles, tailwind, navigationPrimitive, operationPrimitives, operator, agency, agencyOverview, platform, platformSections, globals] = await Promise.all([
  read('app/workspace-foundation.css'),
  read('app/workspace-operation-system.css'),
  read('tailwind.config.ts'),
  read('src/components/workspace/workspace-shell-primitives.tsx'),
  read('src/components/workspace/workspace-operation-primitives.tsx'),
  read('src/components/workbench/operator-server-workspace.tsx'),
  read('src/components/admin/agency-server-workspace.tsx'),
  read('src/components/admin/agency-overview-workspace.tsx'),
  read('src/components/platform/platform-workspaces.tsx'),
  read('src/components/platform/platform-workspace-sections.tsx'),
  read('app/globals.css')
]);

const checks = [];
const check = (name, passed) => checks.push({ name, passed: Boolean(passed) });
const normalizedStyles = styles.toLowerCase();

check('统一视觉变量回到T84确认的专业作业台色板', [
  '--zl-canvas: #f5f7fa;',
  '--zl-surface: #ffffff;',
  '--zl-brand: #246bfd;',
  '--zl-brand-soft: #eaf2ff;',
  '--zl-ink: #1f2937;',
  '--zl-muted: #667085;',
  '--zl-line: #dde3ea;'
].every((token) => normalizedStyles.includes(token)));

check('最外层页面画布与基础文字颜色不再回落到旧视觉变量', [
  "canvas: '#F5F7FA'",
  "ink: '#1F2937'",
  "muted: '#667085'",
  "line: '#DDE3EA'",
  "brand: '#246BFD'",
  "'brand-soft': '#EAF2FF'"
].every((token) => tailwind.includes(token)));

check('旧的大面积浅蓝画布变量不再作为三端主视觉', [
  '#f7faff',
  '#eef5ff',
  '#d7e3f4',
  '#53657d'
].every((token) => !normalizedStyles.includes(token)));

check('财税一级导航可隐藏二级页且低频功能进入更多',
  navigationPrimitive.includes('showSecondary = true')
  && operator.includes('showSecondary={false}')
  && operator.includes('className="operator-low-frequency-menu"')
  && operator.includes('更多'));

check('财税队列与作业详情共用单一页头且不重复任务信息',
  operator.includes('className="operator-workbench-main"')
  && operator.includes('className="operator-workbench-page-header')
  && operator.includes('<h1>{workspaceTargetLabel(activeWorkspace)}</h1>')
  && operator.includes('<h2>任务队列</h2>')
  && !operator.includes('>\u4efb\u52a1\u4fe1\u606f</summary>'));

check('机构首页以角色行动队列合并今日待办和快捷操作',
  agency.includes('<AgencyOverviewWorkspace')
  && agencyOverview.includes('<WorkspaceActionList')
  && agencyOverview.includes('data-role-journey="agency-service"')
  && operationPrimitives.includes('data-operation-list')
  && agencyOverview.includes('onNavigate: (workspace: AgencyNavigationTarget) => void'));

check('平台作业页使用扁平指标区而不是卡片式统计条',
  platform.includes('management-workspace-metrics')
  && platform.includes('<WorkspaceActionList')
  && platform.includes('data-role-journey="platform-operations"')
  && operationStyles.includes('.workspace-operation-list button[data-operation-action]')
  && operationStyles.includes('border-radius: 0;')
  && !platformSections.includes('rounded-md border border-line bg-white')
  && !platform.slice(platform.indexOf('function WorkspaceFrame')).includes('className="management-summary-strip"'));

check('三端主内容实现单层作业面、扁平指标和统一控件高度', [
  '.management-workspace-metrics',
  '.management-overview-layout',
  '.management-quick-actions',
  '.operator-workbench-main',
  '.operator-workbench-page-header',
  '.operator-low-frequency-menu > summary',
  'min-height: var(--zl-control-height);'
].every((token) => styles.includes(token)));

check('财税详情内联操作仍遵守桌面32px与触屏44px高度下限',
  styles.includes('.operator-workbench-v51 .operator-ticket-owner > button')
  && styles.includes('min-height: var(--zl-control-compact-height);')
  && styles.includes('@media (max-width: 767px)')
  && styles.includes('min-height: var(--zl-control-touch-height);'));

check('globals.css不在本轮继续增长', globals.trimEnd().split('\n').length <= 11291);

const failed = checks.filter((item) => !item.passed);
if (failed.length) {
  console.error('T86 three-console visual rebuild validation failed:');
  for (const item of failed) console.error(`- ${item.name}`);
  process.exit(1);
}

console.log(`T86 three-console visual rebuild validation passed: ${checks.length}/${checks.length}`);
