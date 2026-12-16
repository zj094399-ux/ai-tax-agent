import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const [agency, orgApi, platformApi, platformWorkspace] = await Promise.all([
  read('src/components/admin/agency-server-workspace.tsx'),
  read('src/lib/org-operations-api.ts'),
  read('src/lib/platform-api.ts'),
  read('src/components/platform/platform-workspaces.tsx')
]);

const checks = [];
check('机构 AI 管理使用真实启停和评估指标', [
  'updateAgencyAgent',
  'agentMetrics',
  'actualCostCents',
  'humanReviewed',
  'allowedByPlan'
].every((token) => agency.includes(token)));
check('机构 AI 指标来自 Agent Evaluation API', orgApi.includes("'/api/agent-evaluation/metrics'"));
check('平台服务质量保留后端质量端点但不伪装为经营数据',
  platformApi.includes("'/api/platform/agents/quality'")
  && platformWorkspace.includes('服务质量')
  && platformWorkspace.includes('数据源未接入')
  && !platformWorkspace.includes('successRateBasisPoints'));
check('平台运营不展示模型探针或模型名称',
  platformApi.includes("'/api/platform/model-health/probe'")
  && !platformWorkspace.includes('data-action="model-probe"')
  && !platformWorkspace.includes('model_gateway')
  && !platformWorkspace.includes('agent.model'));
check('平台服务能力配置端点保留在后端边界，普通运营页不直接启停',
  platformApi.includes('allowedByPlan: boolean')
  && !platformWorkspace.includes('!agent.allowedByPlan && !agent.enabled')
  && !platformWorkspace.includes('当前套餐未开通'));
check('服务渠道数据保留在接口层，普通运营页不暴露外部技术标识', [
  'connectionStatus',
  'lastSuccessfulCallbackAt',
  'lastError',
  'mappingCompleteness',
  'attachmentStatus',
  'pendingAttachmentCount'
].every((token) => platformApi.includes(token))
  && !platformWorkspace.includes('externalTenantId')
  && !platformWorkspace.includes('sessionId'));
check('平台运营不包含客户账务写入或审批动作',
  !/reviewAccountingDraft|requestVoucherPosting|postVoucher|updateEnterpriseBillingFacts/.test(platformWorkspace));

const failed = checks.filter((item) => !item.passed);
if (failed.length) {
  console.error('T38-P1-02 agent operations failed:');
  failed.forEach((item) => console.error(`- ${item.name}`));
  process.exit(1);
}
console.log(`T38-P1-02 agent operations passed: ${checks.length}/${checks.length}`);

function check(name, passed) { checks.push({ name, passed: Boolean(passed) }); }
function read(relativePath) { return fs.readFile(path.join(root, relativePath), 'utf8'); }
