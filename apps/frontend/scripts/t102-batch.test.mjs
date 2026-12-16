import test from 'node:test';
import assert from 'node:assert/strict';
import { materialReminderBatchCandidates, preparationBatchCandidates, runLowRiskBatch } from '../src/components/workbench/operator-batch.ts';

test('50 客户部分成功后只重试失败对象，不重复成功操作', async () => {
  const items = Array.from({ length: 50 }, (_, index) => ({ key: `synthetic-${index}` }));
  const calls = new Map();
  const execute = async ({ key }) => {
    calls.set(key, (calls.get(key) || 0) + 1);
    if (key === 'synthetic-7' && calls.get(key) === 1) throw new Error('服务暂不可用');
  };
  const first = await runLowRiskBatch(items, execute);
  assert.equal(first.filter((result) => result.status === 'succeeded').length, 49);
  const second = await runLowRiskBatch(items, execute, first);
  assert.equal(second.filter((result) => result.status === 'succeeded').length, 50);
  assert.equal([...calls.values()].reduce((sum, value) => sum + value, 0), 51);
});
test('单次列表中重复对象只执行一次', async () => {
  let calls = 0;
  const result = await runLowRiskBatch([{ key: 'a' }, { key: 'a' }], async () => { calls += 1; });
  assert.equal(calls, 1);
  assert.equal(result.length, 1);
});
test('逐项失败保留可展示的实际原因', async () => {
  const result = await runLowRiskBatch([{ key: 'a' }], async () => { throw new Error('事项已被其他人更新，请重新加载'); });
  assert.equal(result[0].message, '事项已被其他人更新，请重新加载');
});

test('只批量启动当前范围内可安全收集资料的准备任务', () => {
  const task = (id, overrides = {}) => ({
    id,
    organizationId: 'org_a',
    enterpriseId: `enterprise_${id}`,
    type: 'tax',
    title: `申报准备 ${id}`,
    status: 'created',
    version: 1,
    createdAt: '2026-09-09T00:00:00.000Z',
    updatedAt: '2026-09-09T00:00:00.000Z',
    ...overrides
  });
  const candidates = preparationBatchCandidates([
    task('ready'),
    task('outside'),
    task('risk', { type: 'risk' }),
    task('running', { status: 'processing' }),
    task('protected', { t80Execution: { state: {} } }),
    task('unverified', { stateProjectionStatus: 'manual_verification_required' })
  ], ['ready', 'risk', 'running', 'protected', 'unverified']);

  assert.deepEqual(candidates.map((item) => item.id), ['ready']);
});

test('只向当前范围内正在收集资料的 V2 事项发送站内提醒', () => {
  const task = (id, overrides = {}) => ({
    id,
    organizationId: 'org_a',
    enterpriseId: `enterprise_${id}`,
    type: 'tax',
    title: `资料收集 ${id}`,
    status: 'processing',
    version: 2,
    stateModelVersion: 'v2',
    stateProjectionStatus: 'v2_active',
    stateV2: { mainStatus: 'processing', businessStage: 'material_collection' },
    ...overrides
  });
  const candidates = materialReminderBatchCandidates([
    task('ready'),
    task('outside'),
    task('review', { stateV2: { mainStatus: 'processing', businessStage: 'review' } }),
    task('legacy', { stateModelVersion: 'legacy', stateProjectionStatus: 'manual_verification_required' }),
    task('completed', { stateV2: { mainStatus: 'completed', businessStage: 'material_collection' } })
  ], ['ready', 'review', 'legacy', 'completed']);

  assert.deepEqual(candidates.map((item) => item.id), ['ready']);
});
