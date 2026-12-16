'use client';

import type { OrganizationOperationsSnapshot } from '@/lib/org-operations-api';
import type { AgencyNavigationTarget } from '@/components/workspace/workspace-navigation';
import { agencyActionQueue, customerNeedsAttention } from './agency-overview-projection';
import { WorkspaceButton } from '@/components/workspace/workspace-shell-primitives';
import { WorkspaceActionList } from '@/components/workspace/workspace-operation-primitives';

export function AgencyOverviewWorkspace({
  snapshot,
  onOpen,
  onNavigate
}: {
  snapshot: OrganizationOperationsSnapshot;
  onOpen: (id: string) => void;
  onNavigate: (workspace: AgencyNavigationTarget) => void;
}) {
  const metrics = snapshot.metrics;
  const sourceCustomerCount = metrics.trace.customerIds.length;
  const actions = agencyActionQueue(metrics);
  const attentionCustomers = snapshot.customers.filter(customerNeedsAttention);
  return (
    <div className="management-workspace" data-role-journey="agency-service">
      {actions.length ? <WorkspaceActionList
        label="机构行动队列"
        title="需要处理的事项"
        items={actions.map((action, index) => ({
          id: action.id, label: `${action.count} ${action.label}`, detail: '',
          meta: action.count, tone: action.tone, primary: index === 0,
          onClick: () => onNavigate(action.target)
        }))}
      /> : <div className="management-empty" role="status">当前没有待处理事项</div>}

      <section className="management-workspace-section">
        <div className="management-section-header">
          <div>
            <h2>需要关注的客户</h2>
            <p>逾期 {metrics.overdueCustomerCount} 户 · 未分配 {metrics.unassignedCustomerCount} 户 · 数据范围 {sourceCustomerCount} 户</p>
          </div>
        </div>
        {attentionCustomers.length ? (
          <div className="management-data-grid">
            {attentionCustomers.map((customer) => (
              <div key={customer.enterpriseId} className="management-customer-row">
                <button type="button" data-visual-role="row" className="min-w-0 flex-1 text-left" onClick={() => onOpen(customer.enterpriseId)}>
                  <span className="min-w-0"><strong>{customer.name}</strong><small>负责人 {customer.responsibleUserName || '未分配'} · {customer.nextAction}</small></span>
                  <span>待办 {customer.openTaskCount} · 风险 {customer.riskCount}</span>
                </button>
              </div>
            ))}
          </div>
        ) : <div className="management-empty">当前客户暂无需要关注的事项</div>}
      </section>
      <div className="flex flex-wrap gap-2" aria-label="机构常用入口">
        <WorkspaceButton onClick={() => onNavigate('customers')}>全部客户</WorkspaceButton>
        <WorkspaceButton onClick={() => onNavigate('team')}>团队分工</WorkspaceButton>
        <WorkspaceButton onClick={() => onNavigate('billing')}>客户收费</WorkspaceButton>
      </div>
      <div className="management-workspace-metrics management-metric-band" aria-label="机构经营指标">
        <OverviewMetric icon="客" label="服务客户" value={metrics.serviceCustomerCount} />
        <OverviewMetric icon="办" label="待处理事项" value={metrics.pendingTaskCount} tone="warning" />
        <OverviewMetric icon="险" label="风险客户" value={metrics.riskCustomerCount} tone="danger" />
        <OverviewMetric icon="审" label="待审批" value={metrics.pendingApprovalCount} tone="warning" />
      </div>
    </div>
  );
}

function OverviewMetric({ icon, label, value, tone }: { icon: string; label: string; value: number; tone?: 'warning' | 'danger' }) {
  return <div className="management-metric" data-tone={tone || 'default'}><span aria-hidden="true">{icon}</span><div><p>{label}</p><strong>{value}</strong></div></div>;
}
