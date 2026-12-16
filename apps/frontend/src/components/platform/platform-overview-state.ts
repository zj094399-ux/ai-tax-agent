export function platformQueueState(attention?: number, governancePending?: number) {
  const actions = [
    { id: 'tenant-attention', count: attention || 0, label: '家机构需要跟进', target: 'tenants' as const },
    { id: 'governance-pending', count: governancePending || 0, label: '项运营待办', target: 'health' as const }
  ].filter((item) => item.count > 0);
  return { actions, status: attention === undefined || governancePending === undefined ? 'incomplete' : actions.length ? 'pending' : 'empty' };
}
