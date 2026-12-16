import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const [api, workspace, conversation, shell, customerView] = await Promise.all([
  readOptional('src/lib/customer-api.ts'),
  readOptional('src/components/client/customer-workspace.tsx'),
  readOptional('src/components/client/client-conversation-panel.tsx'),
  readOptional('src/components/task-os/task-os-shell.tsx'),
  readOptional('src/lib/customer-view.ts')
]);

const checks = [];
check('客户 API 使用同源 Cookie 且接入真实业务端点', [
  "'/api/chat/messages'",
  "'/api/chat/attachments'",
  "'/api/tickets'",
  'customer-confirm',
  'customer-dispute',
  "credentials: 'same-origin'"
].every((token) => api.includes(token)) && !/localStorage|Bearer\s/.test(api));

check('客户工作区只消费服务端 Bootstrap 并在写入后刷新', [
  'bootstrap.sessions',
  'bootstrap.businessCases',
  'bootstrap.businessObjects',
  'bootstrap.tickets',
  'refresh()'
].every((token) => workspace.includes(token))
  && !/useTaskStore|useTenantStore|taskFlowRuntime|createLocalId/.test(workspace));

check('客户附件展示上传、失败和重试状态', [
  'uploadCustomerAttachment',
  'submissionSessionId',
  'result.sessionId',
  '上传中',
  '上传失败',
  '重试'
].every((token) => conversation.includes(token)));

check('客户对话不再固定回复或本地伪成功',
  !conversation.includes("content: '已收到。'")
  && !conversation.includes('Date.now()')
  && !conversation.includes('setMessages'));

check('客户对话隐藏租户、企业和内部任务标识',
  conversation.includes('customerVisibleMessage')
  && customerView.includes('customerVisibleMessage')
  && customerView.includes("delete parsed['企业信息']")
  && customerView.includes("delete parsed['任务编号']")
  && !conversation.includes('>{message.content}</p>'));

check('客户界面不展示内部事项、附件和工单编号',
  !workspace.includes('事项编号：')
  && !conversation.includes('附件编号：')
  && !conversation.includes('已创建人工工单：')
  && customerView.includes('sanitizeCustomerText')
  && customerView.includes('internalRecordIdPattern'));

check('正式客户路由使用真实客户工作区',
  shell.includes('CustomerWorkspace')
  && shell.includes('bootstrap={bootstrap}')
  && shell.includes('refresh={refresh}')
  && !shell.includes('function CustomerProjection'));

const failed = checks.filter((item) => !item.passed);
if (failed.length) {
  console.error('T38-P0-03 customer business loop failed:');
  failed.forEach((item) => console.error(`- ${item.name}`));
  process.exit(1);
}
console.log(`T38-P0-03 customer business loop passed: ${checks.length}/${checks.length}`);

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
