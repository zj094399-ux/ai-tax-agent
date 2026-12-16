import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const root = process.cwd();
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const reporter = read('src/components/observability/client-error-reporter.tsx');
const context = read('src/lib/client-observability-context.ts');
const capacityFetch = read('src/lib/capacity-fetch.ts');
const layout = read('app/layout.tsx');
const errorBoundary = read('app/error.tsx');
const globalErrorBoundary = read('app/global-error.tsx');
const operatorWorkspace = read('src/components/workbench/operator-server-workspace.tsx');
const reportBodyStart = reporter.indexOf('const body = {');
const reportBodyEnd = reporter.indexOf('\n  };', reportBodyStart);
const reportBody = reportBodyStart >= 0 && reportBodyEnd > reportBodyStart
  ? reporter.slice(reportBodyStart, reportBodyEnd)
  : '';

const checks = [];
const check = (name, passed) => checks.push({ name, passed });

check('工作区挂载受控客户端错误监听器',
  layout.includes('ClientErrorReporter')
  && layout.includes('<ClientErrorReporter />'));
check('捕获窗口错误和未处理异步错误', [
  "addEventListener('error'",
  "addEventListener('unhandledrejection'",
  "removeEventListener('error'",
  "removeEventListener('unhandledrejection'"
].every((token) => reporter.includes(token)));
check('错误上报仅进入受控同源接口', [
  "'/api/observability/client-errors'",
  "credentials: 'include'",
  "keepalive: true",
  "'content-type': 'application/json'",
  "'x-request-id': requestId"
].every((token) => reporter.includes(token)));
check('上报使用客户端事件标识且不会伪装为审计编号', [
  'clientEventId',
  'sourceRequestId',
  'errorDigest',
  'getClientErrorContext'
].every((token) => reporter.includes(token))
  && !reporter.includes('auditId'));
check('上报正文不包含原始错误、表单、完整地址或查询参数', [
  'message:',
  'stack:',
  'reason:',
  'formValues',
  'location.href',
  'location.search',
  'auditId'
].every((token) => !(
  reportBody
).includes(token)) && reportBody.includes('clientEventId'));
check('错误摘要仅在浏览器本地生成 SHA-256 且无原文降级', [
  "globalThis.crypto.subtle.digest('SHA-256'",
  'sha256:',
  'return undefined'
].every((token) => reporter.includes(token)));
check('仅允许正式工作区路由且不携带查询参数', [
  "'/app/internal/org-admin'",
  "'/app/internal'",
  "'/app/customer'",
  "'/app/platform'",
  "split(/[?#]/"
].every((token) => reporter.includes(token)));
check('页面与根级错误边界均调用同一受控上报函数',
  [errorBoundary, globalErrorBoundary].every((source) => (
    source.includes('reportClientError')
    && source.includes("'render_error'")
    && source.includes('error)')
  )));
check('错误页不会把异步上报误写成已记录',
  [errorBoundary, globalErrorBoundary].every((source) => (
    !source.includes('系统已记录')
    && source.includes('如仍无法使用')
  )));
check('所有受控 API 响应都会记住最近服务端请求编号',
  capacityFetch.includes('rememberServerResponse(first)')
  && capacityFetch.includes('rememberServerResponse(retry)')
  && context.includes("response.headers.get('x-request-id')"));
check('客户端观测上下文只保存受控标识并限制长度', [
  'sourceRequestId',
  'enterpriseId',
  'taskId',
  'normalizeOperationalIdentifier',
  '120'
].every((token) => context.includes(token)));
check('财税工作台只为当前选中任务提供可由服务端复核的业务范围', [
  'setClientErrorBusinessContext',
  "selected?.kind === 'tax_task'",
  'selected?.enterpriseId',
  'selected?.sourceId'
].every((token) => operatorWorkspace.includes(token)));

const failed = checks.filter((item) => !item.passed);
if (failed.length) {
  console.error('T77 client error tracking validation failed:');
  for (const item of failed) console.error(`- ${item.name}`);
  process.exit(1);
}

console.log(`T77 client error tracking validation passed: ${checks.length}/${checks.length}`);
