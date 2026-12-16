import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const read = (relativePath) => fs.readFile(path.join(root, relativePath), 'utf8').catch(() => '');

const [layout, styles, guidance, platform, platformIntelligence, platformConfig, agency, agencyIntelligence, operator, customer, customerPanels, e2e, globals] = await Promise.all([
  read('app/layout.tsx'),
  read('app/workspace-intelligence-system.css'),
  read('src/components/workspace/workspace-intelligence.tsx'),
  read('src/components/platform/platform-workspaces.tsx'),
  read('src/components/platform/platform-overview-state.ts'),
  read('src/components/platform/platform-tenant-configuration-center.tsx'),
  read('src/components/admin/agency-server-workspace.tsx'),
  read('src/components/admin/agency-overview-workspace.tsx'),
  read('src/components/workbench/operator-server-workspace.tsx'),
  read('src/components/client/customer-workspace.tsx'),
  read('src/components/client/customer-workspace-panels.tsx'),
  read('e2e/t38-four-space-e2e.mjs'),
  read('app/globals.css')
]);

const checks = [];
const check = (name, passed) => checks.push({ name, passed: Boolean(passed) });

check('独立智能视觉层已接入且globals.css不增长',
  layout.includes("import './workspace-intelligence-system.css';")
  && styles.length > 0
  && globals.trimEnd().split('\n').length <= 11291);

check('共享今日建议只使用确定性规则和当前状态',
  guidance.includes('export function WorkspaceIntelligenceBar')
  && guidance.includes('data-intelligence-source="deterministic"')
  && guidance.includes('今日建议')
  && guidance.includes("evidenceLabel = '当前状态'")
  && !guidance.includes('置信度'));

check('四端均使用同一智能焦点语言',
  !platform.includes('<PlatformWorkspaceIntelligence')
  && platformIntelligence.includes('platformQueueState')
  && !agency.includes('<AgencyWorkspaceIntelligence')
  && agencyIntelligence.includes('agencyActionQueue(metrics)')
  && operator.includes('operator-task-recommendation')
  && customer.includes('<WorkspaceIntelligenceBar'));

check('平台品牌配置改为主题色和欢迎语选择优先',
  platformConfig.includes('brandTonePresets')
  && platformConfig.includes('welcomeMessagePresets')
  && platformConfig.includes('data-selection-first="branding"')
  && platformConfig.includes('<WorkspaceChoicePresets'));

check('客户异议先选择常见原因且仅其他原因出现文本框',
  customerPanels.includes('customerDisputeReasonPresets')
  && customerPanels.includes('data-selection-first="customer-dispute"')
  && customerPanels.includes("showCustomReason ?")
  && customerPanels.includes('<WorkspaceChoicePresets'));

check('机构端把经营状态转换为可执行建议和快捷入口',
  agencyIntelligence.includes('actions.length ? <WorkspaceActionList')
  && agencyIntelligence.includes('customerNeedsAttention')
  && agencyIntelligence.includes('onNavigate'));

check('财税端推荐标记使用真实队列且保留人工办理确认',
  operator.includes("item.key === filteredQueue[0]?.key")
  && operator.includes('operator-task-recommendation')
  && operator.includes('data-action="manual-receipt-review"'));

check('客户端智能焦点直接映射待办、确认和进度',
  customer.includes('customerGuidance')
  && customer.includes('data-guidance-space="customer"')
  && customer.includes('currentTodo.action'));

check('智能视觉使用克制色板、精确层级和非渐变主表面', [
  '--zl-intelligence:',
  '--zl-intelligence-soft:',
  '.workspace-intelligence-bar',
  '.workspace-intelligence-signal',
  '.workspace-choice-presets',
  '.workspace-choice-preset',
  'background-image: none;'
].every((token) => styles.includes(token)));

check('智能操作继续使用32、40、44px和清晰焦点',
  styles.includes('height: 40px;')
  && styles.includes('min-height: 44px;')
  && styles.includes('height: 32px;')
  && styles.includes(':focus-visible'));

check('禁用状态不伪装主操作且提供原因语义',
  styles.includes(':disabled')
  && styles.includes('[data-disabled-reason]')
  && styles.includes('cursor: not-allowed;'));

check('浏览器回归保护智能焦点、选择优先和移动端无溢出', [
  'AI SaaS refinement contract',
  'data-intelligence-source',
  'selection-first controls should be available',
  'intelligence bar should not overflow',
  'customer-dispute-preset'
].every((token) => e2e.includes(token)));

check('减少动效覆盖新增智能组件',
  styles.includes('@media (prefers-reduced-motion: reduce)')
  && styles.includes('.workspace-intelligence-bar *'));

check('机构首页只有一个决策焦点且不重复旧经营简报',
  styles.includes('.management-console[data-console="agency"] .management-console-main > .workspace-intelligence-bar + .management-console-content > .management-workspace > .management-overview-hero')
  && styles.includes('display: none;'));

const failed = checks.filter((item) => !item.passed);
if (failed.length) {
  console.error('T91 AI SaaS refinement validation failed:');
  for (const item of failed) console.error(`- ${item.name}`);
  process.exit(1);
}

console.log(`T91 AI SaaS refinement validation passed: ${checks.length}/${checks.length}`);
