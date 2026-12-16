import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const api = read('src/lib/policy-governance-api.ts');
const center = read('src/components/admin/agency-policy-governance-center.tsx');
const governance = read('src/components/admin/agency-professional-governance-center.tsx');

for (const token of [
  "'/api/policy-updates/list'",
  "'/api/policy-updates/run'",
  "'/api/policy-updates/review'",
  'POLICY_SELF_REVIEW_FORBIDDEN',
  'POLICY_VERSION_CONFLICT'
]) {
  assert.ok(api.includes(token), `policy governance API contract is missing: ${token}`);
}

for (const token of [
  '待确认',
  '采集失败',
  '政府官网依据',
  '适用地区',
  '适用税种或领域',
  '生效日期',
  '相较现行做法的变化',
  '人工整理后的政策摘要',
  '复核意见',
  '确认复核并发布',
  '驳回候选',
  '停用政策参考',
  '单人机构可由当前负责人完成确认',
  '不会写入客户账务',
  'data-testid="policy-governance-center"'
]) {
  assert.ok(center.includes(token), `policy governance state, field or safety copy is missing: ${token}`);
}

assert.ok(center.includes('window.confirm'), 'publish and deprecate actions must require explicit confirmation');
assert.ok(center.includes('const canReview = capabilities.canPublish;'), 'the UI must allow an authorized single-person agency to confirm publication');
assert.ok(!center.includes('localStorage'), 'policy candidates must not be persisted in localStorage');
assert.ok(!center.includes('sessionStorage'), 'policy candidates must not be persisted in sessionStorage');
assert.ok(!center.includes('API Key'), 'the institution policy page must not display credential fields');
assert.ok(governance.includes("{ id: 'policy', label: '政策复核' }"), 'policy governance must be discoverable from professional knowledge');
assert.ok(governance.includes('<AgencyPolicyGovernanceCenter />'), 'policy governance component must be rendered by its tab');

console.log('T74-C2 policy governance validation passed: governed collection, authorized confirmation, structured publication and safe failure states are present.');

function read(relative) {
  return fs.readFileSync(path.join(root, relative), 'utf8');
}
