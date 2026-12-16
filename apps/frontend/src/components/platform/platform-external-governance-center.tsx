'use client';

import { useMemo, useState, type ReactNode } from 'react';
import {
  publishExternalAdmission,
  publishExternalPilot,
  publishRegionalPolicy,
  retryPolicyDistribution,
  rollbackExternalPilot,
  rollbackPolicyDistribution,
  saveExternalAdmissionDraft,
  saveExternalPilotDraft,
  saveRegionalPolicyDraft,
  startPolicyDistribution,
  submitExternalAdmission,
  submitExternalPilot,
  submitRegionalPolicy,
  transitionExternalAdmission,
  validateExternalAdmission,
  type ExternalAdmission,
  type ExternalEvidence,
  type ExternalEvidenceKey,
  type ExternalGovernanceSnapshot,
  type ExternalPilot,
  type PolicyDistribution,
  type RegionalPolicyPackage
} from '@/lib/external-governance-api';
import type { PlatformReadiness, PlatformResource, PlatformSupplier, PlatformTenant, PlatformWorkspaceData } from '@/lib/platform-api';
import {
  reviewPlatformCostRule,
  rollbackPlatformCostRule,
  savePlatformCostRule,
  submitPlatformCostRule,
  type PlatformCostRule
} from '@/lib/platform-api';
import { PlatformSupplierGovernanceCenter } from './platform-supplier-governance-center';
import { AgencySearchIntegrationCenter } from '../admin/agency-search-integration-center';

type Tab = 'overview' | 'costs' | 'admissions' | 'pilots' | 'policies';
type ConfirmAction = { title: string; detail: string; label: string; danger?: boolean; action: () => Promise<unknown> };

const evidenceLabels: Record<ExternalEvidenceKey, string> = {
  security: '安全评估', privacy: '隐私评估', cost: '成本确认', capacity: '容量验证',
  healthCheck: '健康检查', degradation: '降级方案', rollback: '回滚方案', manualHandoff: '人工接管'
};
const capabilityLabels: Record<string, string> = {
  model: '智能处理服务', search: '联网检索服务', ocr: '票据识别服务', object_storage: '文件存储服务',
  enterprise_messaging: '企业消息服务', payment: '支付服务', tax_interface: '税务办理接口',
  alerting: '外部告警服务', central_logging: '运行记录服务'
};
const admissionLabels: Record<ExternalAdmission['status'], string> = {
  draft: '草稿', pending_review: '待独立审批', active: '已准入', paused: '已暂停', terminated: '已终止'
};
const pilotLabels: Record<ExternalPilot['status'], string> = {
  draft: '草稿', pending_review: '待独立审批', published: '限定开放中', rolled_back: '已撤回'
};
const policyLabels: Record<RegionalPolicyPackage['status'], string> = {
  draft: '草稿', pending_review: '待独立审批', published: '已发布', deprecated: '已停用'
};
const distributionLabels: Record<PolicyDistribution['status'], string> = {
  completed: '已完成', partial_failure: '部分失败', failed: '失败', rolled_back: '已回滚'
};

