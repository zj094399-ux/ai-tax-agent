import type { PlatformTenant } from '@/lib/platform-api';

export function BusinessFocusRow({
  label,
  value,
  tone = 'default'
}: {
  label: string;
  value: string;
  tone?: 'default' | 'warning' | 'muted';
}) {
  return (
    <div className="management-business-focus-row">
      <span className="text-sm font-medium text-muted">{label}</span>
      <strong className={tone === 'warning' ? 'text-amber-700' : tone === 'muted' ? 'text-slate-500' : 'text-ink'}>{value}</strong>
    </div>
  );
}

export function UnavailableBusinessSection({ title, description }: { title: string; description: string }) {
  return (
    <section className="management-panel">
      <div className="management-section-header"><h3>{title}</h3></div>
      <div className="px-4 py-8 text-center">
        <p className="text-sm font-semibold text-slate-700">数据源未接入</p>
        <p className="mx-auto mt-2 max-w-xl text-sm leading-6 text-muted">{description}</p>
      </div>
    </section>
  );
}

export function PlatformBillingTenantContext({ tenants, selectedTenantId, onSelectTenant }: { tenants: PlatformTenant[]; selectedTenantId: string; onSelectTenant: (tenantId: string) => void }) {
  const selected = tenants.find((tenant) => (tenant.organizationId || tenant.id) === selectedTenantId);
  return (
    <section className="management-panel" data-testid="platform-billing-tenant-context">
      <div className="management-section-header">
        <div><h3>当前机构</h3><p>套餐、额度与账单都在该机构上下文中操作</p></div>
        <label className="min-w-64 text-sm font-medium text-slate-700">选择机构
          <select className="management-input mt-1 w-full" value={selectedTenantId} onChange={(event) => onSelectTenant(event.target.value)}>
            {tenants.map((tenant) => <option key={tenant.id} value={tenant.organizationId || tenant.id}>{tenant.name}</option>)}
          </select>
        </label>
      </div>
      {selected ? <div className="grid gap-3 border-t border-line px-4 py-3 text-sm sm:grid-cols-3"><Fact label="机构" value={selected.name} /><Fact label="当前套餐" value={selected.plan?.name || '未绑定'} /><Fact label="套餐额度" value={String(selected.plan?.cycleCredits || '未设置')} /></div> : null}
    </section>
  );
}

function Fact({ label, value }: { label: string; value: string }) {
  return <div><dt className="text-xs text-muted">{label}</dt><dd className="mt-1 font-medium text-ink">{value}</dd></div>;
}
