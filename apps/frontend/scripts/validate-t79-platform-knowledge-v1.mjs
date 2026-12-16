import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (relative) => fs.readFileSync(path.join(root, relative), 'utf8');
const api = read('src/lib/configuration-api.ts');
const view = read('src/components/platform/platform-knowledge-center.tsx');
const accessE2e = read('e2e/t38-four-space-e2e.mjs');
const packageJson = JSON.parse(read('package.json'));

const governedFields = [
  'questionPatterns', 'keywords', 'requiredMaterials', 'allowedOutputs', 'prohibitedActions',
  'humanConfirmationScenarios', 'accountingFrameworks', 'seedKey', 'topicCode', 'riskLevel',
  'responsibleRole', 'handoffRole', 'sourceStatus', 'sourceCheckedAt', 'reviewDueAt',
  'conflictPriority', 'missingFactResponse'
];

const checks = [
  ['配置接口保留完整治理字段与版本写接口', () => {
    for (const field of governedFields) assert.ok(api.includes(`${field}:`) || api.includes(`${field}?:`), `missing ${field}`);
    for (const operation of ['initializeGlobalKnowledgeV1', 'submitGlobalKnowledge', 'professionallyReviewGlobalKnowledge', 'independentlyReviewGlobalKnowledge', 'publishGlobalKnowledge']) assert.match(api, new RegExp(operation));
  }],
  ['平台知识生产界面不提供任意正文录入', () => {
    assert.match(view, /data-knowledge-mode="catalog-only"/);
    assert.match(view, /平台统一更新通用财税知识/);
    assert.match(view, /同步标准内容/);
    assert.doesNotMatch(view, /<textarea|新增知识|编辑草稿|createGlobalKnowledgeDraft|updateGlobalKnowledgeDraft/);
  }],
  ['知识列表保留搜索与领域状态筛选', () => {
    assert.match(view, /type="search"/);
    assert.match(view, /aria-label="搜索知识"/);
    assert.match(view, /aria-label="知识领域筛选"/);
    assert.match(view, /aria-label="内容状态筛选"/);
    assert.match(view, /const filteredItems = useMemo/);
    assert.match(view, /当前结果/);
    assert.match(view, /清除筛选/);
  }],
  ['版本详情可见来源有效期允许输出和人工确认', () => {
    for (const label of ['来源类型', '来源状态', '适用地区', '适用税种', '生效日期', '复核期限', '允许输出', '人工确认场景']) assert.match(view, new RegExp(label));
    assert.match(view, /待人工核验 · 当前不可使用/);
  }],
  ['审核与发布使用固定治理结论且保持双人分离', () => {
    assert.match(view, /reviewComments/);
    assert.match(view, /专业审核通过/);
    assert.match(view, /独立复核通过/);
    assert.match(view, /编写人不能审核自己整理的内容/);
    assert.match(view, /发布已复核内容/);
  }],
  ['T79 验证纳入前端总检查', () => {
    assert.equal(packageJson.scripts['validate:t79-platform-knowledge'], 'node scripts/validate-t79-platform-knowledge-v1.mjs');
    assert.match(packageJson.scripts.check, /validate:t79-platform-knowledge/);
    assert.match(packageJson.scripts['e2e:t79-platform-access'], /T38_E2E_SCOPE=platform-access-denial/);
    assert.match(packageJson.scripts['e2e:t79-platform-knowledge'], /T38_E2E_SCOPE=platform-knowledge-current/);
  }],
  ['非平台角色仍由页面和接口双重拒绝', () => {
    assert.match(accessE2e, /没有访问此工作区的权限/);
    assert.match(accessE2e, /platformKnowledgeVisible: false/);
    assert.match(accessE2e, /globalKnowledgeRequestsFromPage: 0/);
    assert.match(accessE2e, /PLATFORM_PERMISSION_DENIED/);
  }]
];

const failures = [];
for (const [name, run] of checks) {
  try { run(); } catch (error) { failures.push(`${name}: ${error.message}`); }
}
if (failures.length) {
  console.error(`T79 platform knowledge validation failed: ${failures.length}/${checks.length}`);
  failures.forEach((failure) => console.error(`- ${failure}`));
  process.exitCode = 1;
} else console.log(`T79 platform knowledge validation passed: ${checks.length}/${checks.length}`);
