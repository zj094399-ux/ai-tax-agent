import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const root = process.cwd();
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');

const styles = read('app/globals.css');
const operator = read('src/components/workbench/operator-server-workspace.tsx');
const agency = read('src/components/admin/agency-server-workspace.tsx');
const agencyRules = read('src/components/admin/agency-standard-configuration-center.tsx');
const platformShell = read('src/components/platform/platform-workspace-shell.tsx');
const platformWorkspaces = read('src/components/platform/platform-workspaces.tsx');
const platformTemplates = read('src/components/platform/platform-service-template-center.tsx');
const platformKnowledge = read('src/components/platform/platform-knowledge-center.tsx');
const platformAnnouncements = read('src/components/platform/platform-announcement-center.tsx');
const platformRollouts = read('src/components/platform/platform-rollout-center.tsx');
const platformApi = read('src/lib/platform-api.ts');
const navigation = read('src/components/workspace/workspace-navigation.ts');

const checks = [];
const check = (name, passed) => checks.push({ name, passed });

check('机构后台导航按首页、企业客户、待确认、人员和设置分组', [
  "label: '首页'",
  "label: '企业客户'",
  "label: '待确认'",
  "label: '人员'",
  "label: '设置'"
].every((label) => navigation.includes(label))
  && agency.includes('<WorkspacePrimaryNavigation'));

check('平台后台导航按首页、机构、套餐额度、风险和设置分组', [
  "label: '首页'",
  "label: '机构'",
  "label: '套餐与额度'",
  "label: '风险'",
  "label: '平台设置'"
].every((label) => navigation.includes(label))
  && platformShell.includes('<WorkspacePrimaryNavigation'));

check('机构生命周期加载区分加载、失败和无数据状态', [
  'lifecycleLoading',
  'platformResourceErrorMessage',
  '机构账号状态暂时不可用'
].every((token) => platformWorkspaces.includes(token)));

check('平台原始接口错误转换为业务语言', platformWorkspaces.includes("message.includes('API_NOT_FOUND')"));

check('平台双人发布同时阻止创建人和提交人自行发布',
  platformKnowledge.includes('currentUserId')
  && platformKnowledge.includes('等待另一名管理员')
  && [platformAnnouncements, platformRollouts].every((source) => [
    'currentUserId',
    'selected.submittedBy === currentUserId',
    '等待另一名管理员'
  ].every((token) => source.includes(token)))
  && platformApi.includes('submittedBy?: string;'));

check('财税工作台完成全部核对后才允许提交', [
  'submitBlockedReason',
  'checkedItems.length === checkItems.length',
  '<WorkspaceCommitDock',
  'disabled: busy || !canSubmit || editing'
].every((token) => operator.includes(token)));

check('平台经营摘要在数据失败时不显示假零值', [
  "data.tenants.status === 'ready'",
  "data.operationsPending.status === 'ready'",
  "'暂不可用'"
].every((token) => platformWorkspaces.includes(token)));

check('业务服务使用无需培训的办理方式文案', agency.includes('改为人工办理') && agency.includes('使用 AI 协助') && !agency.includes('停用建议'));

check('机构工作规则提供明确的保存与应用操作，历史仅在只读审计呈现', [
  '保存设置',
  '确认应用',
  'data-governance-level="advanced-readonly"'
].every((token) => agencyRules.includes(token))
  && platformTemplates.includes('management-sticky-actions'));

check('按钮系统与固定操作栏具备统一可点击范围', [
  '.management-sticky-actions',
  '.management-section-action',
  'min-height: 40px',
  '.operator-review-actions',
  'position: sticky'
].every((token) => styles.includes(token)));

check('禁用按钮不会被悬停样式重新点亮', [
  '.management-button-primary:hover:not(:disabled)',
  '.management-button-secondary:hover:not(:disabled)',
  '.management-button-danger:hover:not(:disabled)'
].every((token) => styles.includes(token)));

const failed = checks.filter((item) => !item.passed);
if (failed.length) {
  console.error('T76 workspace usability validation failed:');
  for (const item of failed) console.error(`- ${item.name}`);
  process.exit(1);
}

console.log(`T76 workspace usability validation passed: ${checks.length}/${checks.length}`);
