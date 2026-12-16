import fs from 'node:fs';
import assert from 'node:assert/strict';

const read = (path) => fs.readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const platform = read('src/components/platform/platform-service-template-center.tsx');
const knowledge = read('src/components/platform/platform-knowledge-center.tsx');
const agency = read('src/components/admin/agency-knowledge-and-rules-workspace.tsx');
const agencyContent = read('src/components/admin/agency-knowledge-center.tsx');
const policyApi = read('src/lib/policy-governance-api.ts');

assert.match(platform, /新增/);
assert.match(platform, /导入/);
assert.match(platform, /确认发布/);
assert.match(knowledge, /财税知识/);
assert.match(knowledge, /更新记录/);
assert.match(policyApi, /\/api\/platform\/policy-updates\/list/);

for (const label of ['项目与价格', '合同', '服务流程', '常用知识']) {
  assert.match(`${agency}\n${agencyContent}`, new RegExp(label));
}

const visibleText = `${platform}\n${knowledge}\n${agency}\n${agencyContent}`
  .match(/>[^<{]+</g)?.join('\n') || '';
for (const banned of ['knowledgeLayer', 'workflowVersionId', 'organizationId', '治理版本']) {
  assert.equal(visibleText.includes(banned), false, `technical copy leaked: ${banned}`);
}

console.log('T96 unified content center validation passed.');
