import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const read = (relativePath) => fs.readFile(path.join(root, relativePath), 'utf8');

const [navigation, primitives, styles, layout, operator, agency, platform] = await Promise.all([
  read('src/components/workspace/workspace-navigation.ts'),
  read('src/components/workspace/workspace-shell-primitives.tsx'),
  read('app/workspace-foundation.css'),
  read('app/layout.tsx'),
  read('src/components/workbench/operator-server-workspace.tsx'),
  read('src/components/admin/agency-server-workspace.tsx'),
  read('src/components/platform/platform-workspace-shell.tsx')
]);

const checks = [];
const check = (name, passed) => checks.push({ name, passed: Boolean(passed) });

check('财税工作台固定为四个一级入口', exactLabels(navigation, 'operatorPrimaryNavigation', ['今日任务', '待复核', '异常', '全部']));
check('机构后台固定为五个一级入口', exactLabels(navigation, 'agencyPrimaryNavigation', ['首页', '企业客户', '待确认', '人员', '设置']));
check('平台运营固定为五个一级入口', exactLabels(navigation, 'platformPrimaryNavigation', ['首页', '机构', '套餐与额度', '风险', '平台设置']));

check('机构常用能力均有唯一业务入口', exactTargets(navigation, 'agencyPrimaryNavigation', [
  'overview', 'customers', 'team', 'data', 'risk', 'approvals', 'settings_home', 'ai', 'rules', 'knowledge', 'wecom'
]));
check('平台常用能力与高级治理均有唯一入口', exactTargets(navigation, 'platformPrimaryNavigation', [
  'overview', 'tenants', 'billing', 'channels', 'tenant_config', 'templates', 'knowledge', 'health', 'audit'
]));
check('财税低频能力仍可从二级入口到达', exactTargets(navigation, 'operatorPrimaryNavigation', [
  'today', 'ai_review', 'exceptions', 'all', 'books', 'results', 'posting', 'records'
]));

check('三个后台使用共享导航组件', [operator, agency, platform].every((source) => source.includes('<WorkspacePrimaryNavigation')));
check('共享导航区分一级和二级入口并保留当前页语义', [
  'data-navigation-level="primary"',
  'data-navigation-level="secondary"',
  "aria-current={active && (item.targets.length === 1 || !showSecondary) ? 'page' : undefined}",
  "aria-current={active ? 'page' : undefined}",
  'aria-label={ariaLabel}'
].every((token) => primitives.includes(token)));

check('基础组件覆盖页头、表面、状态、字段、列表、抽屉和弹窗', [
  'export function WorkspacePageHeader',
  'export function WorkspaceSurface',
  'export function WorkspaceState',
  'export function WorkspaceField',
  'export function WorkspaceList',
  'export function WorkspaceDrawer',
  'export function WorkspaceDialog'
].every((token) => primitives.includes(token)));

check('统一视觉变量覆盖颜色、间距、圆角、层级和动效', [
  '--zl-brand:', '--zl-canvas:', '--zl-surface:', '--zl-ink:', '--zl-muted:', '--zl-line:',
  '--zl-success:', '--zl-warning:', '--zl-danger:',
  '--zl-space-1:', '--zl-space-2:', '--zl-space-3:', '--zl-space-4:', '--zl-space-6:', '--zl-space-8:',
  '--zl-radius-control:', '--zl-radius-surface:', '--zl-shadow-surface:', '--zl-motion-fast:', '--zl-motion-normal:'
].every((token) => styles.includes(token)) && layout.includes("import './workspace-foundation.css';"));

check('共享控件具备44像素触达、焦点和减少动效保护', [
  'min-height: 44px;',
  ':focus-visible',
  '@media (prefers-reduced-motion: reduce)',
  'transition-duration: 0ms !important;'
].every((token) => styles.includes(token)) && [
  'trapOverlayFocus(event, panelRef.current)',
  'triggerRef.current?.focus()'
].every((token) => primitives.includes(token)));

check('工作区基础样式没有网格、持续动画或大面积光晕', !/(repeating-linear-gradient|animation:\s*[^;]*infinite|filter:\s*drop-shadow)/.test(styles));
check('基础组件文件保持小于500行', primitives.split('\n').length <= 500);

const failed = checks.filter((item) => !item.passed);
if (failed.length) {
  console.error('T84 foundation validation failed:');
  for (const item of failed) console.error(`- ${item.name}`);
  process.exit(1);
}

console.log(`T84 foundation validation passed: ${checks.length}/${checks.length}`);

function extractConstant(source, name) {
  const start = source.indexOf(`export const ${name}`);
  if (start < 0) return '';
  const next = source.indexOf('\nexport const ', start + 1);
  return source.slice(start, next < 0 ? source.length : next);
}

function exactLabels(source, name, expected) {
  const section = extractConstant(source, name);
  const actual = [...section.matchAll(/label:\s*'([^']+)'/g)].map((match) => match[1]);
  return JSON.stringify(actual) === JSON.stringify(expected);
}

function exactTargets(source, name, expected) {
  const section = extractConstant(source, name);
  const actual = [...section.matchAll(/targets:\s*\[([^\]]*)\]/g)]
    .flatMap((match) => [...match[1].matchAll(/'([^']+)'/g)].map((target) => target[1]));
  return actual.length === expected.length
    && new Set(actual).size === expected.length
    && expected.every((value) => actual.includes(value));
}
