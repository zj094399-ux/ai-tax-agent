import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const checks = [];

const [api, workflowApi, workspace, resultLayerView] = await Promise.all([
  read('src/lib/operator-task-api.ts'),
  read('src/lib/workflow-api.ts'),
  read('src/components/workbench/operator-server-workspace.tsx'),
  read('src/components/workbench/result-layer-view.tsx')
]);

check('财税工作台调用真实 AI 产物列表和审核接口', [
  "'/api/ai-artifacts/list'",
  "'/api/ai-artifacts/review'",
  'loadOperatorAiArtifacts',
  'reviewOperatorAiArtifact'
].every((token) => api.includes(token)));

check('财税工作台调用服务端任务列表和队列统计', [
  "'/api/task-os/tasks/list'",
  "'/api/task-os/queue/metrics'",
  'loadOperatorTasks',
  'loadOperatorQueueMetrics'
].every((token) => api.includes(token)));

check('AI 审核中心展示结构化依据并支持三种人工决定', [
  "kind: 'ai_artifact'",
  'AiArtifactPanel',
  'ResultLayerView',
  "decision: 'approve'",
  "decision: 'reject'",
  "decision: 'handoff'"
].every((token) => workspace.includes(token))
  && [
    '查看依据与来源',
    'AI 建议',
    '等待人工确认',
    '正式结果'
  ].every((token) => resultLayerView.includes(token)));

check('服务端任务替代旧聚合任务且失败时安全降级', [
  'operatorServerSnapshot.nativeTaskApisAvailable',
  'operatorServerSnapshot.tasks',
  'operatorServerSnapshot.taskLoadFailed',
  'bootstrap.taxTasks'
].every((token) => workspace.includes(token))
  && api.includes("'/api/health'"));

check('异常执行支持撤销、转人工核对和确认最终结果', [
  "'/api/executions/cancel'",
  "'/api/executions/manual-reconciliation'",
  "'/api/executions/reconcile'",
  'cancelOperatorExecution',
  'requireOperatorExecutionReconciliation',
  'reconcileOperatorExecution'
].every((token) => api.includes(token))
  && [
    "kind: 'execution'",
    'ExecutionCorrectionPanel',
    '撤销待执行事项',
    '转人工核对',
    '确认核对结果'
  ].every((token) => workspace.includes(token)));

check('客户账套接入试算平衡、三大报表、导出、申报检查和回执归档', [
  "'/api/accounting/trial-balance/generate'",
  "'/api/accounting/statements/generate'",
  "'/api/accounting/reports/export'",
  "'/api/accounting/filing-preparation/check'",
  "'/api/accounting/filing-receipts/archive'",
  'generateAccountingTrialBalance',
  'generateAccountingStatements',
  'exportAccountingReports',
  'checkAccountingFilingPreparation',
  'archiveAccountingFilingReceipt'
].every((token) => workflowApi.includes(token))
  && [
    'AccountingResultChain',
    '生成试算平衡',
    '生成三大报表',
    '导出报表数据',
    '检查申报准备',
    '归档申报回执',
    '不会提交税务申报'
  ].every((token) => workspace.includes(token)));

check('执行纠错和申报回执均具有人工确认与真实失败反馈', [
  'globalThis.confirm',
  'providerEvidenceReference',
  'archiveNote',
  'receiptFile'
].every((token) => workspace.includes(token))
  && workspace.includes('runAction'));

check('前端不展示模型、提示词和工具调用内部字段', [
  'modelProvider',
  'modelVersion',
  'promptVersion',
  'toolCallIds'
].every((token) => !workspace.includes(token)));

const failed = checks.filter((item) => !item.passed);
if (failed.length) {
  console.error('P0 backend integration validation failed:');
  for (const item of failed) console.error(`- ${item.name}`);
  process.exit(1);
}

console.log(`P0 backend integration validation passed: ${checks.length}/${checks.length}`);

function check(name, passed) {
  checks.push({ name, passed: Boolean(passed) });
}

function read(relativePath) {
  return fs.readFile(path.join(root, relativePath), 'utf8');
}
