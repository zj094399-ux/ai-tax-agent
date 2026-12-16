import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const [projection, workspace, overview, api, agencyApi, configPage, fourSpaceE2e] = await Promise.all([
  readOptional('src/components/admin/admin-projection.tsx'),
  readOptional('src/components/admin/agency-server-workspace.tsx'),
  readOptional('src/components/admin/agency-overview-workspace.tsx'),
  readOptional('src/lib/org-operations-api.ts'),
  readOptional('src/lib/agency-api.ts'),
  readOptional('app/app/internal/org-admin/config/page.tsx'),
  readOptional('e2e/t38-four-space-e2e.mjs')
]);

const checks = [];
check('正式机构空间使用服务端经营工作台',
  projection.includes('AgencyServerWorkspace')
  && !/useAdminStore|useTaskStore|useTenantStore|AdminOperationsOverview/.test(projection));

check('机构经营 API 使用可信同源会话', [
  "'/api/org/operations/overview'",
  "'/api/org/customers/assignment/update'",
  "'/api/org/customers/service/update'",
  "'/api/org/customers/billing/update'",
  "credentials: 'same-origin'"
].every((token) => api.includes(token)));

check('机构经营 API 网络失败返回可恢复中文错误',
  api.includes("NETWORK_ERROR")
  && api.includes('网络连接失败，请重试。')
  && /try\s*\{[\s\S]*await fetchWithCapacityRetry\(path/.test(api));

check('首发客户与财税人员限额返回已确认文案', [
  'LAUNCH_CUSTOMER_LIMIT_REACHED',
  '每家机构首发最多开放 100 个企业客户账号。',
  'LAUNCH_FINANCE_USER_LIMIT_REACHED',
  '每家机构首发最多开放 5 名财税人员，机构管理员也占一个名额。'
].every((token) => agencyApi.includes(token)));

check('经营控制台读取真实客户、团队和审批明细', [
  'snapshot.customers',
  'snapshot.team'
].every((token) => `${workspace}\n${overview}`.includes(token))
  && (`${workspace}\n${overview}`.includes('snapshot.metrics.trace') || overview.includes('metrics.trace'))
  && (workspace.includes('snapshot.approvals') || workspace.includes('loadUnifiedApprovals')));

check('客户管理支持具体负责人、服务期间和资料清单', [
  'responsibleUserId',
  'collaboratorUserIds',
  'servicePeriod',
  'materialChecklist',
  'dueAt',
  'updateEnterpriseAssignment',
  'updateEnterpriseServiceProfile'
].every((token) => workspace.includes(token)));

check('收费管理只展示真实合同、应收和收款', [
  'serviceContract',
  'receivable',
  'payments',
  'updateEnterpriseBillingFacts'
].every((token) => workspace.includes(token)));

check('收费表单切换客户时按企业重置',
  workspace.includes('<BillingPanel key={props.selectedCustomer.enterpriseId}'));

check('正式机构空间不使用本地经营模拟',
  !/taskFlowRuntime|useTaskStore|useTenantStore|mock|localStorage/.test(workspace)
  && !/laborHourlyValue|aiSavedRatio|manualHours|completionRate\s*=|materialRate\s*=/.test(workspace));

check('机构配置旧入口不再挂载 Mock 配置中心',
  configPage.includes("redirect('/app/internal/org-admin/')")
  && !/AdminConfigurationCenter|@\/mocks|useAdminStore/.test(configPage));

const managedFourSpaceCheck = fourSpaceE2e.indexOf('if (!managedFrontendUrl)');
const localBackendStart = fourSpaceE2e.indexOf("startProcess(process.execPath, ['server/index.js']");
check('四空间验收支持外部 PostgreSQL 管理模式',
  managedFourSpaceCheck >= 0
  && localBackendStart > managedFourSpaceCheck
  && fourSpaceE2e.includes('E2E_FRONTEND_URL')
  && fourSpaceE2e.includes('production-four-space-latest.json'));

const failed = checks.filter((item) => !item.passed);
if (failed.length) {
  console.error('T38-P1-01 agency operation facts failed:');
  failed.forEach((item) => console.error(`- ${item.name}`));
  process.exit(1);
}
console.log(`T38-P1-01 agency operation facts passed: ${checks.length}/${checks.length}`);

function check(name, passed) {
  checks.push({ name, passed: Boolean(passed) });
}

async function readOptional(relativePath) {
  try {
    return await fs.readFile(path.join(root, relativePath), 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return '';
    throw error;
  }
}
