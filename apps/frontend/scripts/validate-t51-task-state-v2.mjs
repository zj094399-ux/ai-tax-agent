import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  TASK_AUTHORIZATION_STATUSES,
  TASK_BUSINESS_STAGES,
  TASK_EXCEPTION_STATUSES,
  TASK_EXECUTION_MODES,
  TASK_MAIN_STATUSES,
  TASK_REVIEW_STATUSES,
  TASK_WAITING_REASONS
} from '../../../packages/api-contract/src/task-state-v2.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const [types, presenter, view, workbench, styles, browserE2e, legacyStateMachine, actionPolicy] = await Promise.all([
  readText('src/lib/agency-api.ts'),
  readText('src/components/workbench/task-state-v2.ts'),
  readText('src/components/workbench/task-state-summary.tsx'),
  readText('src/components/workbench/operator-server-workspace.tsx'),
  readText('app/globals.css'),
  readText('e2e/t51-task-state-v2-e2e.mjs'),
  readText('src/lib/task-state-machine.ts'),
  readText('src/policies/action-policy.ts')
]);
const checks = [];

check('前端接收后端多维状态合同，不新增浏览器转换矩阵', [
  'BackendTaskStateV2',
  'stateModelVersion',
  'stateProjectionStatus',
  'stateV2'
].every((token) => types.includes(token)));

check('统一解释层覆盖业务阶段、主状态、等待、审核、授权、异常和办理方式', [
  'businessStageLabel',
  'mainStatusLabel',
  'waitingReasonLabel',
  'reviewStatusLabel',
  'authorizationStatusLabel',
  'exceptionStatusLabel',
  'executionModeLabel'
].every((token) => presenter.includes(token)));

check('前端状态标签与后端共享契约逐项一致', [
  [Object.values(TASK_BUSINESS_STAGES).flat(), mapKeys(presenter, 'businessStageLabel')],
  [TASK_MAIN_STATUSES, mapKeys(presenter, 'mainStatusLabel')],
  [TASK_WAITING_REASONS, mapKeys(presenter, 'waitingReasonLabel')],
  [TASK_REVIEW_STATUSES, mapKeys(presenter, 'reviewStatusLabel')],
  [TASK_AUTHORIZATION_STATUSES, mapKeys(presenter, 'authorizationStatusLabel')],
  [TASK_EXCEPTION_STATUSES, mapKeys(presenter, 'exceptionStatusLabel')],
  [TASK_EXECUTION_MODES, mapKeys(presenter, 'executionModeLabel')]
].every(([contractValues, labelKeys]) => sameValues(contractValues, labelKeys)));

check('前端不再保留可独立流转业务状态的旧状态机', legacyStateMachine === '');

check('前端操作只消费后端授权，不在浏览器推导业务状态流转', [
  'backendAllowedActions',
  '后端未授权当前操作'
].every((token) => actionPolicy.includes(token)) && ![
  'canTransitionTaskStatus',
  'nextStatusByAction'
].some((token) => actionPolicy.includes(token)));

check('V2 状态 DTO 和标签表使用共享契约强类型', [
  "from '@zhangling/api-contract/task-state-v2'",
  'satisfies Record<TaskBusinessStage, string>',
  'satisfies Record<TaskMainStatus, string>',
  'satisfies Record<TaskWaitingReason, string>'
].every((token) => types.includes(token) || presenter.includes(token)));

check('历史状态和异常投影明确要求人工核验，不补猜正式结果', [
  '历史状态 · 待核验',
  '状态对照不一致',
  '状态需人工核验',
  '非正式财税结果'
].every((token) => presenter.includes(token) || view.includes(token)));

check('详情页展示当前阶段、等待原因、责任人、审核授权和结果性质', [
  '当前状态',
  '等待原因',
  '当前责任人',
  '审核与授权',
  '结果性质'
].every((token) => view.includes(token)));

check('列表、办理进度和详情均使用统一状态解释', [
  'taskState',
  'TaskStateSummary',
  'taskProgressFromState'
].every((token) => workbench.includes(token)));

check('状态摘要支持窄屏换行且不产生横向溢出', [
  '.operator-task-state-summary',
  'minmax(0, 1fr)',
  'overflow-wrap: anywhere',
  '@media (max-width: 1180px)'
].every((token) => styles.includes(token)));

check('真实浏览器验收覆盖 V2、历史状态、人工核验和两个目标视口', [
  't51-v2-active-1440x900.png',
  't51-legacy-unverified-1280x720.png',
  't51-manual-verification-1440x900.png',
  'width: 1440, height: 900',
  'width: 1280, height: 720'
].every((token) => browserE2e.includes(token)));

const failed = checks.filter((item) => !item.passed);
if (failed.length) {
  console.error('T51 task state V2 validation failed:');
  for (const item of failed) console.error(`- ${item.name}`);
  process.exit(1);
}

console.log(`T51 task state V2 validation passed: ${checks.length}/${checks.length}`);

function readText(relativePath) {
  return fs.readFile(path.join(root, relativePath), 'utf8').catch((error) => {
    if (error?.code === 'ENOENT') return '';
    throw error;
  });
}

function check(name, passed) {
  checks.push({ name, passed: Boolean(passed) });
}

function mapKeys(source, name) {
  const match = source.match(new RegExp(`const ${name}[^=]*= \\{([\\s\\S]*?)\\n\\}(?: satisfies[^;]+)?;`));
  if (!match) return [];
  return [...match[1].matchAll(/^\s{2}([a-z0-9_]+):/gm)].map((item) => item[1]);
}

function sameValues(left, right) {
  return left.length === right.length && left.every((value) => right.includes(value));
}
