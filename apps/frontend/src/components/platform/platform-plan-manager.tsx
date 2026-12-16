'use client';

import { useCallback, useEffect, useState } from 'react';
import {
  loadAgentCapabilityCatalog,
  type BusinessCapability
} from '@/lib/agent-capability-api';
import {
  upsertPlatformPlan,
  type PlatformPlan,
  type PlatformTenant
} from '@/lib/platform-api';

const FORMAL_PLAN_TIERS = [
  { name: 'Plus', cycleCredits: 1000 },
  { name: 'Pro', cycleCredits: 5000 },
  { name: 'Pro Max', cycleCredits: 10000 }
] as const;
type FormalPlanTierName = (typeof FORMAL_PLAN_TIERS)[number]['name'];

const DEFAULT_T81_WORKFLOW_IDS = [
  'customer_acceptance_handover',
  'monthly_service_materials',
  'invoice_application_review',
  'bookkeeping_review_posting',
  'filing_authorization_receipt',
  'exception_resolution_recheck',
  'employee_departure_transfer',
  'customer_pause_termination_archive'
];
const DEFAULT_T81_KNOWLEDGE_COLLECTION_IDS = ['platform-common-knowledge-v1'];
const DEFAULT_T81_AGENT_IDS = [
  'customer-agent',
  'invoice-agent',
  'bookkeeping-agent',
  'tax-filing-agent',
  'risk-agent',
  'collection-agent',
  'customer-success-agent',
  'tax-supervisor-agent'
];

