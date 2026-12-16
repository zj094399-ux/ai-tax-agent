import test from 'node:test';
import assert from 'node:assert/strict';
import { applyQueueView } from '../src/components/workbench/operator-queue-view.ts';

function sample(size) {
  return Array.from({ length: size }, (_, index) => ['2026-07', '2026-08'].map((period) => ({
    enterpriseId: `synthetic-${index}`, customer: `合成客户${String(index).padStart(3, '0')}长名称测试`, period,
    updatedAt: '2026-09-01T00:00:00Z', key: `${index}:${period}`
  }))).flat().reverse();
}
for (const size of [1, 50, 200]) {
  test(`${size} 客户固定样本按客户和所属期隔离筛选`, () => {
    const items = sample(size);
    const before = JSON.stringify(items);
    const selected = applyQueueView(items, { enterpriseId: 'synthetic-0', period: '2026-07', order: 'customer_period' });
    assert.deepEqual(selected.map((item) => item.key), ['0:2026-07']);
    assert.equal(JSON.stringify(items), before);
  });
}
test('空样本和缺失所属期保持真实，不补成当前月份', () => {
  const filter = { enterpriseId: '', period: '未提供', order: 'customer_period' };
  assert.deepEqual(applyQueueView([], filter), []);
  assert.equal(applyQueueView([{ enterpriseId: 'a', customer: '合成企业', period: '未提供', updatedAt: '' }], filter)[0].period, '未提供');
});
test('按客户和所属期排列时每个客户的事项相邻', () => {
  const result = applyQueueView(sample(50), { enterpriseId: '', period: '', order: 'customer_period' });
  assert.equal(result[0].enterpriseId, 'synthetic-0');
  assert.equal(result[1].enterpriseId, 'synthetic-0');
  assert.equal(result[0].period, '2026-08');
});

test('队列增加可选筛选后按内容排列，不把第三块固定撑成240px', async () => {
  const { readFile } = await import('node:fs/promises');
  const css = await readFile(new URL('../app/workspace-foundation.css', import.meta.url), 'utf8');
  const queue = css.match(/\.operator-workbench-v51 \.operator-workbench-queue\s*\{([^}]+)/)[1];
  assert.match(queue, /display:\s*flex/);
  assert.match(queue, /flex-direction:\s*column/);
  const label = css.match(/\.operator-context-filters label\s*\{([^}]+)/)[1];
  assert.match(label, /white-space:\s*nowrap/);
});
