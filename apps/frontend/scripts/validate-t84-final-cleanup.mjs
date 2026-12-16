import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const [operator, agency, foundation, globalStyles] = await Promise.all([
  read('src/components/workbench/operator-server-workspace.tsx'),
  read('src/components/admin/agency-server-workspace.tsx'),
  read('app/workspace-foundation.css'),
  read('app/globals.css')
]);

const checks = [];
const check = (name, passed) => checks.push({ name, passed: Boolean(passed) });

check('删除四个已无引用的旧界面局部函数', [
  'function StatusPill(',
  'function looksLikeStructuredSystemMessage(',
  'function caseQueueItem(',
  'function stageLabel('
].every((token) => !`${operator}\n${agency}`.includes(token)));
check('三个大空间主文件相对任务基线均净减少',
  operator.split('\n').length < 4171 && agency.split('\n').length < 2056);
check('全局样式不增长且新样式位于独立基础层',
  globalStyles.split('\n').length <= 11292
  && foundation.includes('.customer-create-steps')
  && foundation.includes('.customer-service-layout'));
check('工作端保持减少动效和 44px 控件约束',
  foundation.includes('@media (prefers-reduced-motion: reduce)')
  && foundation.includes('min-height: 44px'));

const failed = checks.filter((item) => !item.passed);
if (failed.length) {
  console.error('T84 final cleanup validation failed:');
  for (const item of failed) console.error(`- ${item.name}`);
  process.exit(1);
}
console.log(`T84 final cleanup validation passed: ${checks.length}/${checks.length}`);

function read(relativePath) {
  return fs.readFile(path.join(root, relativePath), 'utf8');
}
