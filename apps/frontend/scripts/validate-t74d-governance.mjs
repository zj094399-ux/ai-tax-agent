import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const agency = fs.readFileSync(path.join(root, 'src/components/admin/agency-server-workspace.tsx'), 'utf8');
const platform = fs.readFileSync(path.join(root, 'src/components/platform/platform-external-governance-center.tsx'), 'utf8');
const agencyApi = fs.readFileSync(path.join(root, 'src/lib/agency-api.ts'), 'utf8');
const platformApi = fs.readFileSync(path.join(root, 'src/lib/platform-api.ts'), 'utf8');

for (const expected of [
  '客户沟通偏好',
  '确认删除记忆',
  '正式账务与历史责任链未受影响',
  '统一审批入口',
  '查看业务详情',
  'loadUnifiedApprovals'
]) {
  assert.equal(agency.includes(expected) || agencyApi.includes(expected), true, `missing agency governance marker: ${expected}`);
}

for (const expected of [
  '成本规则',
  '待独立审批',
  '来源依据',
  '申请撤回',
  '不形成财务确认成本',
  'reviewPlatformCostRule',
  'rollbackPlatformCostRule'
]) {
  assert.equal(platform.includes(expected) || platformApi.includes(expected), true, `missing platform governance marker: ${expected}`);
}

assert.equal(agency.includes('reviewAction'), false, 'unified queue must not review directly');
assert.equal(platform.includes('API Key'), false, 'cost governance must not collect provider credentials');

console.log('T74-D governance validation passed: memory masking and confirmation, summary-only approval queue, and independently reviewed versioned cost rules are present.');
