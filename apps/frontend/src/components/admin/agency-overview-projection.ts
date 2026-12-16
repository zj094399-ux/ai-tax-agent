export type AgencyActionMetrics = { pendingTaskCount: number; riskCustomerCount: number; pendingApprovalCount: number; unassignedCustomerCount: number };
export function agencyActionQueue(metrics: AgencyActionMetrics) {
  return [
    { id: 'risk', count: metrics.riskCustomerCount, label: '家风险客户待确认', target: 'risk' as const, tone: 'danger' as const },
    { id: 'approvals', count: metrics.pendingApprovalCount, label: '项操作等待确认', target: 'approvals' as const, tone: 'warning' as const },
    { id: 'customers', count: metrics.pendingTaskCount, label: '项客户服务待处理', target: 'customers' as const, tone: 'warning' as const },
    { id: 'assignment', count: metrics.unassignedCustomerCount, label: '家客户待分配负责人', target: 'customers' as const, tone: 'warning' as const }
  ].filter((item) => item.count > 0);
}
export function customerNeedsAttention(customer: { responsibleUserId?: string | null; openTaskCount: number; overdueTaskCount: number; riskCount: number }) {
  return !customer.responsibleUserId || customer.openTaskCount > 0 || customer.overdueTaskCount > 0 || customer.riskCount > 0;
}
