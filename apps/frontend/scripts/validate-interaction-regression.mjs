import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const checks = [];
const files = {
  navigationPolicy: 'src/policies/navigation-policy.ts',
  taskOsShell: 'src/components/task-os/task-os-shell.tsx',
  operatorServerWorkspace: 'src/components/workbench/operator-server-workspace.tsx',
  workflowApi: 'src/lib/workflow-api.ts',
  customerWorkspace: 'src/components/client/customer-workspace.tsx',
  customerWorkspacePanels: 'src/components/client/customer-workspace-panels.tsx',
  customerApi: 'src/lib/customer-api.ts',
  platformInspectionDialog: 'src/components/platform/platform-inspection-dialog.tsx',
  platformInspectionView: 'src/components/platform/platform-inspection-view.tsx',
  platformInspectionPreview: 'src/components/platform/platform-inspection-preview.tsx',
  platformWorkspaces: 'src/components/platform/platform-workspaces.tsx',
  platformSupplierGovernance: 'src/components/platform/platform-supplier-governance-center.tsx',
  platformExternalGovernance: 'src/components/platform/platform-external-governance-center.tsx',
  platformWorkspaceShell: 'src/components/platform/platform-workspace-shell.tsx'
};

const source = Object.fromEntries(
  await Promise.all(
    Object.entries(files).map(async ([key, relativePath]) => [key, await readText(relativePath)])
  )
);

check('正式事项入口：客户创建服务端事项，财税工作台读取同一事实', [
  'bootstrap.businessCases',
  'bootstrap.taxTasks',
  'bootstrap.tickets',
  'loadOperatorAccountingFacts'
].every((token) => source.operatorServerWorkspace.includes(token)) && [
  'sendCustomerMessage',
  'uploadCustomerAttachment',
  'requestCustomerHandoff',
  'refresh()'
].every((token) => source.customerWorkspace.includes(token)
  || source.customerWorkspacePanels.includes(token)
  || source.customerApi.includes(token)));

check('工单闭环支持原子开始、转派、回复、推进和关闭', [
  'assignAgencyTicket',
  'replyAgencyTicket',
  'transitionAgencyTicket',
  'data-action="ticket-start"',
  'data-action="ticket-transfer"',
  'data-action="ticket-reply"',
  'data-action="ticket-resolve"',
  'data-action="ticket-close"'
].every((token) => source.operatorServerWorkspace.includes(token)));

check('非法状态流转：状态机阻止跳步和归档后操作',
  source.operatorServerWorkspace.includes("draft.allowedActions.includes('review')")
  && source.operatorServerWorkspace.includes("draft.allowedActions.includes('request_posting')")
  && source.operatorServerWorkspace.includes('request.canReview')
  && source.operatorServerWorkspace.includes('request.canPost')
  && source.operatorServerWorkspace.includes('当前审批状态没有可执行动作'));

check('正式财税工作台只消费可信服务端会话范围',
  source.workflowApi.includes("credentials: 'same-origin'")
  && source.operatorServerWorkspace.includes('loadOperatorAccountingFacts')
  && source.operatorServerWorkspace.includes('bootstrap.enterprises')
  && !/switchTenant|currentTenantId|useTenantStore|useTenantScoped|taskFlowRuntime/.test(source.operatorServerWorkspace));

check('客户确认和异议调用服务端业务单状态机', [
  'confirmCustomerBusinessObject',
  'disputeCustomerBusinessObject',
  'customer-confirm',
  'customer-dispute',
  '确认结果',
  '提出异议'
].every((token) => source.customerWorkspace.includes(token)
  || source.customerWorkspacePanels.includes(token)
  || source.customerApi.includes(token)));

check('统一导航暴露四个正式工作区', [
  "href: '/app'",
  "href: '/app/customer'",
  "href: '/app/internal'",
  "href: '/app/internal/org-admin'",
  "href: '/app/platform'",
  'getNavigationItems'
].every((token) => source.navigationPolicy.includes(token)
  || source.taskOsShell.includes(token)));

check('超级管理员巡检要求目标和访问原因', [
  '机构经营',
  '财税工作台',
  '企业客户',
  '访问原因',
  '至少 6 个字符',
  'startPlatformInspection'
].every((token) => source.platformInspectionDialog.includes(token)
  || source.platformWorkspaceShell.includes(token)));

check('超级管理员巡检持续显示只读状态并可退出', [
  '超级管理员预览',
  '只读',
  '返回平台管理',
  'endPlatformInspection'
].every((token) => source.platformInspectionView.includes(token)
  || source.platformWorkspaceShell.includes(token)));

check('超级管理员巡检复用正式快照并支持切换', [
  'TaskOsReadOnlyPreview',
  'inspection.snapshot',
  '切换工作界面',
  'onSwitchTarget',
  'handleSwitchInspectionTarget'
].every((token) => source.platformInspectionView.includes(token)
  || source.platformInspectionPreview.includes(token)
  || source.platformWorkspaceShell.includes(token)));

check('超级管理员巡检不加载业务写接口', [
  'createAgencyMember',
  'createAgencyCustomer',
  'updateAgencyAgent',
  'taskFlowRuntime'
].every((token) => !source.platformInspectionView.includes(token)
  && !source.platformInspectionDialog.includes(token)
  && !source.platformInspectionPreview.includes(token)));

check('巡检预览仅消费服务端快照且窄屏无需横向滚动',
  source.platformInspectionPreview.includes('inspection.snapshot')
  && !source.platformInspectionPreview.includes('useAuthSession')
  && !source.platformInspectionPreview.includes('useTenantStore')
  && !source.platformInspectionPreview.includes('useTaskStore')
  && source.platformInspectionPreview.includes('md:hidden')
  && source.platformInspectionPreview.includes('hidden md:grid')
  && !source.platformInspectionPreview.includes('min-w-[720px]'));

check('平台外部服务管理只表达业务状态且不暴露技术配置', [
  '外部服务与政策',
  '外部服务状态',
  '安全禁用',
  '待生产验证',
  '服务异常'
].every((token) => source.platformWorkspaces.includes(token) || source.platformExternalGovernance.includes(token))
  && source.platformSupplierGovernance.includes('服务方管理')
  && source.platformSupplierGovernance.includes('非财务确认')
  && source.platformExternalGovernance.includes('人工接管')
  && !/external_capability_interfaces|releaseImpact|credentialRef|secretValue|MODEL_PROBE_REQUIRED|PROVIDER_VALIDATION_PENDING/.test(`${source.platformWorkspaces}${source.platformSupplierGovernance}${source.platformExternalGovernance}`));

const failed = checks.filter((item) => !item.passed);
if (failed.length > 0) {
  console.error('Interaction regression failed:');
  for (const item of failed) console.error(`- ${item.name}`);
  process.exit(1);
}

console.log(`Interaction regression passed: ${checks.length}/${checks.length}`);

function readText(relativePath) {
  return fs.readFile(path.join(root, relativePath), 'utf8');
}

function check(name, passed) {
  checks.push({ name, passed: Boolean(passed) });
}
