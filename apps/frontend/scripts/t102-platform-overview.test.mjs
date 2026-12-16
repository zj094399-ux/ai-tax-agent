import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
test('平台只有已加载且零事项时才能显示队列已清', async () => {
  const { platformQueueState } = await import('../src/components/platform/platform-overview-state.ts');
  assert.equal(platformQueueState(0, 0).status, 'empty');
  assert.equal(platformQueueState(undefined, 0).status, 'incomplete');
  assert.equal(platformQueueState(0, undefined).status, 'incomplete');
  assert.equal(platformQueueState(2, 0).status, 'pending');
  assert.deepEqual(platformQueueState(0, 0).actions, []);
  assert.deepEqual(platformQueueState(2, 3).actions.map((item) => item.id), ['tenant-attention', 'governance-pending']);
});
test('套餐与额度页名称和入口一致', async () => {
  const text = await readFile(new URL('../src/components/platform/platform-workspaces.tsx', import.meta.url), 'utf8');
  assert.match(text, /<WorkspaceFrame title="套餐与额度"/);
  assert.doesNotMatch(text, /<WorkspaceFrame title="商业化"/);
});
