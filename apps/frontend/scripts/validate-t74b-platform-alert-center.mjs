import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const frontendRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const api = fs.readFileSync(path.join(frontendRoot, 'src/lib/platform-api.ts'), 'utf8');
const workspace = fs.readFileSync(path.join(frontendRoot, 'src/components/platform/platform-workspaces.tsx'), 'utf8');
const center = fs.readFileSync(path.join(frontendRoot, 'src/components/platform/platform-alert-center.tsx'), 'utf8');

for (const required of [
  "platformRequest('/api/alerts/list'",
  "platformRequest('/api/alerts/transition'",
  'operationalAlerts: PlatformResource<OperationalAlertList>',
  "'claimed' | 'transferred' | 'closed' | 'reopened'"
]) {
  assert.ok(api.includes(required), `platform alert API contract is missing: ${required}`);
}

for (const required of [
  'PlatformAlertCenter',
  "item.status === 'open'",
  "item.status === 'acknowledged'",
  "item.severity === 'critical'"
]) {
  assert.ok(workspace.includes(required), `risk workspace integration is missing: ${required}`);
}

for (const required of [
  '系统内部运行告警',
  '页面操作会留下系统操作记录，但不代表外部通知已经送达',
  '认领告警',
  '转交处理',
  '关闭告警',
  '重新打开',
  '处置结论',
  '处置记录',
  '请选择负责人',
  '跨机构告警仅供查看，请由对应机构负责人处置',
  '每页最多'
]) {
  assert.ok(center.includes(required), `alert center behavior is missing: ${required}`);
}

assert.ok(center.includes("state.action === 'closed' ? 'management-button-danger'"), 'close action must use the danger button style');
assert.ok(center.includes("state.comment.trim().length < 2"), 'high-risk alert transitions must require a meaningful reason');
assert.ok(center.includes('selected.organizationId === currentOrganizationId'), 'cross-organization alerts must be read-only');
assert.ok(center.includes("alerting?.state === 'available'"), 'external alert provider state must be presented honestly');
assert.ok(!center.includes('通知已发送'), 'the UI must not claim external notification success');
assert.ok(!center.includes('实时推送'), 'the UI must not claim real-time push without an enabled provider');

console.log('T74-B platform alert center validation passed: API contract, workflow actions, provider truthfulness and confirmation controls are present.');
