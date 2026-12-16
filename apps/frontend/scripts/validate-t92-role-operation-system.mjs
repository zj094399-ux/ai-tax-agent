import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const read = (relativePath) => fs.readFile(path.join(root, relativePath), 'utf8').catch(() => '');

const [layout, styles, primitives, intelligence, platform, agencyOverview, agencyConfiguration, operator, customer, customerPanels, e2e, globals] = await Promise.all([
  read('app/layout.tsx'),
  read('app/workspace-operation-system.css'),
  read('src/components/workspace/workspace-operation-primitives.tsx'),
  read('src/components/workspace/workspace-intelligence.tsx'),
  read('src/components/platform/platform-workspaces.tsx'),
  read('src/components/admin/agency-overview-workspace.tsx'),
  read('src/components/admin/agency-standard-configuration-center.tsx'),
  read('src/components/workbench/operator-server-workspace.tsx'),
  read('src/components/client/customer-workspace.tsx'),
  read('src/components/client/customer-workspace-panels.tsx'),
  read('e2e/t38-four-space-e2e.mjs'),
  read('app/globals.css')
]);

const checks = [];
const check = (name, passed) => checks.push({ name, passed: Boolean(passed) });

check('第四轮组件层独立接入且globals.css不增长',
  layout.includes("import './workspace-operation-system.css';")
  && styles.length > 0
  && globals.trimEnd().split('\n').length <= 11291);

check('共享作业组件覆盖操作列表、状态反馈和提交停靠区', [
  'export function WorkspaceActionList',
  'export function WorkspaceOperationFeedback',
  'export function WorkspaceCommitDock',
  'data-operation-list',
  'data-operation-feedback',
  'data-operation-commit-dock'
].every((token) => primitives.includes(token)));

check('智能焦点升级为可解释作业驾驶舱', [
  'data-operation-cockpit',
  'operationStateLabel',
  'evidenceLabel',
  '今日建议',
  '当前状态'
].every((token) => intelligence.includes(token))
  && !intelligence.includes('系统归纳')
  && !intelligence.includes('规则与当前数据'));

check('平台首页移除重复深色经营卡并使用统一行动列表',
  !platform.includes('hero={<ManagementOverviewHero eyebrow="平台经营简报"')
  && platform.includes('<WorkspaceActionList')
  && platform.includes('data-role-journey="platform-operations"'));

check('机构首页把待办与快捷操作合并为角色行动列表',
  agencyOverview.includes('<WorkspaceActionList')
  && agencyOverview.includes('data-role-journey="agency-service"')
  && !agencyOverview.includes('management-action-grid'));

check('机构工作规则以单一提交停靠区表达保存与应用状态',
  agencyConfiguration.includes('<WorkspaceCommitDock')
  && agencyConfiguration.includes('data-role-journey="agency-rules-commit"')
  && !agencyConfiguration.includes('title="1. 保存当前设置"'));

check('财税复核选择优先且只在需要时输入说明',
  operator.includes('reviewDecisionReasonPresets')
  && operator.includes('data-selection-first="operator-review-decision"')
  && operator.includes("decision !== 'adopt' ?")
  && operator.includes('<WorkspaceCommitDock'));

check('客户服务台合并状态组件并将进度呈现为时间线',
  customer.includes('data-role-journey="customer-service"')
  && customer.includes('operationStateLabel=')
  && customerPanels.includes('data-component="progress-timeline"')
  && customerPanels.includes('customer-progress-step'));

check('组件视觉保持单层表面、明确状态和克制科技感', [
  '.workspace-operation-list',
  '.workspace-operation-feedback',
  '.workspace-commit-dock',
  '.customer-progress-step',
  'background-image: none;',
  'border-radius: 12px;',
  ':focus-visible'
].every((token) => styles.includes(token)));

check('操作组件覆盖桌面40px与移动44px触达',
  styles.includes('height: 40px;')
  && styles.includes('min-height: 44px;')
  && styles.includes('@media (max-width: 720px)'));

check('操作反馈和禁用原因具备辅助技术语义',
  primitives.includes('aria-live')
  && primitives.includes('role="status"')
  && primitives.includes('data-disabled-reason'));

check('四角色浏览器回归保护操作组件与选择优先', [
  'T92 role operation system contract',
  'data-operation-cockpit',
  'data-role-journey',
  'operation cards should expose at most one primary action',
  'operator review comment should be progressive disclosure',
  'progress-timeline'
].every((token) => e2e.includes(token)));

check('减少动效覆盖第四轮新增组件',
  styles.includes('@media (prefers-reduced-motion: reduce)')
  && styles.includes('.workspace-operation-system *'));

const failed = checks.filter((item) => !item.passed);
if (failed.length) {
  console.error('T92 role operation system validation failed:');
  for (const item of failed) console.error(`- ${item.name}`);
  process.exit(1);
}

console.log(`T92 role operation system validation passed: ${checks.length}/${checks.length}`);
