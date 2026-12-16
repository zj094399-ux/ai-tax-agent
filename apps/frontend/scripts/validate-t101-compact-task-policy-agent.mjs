import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const root = new URL('../', import.meta.url);
const read = (path) => readFile(new URL(path, root), 'utf8');

const [foundation, e2e, packageJson, workbench] = await Promise.all([
  read('app/workspace-foundation.css'),
  read('e2e/t38-four-space-e2e.mjs'),
  read('package.json'),
  read('src/components/workbench/operator-server-workspace.tsx')
]);

const checks = [];
const check = (name, passed) => checks.push({ name, passed: Boolean(passed) });

check('财税任务卡按内容紧凑排列而不是均分队列高度',
  /\.operator-workbench-v51\s+\.operator-queue-list\s*\{[^}]*grid-template-rows:\s*none;[^}]*grid-auto-rows:\s*max-content;[^}]*align-content:\s*start;/s.test(foundation));

check('财税任务队列内容超出时独立滚动',
  /\.operator-workbench-v51\s+\.operator-queue-list\s*\{[^}]*overflow-y:\s*auto;/s.test(foundation));

check('浏览器回归检查任务卡之间没有分布式大空白',
  e2e.includes('operator-compact-queue')
  && e2e.includes('oversizedGaps'));

check('AI 已答复的普通咨询不进入人工任务队列',
  workbench.includes('isAiAnsweredConsultation')
  && /serverTasks\.filter\(\(task\)\s*=>\s*!isAiAnsweredConsultation\(task\)\)/s.test(workbench));

check('T101 保护测试接入前端预检',
  packageJson.includes('validate:t101-compact-task-policy-agent')
  && /validate:t100-deep-operation-simplification[^\n]+validate:t101-compact-task-policy-agent/.test(packageJson));

const failed = checks.filter((item) => !item.passed);
if (failed.length) {
  console.error('T101 compact task and policy agent validation failed:');
  for (const item of failed) console.error(`- ${item.name}`);
  process.exit(1);
}

assert.equal(failed.length, 0);
console.log(`T101 compact task and policy agent validation passed: ${checks.length}/${checks.length}`);
