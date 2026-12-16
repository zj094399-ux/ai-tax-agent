import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const [operator, navigation, taskState, taskStateSummary, styles, browserE2e] = await Promise.all([
  read('src/components/workbench/operator-server-workspace.tsx'),
  read('src/components/workspace/workspace-navigation.ts'),
  read('src/components/workbench/task-state-v2.ts'),
  read('src/components/workbench/task-state-summary.tsx'),
  read('app/globals.css'),
  read('e2e/t38-four-space-e2e.mjs')
]);

const checks = [];

check('一级导航按 T84 收敛为四个任务入口', [
  "{ id: 'today', label: '今日任务', targets: ['today'] }",
  "{ id: 'review', label: '待复核', targets: ['ai_review'] }",
  "{ id: 'exception', label: '异常', targets: ['exceptions'] }",
  "{ id: 'all', label: '全部', targets: ['all'] }"
].every((token) => navigation.includes(token))
  && operator.includes('<WorkspacePrimaryNavigation'));

check('客户账套、交付结果、待执行事项和操作记录保留为二级入口', [
  "today: '今日任务'",
  "books: '客户账套'",
  "results: '交付结果'",
  "posting: '待执行事项'",
  "records: '操作记录'"
].every((token) => navigation.includes(token))
  && operator.includes('countForTarget'));

check('详情首屏明确展示当前唯一目标、核对重点和风险缺失项', [
  'TaskFocusSummary',
  'operator-task-focus',
  '当前要做',
  '必须核对',
  '风险与缺失'
].every((token) => operator.includes(token))
  && styles.includes('.operator-task-focus'));

check('多维状态的主操作文案来自共享状态解释层', [
  'taskPrimaryActionFromState',
  'waitingPrimaryAction',
  'stagePrimaryAction'
].every((token) => taskState.includes(token))
  && operator.includes('taskPrimaryActionFromState'));

check('服务端操作成功后重新读取任务事实',
  operator.includes('await action();')
  && operator.includes('await reload(true);'));

check('状态依据和审核历史默认折叠，异常状态仍保持可见', [
  'operator-task-state-details',
  '<details',
  '状态依据'
].every((token) => taskStateSummary.includes(token))
  && operator.includes('operator-history-details'));

check('客户工单回复降为次要动作，任一状态只突出一个主操作',
  operator.includes('data-action="ticket-reply" className="operator-secondary-button"')
  && operator.includes("!canReview && canRevise")
  && operator.includes("!canReview && !canRevise && canRequestPosting")
  && operator.includes("!request.canReview && request.canPost"));

check('高风险动作继续保留二次确认与执行前确认', [
  'reviewPostingRequest',
  'window.confirm',
  'operator-risk-confirm',
  '执行前确认'
].every((token) => operator.includes(token)));

check('整页滚动和列表分页边界保持不变', [
  'data-page-scroll="true"',
  'const queuePageSize = 4',
  'operator-queue-pagination'
].every((token) => operator.includes(token)));

check('真实浏览器验收覆盖三个桌面宽度、四个入口与唯一主操作', [
  '03-operator-1440x900.png',
  '03-operator-1366x768.png',
  '03-operator-1280x720.png',
  'operator primary navigation should expose the four T84 task entries',
  'a task detail should expose at most one visual primary action'
].every((token) => browserE2e.includes(token)));

const failed = checks.filter((item) => !item.passed);
if (failed.length) {
  console.error('T70 operator workflow simplification validation failed:');
  for (const item of failed) console.error(`- ${item.name}`);
  process.exit(1);
}

console.log(`T70 operator workflow simplification validation passed: ${checks.length}/${checks.length}`);

function read(relativePath) {
  return fs.readFile(path.join(root, relativePath), 'utf8');
}

function check(name, passed) {
  checks.push({ name, passed: Boolean(passed) });
}
