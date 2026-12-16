import type { BackendTaxTask } from '@/lib/agency-api';

export type BatchItem = { key: string };
export type BatchResult = { key: string; status: 'succeeded' | 'failed'; message: string };

export async function runLowRiskBatch<T extends BatchItem>(items: readonly T[], execute: (item: T) => Promise<unknown>, previous: readonly BatchResult[] = []): Promise<BatchResult[]> {
  const completed = new Map(previous.filter((result) => result.status === 'succeeded').map((result) => [result.key, result]));
  const results: BatchResult[] = [];
  for (const item of new Map(items.map((item) => [item.key, item])).values()) {
    const prior = completed.get(item.key);
    if (prior) {
      results.push(prior);
      continue;
    }
    try {
      await execute(item);
      results.push({ key: item.key, status: 'succeeded', message: '已完成' });
    } catch (cause) {
      results.push({ key: item.key, status: 'failed', message: cause instanceof Error ? cause.message : '处理失败，请重新加载后重试' });
    }
  }
  return results;
}

export function preparationBatchCandidates(tasks: readonly BackendTaxTask[], visibleTaskIds: readonly string[]) {
  const visible = new Set(visibleTaskIds);
  return tasks.filter((task) => visible.has(task.id)
    && task.status === 'created'
    && !task.t80Execution
    && !['risk', 'consultation', 'collection'].includes(task.type)
    && (!task.stateProjectionStatus || task.stateProjectionStatus === 'v2_active'));
}

export function materialReminderBatchCandidates(tasks: readonly BackendTaxTask[], visibleTaskIds: readonly string[]) {
  const visible = new Set(visibleTaskIds);
  return tasks.filter((task) => visible.has(task.id)
    && task.stateModelVersion === 'v2'
    && task.stateProjectionStatus === 'v2_active'
    && task.stateV2?.mainStatus === 'processing'
    && task.stateV2?.businessStage === 'material_collection');
}