export function PlatformPlanManager({ plans, tenants, selectedTenantId, onReload }: { plans: PlatformPlan[]; tenants: PlatformTenant[]; selectedTenantId: string; onReload: () => Promise<void> }) {
  const [editing, setEditing] = useState<PlatformPlan>();
  const [creating, setCreating] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [businessCapabilities, setBusinessCapabilities] = useState<BusinessCapability[]>([]);
  const [capabilitiesLoading, setCapabilitiesLoading] = useState(true);

  const loadCapabilities = useCallback(async () => {
    setCapabilitiesLoading(true);
    setError('');
    try {
      const catalog = await loadAgentCapabilityCatalog();
      setBusinessCapabilities(catalog.businessCapabilities);
    } catch (cause) {
      setBusinessCapabilities([]);
      setError(messageOf(cause));
    } finally {
      setCapabilitiesLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadCapabilities();
  }, [loadCapabilities]);

  async function toggle(plan: PlatformPlan) {
    const organizationId = organizationIdForPlan(plan, tenants);
    const tenant = tenants.find((item) => (item.organizationId || item.id) === organizationId);
    const tier = formalPlanTier(plan.name);
    if (!organizationId || !tenant || !tier) {
      setError('请先将该套餐调整为正式档位并关联已创建机构。');
      return;
    }
    if (!window.confirm(`确认${plan.status === 'active' ? '停用' : '启用'}“${plan.name}”？已绑定机构不会被删除，但后续不可再选择停用套餐。`)) return;
    setBusy(true);
    setError('');
    try {
      await upsertPlatformPlan({
        ...plan,
        organizationId,
        name: tier.name,
        target: tenant.name,
        cycleCredits: tier.cycleCredits,
        aiCallQuotaMonthly: tier.cycleCredits,
        cycleRollover: false,
        status: plan.status === 'active' ? 'disabled' : 'active'
      });
      setNotice('套餐状态已更新。');
      await onReload();
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="management-panel" data-testid="platform-plan-manager">
      <div className="management-section-header"><div><h3>套餐维护</h3><p>维护服务范围、客户额度和月费预计口径</p></div><button type="button" className="management-button-primary" disabled={capabilitiesLoading || !businessCapabilities.length} title={!businessCapabilities.length ? '业务服务尚未加载' : undefined} onClick={() => { setCreating(true); setEditing(undefined); }}>新增套餐</button></div>
      {error ? <div className="management-alert mx-4 mt-3" data-tone="error" aria-live="assertive"><span>{error}</span>{!businessCapabilities.length ? <button type="button" onClick={() => void loadCapabilities()}>重新加载</button> : null}</div> : null}
      {notice ? <p className="management-alert mx-4 mt-3" aria-live="polite">{notice}</p> : null}
      <div className="management-data-grid">
        {plans.map((plan) => (
          <div key={plan.id} className="grid items-center gap-3 border-t border-line px-4 py-3 text-sm md:grid-cols-[minmax(140px,1fr)_100px_100px_90px_180px]">
            <span><strong className="block text-ink">{plan.name}</strong><small className="text-muted">{plan.target || '全部机构'}</small></span>
            <span>{money(plan.monthlyPriceCents)}</span>
            <span>{plan.customerLimit || '不限'} 家</span>
            <span>{plan.status === 'active' ? '已启用' : '已停用'}</span>
            <span className="flex justify-end gap-2"><button type="button" className="management-button-secondary" disabled={busy || capabilitiesLoading || !businessCapabilities.length} onClick={() => { setEditing(plan); setCreating(false); }}>编辑</button><button type="button" className="management-button-secondary" disabled={busy} onClick={() => void toggle(plan)}>{plan.status === 'active' ? '停用' : '启用'}</button></span>
          </div>
        ))}
        {!plans.length ? <p className="px-4 py-8 text-center text-sm text-muted">暂无套餐</p> : null}
      </div>
      {creating || editing ? <PlanDialog plan={editing} tenants={tenants} selectedTenantId={selectedTenantId} businessCapabilities={businessCapabilities} busy={busy} onClose={() => { setEditing(undefined); setCreating(false); }} onSave={async (input) => {
        setBusy(true);
        setError('');
        try {
          await upsertPlatformPlan(input);
          setEditing(undefined);
          setCreating(false);
          setNotice('套餐已保存。');
          await onReload();
        } catch (cause) {
          setError(messageOf(cause));
        } finally {
          setBusy(false);
        }
      }} /> : null}
    </section>
  );
}

function PlanDialog({ plan, tenants, selectedTenantId, businessCapabilities, busy, onClose, onSave }: { plan?: PlatformPlan; tenants: PlatformTenant[]; selectedTenantId: string; businessCapabilities: BusinessCapability[]; busy: boolean; onClose: () => void; onSave: (input: Parameters<typeof upsertPlatformPlan>[0]) => Promise<void> }) {
  const initialTier = formalPlanTier(plan?.name);
  const [name, setName] = useState<FormalPlanTierName | ''>(initialTier?.name || '');
  const [organizationId, setOrganizationId] = useState(organizationIdForPlan(plan, tenants) || selectedTenantId);
  const [customerLimit, setCustomerLimit] = useState(String(plan?.customerLimit || 100));
  const [monthlyPrice, setMonthlyPrice] = useState(((plan?.monthlyPriceCents || 0) / 100).toFixed(2));
  const [staffLimit, setStaffLimit] = useState(String(plan?.staffLimit || 5));
  const [enterpriseLimit, setEnterpriseLimit] = useState(String(plan?.enterpriseLimit || 100));
  const [enabled, setEnabled] = useState<string[]>(
    plan?.enabledAgentIds?.length ? plan.enabledAgentIds : DEFAULT_T81_AGENT_IDS
  );
  const tier = formalPlanTier(name);
  const selectedTenant = tenants.find((tenant) => (tenant.organizationId || tenant.id) === organizationId);
  return (
    <dialog open className="fixed inset-0 z-50 m-0 flex h-screen w-screen max-w-none items-center justify-center border-0 bg-slate-950/30 p-4">
      <section className="w-full max-w-2xl overflow-hidden rounded-lg border border-line bg-white shadow-xl">
        <header className="border-b border-line px-5 py-4"><h2 className="text-lg font-semibold text-ink">{plan ? '编辑套餐' : '新增套餐'}</h2></header>
        <div className="grid max-h-[70vh] gap-4 overflow-y-auto px-5 py-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="套餐名称">
              <select data-testid="formal-plan-tier-select" value={name} onChange={(event) => setName(event.target.value as FormalPlanTierName | '')}>
                <option value="">请选择套餐</option>
                {FORMAL_PLAN_TIERS.map((item) => <option key={item.name} value={item.name}>{item.name}（{item.cycleCredits} 额度）</option>)}
              </select>
            </Field>
            <Field label="适用机构">
              <select data-testid="formal-plan-organization-select" value={organizationId} onChange={(event) => setOrganizationId(event.target.value)}>
                <option value="">请选择已创建机构</option>
                {tenants.filter((tenant) => tenant.status === 'active').map((tenant) => (
                  <option key={tenant.id} value={tenant.organizationId || tenant.id}>{tenant.name}</option>
                ))}
              </select>
            </Field>
            <Field label="客户上限"><input type="number" min="0" value={customerLimit} onChange={(event) => setCustomerLimit(event.target.value)} /></Field>
            <Field label="月费（元）"><input inputMode="decimal" value={monthlyPrice} onChange={(event) => setMonthlyPrice(event.target.value)} /></Field>
          </div>
          <fieldset className="rounded-md border border-line bg-canvas p-4">
            <legend className="px-1 text-sm font-semibold text-slate-700">任务额度规则</legend>
            <div className="grid gap-4 sm:grid-cols-3">
              <Field label="每个滚动周期额度"><input type="number" readOnly value={tier?.cycleCredits || ''} /></Field>
              <Field label="财税人员上限"><input type="number" min="1" step="1" value={staffLimit} onChange={(event) => setStaffLimit(event.target.value)} /></Field>
              <Field label="企业客户上限"><input type="number" min="1" step="1" value={enterpriseLimit} onChange={(event) => setEnterpriseLimit(event.target.value)} /></Field>
            </div>
            <label className="mt-3 flex items-center gap-2 text-sm text-slate-600">
              <input type="checkbox" checked={false} disabled />
              周期额度不结转（平台冻结规则）
            </label>
          </fieldset>
          <fieldset>
            <legend className="text-sm font-medium text-slate-700">服务范围</legend>
            <div className="mt-2 grid gap-2 sm:grid-cols-2">
              {businessCapabilities.map((capability) => {
                const isBaseCapability = capability.linkedAgentIds.length === 0;
                const agentId = capability.linkedAgentIds[0];
                return (
                  <label key={capability.id} className="flex items-start gap-2 rounded-md border border-line px-3 py-2 text-sm">
                    <input
                      className="mt-0.5"
                      type="checkbox"
                      checked={isBaseCapability || enabled.includes(agentId)}
                      disabled={isBaseCapability}
                      onChange={(event) => setEnabled(event.target.checked
                        ? [...new Set([...enabled, agentId])]
                        : enabled.filter((item) => item !== agentId))}
                    />
                    <span>
                      <strong className="block font-medium text-ink">{capability.name}</strong>
                      <small className="mt-0.5 block text-muted">{isBaseCapability ? '基础能力 · 人工办理' : '智能建议需由人工确认'}</small>
                    </span>
                  </label>
                );
              })}
            </div>
          </fieldset>
        </div>
        <footer className="flex justify-end gap-2 border-t border-line bg-canvas px-5 py-4"><button type="button" className="management-button-secondary" disabled={busy} onClick={onClose}>取消</button><button type="button" className="management-button-primary" disabled={busy || !tier || !selectedTenant || !positiveInteger(staffLimit) || !positiveInteger(enterpriseLimit)} onClick={() => {
          if (!window.confirm('确认保存套餐？变更会影响机构后续可用服务、额度与预计账单口径。')) return;
          if (!tier || !selectedTenant) return;
          void onSave({
            id: plan?.id,
            organizationId: selectedTenant.organizationId || selectedTenant.id,
            name: tier.name,
            target: selectedTenant.name,
            enabledAgentIds: enabled,
            workflowIds: plan?.workflowIds?.length ? plan.workflowIds : DEFAULT_T81_WORKFLOW_IDS,
            knowledgeCollectionIds: plan?.knowledgeCollectionIds?.length
              ? plan.knowledgeCollectionIds
              : DEFAULT_T81_KNOWLEDGE_COLLECTION_IDS,
            customerLimit: Number(customerLimit),
            monthlyPriceCents: cents(monthlyPrice),
            aiCallQuotaMonthly: tier.cycleCredits,
            cycleCredits: tier.cycleCredits,
            cycleRollover: false,
            staffLimit: Number(staffLimit),
            enterpriseLimit: Number(enterpriseLimit),
            status: plan?.status === 'disabled' ? 'disabled' : 'active'
          });
        }}>保存套餐</button></footer>
      </section>
    </dialog>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return <label className="block text-sm"><span className="mb-1 block font-medium text-slate-700">{label}</span><span className="block [&_input]:w-full [&_input]:rounded-md [&_input]:border [&_input]:border-line [&_input]:px-3 [&_input]:py-2 [&_select]:w-full [&_select]:rounded-md [&_select]:border [&_select]:border-line [&_select]:bg-white [&_select]:px-3 [&_select]:py-2">{children}</span></label>;
}

function formalPlanTier(name?: string) {
  return FORMAL_PLAN_TIERS.find((tier) => tier.name === name);
}

function organizationIdForPlan(plan: PlatformPlan | undefined, tenants: PlatformTenant[]) {
  if (!plan) return '';
  const tenant = tenants.find((item) => item.plan?.id === plan.id);
  return tenant?.organizationId || tenant?.id || '';
}

function cents(value: string) {
  const amount = Number(value);
  return Number.isFinite(amount) && amount >= 0 ? Math.round(amount * 100) : 0;
}

function positiveInteger(value: string) {
  const amount = Number(value);
  return Number.isInteger(amount) && amount > 0;
}

function money(value: number) {
  return new Intl.NumberFormat('zh-CN', { style: 'currency', currency: 'CNY' }).format(value / 100);
}

function messageOf(cause: unknown) {
  return cause instanceof Error ? cause.message : '操作未完成，请稍后重试。';
}