export function PlatformExternalGovernanceCenter({
  resource,
  readinessResource,
  costResource,
  supplierResource,
  tenants,
  onReload
}: {
  resource: PlatformResource<ExternalGovernanceSnapshot>;
  readinessResource: PlatformResource<PlatformReadiness>;
  costResource: PlatformWorkspaceData['modelCost'];
  supplierResource: PlatformResource<{ ok: true; suppliers: PlatformSupplier[]; total: number; stages: PlatformSupplier['stage'][] }>;
  tenants: PlatformTenant[];
  onReload: () => Promise<void>;
}) {
  const data = resource.status === 'ready' ? resource.data : undefined;
  const suppliers = supplierResource.status === 'ready' ? supplierResource.data.suppliers : [];
  const dependencies = readinessResource.status === 'ready'
    ? readinessResource.data.dependencies.optional.filter((item) => capabilityLabels[item.id])
    : [];
  const costData = costResource.status === 'ready' ? costResource.data : undefined;
  const serviceCallCount = Number(costData?.summary.callCount || 0);
  const eligibleTenants = tenants;
  const [tab, setTab] = useState<Tab>('overview');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const [confirm, setConfirm] = useState<ConfirmAction>();
  const [admissionForm, setAdmissionForm] = useState(false);
  const [pilotForm, setPilotForm] = useState(false);
  const [policyForm, setPolicyForm] = useState(false);
  const [distributionForm, setDistributionForm] = useState(false);

  async function run(key: string, action: () => Promise<unknown>, success: string) {
    setBusy(key);
    setError('');
    setNotice('');
    try {
      await action();
      setNotice(success);
      setConfirm(undefined);
      setAdmissionForm(false);
      setPilotForm(false);
      setPolicyForm(false);
      setDistributionForm(false);
      await onReload();
    } catch (caught) {
      setConfirm(undefined);
      setError(caught instanceof Error ? caught.message : '操作未完成，请检查后重试。');
    } finally {
      setBusy('');
    }
  }

  if (resource.status === 'error') {
    return <CenterState text={resource.message} action="重新加载" onAction={onReload} />;
  }
  if (!data) return <CenterState text="正在加载外部服务管理信息…" />;

  const missingEvidence = data.admissions.reduce((sum, item) => sum + Object.values(item.evidence).filter((evidence) => evidence.status !== 'verified' || !evidence.reference).length, 0);
  const followUps = data.distributions.filter((item) => item.status === 'partial_failure' || item.status === 'failed').length;
  return (
    <div className="grid gap-4" data-testid="external-governance-center">
      {notice ? <p className="management-alert" aria-live="polite">{notice}</p> : null}
      {error ? <p className="management-alert" data-tone="error" aria-live="assertive">{error}</p> : null}

      <section className="management-panel p-4">
        <div className="grid gap-3 sm:grid-cols-4">
          <Summary label="待独立审批" value={data.admissions.filter((item) => item.status === 'pending_review').length + data.pilots.filter((item) => item.status === 'pending_review').length + data.policyPackages.filter((item) => item.status === 'pending_review').length} />
          <Summary label="缺失准入证据" value={missingEvidence} tone={missingEvidence ? 'warning' : undefined} />
          <Summary label="限定开放中" value={data.pilots.filter((item) => item.status === 'published').length} />
          <Summary label="分发需处理" value={followUps} tone={followUps ? 'danger' : undefined} />
        </div>
        <p className="mt-3 border-t border-line pt-3 text-xs leading-5 text-muted">这里只管理准入、范围、证据与回滚。密钥不在网页保存，平台也不能查看或修改客户正式账务。</p>
      </section>

      <nav className="flex flex-wrap gap-2" aria-label="外部服务与政策功能">
        {([['overview', '服务方'], ['costs', '成本规则'], ['admissions', '准入审批'], ['pilots', '限定开放'], ['policies', '地区政策']] as Array<[Tab, string]>).map(([id, label]) => (
          <button key={id} type="button" className={tab === id ? 'management-button-primary' : 'management-button-secondary'} onClick={() => setTab(id)}>{label}</button>
        ))}
      </nav>

      {tab === 'overview' ? <div className="grid gap-4">
        <section className="management-panel">
          <PanelHeader title="外部服务状态" description="以真实生产验证结果为准；未验证时保持安全禁用并转人工办理" />
          {readinessResource.status === 'error' ? <CenterState text={readinessResource.message} action="重新加载" onAction={onReload} /> : dependencies.length ? (
            <div className="divide-y divide-line">{dependencies.map((item) => <div key={item.id} className="grid gap-2 px-4 py-4 sm:grid-cols-[minmax(0,1fr)_160px_minmax(0,1.5fr)] sm:items-center"><strong className="text-sm text-ink">{capabilityLabels[item.id]}</strong><span className="management-status" data-tone={item.state === 'available' ? undefined : item.state === 'unavailable' ? 'danger' : item.state === 'degraded' ? 'warning' : 'muted'}>{item.state === 'available' ? '正式可用' : item.state === 'degraded' ? '待生产验证' : item.state === 'unavailable' ? '服务异常' : '安全禁用'}</span><p className="text-sm text-muted">{item.state === 'available' ? '已完成生产验证，仍需按准入范围使用。' : '不开放真实调用，相关事项按人工方案接管。'}</p></div>)}</div>
          ) : <CenterState text="暂无可展示的外部服务状态" />}
        </section>
        <section className="management-panel">
          <PanelHeader title="服务成本" description="只展示平台直接服务的运营口径，不作为财务确认收入或成本" />
          {costResource.status === 'error' ? <CenterState text={costResource.message} action="重新加载" onAction={onReload} /> : serviceCallCount ? <div className="grid gap-3 p-4 sm:grid-cols-3"><Fact label="本期服务次数" value={`${serviceCallCount} 次`} /><Fact label="已记录成本" value={money(Number(costData?.summary.recordedCostCents || 0))} /><Fact label="预计成本" value={money(Number(costData?.summary.estimatedCostCents || 0))} /></div> : <CenterState text="暂无可核算的服务成本数据" />}
        </section>
        <AgencySearchIntegrationCenter />
        <PlatformSupplierGovernanceCenter resource={supplierResource} onReload={onReload} />
      </div> : null}
      {tab === 'costs' ? <CostRulePanel rules={costData?.costRules || []} busy={busy} onRun={run} onConfirm={setConfirm} /> : null}
      {tab === 'admissions' ? (
        <AdmissionPanel
          admissions={data.admissions}
          suppliers={suppliers}
          tenants={eligibleTenants}
          busy={busy}
          onCreate={() => setAdmissionForm(true)}
          onRun={run}
          onConfirm={setConfirm}
        />
      ) : null}
      {tab === 'pilots' ? (
        <PilotPanel
          pilots={data.pilots}
          admissions={data.admissions}
          tenants={eligibleTenants}
          busy={busy}
          onCreate={() => setPilotForm(true)}
          onRun={run}
          onConfirm={setConfirm}
        />
      ) : null}
      {tab === 'policies' ? (
        <PolicyPanel
          policies={data.policyPackages}
          distributions={data.distributions}
          tenants={eligibleTenants}
          busy={busy}
          onCreate={() => setPolicyForm(true)}
          onDistribute={() => setDistributionForm(true)}
          onRun={run}
          onConfirm={setConfirm}
        />
      ) : null}

      {admissionForm ? <AdmissionForm suppliers={suppliers} tenants={eligibleTenants} busy={busy} onCancel={() => setAdmissionForm(false)} onSave={(input) => run('admission-save', () => saveExternalAdmissionDraft(input), '准入草稿已保存。')} /> : null}
      {pilotForm ? <PilotForm admissions={data.admissions.filter((item) => item.status === 'active')} tenants={eligibleTenants} busy={busy} onCancel={() => setPilotForm(false)} onSave={(input) => run('pilot-save', () => saveExternalPilotDraft(input), '限定开放草稿已保存。')} /> : null}
      {policyForm ? <PolicyForm tenants={eligibleTenants} busy={busy} onCancel={() => setPolicyForm(false)} onSave={(input) => run('policy-save', () => saveRegionalPolicyDraft(input), '地区政策草稿已保存。')} /> : null}
      {distributionForm ? <DistributionForm policies={data.policyPackages.filter((item) => item.status === 'published')} tenants={eligibleTenants} busy={busy} onCancel={() => setDistributionForm(false)} onSave={(input) => run('distribution-start', () => startPolicyDistribution(input), '政策分发已执行，失败机构已单独标记。')} /> : null}

      {confirm ? (
        <ConfirmDialog
          action={confirm}
          busy={Boolean(busy)}
          onCancel={() => setConfirm(undefined)}
          onConfirm={() => run('confirmed-action', confirm.action, `${confirm.label}已提交。`)}
        />
      ) : null}
    </div>
  );
}

