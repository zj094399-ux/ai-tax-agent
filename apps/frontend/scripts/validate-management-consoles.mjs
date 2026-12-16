import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const [agency, navigation, navigationPrimitives, platformShell, platformWorkspaces, platformPlanManager, platformCreditCenter, platformApi, authBoundary, styles, browserE2e, announcements, rollouts, suppliers, externalGovernance, alertCenter] = await Promise.all([
  read('src/components/admin/agency-server-workspace.tsx'),
  read('src/components/workspace/workspace-navigation.ts'),
  read('src/components/workspace/workspace-shell-primitives.tsx'),
  read('src/components/platform/platform-workspace-shell.tsx'),
  read('src/components/platform/platform-workspaces.tsx'),
  read('src/components/platform/platform-plan-manager.tsx'),
  read('src/components/platform/platform-credit-center.tsx'),
  read('src/lib/platform-api.ts'),
  read('src/components/auth/authenticated-task-os-shell.tsx'),
  read('app/globals.css'),
  read('e2e/t38-four-space-e2e.mjs'),
  read('src/components/platform/platform-announcement-center.tsx'),
  read('src/components/platform/platform-rollout-center.tsx'),
  read('src/components/platform/platform-supplier-governance-center.tsx'),
  read('src/components/platform/platform-external-governance-center.tsx'),
  read('src/components/platform/platform-alert-center.tsx')
]);
const checks = [];

check('机构与平台后台使用同一套浅色管理控制台视觉作用域', [
  'management-console',
  'management-console-rail',
  'management-console-main'
].every((token) => agency.includes(token) && platformShell.includes(token) && styles.includes(`.${token}`))
  && navigationPrimitives.includes('management-console-nav-item')
  && styles.includes('.management-console-nav-item'));

check('两个后台使用浏览器整页滚动，不用主要内容局部纵向滚动',
  !agency.includes('h-[calc(100vh')
  && !agency.includes('overflow-y-auto')
  && !platformShell.includes('h-[calc(100vh')
  && !platformShell.includes('overflow-hidden md:grid-cols')
  && styles.includes('.management-console-main')
  && styles.includes('overflow: visible'));

check('机构后台收敛业务设置、知识规则并突出机构名称', [
  'CustomerWorkspace', 'TeamWorkspace', 'RiskWorkspace', 'ApprovalWorkspace', 'BillingWorkspace', 'AiWorkspace', 'AgencyKnowledgeAndRulesWorkspace',
  'currentBootstrap.organization.name'
].every((token) => agency.includes(token)));

check('平台后台使用经营运营导向并增加受控配置入口', [
  "label: '首页'", "label: '机构'", "label: '套餐与额度'", "label: '风险'", "label: '平台设置'",
  "tenants: '机构管理'", "billing: '套餐与额度'", "channels: '连接与风险'",
  "imports: '外部服务与政策'", "tenant_config: '机构页面'", "templates: '服务标准'", "knowledge: '财税知识'", "health: '通知'", "audit: '设置概览'"
].every((token) => navigation.includes(token))
  && platformShell.includes('<WorkspacePrimaryNavigation')
  && !platformShell.includes('workspacePreviewItems')
  && !platformShell.includes('工作界面'));

check('平台运营主导航不再暴露技术管理入口', [
  'AI 管理', '渠道管理', '数据导入', '系统状态'
].every((token) => !platformShell.includes(`label: '${token}'`)));

check('今日经营首页只展示真实机构与运营数据', [
  '机构总数',
  '企业客户',
  '待跟进机构',
  '运营待办',
  'governancePending'
].every((token) => platformWorkspaces.includes(token))
  && !platformWorkspaces.includes('GMV'));

check('平台设置操作记录支持每页八条的完整分页', [
  'loadPlatformAuditHistory',
  'auditPage',
  '每页 8 条',
  '查看',
  '重要操作',
  '所有操作',
  '上一页',
  '下一页'
].every((token) => platformWorkspaces.includes(token))
  && platformApi.includes('const pageSize = 500')
  && platformApi.includes("'/api/platform/audit/list', { page, pageSize }"));

check('机构运营支持名称搜索、状态筛选和明确空状态', [
  '搜索机构名称',
  '全部状态',
  '没有符合条件的机构',
  '清除筛选'
].every((token) => platformWorkspaces.includes(token)));

check('机构详情集中展示生命周期、额度、服务能力和客户聚合信息', [
  '机构概况',
  '首发开放状态',
  '服务额度',
  '企业客户概览',
  '服务能力',
  '不代表自动执行'
].every((token) => platformWorkspaces.includes(token)));

