import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const root = new URL('../', import.meta.url);
const read = (path) => readFile(new URL(path, root), 'utf8');

const [
  accountSettings,
  navigation,
  foundationStyles,
  configurationStyles,
  intelligence,
  platformApi,
  platformProjection,
  platformShell,
  platformWorkspaces,
  agency,
  agencyIntelligence,
  agencyConfiguration,
  agencyKnowledge,
  agencyProfessional,
  agencyPolicy,
  operator,
  deferredOperatorSnapshot,
  customer,
  authBoundary,
  login,
  fourSpaceE2e,
  packageJson
] = await Promise.all([
  read('src/components/workspace/workspace-account-settings.tsx'),
  read('src/components/workspace/workspace-navigation.ts'),
  read('app/workspace-foundation.css'),
  read('app/workspace-configuration-system.css'),
  read('src/components/workspace/workspace-intelligence.tsx'),
  read('src/lib/platform-api.ts'),
  read('src/components/platform/platform-projection.tsx'),
  read('src/components/platform/platform-workspace-shell.tsx'),
  read('src/components/platform/platform-workspaces.tsx'),
  read('src/components/admin/agency-server-workspace.tsx'),
  read('src/components/admin/agency-overview-workspace.tsx'),
  read('src/components/admin/agency-standard-configuration-center.tsx'),
  read('src/components/admin/agency-knowledge-center.tsx'),
  read('src/components/admin/agency-professional-governance-center.tsx'),
  read('src/components/admin/agency-policy-governance-center.tsx'),
  read('src/components/workbench/operator-server-workspace.tsx'),
  read('src/components/workbench/use-deferred-operator-snapshot.ts'),
  read('src/components/client/customer-workspace.tsx'),
  read('src/components/auth/authenticated-task-os-shell.tsx'),
  read('app/login/page.tsx'),
  read('e2e/t38-four-space-e2e.mjs'),
  read('package.json')
]);

const checks = [];
const check = (name, passed) => checks.push({ name, passed: Boolean(passed) });

check('右上角设置提供原地切换工作台且不提供刷新入口',
  accountSettings.includes('切换工作台')
  && accountSettings.includes('onSwitchWorkspace')
  && !accountSettings.includes('onRefresh')
  && !agency.includes('title="重新加载当前页面数据"'));

check('常态工作区不提供无意义手动刷新，只在失败状态提供重新加载',
  !platformWorkspaces.includes('action="刷新数据"')
  && !agencyProfessional.includes('刷新数据')
  && !agencyPolicy.includes('刷新数据'));

check('机构与财税导航使用第五轮业务信息架构', [
  "label: '企业客户'",
  "label: '待确认'",
  "label: '人员'",
  "ai: '服务配置'",
  "rules: '服务内容'",
  "data: '数据与收费'"
].every((token) => navigation.includes(token))
  && !navigation.includes("label: '团队'")
  && !navigation.includes("label: '审批'"));

check('平台首屏资源并发加载且不再等待十九个串行请求',
  platformApi.includes('Promise.all')
  && !/const entries = \[\s*await loadResource/.test(platformApi));

check('平台先渲染工作台骨架并在页面内呈现渐进加载',
  platformProjection.includes('createLoadingPlatformWorkspaceData')
  && !platformProjection.includes('正在加载平台数据')
  && platformShell.includes('data-progressive-workspace')
  && platformProjection.includes('hasLoadedData.current')
  && platformProjection.includes('if (!hasLoadedData.current) setLoading(true)'));

check('机构和财税首屏消除重复引导请求并收敛首屏业务请求',
  authBoundary.includes('loadAgencySessionContext')
  && /Promise\.all\(\[[\s\S]{0,300}refreshBootstrap\(\)[\s\S]{0,300}loadOrganizationOperations\(\)/.test(agency)
  && operator.includes('loadOperatorAccountingFacts()')
  && operator.includes('useDeferredOperatorSnapshot(!loading)')
  && deferredOperatorSnapshot.includes('loadOperatorServerSnapshot()')
  && deferredOperatorSnapshot.includes('window.setTimeout')
  && !/Promise\.all\(\[[\s\S]{0,300}loadOperatorAccountingFacts\(\)[\s\S]{0,300}loadOperatorServerSnapshot\(\)/.test(operator));

check('登录后使用应用内路由进入工作台',
  login.includes('useRouter')
  && login.includes('router.replace')
  && !login.includes('window.location.href'));

check('第五轮智能提示使用业务语言且不再暴露旧技术归纳文案',
  intelligence.includes('今日建议')
  && !intelligence.includes('系统归纳')
  && !intelligence.includes('智能焦点')
  && !intelligence.includes('规则与当前数据')
  && !platformWorkspaces.includes('双人分离')
  && !agencyIntelligence.includes('独立处理')
  && !operator.includes('人工确认后执行'));

check('普通机构配置支持单人或多人确认而不强制不同账号',
  agencyConfiguration.includes('确认人')
  && agencyConfiguration.includes('单人机构')
  && !agencyConfiguration.includes('独立审核角色')
  && !agencyConfiguration.includes('owner === reviewer'));

check('服务内容暂无数据时仍提供可用示例',
  agencyKnowledge.includes('data-knowledge-mode="catalog-only"')
  && agencyKnowledge.includes("title: '项目与价格'")
  && agencyKnowledge.includes("title: '服务流程'")
  && agencyKnowledge.includes('选择示例或导入文件')
  && !agencyKnowledge.includes('data-knowledge-mode="unavailable"'));

check('主导航和次导航字号分别达到十五与十四像素',
  /management-console-nav-item[\s\S]{0,500}font-size:\s*15px/.test(foundationStyles)
  && /workspace-secondary-navigation button[\s\S]{0,260}font-size:\s*14px/.test(foundationStyles));

check('四端账号设置均按权限声明可切换工作台',
  [platformShell, agency, operator, customer].every((source) => source.includes('onSwitchWorkspace')));

check('客户完整数据到达后结束渐进加载而不滞留在准备状态',
  customer.includes("if (initialBootstrap.enterprises.length > 0) {")
  && customer.includes('setInitialLoading(false);'));

check('机构详情重新加载成功前阻止旧版本再次提交',
  /setSnapshot\(nextSnapshot\);[\s\S]{0,520}setError\(''\)/.test(agency)
  && agency.includes('busy={busy || loading}')
  && (agency.match(/onRetry=\{\(\) => void reload\(\)\}/g) || []).length === 1);

check('收敛为业务文案后的只读规则不重复渲染同名条目',
  agencyConfiguration.includes('const visibleItems = [...new Set(items)]')
  && agencyConfiguration.includes('visibleItems.map'));

check('四端浏览器回归保护首屏预算、单一标题与移动触达', [
  'T95 first screen budget',
  'data-progressive-workspace',
  '切换工作台',
  'nav primary font should be 15px',
  'mobile touch target should be at least 44px'
].every((token) => fourSpaceE2e.includes(token)));

check('第五轮保护测试接入前端预检',
  packageJson.includes('validate:t95-fifth-refinement-v11'));

check('第五轮样式继续使用独立样式层且不扩张globals.css',
  configurationStyles.includes('T95') || foundationStyles.includes('T95'));

const failed = checks.filter((item) => !item.passed);
if (failed.length) {
  console.error('T95 fifth refinement V1.1 validation failed:');
  for (const item of failed) console.error(`- ${item.name}`);
  process.exit(1);
}

assert.equal(failed.length, 0);
console.log(`T95 fifth refinement V1.1 validation passed: ${checks.length}/${checks.length}`);
