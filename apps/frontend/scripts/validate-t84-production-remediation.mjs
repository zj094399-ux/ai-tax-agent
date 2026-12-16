import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const read = (relativePath) => fs.readFile(path.join(root, relativePath), 'utf8');

const [styles, serviceTemplates, agency, standardConfiguration, creditCenter, platformCredit, platform, inspectionView, inspectionPreview, backend] = await Promise.all([
  read('app/workspace-foundation.css'),
  read('src/components/platform/platform-service-template-center.tsx'),
  read('src/components/admin/agency-server-workspace.tsx'),
  read('src/components/admin/agency-standard-configuration-center.tsx'),
  read('src/components/admin/organization-credit-center.tsx'),
  read('src/components/platform/platform-credit-center.tsx'),
  read('src/components/platform/platform-workspaces.tsx'),
  read('src/components/platform/platform-inspection-view.tsx'),
  read('src/components/platform/platform-inspection-preview.tsx'),
  read('../backend/server/index.js')
]);

const checks = [];
const check = (name, passed) => checks.push({ name, passed: Boolean(passed) });

check('统一工作台色彩与中文优先字体', [
  '--zl-brand: #246bfd;',
  '--zl-brand-soft: #eaf2ff;',
  '--zl-canvas: #f5f7fa;',
  '--zl-surface: #ffffff;',
  '--zl-ink: #1f2937;',
  '--zl-muted: #667085;',
  '--zl-line: #dde3ea;',
  '--zl-font-family: "PingFang SC", "Microsoft YaHei", system-ui, sans-serif;'
].every((token) => styles.toLowerCase().includes(token.toLowerCase())));

check('标题层级与三种按钮高度形成变量', [
  '--zl-title-page-size: 24px;',
  '--zl-title-section-size: 18px;',
  '--zl-title-item-size: 16px;',
  '--zl-control-compact-height: 32px;',
  '--zl-control-height: 40px;',
  '--zl-control-touch-height: 44px;'
].every((token) => styles.includes(token)));

check('移动端抽屉不超过80vh且客户顶部可换行', styles.includes('height: min(80vh, 680px);') && styles.includes('flex-wrap: wrap;'));
check('服务类型选择后绑定只读标准目标', [
  'label="服务类型"',
  'aria-readonly="true"',
  '标准服务目标',
  '当前方案'
].every((token) => serviceTemplates.includes(token)) && !serviceTemplates.includes('<textarea'));
check('团队负荷不把账号加载文案当成持久状态', !agency.includes('正在加载账号…'));
check('机构普通配置只展示业务字段且执行规则只读折叠', [
  '<details className="t84-advanced-audit"',
  '执行规则（只读）',
  '流程名称',
  '负责人与确认',
  '提醒与期限状态',
  '固定执行规则'
].every((token) => standardConfiguration.includes(token))
  && !standardConfiguration.includes('title="实现版本"')
  && !standardConfiguration.includes('Accounting Service'));
check('用户界面统一使用额度', !creditCenter.includes('积分'));
check('套餐与额度拆分为概览、额度调整、流水和账单', [
  "type BillingSection = 'overview' | 'adjustment' | 'ledger' | 'invoices'",
  "view={billingSection}",
  "view: 'overview' | 'adjustment' | 'ledger'"
].every((token) => `${platform}\n${platformCredit}`.includes(token)));
check('内部试点只在平台高级治理区呈现', platform.includes('data-governance-level="advanced"') && !platform.includes('title="内部试点"'));
check('PostgreSQL未迁移路由不再暴露内部技术文案', !backend.includes('当前功能尚未完成 PostgreSQL 原生迁移。') && backend.includes('暂未开放'));
check('平台巡检外壳沿用白色主作业面与统一40px按钮', [
  'bg-white',
  'h-11',
  'sm:h-10',
  'text-sm'
].every((token) => inspectionView.includes(token)) && !inspectionView.includes('py-2'));
check('四端巡检投影保留唯一页面主标题并去除旧灰色主面',
  inspectionPreview.includes('<h1 className="text-2xl font-semibold leading-8 text-ink">{title}</h1>')
  && inspectionPreview.includes('bg-white text-ink')
  && !inspectionPreview.includes('bg-canvas text-ink'));

const failed = checks.filter((item) => !item.passed);
if (failed.length) {
  console.error('T84 production remediation validation failed:');
  for (const item of failed) console.error(`- ${item.name}`);
  process.exit(1);
}

console.log(`T84 production remediation validation passed: ${checks.length}/${checks.length}`);
