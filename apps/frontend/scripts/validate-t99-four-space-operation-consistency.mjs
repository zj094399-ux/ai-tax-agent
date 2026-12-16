import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const root = new URL('../', import.meta.url);
const read = (path) => readFile(new URL(path, root), 'utf8');

const [
  layout,
  controls,
  controlStyles,
  managementPrimitives,
  agency,
  operator,
  operatorCredits,
  customer,
  conversation,
  platform,
  e2e,
  packageJson
] = await Promise.all([
  read('app/layout.tsx'),
  read('src/components/workspace/workspace-shell-primitives.tsx'),
  read('app/workspace-control-system.css'),
  read('src/components/workspace/management-workbench-primitives.tsx'),
  read('src/components/admin/agency-server-workspace.tsx'),
  read('src/components/workbench/operator-server-workspace.tsx'),
  read('src/components/workbench/operator-credit-summary.tsx'),
  read('src/components/client/customer-workspace.tsx'),
  read('src/components/client/client-conversation-panel.tsx'),
  read('src/components/platform/platform-workspaces.tsx'),
  read('e2e/t38-four-space-e2e.mjs'),
  read('package.json')
]);

const checks = [];
const check = (name, passed) => checks.push({ name, passed: Boolean(passed) });

check('四工作区共用按钮组件和规格',
  controls.includes('export function WorkspaceButton')
  && controls.includes("data-variant={variant}")
  && controls.includes("data-size={size}")
  && controlStyles.includes('.zl-workspace-button')
  && controlStyles.includes('var(--zl-control-height)')
  && controlStyles.includes('var(--zl-control-touch-height)')
  && layout.includes("import './workspace-control-system.css'"));

check('常用管理操作使用同一组件',
  managementPrimitives.includes('<WorkspaceButton')
  && agency.includes('data-action="agency-import-customers"')
  && agency.includes('data-action="agency-create-customer"')
  && agency.includes('variant="primary"')
  && platform.includes('data-action="platform-create-tenant"'));

check('机构客户列表只突出新增客户',
  /data-action="agency-import-customers"[\s\S]{0,220}variant="secondary"/.test(agency)
  && /data-action="agency-create-customer"[\s\S]{0,220}variant="primary"/.test(agency));

check('财税顶部不再重复异常入口',
  !operator.includes('operator-overdue-action')
  && operator.includes('data-action="operator-notifications"')
  && operatorCredits.includes('>额度<')
  && !operatorCredits.includes('我的任务额度'));

check('财税队列只保留情境筛选',
  !operator.includes("['all', `待处理")
  && !operator.includes("['review', `待审核")
  && !operator.includes("['exception', `异常")
  && operator.includes("['receipt', `待回执"));

check('客户端进度入口不重复',
  !conversation.includes("label: '查询进度'")
  && !conversation.includes('onShowProgress')
  && customer.includes('currentTodo ? <WorkspaceIntelligenceBar')
  && customer.includes('actions={[')
  && !customer.includes("label: '查看最新进度'"));

check('客户端高频操作使用统一按钮', [
  'customer-handoff',
  'customer-upload',
  'customer-send'
].every((action) => new RegExp(`<WorkspaceButton[\\s\\S]{0,180}data-action="${action}"`, 'm').test(conversation))
  && (conversation.match(/<WorkspaceButton/g) || []).length >= 5);

check('平台常态页不提供手动刷新状态',
  !platform.includes('>刷新状态</button>')
  && platform.includes('机构账号状态暂时不可用')
  && platform.includes('>重新加载</WorkspaceButton>'));

check('真实浏览器验收覆盖本轮一致性', [
  'assertFourSpaceControlConsistency',
  'agency-import-customers',
  'agency-create-customer',
  'operator-notifications',
  'customer-progress',
  'platform-create-tenant'
].every((text) => e2e.includes(text)));

check('T99保护测试接入前端预检',
  packageJson.includes('validate:t99-four-space-operation-consistency')
  && /validate:t98-zero-technical-settings[^\n]+validate:t99-four-space-operation-consistency/.test(packageJson));

const failed = checks.filter((item) => !item.passed);
if (failed.length) {
  console.error('T99 four-space operation consistency validation failed:');
  for (const item of failed) console.error(`- ${item.name}`);
  process.exit(1);
}

assert.equal(failed.length, 0);
console.log(`T99 four-space operation consistency validation passed: ${checks.length}/${checks.length}`);
