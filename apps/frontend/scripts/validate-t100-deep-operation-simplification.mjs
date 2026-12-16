import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const root = new URL('../', import.meta.url);
const read = (path) => readFile(new URL(path, root), 'utf8');

const [agency, operator, customer, platform, controlSystem, e2e, packageJson] = await Promise.all([
  read('src/components/admin/agency-server-workspace.tsx'),
  read('src/components/workbench/operator-server-workspace.tsx'),
  read('src/components/client/customer-workspace.tsx'),
  read('src/components/platform/platform-workspaces.tsx'),
  read('app/workspace-control-system.css'),
  read('e2e/t38-four-space-e2e.mjs'),
  read('package.json')
]);

const checks = [];
const check = (name, passed) => checks.push({ name, passed: Boolean(passed) });

check('机构建议只出现在首页',
  !agency.includes("<AgencyWorkspaceIntelligence")
  && !agency.includes("!settingWorkspaces.has(workspace) ? <AgencyWorkspaceIntelligence"));

check('平台建议只出现在今日经营',
  !platform.includes("<PlatformWorkspaceIntelligence")
  && !platform.includes("title !== '设置概览' ? <PlatformWorkspaceIntelligence"));

check('财税推荐只标记在今日任务的实际事项行',
  operator.includes('operator-task-recommendation')
  && operator.includes("activeWorkspace === 'today' && item.key === filteredQueue[0]?.key")
  && !operator.includes('<OperatorWorkspaceIntelligence'));

check('客户无待办时对话区直接成为主体',
  customer.includes('currentTodo ? <WorkspaceIntelligenceBar')
  && !customer.includes('\n      <WorkspaceIntelligenceBar'));

check('客户账号状态不重复展示',
  (agency.match(/<Fact label="客户账号"/g) || []).length === 1);

check('客户账号低频操作收进单一入口',
  agency.includes('data-customer-account-actions')
  && agency.includes('<summary>账号操作</summary>'));

check('客户账号折叠入口关闭时明确隐藏操作',
  /\.management-row-action-menu:not\(\[open\]\)\s*>\s*div\s*\{[^}]*display:\s*none/.test(controlSystem));

check('客户阶段同一状态只突出一个主操作',
  agency.includes("action.danger ? 'danger' : index === 0 ? 'primary' : 'secondary'"));

check('机构恢复操作统一使用重新加载',
  !agency.includes('>重试</button>')
  && !/loadOwners\(\)[\s\S]{0,120}>重试<\/button>/.test(platform)
  && platform.includes('>重新加载</button>'));

check('浏览器回归覆盖内页精简', [
  'assertDeepOperationSimplification',
  'data-customer-account-actions',
  'agency-inner-guidance',
  'platform-inner-guidance',
  'operator-inner-guidance',
  'customer-idle-guidance'
].every((text) => e2e.includes(text)));

check('T100 保护测试接入前端预检',
  packageJson.includes('validate:t100-deep-operation-simplification')
  && /validate:t99-four-space-operation-consistency[^\n]+validate:t100-deep-operation-simplification/.test(packageJson));

const failed = checks.filter((item) => !item.passed);
if (failed.length) {
  console.error('T100 deep operation simplification validation failed:');
  for (const item of failed) console.error(`- ${item.name}`);
  process.exit(1);
}

assert.equal(failed.length, 0);
console.log(`T100 deep operation simplification validation passed: ${checks.length}/${checks.length}`);