check('首发开放状态严格使用五家机构与五名财税人员的受限基线', [
  '首发开放',
  '5 家',
  '5 名',
  '运行中的机构占用首发名额'
].every((token) => platformWorkspaces.includes(token)));

check('机构后台提供当前账号与真实账号切换入口', [
  'currentBootstrap.currentUser',
  'WorkspaceAccountSettings',
  'logoutCurrentSession'
].every((token) => agency.includes(token)));

check('管理后台不向业务用户展示 Agent 英文标签',
  !/['"`][^'"`\n]*\bAgent\b[^'"`\n]*['"`]/.test(agency)
  && !/['"`][^'"`\n]*\bAgent\b[^'"`\n]*['"`]/.test(platformWorkspaces));

check('机构冻结与删除使用生命周期确认弹窗说明影响范围并防止重复提交',
  !platformShell.includes('window.confirm')
  && platformWorkspaces.includes('<dialog')
  && platformWorkspaces.includes('aria-labelledby="organization-lifecycle-title"')
  && platformWorkspaces.includes('影响范围')
  && platformWorkspaces.includes('冻结后普通成员无法登录')
  && platformWorkspaces.includes('确认冻结机构')
  && platformWorkspaces.includes('lifecycleBusy')
  && agency.includes('window.confirm'));

check('平台机构详情默认只展示企业客户聚合数量，不渲染企业客户名称列表',
  !platformWorkspaces.includes('tenant.enterprises.map(')
  && platformWorkspaces.includes('当前仅展示聚合数量'));

check('商业化工作区区分套餐、额度、真实账单、收款和续费事实', [
  '本期账单',
  '收入核对',
  '续费提醒',
  '已登记账单',
  '已记录收款'
].every((token) => platformWorkspaces.includes(token))
  && ['套餐维护', '套餐名称', '适用机构', 'Plus', 'Pro Max'].every((token) => platformPlanManager.includes(token))
  && ['当前套餐', '固定额度补充', '确认补充'].every((token) => platformCreditCenter.includes(token)));

check('正式商业化界面不再展示测试占位或未接入解释', [
  '订单数据源未接入',
  '退款与补偿数据源未接入',
  '功能解释',
  '演示套餐'
].every((token) => !platformWorkspaces.includes(token) && !platformPlanManager.includes(token) && !platformCreditCenter.includes(token)));

check('套餐、额度、账单和收款变更均提供影响确认并等待服务端刷新', [
  '确认登记账单',
  '确认登记收款',
  'await onBillingUpsert'
].every((token) => platformWorkspaces.includes(token))
  && platformPlanManager.includes('确认保存套餐')
  && platformPlanManager.includes('await onReload')
  && platformCreditCenter.includes('确认向该机构补充')
  && platformCreditCenter.includes('await Promise.all([load(), onReload()])'));

check('商业化前端复用正式账单接口且不展示技术额度',
  platformWorkspaces.includes('登记账单')
  && platformWorkspaces.includes('登记收款')
  && !platformWorkspaces.includes('服务能力额度'));

check('服务质量使用真实办理记录并区分未接入指标', [
  '服务处理记录',
  '办理记录',
  '办理完成率',
  '转人工',
  '办理失败',
  '客户服务时效数据暂未接入',
  '满意度数据源未接入',
  'resource={data.agentQuality}'
].every((token) => platformWorkspaces.includes(token)));

check('服务质量不向运营人员暴露技术运行字段', [
  '平均耗时',
  'P95',
  '模型',
  '调用量'
].every((token) => !platformWorkspaces.includes(`>${token}<`)));

check('风险中心使用服务端正式运行告警和不可变处置记录', [
  'data.operationalAlerts',
  "item.status === 'open'",
  "item.status === 'acknowledged'",
  "item.severity === 'critical'"
].every((token) => platformWorkspaces.includes(token))
  && [
    '认领告警',
    '转交处理',
    '关闭告警',
    '重新打开',
    '处置记录'
  ].every((token) => alertCenter.includes(token))
  && platformApi.includes("platformRequest('/api/alerts/list'"));

check('机构列表、详情、汇总和筛选统一使用生命周期状态',
  platformWorkspaces.includes('tenantLifecycleState(tenant)')
  && platformWorkspaces.includes("['frozen', '已冻结']")
  && platformWorkspaces.includes("['pending_deletion', '待删除']")
  && platformWorkspaces.includes('platformOrganizationLifecycleTone'));

