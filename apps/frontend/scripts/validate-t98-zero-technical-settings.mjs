import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const root = new URL('../', import.meta.url);
const read = (path) => readFile(new URL(path, root), 'utf8');

const [
  navigation,
  agency,
  agencySettings,
  creditCenter,
  knowledgeCenter,
  platformWorkspaces,
  detailStyles,
  packageJson
] = await Promise.all([
  read('src/components/workspace/workspace-navigation.ts'),
  read('src/components/admin/agency-server-workspace.tsx'),
  read('src/components/admin/agency-settings-home.tsx'),
  read('src/components/admin/organization-credit-center.tsx'),
  read('src/components/admin/agency-knowledge-center.tsx'),
  read('src/components/platform/platform-workspaces.tsx'),
  read('app/workspace-detail-system.css'),
  read('package.json')
]);

const checks = [];
const check = (name, passed) => checks.push({ name, passed: Boolean(passed) });

check('机构设置先进入配置向导',
  navigation.includes("'settings_home'")
  && /targets:\s*\['settings_home',\s*'ai',\s*'rules',\s*'knowledge',\s*'wecom',\s*'data'\]/.test(navigation)
  && navigation.includes("settings_home: '配置向导'"));

check('机构设置页不重复经营建议',
  !agency.includes("<AgencyWorkspaceIntelligence")
  && !agency.includes("!settingWorkspaces.has(workspace) ? <AgencyWorkspaceIntelligence"));

check('机构配置向导按四项业务任务引导', [
  '完成机构基础设置',
  '选择 AI 协助范围',
  '补充机构服务内容',
  '连接企业微信（可选）',
  '查看套餐、额度和客户收费'
].every((text) => agencySettings.includes(text)));

check('服务配置只展示业务方式和结果',
  agency.includes('AI 先准备，您确认后执行')
  && agency.includes('改为人工办理')
  && agency.includes('使用 AI 协助')
  && !agency.includes('停用建议')
  && !agency.includes('责任岗位已配置'));

check('企业微信先询问是否需要连接',
  agency.includes('是否需要连接企业微信？')
  && agency.includes('暂不连接')
  && agency.includes('开始连接')
  && agency.includes('data-wecom-setup'));

check('数据与收费常态页不提供刷新按钮',
  !creditCenter.includes('刷新额度')
  && !/OrganizationDataWorkspace[\s\S]*?>刷新<\/button>/.test(agency));

check('单人机构不展示无意义的人员额度配置',
  creditCenter.includes('staff.length === 1')
  && creditCenter.includes('单人机构无需分配人员额度'));

check('额度流水不暴露内部账号和原因代码',
  creditCenter.includes("actorUserId === 'system'")
  && creditCenter.includes("periodic_plan_grant: '套餐周期发放'")
  && !creditCenter.includes('（${actorUserId}）'));

check('服务内容空状态保持紧凑且先给可选内容',
  !knowledgeCenter.includes('min-h-[360px]')
  && knowledgeCenter.includes('先选一个常用示例，也可以导入已有资料'));

check('平台设置首页变成四步任务中心', [
  '完成平台基础设置',
  '设置机构页面',
  '管理服务标准',
  '查看本月内容',
  '发布通知'
].every((text) => platformWorkspaces.includes(text)));

check('平台安全保护和操作记录退出默认设置页',
  platformWorkspaces.includes('data-platform-settings-view="safety"')
  && platformWorkspaces.includes('data-platform-settings-view="history"')
  && detailStyles.includes('settings-task-list'));

check('T98保护测试接入前端预检', packageJson.includes('validate:t98-zero-technical-settings'));

const failed = checks.filter((item) => !item.passed);
if (failed.length) {
  console.error('T98 zero-technical settings validation failed:');
  for (const item of failed) console.error(`- ${item.name}`);
  process.exit(1);
}

assert.equal(failed.length, 0);
console.log(`T98 zero-technical settings validation passed: ${checks.length}/${checks.length}`);