function CostRulePanel({ rules, busy, onRun, onConfirm }: {
  rules: PlatformCostRule[];
  busy: string;
  onRun: (key: string, action: () => Promise<unknown>, success: string) => Promise<void>;
  onConfirm: (action: ConfirmAction) => void;
}) {
  const [capabilityType, setCapabilityType] = useState<'model' | 'search'>('model');
  const [serviceKey, setServiceKey] = useState('');
  const [currency, setCurrency] = useState<'CNY' | 'USD'>('CNY');
  const [inputPrice, setInputPrice] = useState('');
  const [outputPrice, setOutputPrice] = useState('');
  const [unitPrice, setUnitPrice] = useState('');
  const [effectiveFrom, setEffectiveFrom] = useState('');
  const [effectiveTo, setEffectiveTo] = useState('');
  const [sourceReference, setSourceReference] = useState('');
  const statusLabel: Record<PlatformCostRule['status'], string> = {
    draft: '草稿', pending_review: '待独立审批', published: '已生效',
    rejected: '已驳回', superseded: '历史记录'
  };
  const sorted = useMemo(() => [...rules].sort((left, right) => right.updatedAt.localeCompare(left.updatedAt)), [rules]);
  const valid = serviceKey.trim() && effectiveFrom && sourceReference.trim()
    && (capabilityType === 'search' ? Number(unitPrice) >= 0 : Number(inputPrice) >= 0 && Number(outputPrice) >= 0);
  return (
    <div className="grid gap-4" data-testid="cost-rule-governance">
      <section className="management-panel">
        <PanelHeader title="新建成本规则" description="规则只用于平台运营估算，不形成财务确认成本；发布前必须由另一名平台人员审批" />
        <div className="grid gap-3 p-4 md:grid-cols-3">
          <Field label="服务类型"><select value={capabilityType} onChange={(event) => setCapabilityType(event.target.value as 'model' | 'search')}><option value="model">智能处理服务</option><option value="search">政策查询服务</option></select></Field>
          <Field label={capabilityType === 'model' ? '服务名称' : '查询服务名称'}><input value={serviceKey} onChange={(event) => setServiceKey(event.target.value)} placeholder="填写合同或账单中的服务名称" /></Field>
          <Field label="币种"><select value={currency} onChange={(event) => setCurrency(event.target.value as 'CNY' | 'USD')}><option value="CNY">人民币</option><option value="USD">美元</option></select></Field>
          {capabilityType === 'model' ? <><Field label="输入价格（元/百万计量单位）"><input inputMode="decimal" value={inputPrice} onChange={(event) => setInputPrice(event.target.value)} /></Field><Field label="输出价格（元/百万计量单位）"><input inputMode="decimal" value={outputPrice} onChange={(event) => setOutputPrice(event.target.value)} /></Field></> : <Field label="搜索价格（元/千次）"><input inputMode="decimal" value={unitPrice} onChange={(event) => setUnitPrice(event.target.value)} /></Field>}
          <Field label="生效时间"><input type="datetime-local" value={effectiveFrom} onChange={(event) => setEffectiveFrom(event.target.value)} /></Field>
          <Field label="失效时间（可选）"><input type="datetime-local" value={effectiveTo} onChange={(event) => setEffectiveTo(event.target.value)} /></Field>
          <Field label="来源依据"><input value={sourceReference} onChange={(event) => setSourceReference(event.target.value)} placeholder="报价单、合同或官方价格页" /></Field>
        </div>
        <div className="border-t border-line p-4"><button type="button" className="management-button-primary" disabled={Boolean(busy) || !valid} onClick={() => void onRun('cost-rule-save', () => savePlatformCostRule({
          capabilityType, serviceKey: serviceKey.trim(), currency,
          inputPricePerMillionTokenCents: Math.round(Number(inputPrice || 0) * 100),
          outputPricePerMillionTokenCents: Math.round(Number(outputPrice || 0) * 100),
          unitPriceCents: Math.round(Number(unitPrice || 0) * 100),
          effectiveFrom: new Date(effectiveFrom).toISOString(),
          effectiveTo: effectiveTo ? new Date(effectiveTo).toISOString() : null,
          sourceReference: sourceReference.trim()
        }), '成本规则草稿已保存。')}>保存草稿</button></div>
      </section>
      <section className="management-panel">
        <PanelHeader title="成本规则记录" description="草稿提交后由独立人员审批；撤回后会保留新的待审批记录" />
        {sorted.length ? <div className="divide-y divide-line">{sorted.map((rule) => <div key={rule.id} className="grid gap-3 p-4 md:grid-cols-[minmax(0,1.3fr)_140px_160px_auto] md:items-center">
          <div><strong className="text-sm text-ink">{rule.serviceKey}</strong><p className="mt-1 text-sm text-muted">第 {rule.version} 次更新 · {rule.currency} · {rule.pricingUnit === 'per_1000_searches' ? `${moneyValue(rule.unitPriceCents)}/千次` : `输入 ${moneyValue(rule.inputPricePerMillionTokenCents)} / 输出 ${moneyValue(rule.outputPricePerMillionTokenCents)}`}</p><p className="mt-1 text-xs text-muted">依据：{rule.sourceReference}</p></div>
          <span className="management-status" data-tone={rule.status === 'rejected' ? 'danger' : rule.status === 'pending_review' ? 'warning' : rule.status === 'superseded' ? 'muted' : undefined}>{statusLabel[rule.status]}</span>
          <span className="text-sm text-muted">{formatDateTime(rule.effectiveFrom)}{rule.effectiveTo ? ` 至 ${formatDateTime(rule.effectiveTo)}` : ' 起'}</span>
          <div className="flex flex-wrap justify-end gap-2">{rule.status === 'draft' ? <button type="button" className="management-button-primary" disabled={Boolean(busy)} onClick={() => void onRun(`cost-submit-${rule.id}`, () => submitPlatformCostRule(rule.id, rule.version), '成本规则已提交独立审批。')}>提交审批</button> : null}{rule.status === 'pending_review' ? <><button type="button" className="management-button-primary" disabled={Boolean(busy)} onClick={() => onConfirm({ title: '审批成本规则', detail: '审批人必须与创建人、提交人不同。通过后规则才会用于运营成本估算。', label: '审批通过', action: () => reviewPlatformCostRule(rule.id, rule.version, 'approve', '价格来源与有效期已核验') })}>审批通过</button><button type="button" className="management-button-secondary" disabled={Boolean(busy)} onClick={() => onConfirm({ title: '驳回成本规则', detail: '驳回后规则不会生效，也不会参与成本估算。', label: '确认驳回', danger: true, action: () => reviewPlatformCostRule(rule.id, rule.version, 'reject', '价格或有效期需要补充') })}>驳回</button></> : null}{['published', 'superseded'].includes(rule.status) ? <button type="button" className="management-button-secondary" disabled={Boolean(busy)} onClick={() => onConfirm({ title: '申请撤回成本规则', detail: `将基于第 ${rule.version} 次更新创建新的待审批记录，不会直接覆盖当前生效规则。`, label: '提交撤回审批', action: () => rollbackPlatformCostRule(rule.id) })}>申请撤回</button> : null}</div>
        </div>)}</div> : <CenterState text="暂无成本规则。搜索服务未配置时可保持空白，不会伪装可用。" />}
      </section>
    </div>
  );
}