check('风险中心诚实展示外部告警与集中日志启用状态',
  alertCenter.includes('外部告警服务未启用')
  && alertCenter.includes('运行记录服务未启用')
  && alertCenter.includes('不代表外部通知已经送达')
  && !alertCenter.includes('通知已发送'));

check('外部服务与政策使用真实就绪状态并隐藏技术标识', [
  '智能处理服务',
  '票据识别服务',
  '文件存储服务',
  '企业消息服务',
  '安全禁用',
  '待生产验证',
  '服务异常'
].every((token) => externalGovernance.includes(token) || suppliers.includes(token))
  && platformWorkspaces.includes('readinessResource={data.readiness}')
  && !externalGovernance.includes('MODEL_PROBE_REQUIRED')
  && !externalGovernance.includes('CENTRAL_LOGGING_PROVIDER'));

check('平台规则只允许恢复安全要求并要求二次确认', [
  'data.policies',
  '系统安全保护',
  '恢复安全要求',
  '确认恢复安全要求',
  'await onPolicyRestore'
].every((token) => platformWorkspaces.includes(token))
  && platformShell.includes('updatePlatformPolicies')
  && platformApi.includes('/api/platform/policies/upsert'));

check('P2 公告、灰度和供应商治理使用服务端事实并保留独立发布边界',
  platformApi.includes('/api/platform/announcements/save-draft')
  && platformApi.includes('/api/platform/rollouts/save-draft')
  && platformApi.includes('/api/platform/suppliers/upsert')
  && announcements.includes('等待另一名管理员发布')
  && announcements.includes('另一名平台管理员')
  && rollouts.includes('不会启用外部服务')
  && rollouts.includes('正式账务')
  && suppliers.includes('非财务确认')
  && !announcements.includes('localStorage.setItem')
  && !rollouts.includes('localStorage.setItem')
  && !suppliers.includes('localStorage.setItem'));

check('公告独立发布失败按服务端错误码显示明确业务提示',
  announcements.includes("import { AgencyApiError } from '@/lib/agency-api'")
  && announcements.includes('error instanceof AgencyApiError')
  && announcements.includes("error.code === 'ANNOUNCEMENT_SELF_PUBLISH_FORBIDDEN'")
  && announcements.includes('请由另一名平台管理员完成审核和发布')
  && rollouts.includes("import { AgencyApiError } from '@/lib/agency-api'")
  && rollouts.includes('error instanceof AgencyApiError')
  && rollouts.includes("error.code === 'ROLLOUT_SELF_PUBLISH_FORBIDDEN'")
  && rollouts.includes('请由另一名平台管理员完成审核和发布'));

check('加载、空状态、失败重试和无权限状态完整',
  agency.includes('正在加载经营数据')
  && agency.includes('重新加载')
  && agency.includes('暂无')
  && platformWorkspaces.includes('ResourceError')
  && platformWorkspaces.includes('EmptyState')
  && authBoundary.includes('没有访问此工作区的权限'));

check('管理台数据列表在窄桌面宽度下允许换行而不制造页面横向滚动',
  styles.includes('.management-data-grid')
  && styles.includes('min-width: 0')
  && browserE2e.includes('assertNoHorizontalOverflow(adminPage)')
  && browserE2e.includes('assertNoHorizontalOverflow(platformPage)'));

check('共享管理台状态色使用浅底、克制边框且普通文字满足 AA 对比度',
  [
    '--console-brand: #2f7df6',
    '--console-brand-soft: #eef5ff',
    '--console-ink: #172033',
    '--console-muted: #667085',
    '--console-line: #e7edf5'
  ].every((token) => styles.includes(token))
  && contrast('#667085', '#ffffff') >= 4.5);

const failed = checks.filter((item) => !item.passed);
if (failed.length) {
  console.error('Management console validation failed:');
  for (const item of failed) console.error(`- ${item.name}`);
  process.exit(1);
}

console.log(`Management console validation passed: ${checks.length}/${checks.length}`);

function read(relativePath) {
  return fs.readFile(path.join(root, relativePath), 'utf8');
}

function check(name, passed) {
  checks.push({ name, passed: Boolean(passed) });
}

function contrast(foreground, background) {
  const foregroundLuminance = luminance(foreground);
  const backgroundLuminance = luminance(background);
  return (Math.max(foregroundLuminance, backgroundLuminance) + 0.05)
    / (Math.min(foregroundLuminance, backgroundLuminance) + 0.05);
}

function luminance(hex) {
  const channels = hex.match(/[0-9a-f]{2}/gi).map((value) => {
    const channel = Number.parseInt(value, 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}
