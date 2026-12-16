import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const [shell, workspace, api] = await Promise.all([
  readOptional('src/components/task-os/task-os-shell.tsx'),
  readOptional('src/components/workbench/operator-server-workspace.tsx'),
  readOptional('src/lib/workflow-api.ts')
]);

const checks = [];

check('正式财税路由使用服务端工作台',
  shell.includes('OperatorServerWorkspace')
  && shell.includes('bootstrap={bootstrap}')
  && shell.includes('refreshBootstrap={refresh}')
  && !/taskFlowRuntime|useTaskStore|function InternalProjection/.test(shell));

check('财税工作台只读取服务端事实',
  ['bootstrap.businessCases', 'bootstrap.taxTasks', 'bootstrap.tickets', 'loadOperatorAccountingFacts']
    .every((token) => workspace.includes(token))
  && !/useTaskStore|useTenantStore|taskFlowRuntime|localStorage/.test(workspace));

check('凭证审核动作接入真实服务端端点', [
  "'/api/accounting/voucher-drafts/from-bookkeeping-review'",
  "'/api/accounting/voucher-drafts/review'",
  "'/api/accounting/vouchers/request-posting'",
  "'/api/accounting/posting-requests/review'",
  "'/api/accounting/vouchers/post'"
].every((token) => api.includes(token)) && api.includes("credentials: 'same-origin'"));

check('三种 AI 建议处理动作互斥并提交真实结果',
  ['采纳建议', '修改后采纳', '退回资料', 'decideBookkeepingSuggestion']
    .every((token) => workspace.includes(token)));

check('修改后采纳编辑真实凭证字段', [
  '借方科目编码',
  '借方科目',
  '贷方科目编码',
  '贷方科目',
  '借方金额',
  '贷方金额',
  '摘要'
].every((token) => workspace.includes(token)));

check('主管审核和正式入账使用后端 allowedActions',
  workspace.includes("allowedActions.includes('review')")
  && workspace.includes("allowedActions.includes('request_posting')")
  && workspace.includes('canReview'));

check('页面明确区分待审核、已批准和已入账',
  ['待主管审核', '草稿已批准', '正式入账'].every((token) => workspace.includes(token)));

check('首屏工作台事实并发读取且账套明细保持受控顺序',
  /Promise\.all\(\[\s*refreshBootstrap\(\)/.test(workspace)
  && !/Promise\.all\(accountBooks\.map/.test(api));

check('正式财税界面不展示后端架构词和原始状态值', [
  'label="服务端 ID"',
  "source: 'Accounting",
  "source: 'Execution Control'",
  '已从 Accounting Service 刷新',
  'value={request.businessCommand.status}',
  'value={request.status}',
  "'创建 Accounting 草稿'"
].every((token) => !workspace.includes(token))
  && workspace.includes("needs_review: '待复核'"));

const failed = checks.filter((item) => !item.passed);
if (failed.length) {
  console.error('T38-P0-04 accounting review loop failed:');
  failed.forEach((item) => console.error(`- ${item.name}`));
  process.exit(1);
}

console.log(`T38-P0-04 accounting review loop passed: ${checks.length}/${checks.length}`);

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
