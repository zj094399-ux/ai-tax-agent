import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';
import ts from 'typescript';

const source = readFileSync(new URL('../src/components/workbench/operator-server-workspace.tsx', import.meta.url), 'utf8');
const ast = ts.createSourceFile('workspace.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const names = ['queueTaskLabel', 'isMissingMaterialQueueItem', 'ticketNextAction', 'taxTaskNextAction', 'progressStepsFor', 'taxTaskQueueItem', 'serviceTypeLabel', 'isPendingQueueItem', 'filterQueue'];
const functions = ast.statements.filter((node) => ts.isFunctionDeclaration(node) && names.includes(node.name?.text)).map((node) => node.getText(ast)).join('\n');
const context = vm.createContext({ taskStatePresentation: () => null, periodFromDate: (value) => value.slice(0, 7), taskProgressFromState: () => null, isReceiptQueueItem: () => false, isPendingQueueItem: () => false, T80_RECEIPT_BUSINESS_TYPE_BY_WORKFLOW: {} });
vm.runInContext(ts.transpile(functions, { target: ts.ScriptTarget.ES2022 }), context);
const item = (overrides = {}) => ({ kind: 'tax_task', title: '客户咨询', source: '财税任务', status: 'created', nextAction: '等待客服处理', ...overrides });

test('F02: 普通咨询保留真实事项名称', () => {
  assert.equal(context.queueTaskLabel(item()), '客户咨询');
  assert.equal(context.queueTaskLabel(item({ title: '企业信息变更' })), '企业信息变更');
  assert.equal(context.queueTaskLabel(item({ title: '' })), '待分类事项');
});
test('F03: 新建状态或资料标题不构成实际缺失证据', () => {
  assert.equal(context.isMissingMaterialQueueItem(item()), false);
  assert.equal(context.isMissingMaterialQueueItem(item({ title: '资料整理', status: 'processing' })), false);
  assert.equal(context.isMissingMaterialQueueItem(item({ status: 'supplement_required' })), true);
  assert.equal(context.isMissingMaterialQueueItem(item({ status: 'supplement_ready' })), false);
});
test('A01: 数量角标不能通过最后一个 span 识别', () => {
  const css = readFileSync(new URL('../app/globals.css', import.meta.url), 'utf8');
  assert.equal(/\.management-console-nav-item[^{}]*> span:last-child/.test(css), false);
});

test('已结束的未分配工单不提示开始处理', () => {
  for (const status of ['closed', 'cancelled']) assert.equal(context.ticketNextAction({ assignedTo: null, status }), '已结束');
});

test('F04: 等待中的标准服务不能提示不存在的进度操作', () => {
  assert.equal(context.taxTaskNextAction({ t80Execution: { workflowId: 'customer_service', state: { mainStatus: 'created', reviewStatus: 'not_required' } } }), '等待服务处理');
});
test('F08: 只读账套不虚构六步办理进度', () => {
  assert.equal(context.progressStepsFor(item({ kind: 'book', status: 'active' })).steps.length, 0);
});
test('F07: 更多页面不混入今日任务与异常的计数和选中范围', () => {
  const nav = readFileSync(new URL('../src/components/workspace/workspace-navigation.ts', import.meta.url), 'utf8');
  assert.equal(/targets: \['today', 'books', 'results'\]/.test(nav), false);
  assert.equal(/targets: \['exceptions', 'records'\]/.test(nav), false);
});

test('所属期缺失时不得用任务创建月份替代', () => {
  const task = { id: 'synthetic', enterpriseId: 'customer', type: 'consultation', status: 'created', createdAt: '2026-09-06T00:00:00Z', updatedAt: '2026-09-06T00:00:00Z' };
  assert.equal(context.taxTaskQueueItem(task, new Map(), new Map()).period, '未提供');
});

test('账套与历史结果不进入今日待办，账套不冒充交付结果', () => {
  const book = item({ kind: 'book', status: 'active' });
  assert.equal(context.isPendingQueueItem(book), false);
  assert.equal(context.filterQueue([book], 'today').length, 0);
  assert.equal(context.filterQueue([book], 'results').length, 0);
  assert.equal(context.filterQueue([book], 'books').length, 1);
});
