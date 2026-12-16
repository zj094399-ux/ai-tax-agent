import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const [api, agencyApi, conversation] = await Promise.all([
  readText('src/lib/customer-api.ts'),
  readText('src/lib/agency-api.ts'),
  readText('src/components/client/client-conversation-panel.tsx')
]);

const checks = [];

check('客户回答契约包含完整答案、来源和人工复核标记', [
  'CustomerAnswerSource',
  'answer: string',
  'sources: CustomerAnswerSource[]',
  'requiresHumanReview: boolean',
  'conversationId'
].every((token) => api.includes(token)));

check('历史消息保留来源与人工复核上下文', [
  'sources?: CustomerAnswerSource[]',
  'requiresHumanReview?: boolean',
  'ticketId?: string'
].every((token) => agencyApi.includes(token)));

check('发送消息复用明确请求标识以防重复创建', [
  'requestId?: string',
  "'x-request-id': requestId",
  'createCustomerRequestId'
].every((token) => api.includes(token)));

check('完整回答展示可辨识来源和安全链接', [
  'message.context?.sources',
  'data-answer-source',
  'target="_blank"',
  'rel="noreferrer noopener"',
  '[overflow-wrap:anywhere]'
].every((token) => conversation.includes(token)));

check('需要人工复核时提供联系会计且不伪装完成', [
  'requiresHumanReview',
  'data-action="customer-contact-accountant"',
  '需要财税人员确认',
  '已转交会计'
].every((token) => conversation.includes(token)));

check('提交支持键盘和停止本地等待', [
  'onKeyDown',
  "event.key === 'Enter'",
  '!event.shiftKey',
  'data-action="customer-cancel-wait"',
  'setLocalWaitCancelled(true)'
].every((token) => conversation.includes(token)));

check('回答区提供无障碍反馈且不暴露回答过程', [
  'aria-live="polite"',
  'aria-busy={sending}',
  'aria-label="发送问题"'
].every((token) => conversation.includes(token))
  && !/(?:正在搜索|正在分析|正在生成)/.test(conversation));

const failed = checks.filter((item) => !item.passed);
if (failed.length) {
  console.error('T68 customer intelligent answer frontend failed:');
  failed.forEach((item) => console.error(`- ${item.name}`));
  process.exit(1);
}

console.log(`T68 customer intelligent answer frontend passed: ${checks.length}/${checks.length}`);

function check(name, passed) {
  checks.push({ name, passed: Boolean(passed) });
}

function readText(relativePath) {
  return fs.readFile(path.join(root, relativePath), 'utf8');
}