function moneyValue(cents: number) {
  return `${(Number(cents || 0) / 100).toFixed(2)} 元`;
}

function formatDateTime(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '时间未设置' : date.toLocaleString('zh-CN', { hour12: false });
}

function AdmissionPanel({ admissions, suppliers, tenants, busy, onCreate, onRun, onConfirm }: {
  admissions: ExternalAdmission[]; suppliers: PlatformSupplier[]; tenants: PlatformTenant[]; busy: string;
  onCreate: () => void; onRun: (key: string, action: () => Promise<unknown>, success: string) => Promise<void>; onConfirm: (action: ConfirmAction) => void;
}) {
  const [selectedId, setSelectedId] = useState('');
  const selected = admissions.find((item) => item.id === selectedId) || admissions[0];
  const missing = selected ? Object.entries(selected.evidence).filter(([, item]) => item.status !== 'verified' || !item.reference).map(([key]) => evidenceLabels[key as ExternalEvidenceKey]) : [];
  return (
    <section className="management-panel">
      <PanelHeader title="准入审批" description="材料完整、服务真实可用并由独立人员审批后，才允许限定开放" action="新建准入" onAction={onCreate} />
      {!admissions.length ? <CenterState text={suppliers.length ? '暂无准入记录，请先建立准入草稿。' : '请先在“服务方”中建立候选服务方。'} action={suppliers.length ? '新建准入' : undefined} onAction={suppliers.length ? onCreate : undefined} /> : (
        <MasterDetail
          items={admissions.map((item) => ({ id: item.id, title: item.supplierName, subtitle: capabilityLabels[item.capabilityId] || '外部服务', status: admissionLabels[item.status] }))}
          selectedId={selected?.id}
          onSelect={setSelectedId}
        >
          {selected ? <div className="grid gap-4">
            <RecordTitle title={selected.supplierName} subtitle={`${capabilityLabels[selected.capabilityId] || '外部服务'} · 负责人 ${selected.owner}`} status={admissionLabels[selected.status]} />
            <div className="grid gap-3 sm:grid-cols-3">
              <Fact label="机构范围" value={`${selected.organizationIds.length} 家`} />
              <Fact label="审批人" value={selected.reviewer} />
              <Fact label="真实服务状态" value={selected.capabilityState === 'available' && selected.realProviderVerified ? '已验证' : '未完成验证'} />
            </div>
            <div className="rounded-md border border-line bg-canvas p-3 text-sm">
              <p className="font-medium text-ink">准入检查</p>
              <p className="mt-1 text-muted">{missing.length ? `缺失：${missing.join('、')}` : '8 项审批材料已齐全'}</p>
              <p className="mt-1 text-muted">人工接管：{selected.manualHandoff}</p>
            </div>
            <div className="flex flex-wrap gap-2">
              {selected.status === 'draft' ? <button type="button" className="management-button-secondary" disabled={Boolean(busy)} onClick={() => void onRun('admission-validate', async () => { const result = await validateExternalAdmission(selected.id); if (!result.ok) throw new Error(result.issues.join('；')); }, '准入检查已通过。')}>检查准入条件</button> : null}
              {selected.status === 'draft' ? <button type="button" className="management-button-primary" disabled={Boolean(busy)} onClick={() => onConfirm({ title: '提交独立审批', detail: '提交后由另一名有权限的人员复核，创建人不能审批自己的申请。', label: '提交审批', action: () => submitExternalAdmission(selected.id, selected.version) })}>提交独立审批</button> : null}
              {selected.status === 'pending_review' ? <button type="button" className="management-button-primary" disabled={Boolean(busy)} onClick={() => onConfirm({ title: '确认准入', detail: '仅当真实服务已完成验证、证据完整且机构范围正确时启用。该操作不会保存密钥，也不会自动调用外部服务。', label: '准入审批', action: () => publishExternalAdmission(selected.id, selected.version) })}>独立审批并准入</button> : null}
              {selected.status === 'active' ? <button type="button" className="management-button-danger" disabled={Boolean(busy)} onClick={() => onConfirm({ title: '暂停外部服务准入', detail: '暂停后相关事项必须按人工接管方案处理。', label: '暂停准入', danger: true, action: () => transitionExternalAdmission(selected.id, selected.version, 'paused', '平台人工暂停，按人工接管方案继续办理') })}>暂停准入</button> : null}
              {selected.status === 'paused' ? <button type="button" className="management-button-danger" disabled={Boolean(busy)} onClick={() => onConfirm({ title: '终止外部服务准入', detail: '终止后不可在本记录上恢复，相关限定开放必须停止。', label: '终止准入', danger: true, action: () => transitionExternalAdmission(selected.id, selected.version, 'terminated', '平台终止准入并转人工处理') })}>终止准入</button> : null}
            </div>
          </div> : null}
        </MasterDetail>
      )}
    </section>
  );
}

