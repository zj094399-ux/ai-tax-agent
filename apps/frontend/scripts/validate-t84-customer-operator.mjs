import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const [customer, customerPanels, conversation, operator, styles, e2e] = await Promise.all([
  read('src/components/client/customer-workspace.tsx'),
  read('src/components/client/customer-workspace-panels.tsx'),
  read('src/components/client/client-conversation-panel.tsx'),
  read('src/components/workbench/operator-server-workspace.tsx'),
  read('app/workspace-foundation.css'),
  read('e2e/t38-four-space-e2e.mjs')
]);
const customerUi = `${customer}\n${customerPanels}`;

const checks = [];
const check = (name, passed) => checks.push({ name, passed: Boolean(passed) });

check('客户首屏只保留对话和一个我的待办摘要', [
  'customer-service-layout',
  'customer-current-todo',
  '我的待办',
  'data-action="customer-open-todos"',
  'data-action="customer-open-progress"'
].every((token) => customer.includes(token)));
check('待办和服务进度使用共享抽屉而非常驻长侧栏',
  customerPanels.includes('<WorkspaceDrawer')
  && customer.includes("activePanel === 'todos'")
  && customer.includes("activePanel === 'progress'")
  && !customer.includes('id="customer-progress" className="space-y-4"'));
check('补资料和确认结果仍可在待办抽屉完成', [
  'data-action="customer-upload-replacement"',
  'data-action="customer-confirm"',
  'data-action="customer-dispute"'
].every((token) => customerUi.includes(token)));
check('客户从对话直接上传且服务进度不切页',
  !conversation.includes('onShowProgress')
  && customer.includes('data-action="customer-open-progress"')
  && conversation.includes('fileInputRef.current?.click()')
  && /function showProgress\(\)\s*{\s*setActivePanel\('progress'\);\s*}/.test(customer));
check('客户移动端默认单列并使用底部抽屉', [
  '@media (max-width: 767px)',
  '.customer-service-layout',
  '.customer-service-actions',
  '.zl-workspace-overlay[data-kind="drawer"] .zl-workspace-overlay-panel'
].every((token) => styles.includes(token)));

check('财税首屏保留当前重点、必要资料和唯一主要操作', [
  'operator-task-focus',
  '当前要做',
  '必须核对',
  'operator-operation-content'
].every((token) => operator.includes(token)));
check('财税详细状态、历史和辅助信息统一按需展开', [
  'operator-more-details',
  '<summary>更多详情</summary>',
  'TaskStateSummary'
].every((token) => operator.includes(token)));
check('浏览器验收覆盖客户抽屉、两步待办和财税详情折叠', [
  'customer-open-todos',
  'customer-open-progress',
  'customer todo should be reachable within two primary clicks',
  'operator-more-details'
].every((token) => e2e.includes(token)));
check('客户主容器和抽屉组件均低于 500 行',
  customer.split('\n').length < 500 && customerPanels.split('\n').length < 500);

const failed = checks.filter((item) => !item.passed);
if (failed.length) {
  console.error('T84 customer/operator validation failed:');
  for (const item of failed) console.error(`- ${item.name}`);
  process.exit(1);
}
console.log(`T84 customer/operator validation passed: ${checks.length}/${checks.length}`);

function read(relativePath) {
  return fs.readFile(path.join(root, relativePath), 'utf8');
}
