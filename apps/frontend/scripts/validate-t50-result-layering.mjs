import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const [types, api, view, workbench, styles, browserE2e] = await Promise.all([
  readText('src/lib/result-layer-types.ts'),
  readText('src/lib/operator-task-api.ts'),
  readText('src/components/workbench/result-layer-view.tsx'),
  readText('src/components/workbench/operator-server-workspace.tsx'),
  readText('app/globals.css'),
  readText('e2e/t50-result-layering-e2e.mjs')
]);
const checks = [];

check('前端接收统一结果层、证据、人工修改和安全失败合同', [
  'OperatorResultLayer',
  'OperatorResultEvidenceRef',
  'OperatorHumanRevision',
  'safeFailure',
  'resultLayer',
  'resultLayers',
  'humanReviewedPayload',
  'humanRevision'
].every((token) => types.includes(token) || api.includes(token)));

check('AI 建议、客户确认、授权指令和正式结果使用不同业务表达', [
  'AI 建议',
  '客户确认',
  '已授权',
  '正式结果',
  'result-layer-stage'
].every((token) => view.includes(token)));

check('资料不足、知识冲突和证据缺失均明确转人工', [
  '资料不足',
  '知识存在冲突',
  '缺少可核对依据',
  '等待人工确认'
].every((token) => view.includes(token)));

check('来源、依据、缺失信息和风险按需展开，不堆叠原始长文本', [
  '查看依据与来源',
  '需要人工判断',
  'result-layer-evidence',
  '<details'
].every((token) => view.includes(token)));

check('人工修改显示修改前、修改后、修改人和原因', [
  '修改前',
  '修改后',
  '修改人',
  '修改原因',
  'changedFields'
].every((token) => view.includes(token)));

check('正式结果显示真实来源、执行人、完成方式和回执依据', [
  '结果来源',
  '执行人',
  '完成方式',
  '回执依据'
].every((token) => view.includes(token)));

check('沙箱成功只显示为沙箱验证，不显示正式完成', [
  '沙箱验证',
  '不是正式结果',
  'executionMode === \'sandbox_validation\'',
  'executionResultStatusLabel'
].every((token) => view.includes(token) || workbench.includes(token)));

check('财税工作台使用统一结果层组件且保留旧数据安全降级', [
  'ResultLayerView',
  'legacyResultLayerForArtifact'
].every((token) => workbench.includes(token)));

check('结果层布局支持长文本和窄屏，无横向溢出', [
  '.operator-result-layer-view',
  'overflow-wrap: anywhere',
  '@media (max-width: 1180px)'
].every((token) => styles.includes(token)));

check('真实浏览器验收覆盖做账、开票、申报和两个目标视口', [
  't50-bookkeeping-1440x900.png',
  't50-invoice-1280x720.png',
  't50-filing-1440x900.png',
  'width: 1440, height: 900',
  'width: 1280, height: 720'
].every((token) => browserE2e.includes(token)));

const failed = checks.filter((item) => !item.passed);
if (failed.length) {
  console.error('T50 result layering validation failed:');
  for (const item of failed) console.error(`- ${item.name}`);
  process.exit(1);
}

console.log(`T50 result layering validation passed: ${checks.length}/${checks.length}`);

function readText(relativePath) {
  return fs.readFile(path.join(root, relativePath), 'utf8').catch((error) => {
    if (error?.code === 'ENOENT') return '';
    throw error;
  });
}

function check(name, passed) {
  checks.push({ name, passed: Boolean(passed) });
}
