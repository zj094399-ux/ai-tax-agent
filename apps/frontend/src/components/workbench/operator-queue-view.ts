export type QueueViewItem = { enterpriseId: string; customer: string; period: string; updatedAt: string };
export type QueueViewFilter = { enterpriseId: string; period: string; order: 'recent' | 'customer_period' };

export function applyQueueView<T extends QueueViewItem>(items: readonly T[], filter: QueueViewFilter): T[] {
  const selected = items.filter((item) => (!filter.enterpriseId || item.enterpriseId === filter.enterpriseId)
    && (!filter.period || item.period === filter.period));
  if (filter.order === 'customer_period') selected.sort((left, right) =>
    left.customer.localeCompare(right.customer, 'zh-CN')
    || left.enterpriseId.localeCompare(right.enterpriseId)
    || right.period.localeCompare(left.period)
    || right.updatedAt.localeCompare(left.updatedAt));
  return selected;
}
