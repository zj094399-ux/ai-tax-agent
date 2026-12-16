import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const read = (relativePath) => fs.readFile(path.join(root, relativePath), 'utf8').catch(() => '');

const [layout, styles, foundation, agency, agencyApi, standardConfiguration, platform, alertCenter, inspectionDialog, operator, customer, e2e, globals] = await Promise.all([
  read('app/layout.tsx'),
  read('app/workspace-detail-system.css'),
  read('app/workspace-foundation.css'),
  read('src/components/admin/agency-server-workspace.tsx'),
  read('src/lib/agency-api.ts'),
  read('src/components/admin/agency-standard-configuration-center.tsx'),
  read('src/components/platform/platform-workspaces.tsx'),
  read('src/components/platform/platform-alert-center.tsx'),
  read('src/components/platform/platform-inspection-dialog.tsx'),
  read('src/components/workbench/operator-server-workspace.tsx'),
  read('src/components/client/customer-workspace.tsx'),
  read('e2e/t38-four-space-e2e.mjs'),
  read('app/globals.css')
]);

const checks = [];
const check = (name, passed) => checks.push({ name, passed: Boolean(passed) });

check('二级页面视觉进入独立样式层且不继续扩张globals.css',
  layout.includes("import './workspace-detail-system.css';")
  && styles.length > 0
  && globals.trimEnd().split('\n').length <= 11291);

check('详情系统提供统一内容宽度、40px表单控件和精确字体层级', [
  '--zl-detail-content-max: 1440px;',
  '--zl-detail-control-height: 40px;',
  '--zl-detail-section-title-size: 18px;',
  '--zl-detail-body-line-height: 22px;',
  'font-weight: 600;'
].every((token) => styles.includes(token)));

check('机构内页区分首页与详情并提供一致主作业面',
  agency.includes('data-page-kind={workspace === \'overview\' ? \'overview\' : \'detail\'}')
  && agency.includes('data-active-workspace={workspace}')
  && styles.includes('.management-console[data-console="agency"] .management-console-content[data-page-kind="detail"]'));

check('机构工作规则使用业务语言且技术历史仅在只读高级审计呈现',
  standardConfiguration.includes('标准服务流程')
  && standardConfiguration.includes('智能服务')
  && standardConfiguration.includes('data-governance-level="advanced-readonly"')
  && standardConfiguration.includes('aria-readonly="true"')
  && !standardConfiguration.includes('并发版本'));

check('平台13个页面由WorkspaceFrame区分概览与详情',
  platform.includes('data-page-kind={title === \'今日经营\' || hero ? \'overview\' : \'detail\'}')
  && platform.includes('management-detail-body')
  && styles.includes('.management-platform-workspace[data-page-kind="detail"]'));

check('二级导航与普通按钮统一为32、40、44px规格',
  styles.includes('.workspace-secondary-navigation button')
  && styles.includes('height: var(--zl-detail-control-height);')
  && styles.includes('.management-data-grid .management-button-secondary')
  && !styles.includes('height: 38px;'));

check('承载多行内容的告警行保留完整点击热区且不被40px按钮规则压缩',
  styles.includes('button:not(.management-customer-row):not([data-visual-role="row"])')
  && alertCenter.includes('data-visual-role="row"'));

check('沟通偏好存储未就绪前关闭业务调用并展示暂未开放',
  agencyApi.includes('loadAgencyRuntimeInfo')
  && agency.includes("state, setState] = useState<'loading' | 'ready' | 'unavailable' | 'error'>")
  && agency.includes("runtime.storage.toLowerCase().startsWith('postgres')")
  && agency.includes('客户沟通偏好暂未开放')
  && agency.includes("state === 'unavailable'"));

check('表单、筛选和对话框共享统一字段与动作区', [
  '.management-detail-field',
  '.management-detail-toolbar',
  '.management-detail-actions',
  '.management-detail-dialog',
  '.management-input'
].every((token) => styles.includes(token))
  && inspectionDialog.includes('management-detail-dialog')
  && inspectionDialog.includes('management-detail-field'));

check('多面板详情收敛为单一主表面和分割线分组', [
  '.management-detail-surface',
  '.management-panel',
  '.management-section-header',
  '.management-split-workspace',
  'box-shadow: none;'
].every((token) => styles.includes(token)));

check('数据列表统一表头、行高、状态和紧凑行操作', [
  '.management-data-grid',
  '.management-customer-row',
  'min-height: 56px;',
  'background: #f8fafc;',
  'height: var(--zl-control-compact-height);'
].every((token) => styles.includes(token)));

check('财税内页和低频详情使用同一详情排版系统',
  operator.includes('data-workspace-depth="detail"')
  && styles.includes('.operator-workbench-v51 [data-workspace-depth="detail"]')
  && styles.includes('.operator-operation-content'));

check('客户端抽屉、详情和输入区共享移动端触达与排版保护',
  customer.includes('data-workspace-depth="customer"')
  && styles.includes('.customer-service-layout[data-workspace-depth="customer"]')
  && styles.includes('.zl-workspace-overlay-panel')
  && styles.includes('max-height: 80vh;'));

check('浏览器回归逐个进入二级页并检查卡片深度、字体、按钮和溢出', [
  'deep workspace visual contract',
  'inner page buttons should use 32, 40 or 44px',
  'page should not expose nested card stacks',
  'platform-inner-',
  'agency-inner-',
  'operator-inner-',
  'customer-inner-'
].every((token) => e2e.includes(token)));

check('现有现代首页视觉保护仍保留',
  foundation.includes('.management-overview-hero')
  && foundation.includes('.operator-command-header')
  && foundation.includes('.customer-conversation-hero'));

const failed = checks.filter((item) => !item.passed);
if (failed.length) {
  console.error('T88 deep workspace visual validation failed:');
  for (const item of failed) console.error(`- ${item.name}`);
  process.exit(1);
}

console.log(`T88 deep workspace visual validation passed: ${checks.length}/${checks.length}`);
