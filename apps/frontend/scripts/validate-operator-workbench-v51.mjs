import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const [operator, customer, customerPanels, customerApi, shell, authBoundary, browserE2e, styles] = await Promise.all([
  readText('src/components/workbench/operator-server-workspace.tsx'),
  readText('src/components/client/customer-workspace.tsx'),
  readText('src/components/client/customer-workspace-panels.tsx'),
  readText('src/lib/customer-api.ts'),
  readText('src/components/task-os/task-os-shell.tsx'),
  readText('src/components/auth/authenticated-task-os-shell.tsx'),
  readText('e2e/t38-four-space-e2e.mjs'),
  readText('app/globals.css')
]);
const customerUi = `${customer}\n${customerPanels}`;
const checks = [];
const operatorStyleRules = [...styles.matchAll(/[^{}]*\.operator-[^{}]*\{[^{}]*\}/g)]
  .map((match) => match[0])
  .join('\n');

check('正式财税工作台使用独立的白色棱镜视觉作用域', [
  'operator-workbench-v51',
  'operator-workbench-header',
  'operator-workbench-rail',
  'operator-workbench-queue',
  'operator-workbench-detail'
].every((token) => operator.includes(token)));

check('财税工作台与两个管理后台使用全宽工作区，企业客户空间保持原布局',
  shell.includes('isFullBleedWorkspace = isImmersiveWorkspace')
  && shell.includes("context.space === 'platform'")
  && shell.includes("['operator', 'org_admin'].includes(context.projection)"));

check('我的与团队、搜索和四类摘要均为真实筛选控件', [
  "type QueueScope = 'mine' | 'team'",
  "type QueueFocus = 'all' | 'review' | 'receipt' | 'exception'",
  'queueSearch',
  'setQueueScope',
  'setQueueFocus',
  '待处理',
  '待审核',
  '待回执',
  '异常'
].every((token) => operator.includes(token)));

check('事项队列每页四项并提供真实分页，不依赖小区域滚动浏览全部数据', [
  'const queuePageSize = 4',
  'pagedQueue',
  'operator-queue-pagination',
  'aria-label="上一页"',
  'aria-label="下一页"'
].every((token) => operator.includes(token))
  && styles.includes('.operator-queue-pagination')
  && styles.includes('overflow: hidden'));

check('事项队列展示真实截止时间且不制造倒计时',
  operator.includes('截止 {item.dueAt}')
  && !operator.includes('倒计时')
  && !operator.includes('<Fact label="截止" value={item.dueAt} />'));

check('白色棱镜色板采用浅色底与靛蓝、蓝、紫、琥珀、珊瑚状态色', [
  '--workbench-canvas: #ffffff',
  '--workbench-indigo: #5361d9',
  '--workbench-blue: #2f78d8',
  '--workbench-violet: #7869c7',
  '--workbench-amber: #a66b1d',
  '--workbench-coral: #b9534d'
].every((token) => styles.includes(token)));

