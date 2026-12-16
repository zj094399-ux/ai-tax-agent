import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (relative) => fs.readFileSync(path.join(root, relative), 'utf8');

const api = read('src/lib/platform-api.ts');
const dialog = read('src/components/platform/platform-inspection-dialog.tsx');
const view = read('src/components/platform/platform-inspection-view.tsx');
const preview = read('src/components/platform/platform-inspection-preview.tsx');
const e2e = read('e2e/t38-four-space-e2e.mjs');
const packageJson = JSON.parse(read('package.json'));

const checks = [
  ['知识巡检进入服务端目标类型', () => {
    assert.match(api, /'knowledge'/);
    assert.match(api, /knowledgeRecords/);
    assert.match(dialog, /value="knowledge"/);
  }],
  ['企业范围可选且访问原因必填', () => {
    assert.match(dialog, /企业范围（可选）/);
    assert.match(dialog, /至少 6 个字符的访问原因/);
  }],
  ['最长十五分钟和元数据边界明确', () => {
    assert.match(dialog, /最长 15 分钟/);
    assert.match(view, /不含知识正文 · 最长 15 分钟 · 全程留痕/);
    assert.match(preview, /知识标题、正文、来源地址、负责人和复核人均不返回/);
  }],
  ['平台界面没有知识写操作', () => {
    assert.match(preview, /不能在此编辑、发布、回滚或停用机构知识/);
    assert.doesNotMatch(preview, /onPublish|onRollback|onDeprecate|onSave/);
  }],
  ['真实浏览器覆盖只读和敏感正文不显示', () => {
    assert.match(e2e, /标准知识临时抽查/);
    assert.match(e2e, /T38 机构服务口径/);
    assert.match(e2e, /1280, height: 720/);
    assert.match(packageJson.scripts.check, /validate:t54-platform-knowledge-access/);
  }]
];

const failures = [];
for (const [name, run] of checks) {
  try {
    run();
  } catch (error) {
    failures.push(`${name}: ${error.message}`);
  }
}

if (failures.length) {
  console.error(`T54 platform knowledge access validation failed: ${failures.length}/${checks.length}`);
  failures.forEach((failure) => console.error(`- ${failure}`));
  process.exitCode = 1;
} else {
  console.log(`T54 platform knowledge access validation passed: ${checks.length}/${checks.length}`);
}