function PilotPanel({ pilots, admissions, tenants, busy, onCreate, onConfirm }: {
  pilots: ExternalPilot[]; admissions: ExternalAdmission[]; tenants: PlatformTenant[]; busy: string; onCreate: () => void;
  onRun: (key: string, action: () => Promise<unknown>, success: string) => Promise<void>; onConfirm: (action: ConfirmAction) => void;
}) {
  const [selectedId, setSelectedId] = useState('');
  const selected = pilots.find((item) => item.id === selectedId) || pilots[0];
  const canCreate = admissions.some((item) => item.status === 'active') && tenants.length > 0;
  return (
    <section className="management-panel">
      <PanelHeader title="限定开放" description="只允许已准入服务在指定机构、有效期和停止条件内验证" action="新建限定开放" onAction={canCreate ? onCreate : undefined} />
      {!pilots.length ? <CenterState text={canCreate ? '暂无限定开放记录。' : '需要先完成服务准入，且至少有一家可选机构。'} action={canCreate ? '新建限定开放' : undefined} onAction={canCreate ? onCreate : undefined} /> : (
        <MasterDetail
          items={pilots.map((item) => ({ id: item.id, title: item.name, subtitle: `${item.organizationIds.length} 家机构`, status: pilotLabels[item.status] }))}
          selectedId={selected?.id}
          onSelect={setSelectedId}
        >
          {selected ? <div className="grid gap-4">
            <RecordTitle title={selected.name} subtitle={`${capabilityLabels[selected.capabilityId] || '外部服务'} · 负责人 ${selected.owner}`} status={pilotLabels[selected.status]} />
            <div className="grid gap-3 sm:grid-cols-3"><Fact label="指定机构" value={`${selected.organizationIds.length} 家`} /><Fact label="停止条件" value={`${selected.stopConditions.length} 项`} /><Fact label="有效期" value={dateLabel(selected.expiresAt)} /></div>
            <div className="rounded-md border border-line bg-canvas p-3 text-sm text-muted"><p>人工接管：{selected.manualHandoff}</p><p className="mt-1">回滚方案：{selected.rollbackPlan}</p></div>
            <div className="flex flex-wrap gap-2">
              {selected.status === 'draft' ? <button type="button" className="management-button-primary" disabled={Boolean(busy)} onClick={() => onConfirm({ title: '提交限定开放审批', detail: '提交后由独立审批人核对指定机构、有效期、停止条件和撤回方案。', label: '提交开放审批', action: () => submitExternalPilot(selected.id, selected.version) })}>提交独立审批</button> : null}
              {selected.status === 'pending_review' ? <button type="button" className="management-button-primary" disabled={Boolean(busy)} onClick={() => onConfirm({ title: '开始限定开放', detail: '只对列明机构生效，触发停止条件时必须立即人工接管。', label: '确认开放', action: () => publishExternalPilot(selected.id, selected.version) })}>独立审批并开放</button> : null}
              {selected.status === 'published' ? <button type="button" className="management-button-danger" disabled={Boolean(busy)} onClick={() => onConfirm({ title: '撤回限定开放', detail: '立即停止该开放范围并按撤回方案处理，不改变客户正式账务。', label: '确认撤回', danger: true, action: () => rollbackExternalPilot(selected.id, selected.version, '平台撤回演练或异常处置') })}>撤回开放</button> : null}
            </div>
          </div> : null}
        </MasterDetail>
      )}
    </section>
  );
}