check('工作台状态色通过语义属性呈现且不使用绿色成功态',
  operator.includes('data-tone={tone}')
  && styles.includes('.operator-status-pill[data-tone="complete"]')
  && !/(?:#(?:15|16)[0-9a-f]{4}|emerald|green)/i.test(operatorStyleRules));

check('辅助文字与风险状态色达到 WCAG AA 对比度',
  contrastRatio(lastCssVariable('--workbench-muted'), '#ffffff') >= 4.5
  && contrastRatio(lastCssVariable('--workbench-coral'), '#fff2f0') >= 4.5
  && contrastRatio(lastCssVariable('--workbench-amber'), '#fff8eb') >= 4.5);

check('高风险动作仍由正式业务操作和确认机制承载', [
  'reviewPostingRequest',
  'postVoucher',
  'reviewAgencyManualReceipt',
  'window.confirm'
].every((token) => operator.includes(token)));

check('客户补资料闭环由服务端发起退回并在人工核对后重新提交审核', [
  "type QueueKind = 'ai_artifact' | 'suggestion' | 'draft' | 'posting' | 'ticket' | 'case' | 'tax_task' | 'execution' | 'book' | 'invoice'",
  'InvoiceSupplementPanel',
  'returnAgencyInvoiceForSupplement',
  'submitAgencyInvoiceSupplement',
  '退回补充资料',
  '资料已核对，提交审核',
  '客户已上传'
].every((token) => operator.includes(token)));

check('补资料动作保留明确原因、人工确认和服务端版本校验', [
  'invoice.failureReason',
  'invoice.version',
  "window.confirm('确认将该事项退回客户补充资料？')",
  "window.confirm('确认已人工核对客户上传的资料并重新提交审核？')"
].every((token) => operator.includes(token)));

check('补充资料支持逐份人工核对、退回原因和全部合格提交门禁', [
  'reviewAgencyInvoiceSupplementAttachment',
  'supplementAttachmentReviews',
  'reviewVersion',
  '资料合格',
  '退回补充',
  '确认退回',
  'allAttachmentsAccepted',
  '全部合格后可提交'
].every((token) => operator.includes(token))
  && styles.includes('.operator-material-file-actions')
  && styles.includes('.operator-material-rejection')
  && styles.includes('data-review-status="accepted"')
  && styles.includes('data-review-status="rejected"'));

check('被退回资料支持客户定向补传替代文件并保留原退回原因', [
  '补传替代文件',
  'replacesAttachmentId',
  'review.reason',
  '替代文件上传中',
  'invoiceHasActiveReplacementUpload'
].every((token) => customerUi.includes(token))
  && customerApi.includes('replacesAttachmentId')
  && ['replacesAttachmentId', 'supplement_ready', '资料已核对', '提交审核']
    .every((token) => operator.includes(token)));

check('操作记录按业务顺序展示原资料、退回原因、替代资料和重新核对结论', [
  'InvoiceSupplementHistory',
  'buildInvoiceSupplementHistory',
  '资料处理记录',
  '客户上传',
  '退回补充',
  '补传替代',
  '资料合格',
  '退回原因',
  '替代原资料',
  '经办人'
].every((token) => operator.includes(token)));

check('操作记录不展示具体时间和说明性副标题',
  !operator.includes('记录时间')
  && !operator.includes('formatAuditTimestamp')
  && !operator.includes('按实际发生顺序留痕')
  && !operator.includes('仅展示与当前事项相关的业务记录'));

check('操作记录只列出有真实记录的事项并使用真实记录数量', [
  'operationRecordQueue',
  'hasDisplayableOperationRecords',
  'operationRecordItemCount',
  'operationRecordCountForItem'
].every((token) => operator.includes(token)));

check('操作记录页面隐藏待办筛选并使用整页滚动', [
  "activeWorkspace !== 'records'",
  'data-page-scroll="true"'
].every((token) => operator.includes(token))
  && styles.includes('.operator-workbench-v51[data-page-scroll="true"]')
  && styles.includes('.operator-workbench-v51[data-page-scroll="true"] .operator-operation-content')
  && styles.includes('overflow: visible'));

check('操作记录解析安全审计字段且不向界面透出内部资源编号', [
  'parseAuditDetail',
  'attachmentName',
  'replacesAttachmentName',
  'actorLabelForAudit',
  'data-record-only'
].every((token) => operator.includes(token))
  && !operator.includes('<dd>{entry.attachmentId}</dd>'));

check('事项标题使用企业业务名称且允许长名称安全换行', [
  'enterpriseDisplayName',
  'customerCompanyNames',
  'title={item.customer}'
].every((token) => operator.includes(token))
  && styles.includes('.operator-task-heading strong')
  && styles.includes('.operator-case-line h2:first-child'));

check('加载、空状态和失败状态均提供明确反馈与下一步', [
  '正在加载服务端事项',
  'showQueueFallback',
  'actionLabel=',
  '重新加载',
  '网络连接失败，请重试。',
  'onAction='
].every((token) => operator.includes(token))
  && styles.includes('.operator-empty-action'));

check('无权限状态不渲染敏感工作区并提供返回入口', [
  '没有访问此工作区的权限',
  '返回可访问工作区',
  'deniedWorkspace'
].every((token) => authBoundary.includes(token)));

check('浏览器证据覆盖 1440×900 与 1280×720 精确视口', [
  'setViewportSize({ width: 1440, height: 900 })',
  '03-operator-1440x900.png',
  'setViewportSize({ width: 1280, height: 720 })',
  '03-operator-1280x720.png',
  'screenshotViewport'
].every((token) => browserE2e.includes(token)));

const failed = checks.filter((item) => !item.passed);
if (failed.length > 0) {
  console.error('Operator workbench v51 validation failed:');
  for (const item of failed) console.error(`- ${item.name}`);
  process.exit(1);
}

console.log(`Operator workbench v51 validation passed: ${checks.length}/${checks.length}`);

function readText(relativePath) {
  return fs.readFile(path.join(root, relativePath), 'utf8');
}

function check(name, passed) {
  checks.push({ name, passed: Boolean(passed) });
}

function lastCssVariable(name) {
  const matches = [...styles.matchAll(new RegExp(`${name}:\\s*(#[0-9a-f]{6})`, 'gi'))];
  return matches.at(-1)?.[1] || '#ffffff';
}

function contrastRatio(foreground, background) {
  const foregroundLuminance = relativeLuminance(foreground);
  const backgroundLuminance = relativeLuminance(background);
  return (Math.max(foregroundLuminance, backgroundLuminance) + 0.05)
    / (Math.min(foregroundLuminance, backgroundLuminance) + 0.05);
}

function relativeLuminance(hex) {
  const channels = hex.match(/[0-9a-f]{2}/gi)?.map((channel) => {
    const value = Number.parseInt(channel, 16) / 255;
    return value <= 0.04045
      ? value / 12.92
      : ((value + 0.055) / 1.055) ** 2.4;
  }) || [1, 1, 1];
  return (0.2126 * channels[0]) + (0.7152 * channels[1]) + (0.0722 * channels[2]);
}