function PolicyPanel({ policies, distributions, tenants, busy, onCreate, onDistribute, onConfirm }: {
  policies: RegionalPolicyPackage[]; distributions: PolicyDistribution[]; tenants: PlatformTenant[]; busy: string;
  onCreate: () => void; onDistribute: () => void; onRun: (key: string, action: () => Promise<unknown>, success: string) => Promise<void>; onConfirm: (action: ConfirmAction) => void;
}) {
  const [selectedId, setSelectedId] = useState('');
  const selected = policies.find((item) => item.id === selectedId) || policies[0];
  const related = selected ? distributions.filter((item) => item.policyId === selected.id) : [];
  return (
    <div className="grid gap-4">
      <section className="management-panel">
        <PanelHeader title="地区政策" description="保留来源、地区、税种、更新批次和适用机构；不会覆盖机构自己的制度" action="新建政策包" onAction={tenants.length ? onCreate : undefined} />
        {!policies.length ? <CenterState text="暂无地区政策包。" action={tenants.length ? '新建政策包' : undefined} onAction={tenants.length ? onCreate : undefined} /> : (
          <MasterDetail items={policies.map((item) => ({ id: item.id, title: item.name, subtitle: `${item.region} · ${item.versionLabel}`, status: policyLabels[item.status] }))} selectedId={selected?.id} onSelect={setSelectedId}>
            {selected ? <div className="grid gap-4">
              <RecordTitle title={selected.name} subtitle={`${selected.region} · ${selected.versionLabel} 批次`} status={policyLabels[selected.status]} />
              <div className="grid gap-3 sm:grid-cols-3"><Fact label="政策来源" value={selected.source} /><Fact label="适用机构" value={`${selected.eligibleOrganizationIds.length} 家`} /><Fact label="有效期" value={`${dateLabel(selected.effectiveFrom)} 至 ${dateLabel(selected.expiresAt)}`} /></div>
              <div className="rounded-md border border-line bg-canvas p-3 text-sm text-muted"><p>{selected.contentSummary}</p><p className="mt-2 border-t border-line pt-2">影响说明：{selected.impactAnalysis}</p></div>
              <div className="flex flex-wrap gap-2">
                {selected.status === 'draft' ? <button type="button" className="management-button-primary" disabled={Boolean(busy)} onClick={() => onConfirm({ title: '提交政策包审批', detail: '提交后由独立人员复核来源、适用范围和有效期。', label: '提交政策审批', action: () => submitRegionalPolicy(selected.id, selected.version) })}>提交独立审批</button> : null}
                {selected.status === 'pending_review' ? <button type="button" className="management-button-primary" disabled={Boolean(busy)} onClick={() => onConfirm({ title: '发布地区政策包', detail: '发布只形成政策依据，不覆盖机构制度，不成为客户正式账务事实。', label: '发布政策包', action: () => publishRegionalPolicy(selected.id, selected.version) })}>独立审批并发布</button> : null}
                {selected.status === 'published' ? <button type="button" className="management-button-primary" disabled={Boolean(busy)} onClick={onDistribute}>分发到机构</button> : null}
              </div>
            </div> : null}
          </MasterDetail>
        )}
      </section>
      {selected && related.length ? <section className="management-panel"><PanelHeader title="分发记录" description="仅失败机构可以重试；所有分发均可回滚" />
        <div className="divide-y divide-line">{related.map((item) => {
          const failed = item.results.filter((result) => result.status === 'failed').length;
          return <div key={item.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-4"><div><p className="font-medium text-ink">{distributionLabels[item.status]} · {item.organizationIds.length} 家机构</p><p className="mt-1 text-sm text-muted">第 {item.attempt} 次 · 失败 {failed} 家 · 批次 {item.batchSize}</p></div><div className="flex gap-2">{failed ? <button type="button" className="management-button-secondary" disabled={Boolean(busy)} onClick={() => onConfirm({ title: '重试失败机构', detail: '只重试上次失败的机构，不重复分发成功机构。', label: '重试失败机构', action: () => retryPolicyDistribution(item.id) })}>重试失败机构</button> : null}{item.status !== 'rolled_back' ? <button type="button" className="management-button-danger" disabled={Boolean(busy)} onClick={() => onConfirm({ title: '回滚政策分发', detail: '撤回本次分发引用，不覆盖机构制度，也不修改客户正式账务。', label: '回滚政策分发', danger: true, action: () => rollbackPolicyDistribution(item.id, '政策口径需重新复核') })}>回滚</button> : null}</div></div>;
        })}</div>
      </section> : null}
    </div>
  );
}

function AdmissionForm({ suppliers, tenants, busy, onCancel, onSave }: { suppliers: PlatformSupplier[]; tenants: PlatformTenant[]; busy: string; onCancel: () => void; onSave: (input: Record<string, unknown>) => void }) {
  const [supplierId, setSupplierId] = useState(suppliers[0]?.id || '');
  const supplier = suppliers.find((item) => item.id === supplierId);
  const [owner, setOwner] = useState('平台服务运营');
  const [reviewer, setReviewer] = useState('平台安全负责人');
  const [organizationIds, setOrganizationIds] = useState<string[]>(tenants[0] ? [tenants[0].id] : []);
  const [expiresAt, setExpiresAt] = useState(futureInput(30));
  const [stopConditions, setStopConditions] = useState('服务失败率超过约定阈值\n返回数据异常');
  const [manualHandoff, setManualHandoff] = useState('立即暂停外部服务，转平台人员人工处理并保留原始资料');
  const [verified, setVerified] = useState(false);
  const [references, setReferences] = useState<Record<ExternalEvidenceKey, string>>(Object.fromEntries(Object.keys(evidenceLabels).map((key) => [key, ''])) as Record<ExternalEvidenceKey, string>);
  const evidence = Object.fromEntries(Object.entries(references).map(([key, reference]) => [key, { status: reference.trim() ? 'verified' : 'missing', reference, verifiedBy: reviewer, verifiedAt: reference.trim() ? new Date().toISOString() : null }])) as ExternalEvidence;
  return <FormDialog title="新建外部服务准入" description="只填写证据引用，不填写任何密钥或凭据" busy={Boolean(busy)} onCancel={onCancel} onSubmit={() => onSave({ supplierId, capabilityId: supplier?.capabilityId, owner, reviewer, organizationIds, expiresAt: new Date(expiresAt).toISOString(), stopConditions: lines(stopConditions), manualHandoff, realProviderVerified: verified, evidence })} disabled={!supplier || !owner.trim() || !reviewer.trim() || !organizationIds.length || !manualHandoff.trim()}>
    <Field label="候选服务方"><select value={supplierId} onChange={(event) => setSupplierId(event.target.value)}>{suppliers.map((item) => <option key={item.id} value={item.id}>{item.name} · {capabilityLabels[item.capabilityId] || '外部服务'}</option>)}</select></Field>
    <Field label="负责人"><input value={owner} onChange={(event) => setOwner(event.target.value)} /></Field>
    <Field label="独立审批人"><input value={reviewer} onChange={(event) => setReviewer(event.target.value)} /></Field>
    <Field label="有效期至"><input type="datetime-local" value={expiresAt} onChange={(event) => setExpiresAt(event.target.value)} /></Field>
    <Field label="适用机构" wide><TenantChecks tenants={tenants} selected={organizationIds} onChange={setOrganizationIds} /></Field>
    <Field label="停止条件（每行一项）" wide><textarea rows={3} value={stopConditions} onChange={(event) => setStopConditions(event.target.value)} /></Field>
    <Field label="人工接管方式" wide><textarea rows={2} value={manualHandoff} onChange={(event) => setManualHandoff(event.target.value)} /></Field>
    <Field label="审批材料编号" wide><div className="grid gap-2 sm:grid-cols-2">{(Object.keys(evidenceLabels) as ExternalEvidenceKey[]).map((key) => <label key={key} className="grid gap-1 text-xs text-muted"><span>{evidenceLabels[key]}</span><input value={references[key]} placeholder="填写审批单或材料编号" onChange={(event) => setReferences({ ...references, [key]: event.target.value })} /></label>)}</div></Field>
    <Field label="真实服务验证" wide><label className="flex items-center gap-2 rounded-md border border-line px-3 py-2 text-sm font-normal"><input type="checkbox" checked={verified} onChange={(event) => setVerified(event.target.checked)} />已完成真实服务方验证（仍需独立审批）</label></Field>
  </FormDialog>;
}

function PilotForm({ admissions, tenants, busy, onCancel, onSave }: { admissions: ExternalAdmission[]; tenants: PlatformTenant[]; busy: string; onCancel: () => void; onSave: (input: Record<string, unknown>) => void }) {
  const [admissionId, setAdmissionId] = useState(admissions[0]?.id || '');
  const admission = admissions.find((item) => item.id === admissionId);
  const scopedTenants = tenants.filter((item) => admission?.organizationIds.includes(item.id));
  const [name, setName] = useState('外部服务限定开放');
  const [organizationIds, setOrganizationIds] = useState<string[]>([]);
  const [owner, setOwner] = useState('平台服务运营');
  const [reviewer, setReviewer] = useState('平台安全负责人');
  const [expiresAt, setExpiresAt] = useState(futureInput(14));
  const [stopConditions, setStopConditions] = useState('服务失败率超过约定阈值\n业务结果需要人工复核');
  const [manualHandoff, setManualHandoff] = useState('停止限定开放，转人工办理');
  const [rollbackPlan, setRollbackPlan] = useState('移除机构开放范围，恢复人工办理并核对未完成事项');
  return <FormDialog title="新建限定开放" description="只能选择已准入范围内的机构" busy={Boolean(busy)} onCancel={onCancel} onSubmit={() => onSave({ admissionId, name, organizationIds, owner, reviewer, expiresAt: new Date(expiresAt).toISOString(), stopConditions: lines(stopConditions), manualHandoff, rollbackPlan })} disabled={!admission || !name.trim() || !organizationIds.length || !owner.trim() || !reviewer.trim()}>
    <Field label="已准入服务"><select value={admissionId} onChange={(event) => { setAdmissionId(event.target.value); setOrganizationIds([]); }}>{admissions.map((item) => <option key={item.id} value={item.id}>{item.supplierName} · {capabilityLabels[item.capabilityId] || '外部服务'}</option>)}</select></Field>
    <Field label="开放名称"><input value={name} onChange={(event) => setName(event.target.value)} /></Field>
    <Field label="负责人"><input value={owner} onChange={(event) => setOwner(event.target.value)} /></Field><Field label="独立审批人"><input value={reviewer} onChange={(event) => setReviewer(event.target.value)} /></Field>
    <Field label="有效期至"><input type="datetime-local" value={expiresAt} onChange={(event) => setExpiresAt(event.target.value)} /></Field>
    <Field label="开放机构" wide><TenantChecks tenants={scopedTenants} selected={organizationIds} onChange={setOrganizationIds} /></Field>
    <Field label="停止条件" wide><textarea rows={2} value={stopConditions} onChange={(event) => setStopConditions(event.target.value)} /></Field>
    <Field label="人工接管方式" wide><textarea rows={2} value={manualHandoff} onChange={(event) => setManualHandoff(event.target.value)} /></Field>
    <Field label="撤回方案" wide><textarea rows={2} value={rollbackPlan} onChange={(event) => setRollbackPlan(event.target.value)} /></Field>
  </FormDialog>;
}

function PolicyForm({ tenants, busy, onCancel, onSave }: { tenants: PlatformTenant[]; busy: string; onCancel: () => void; onSave: (input: Record<string, unknown>) => void }) {
  const [name, setName] = useState('地区财税政策包'); const [source, setSource] = useState('税务机关公开政策文件'); const [region, setRegion] = useState('浙江');
  const [taxTypes, setTaxTypes] = useState('增值税'); const [industries, setIndustries] = useState(''); const [effectiveFrom, setEffectiveFrom] = useState(todayInput()); const [expiresAt, setExpiresAt] = useState(futureDateInput(365));
  const [versionLabel, setVersionLabel] = useState('2026.1'); const [impactAnalysis, setImpactAnalysis] = useState('仅更新政策依据，不覆盖机构制度，具体业务结论仍需财税人员确认。');
  const [organizationIds, setOrganizationIds] = useState<string[]>(tenants[0] ? [tenants[0].id] : []); const [contentSummary, setContentSummary] = useState('地区政策适用说明与人工核对要点。');
  return <FormDialog title="新建地区政策包" description="必须保留公开来源、有效期和适用范围" busy={Boolean(busy)} onCancel={onCancel} onSubmit={() => onSave({ name, source, region, taxTypes: commaList(taxTypes), industries: commaList(industries), effectiveFrom, expiresAt, versionLabel, impactAnalysis, eligibleOrganizationIds: organizationIds, contentSummary })} disabled={!name.trim() || !source.trim() || !region.trim() || !versionLabel.trim() || !organizationIds.length}>
    <Field label="政策包名称"><input value={name} onChange={(event) => setName(event.target.value)} /></Field><Field label="公开来源"><input value={source} onChange={(event) => setSource(event.target.value)} /></Field>
    <Field label="地区"><input value={region} onChange={(event) => setRegion(event.target.value)} /></Field><Field label="更新批次"><input value={versionLabel} onChange={(event) => setVersionLabel(event.target.value)} /></Field>
    <Field label="适用税种（逗号分隔）"><input value={taxTypes} onChange={(event) => setTaxTypes(event.target.value)} /></Field><Field label="适用行业（逗号分隔）"><input value={industries} onChange={(event) => setIndustries(event.target.value)} /></Field>
    <Field label="生效日期"><input type="date" value={effectiveFrom} onChange={(event) => setEffectiveFrom(event.target.value)} /></Field><Field label="失效日期"><input type="date" value={expiresAt} onChange={(event) => setExpiresAt(event.target.value)} /></Field>
    <Field label="适用机构" wide><TenantChecks tenants={tenants} selected={organizationIds} onChange={setOrganizationIds} /></Field>
    <Field label="内容摘要" wide><textarea rows={2} value={contentSummary} onChange={(event) => setContentSummary(event.target.value)} /></Field><Field label="影响说明" wide><textarea rows={2} value={impactAnalysis} onChange={(event) => setImpactAnalysis(event.target.value)} /></Field>
  </FormDialog>;
}

function DistributionForm({ policies, tenants, busy, onCancel, onSave }: { policies: RegionalPolicyPackage[]; tenants: PlatformTenant[]; busy: string; onCancel: () => void; onSave: (input: Record<string, unknown>) => void }) {
  const [policyId, setPolicyId] = useState(policies[0]?.id || ''); const policy = policies.find((item) => item.id === policyId);
  const scopedTenants = tenants.filter((item) => policy?.eligibleOrganizationIds.includes(item.id)); const [organizationIds, setOrganizationIds] = useState<string[]>([]);
  const [batchSize, setBatchSize] = useState(50); const [retryLimit, setRetryLimit] = useState(2); const idempotencyKey = useMemo(() => `policy-${policyId}-${Date.now()}`, [policyId]);
  return <FormDialog title="分发地区政策" description="分批发送；失败机构单独重试，不覆盖机构制度" busy={Boolean(busy)} onCancel={onCancel} onSubmit={() => onSave({ policyId, organizationIds, idempotencyKey, batchSize, retryLimit })} disabled={!policy || !organizationIds.length}>
    <Field label="已发布政策包" wide><select value={policyId} onChange={(event) => { setPolicyId(event.target.value); setOrganizationIds([]); }}>{policies.map((item) => <option key={item.id} value={item.id}>{item.name} · {item.region} · {item.versionLabel}</option>)}</select></Field>
    <Field label="分发机构" wide><TenantChecks tenants={scopedTenants} selected={organizationIds} onChange={setOrganizationIds} /></Field>
    <Field label="每批机构数"><input type="number" min="1" max="100" value={batchSize} onChange={(event) => setBatchSize(Number(event.target.value))} /></Field><Field label="失败重试次数"><input type="number" min="0" max="3" value={retryLimit} onChange={(event) => setRetryLimit(Number(event.target.value))} /></Field>
  </FormDialog>;
}

function MasterDetail({ items, selectedId, onSelect, children }: { items: Array<{ id: string; title: string; subtitle: string; status: string }>; selectedId?: string; onSelect: (id: string) => void; children: ReactNode }) {
  return <div className="grid min-w-0 border-t border-line lg:grid-cols-[minmax(240px,0.34fr)_minmax(0,1fr)]"><div className="divide-y divide-line border-b border-line lg:border-b-0 lg:border-r">{items.map((item) => <button key={item.id} type="button" className="block w-full px-4 py-4 text-left hover:bg-canvas" data-selected={item.id === selectedId} onClick={() => onSelect(item.id)}><span className="flex items-center justify-between gap-3"><strong className="truncate text-sm text-ink">{item.title}</strong><span className="management-status" data-tone={toneForStatus(item.status)}>{item.status}</span></span><span className="mt-1 block truncate text-xs text-muted">{item.subtitle}</span></button>)}</div><div className="min-w-0 p-4">{children}</div></div>;
}
function FormDialog({ title, description, busy, disabled, onCancel, onSubmit, children }: { title: string; description: string; busy: boolean; disabled: boolean; onCancel: () => void; onSubmit: () => void; children: ReactNode }) {
  return <dialog open className="fixed inset-0 z-50 m-0 flex h-screen w-screen max-w-none items-center justify-center border-0 bg-slate-950/30 p-4"><form method="dialog" className="max-h-[90vh] w-full max-w-3xl overflow-y-auto rounded-lg border border-line bg-white shadow-xl" onSubmit={(event) => event.preventDefault()}><PanelHeader title={title} description={description} /><div className="grid gap-4 p-5 sm:grid-cols-2">{children}</div><footer className="sticky bottom-0 flex justify-end gap-2 border-t border-line bg-white px-5 py-4"><button type="button" className="management-button-secondary" disabled={busy} onClick={onCancel}>取消</button><button type="button" className="management-button-primary" disabled={busy || disabled} onClick={onSubmit}>{busy ? '保存中…' : '保存草稿'}</button></footer></form></dialog>;
}
function ConfirmDialog({ action, busy, onCancel, onConfirm }: { action: ConfirmAction; busy: boolean; onCancel: () => void; onConfirm: () => void }) {
  return <dialog open className="fixed inset-0 z-[60] m-0 flex h-screen w-screen max-w-none items-center justify-center border-0 bg-slate-950/30 p-4"><div className="w-full max-w-md rounded-lg border border-line bg-white shadow-xl"><div className="p-5"><h3 className="text-lg font-semibold text-ink">{action.title}</h3><p className="mt-2 text-sm leading-6 text-muted">{action.detail}</p></div><footer className="flex justify-end gap-2 border-t border-line px-5 py-4"><button type="button" className="management-button-secondary" disabled={busy} onClick={onCancel}>取消</button><button type="button" className={action.danger ? 'management-button-danger' : 'management-button-primary'} disabled={busy} onClick={onConfirm}>{busy ? '提交中…' : action.label}</button></footer></div></dialog>;
}
function TenantChecks({ tenants, selected, onChange }: { tenants: PlatformTenant[]; selected: string[]; onChange: (ids: string[]) => void }) {
  if (!tenants.length) return <p className="rounded-md border border-line bg-canvas px-3 py-2 text-sm text-muted">暂无可选机构</p>;
  return <div className="grid max-h-40 gap-1 overflow-y-auto rounded-md border border-line p-2 sm:grid-cols-2">{tenants.map((tenant) => <label key={tenant.id} className="flex cursor-pointer items-center gap-2 rounded px-2 py-2 text-sm font-normal hover:bg-canvas"><input type="checkbox" checked={selected.includes(tenant.id)} onChange={(event) => onChange(event.target.checked ? [...selected, tenant.id] : selected.filter((id) => id !== tenant.id))} /><span className="truncate">{tenant.name}</span></label>)}</div>;
}
function PanelHeader({ title, description, action, onAction }: { title: string; description: string; action?: string; onAction?: () => void }) { return <div className="management-section-header"><div><h3>{title}</h3><p>{description}</p></div>{action && onAction ? <button type="button" className="management-button-primary" onClick={onAction}>{action}</button> : null}</div>; }
function RecordTitle({ title, subtitle, status }: { title: string; subtitle: string; status: string }) { return <div className="flex flex-wrap items-start justify-between gap-3"><div><h3 className="text-lg font-semibold text-ink">{title}</h3><p className="mt-1 text-sm text-muted">{subtitle}</p></div><span className="management-status" data-tone={toneForStatus(status)}>{status}</span></div>; }
function Summary({ label, value, tone }: { label: string; value: number; tone?: 'warning' | 'danger' }) { return <div className="rounded-md border border-line bg-white px-4 py-3"><p className="text-xs text-muted">{label}</p><p className={`mt-1 text-xl font-semibold ${tone === 'danger' ? 'text-red-700' : tone === 'warning' ? 'text-amber-700' : 'text-ink'}`}>{value}</p></div>; }
function Fact({ label, value }: { label: string; value: string }) { return <div className="min-w-0 rounded-md border border-line bg-white px-3 py-3"><p className="text-xs text-muted">{label}</p><p className="mt-1 truncate text-sm font-semibold text-ink" title={value}>{value}</p></div>; }
function Field({ label, wide, children }: { label: string; wide?: boolean; children: ReactNode }) { return <label className={`management-field-control grid gap-2 text-sm font-medium text-slate-700 ${wide ? 'sm:col-span-2' : ''}`}>{label}<span>{children}</span></label>; }
function CenterState({ text, action, onAction }: { text: string; action?: string; onAction?: () => void | Promise<void> }) { return <div className="flex min-h-40 flex-col items-center justify-center gap-3 px-4 text-center text-sm text-muted"><p>{text}</p>{action && onAction ? <button type="button" className="management-button-secondary" onClick={() => void onAction()}>{action}</button> : null}</div>; }
function toneForStatus(status: string) { if (/失败|终止|回滚/.test(status)) return 'danger'; if (/待|暂停|缺失/.test(status)) return 'warning'; if (/草稿/.test(status)) return 'muted'; return undefined; }
function lines(value: string) { return value.split(/\n/).map((item) => item.trim()).filter(Boolean); }
function commaList(value: string) { return value.split(/[，,]/).map((item) => item.trim()).filter(Boolean); }
function futureInput(days: number) { const date = new Date(Date.now() + days * 86400_000); return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16); }
function todayInput() { return new Date().toISOString().slice(0, 10); }
function futureDateInput(days: number) { return new Date(Date.now() + days * 86400_000).toISOString().slice(0, 10); }
function dateLabel(value: string) { return new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(value)); }
function money(value: number) { return new Intl.NumberFormat('zh-CN', { style: 'currency', currency: 'CNY' }).format(value / 100); }
