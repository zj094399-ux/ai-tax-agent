'use client';

import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { listGovernedKnowledge } from '@/lib/knowledge-governance-api';
import {
  listProfessionalGovernance,
  publishAnnualTask,
  publishIndustryPack,
  publishInstitutionSop,
  publishRiskCase,
  recordProfessionalFeedback,
  saveAnnualTask,
  saveIndustryPack,
  saveInstitutionSop,
  submitAnnualTask,
  submitIndustryPack,
  submitInstitutionSop,
  submitRiskCase,
  validateInstitutionSop,
  type AnnualTaskTemplate,
  type IndustryKnowledgePack,
  type InstitutionSop,
  type ProfessionalGovernanceSnapshot,
  type ProfessionalRiskCase
} from '@/lib/professional-governance-api';
import { AgencyKnowledgeCenter } from './agency-knowledge-center';
import { AgencyPolicyGovernanceCenter } from './agency-policy-governance-center';
import { AgencySearchIntegrationCenter } from './agency-search-integration-center';

type Tab = 'knowledge' | 'search' | 'policy' | 'packs' | 'annual' | 'sop' | 'risk' | 'quality';
type EnterpriseOption = { id: string; name: string };
type RecordItem = IndustryKnowledgePack | AnnualTaskTemplate | InstitutionSop | ProfessionalRiskCase;
type Runner = (action: () => Promise<unknown>, message: string) => Promise<void>;

const tabs: Array<{ id: Tab; label: string }> = [
  { id: 'knowledge', label: '知识目录' }, { id: 'search', label: '政策查询' },
  { id: 'policy', label: '政策复核' }, { id: 'packs', label: '行业知识包' },
  { id: 'annual', label: '年度任务' }, { id: 'sop', label: '机构制度' },
  { id: 'risk', label: '风险案例' }, { id: 'quality', label: '质量反馈' }
];

const industryPresets = [
  { id: 'general', name: '通用企业财税服务包', industries: ['通用'], taxTypes: ['增值税', '企业所得税'] },
  { id: 'commerce', name: '商贸企业财税服务包', industries: ['商贸'], taxTypes: ['发票管理', '增值税'] },
  { id: 'service', name: '现代服务业财税服务包', industries: ['现代服务业'], taxTypes: ['增值税', '附加税费'] }
] as const;
const annualPresets = [
  { id: 'enterprise_income_tax_settlement', name: '企业所得税汇算清缴', materials: ['年度财务报表', '纳税调整资料', '税收优惠资料'] },
  { id: 'annual_business_report', name: '工商年报', materials: ['企业基本信息', '股东及出资信息', '经营数据'] },
  { id: 'annual_closing', name: '年度结账', materials: ['年末对账结果', '往来款清单', '资产盘点记录'] }
] as const;
const sopPresets = [
  { id: 'monthly', name: '月度资料交接与结账制度', materials: ['销项发票', '进项发票', '银行流水', '费用单据'], threshold: '中高风险办理前必须确认', message: '按月度资料清单提醒，缺失资料保持待补充。' },
  { id: 'invoice', name: '发票与申报确认制度', materials: ['发票明细', '红冲与作废依据', '申报表草稿'], threshold: '发票异常与申报前必须确认', message: '按标准资料清单核对，未确认前不进入正式办理。' }
] as const;

export function AgencyProfessionalGovernanceCenter({ enterprises }: { enterprises: EnterpriseOption[] }) {
  const [tab, setTab] = useState<Tab>('knowledge');
  const [snapshot, setSnapshot] = useState<ProfessionalGovernanceSnapshot | null>(null);
  const [knowledgeOptions, setKnowledgeOptions] = useState<Array<{ id: string; title: string }>>([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const needsSnapshot = !['knowledge', 'search', 'policy'].includes(tab);
  function selectTab(next: Tab) {
    setTab(next);
    setError('');
    setNotice('');
  }
  const load = useCallback(async () => {
    setLoading(true); setError('');
    try {
      const [professional, knowledge] = await Promise.all([listProfessionalGovernance(), listGovernedKnowledge({ status: 'published' })]);
      setSnapshot(professional);
      setKnowledgeOptions(knowledge.sources.filter((item) => item.status === 'published').map((item) => ({ id: item.knowledgeSourceId, title: item.title })));
    } catch (cause) { setError(messageOf(cause)); } finally { setLoading(false); }
  }, []);
  useEffect(() => { if (needsSnapshot) void load(); }, [load, needsSnapshot]);
  async function run(action: () => Promise<unknown>, message: string) {
    setBusy(true); setError(''); setNotice('');
    try { await action(); await load(); setNotice(message); } catch (cause) { setError(messageOf(cause)); } finally { setBusy(false); }
  }
  return <div className="grid min-w-0 gap-4" data-testid="professional-governance-center" data-configuration-mode="catalog-selection">
    <section className="management-panel px-4 py-3"><h3 className="text-base font-semibold text-ink">专业知识与制度</h3><p className="mt-1 text-sm leading-6 text-muted">正文与安全要求由平台标准套件管理；机构只选择套件、负责人和允许的常用设置。</p></section>
    <nav className="flex flex-wrap gap-2" aria-label="专业知识页面">{tabs.map((item) => <button key={item.id} type="button" className={tab === item.id ? 'management-button-primary' : 'management-button-secondary'} aria-current={tab === item.id ? 'page' : undefined} onClick={() => selectTab(item.id)}>{item.label}</button>)}</nav>
    {error ? <Message tone="error">{error}</Message> : null}{notice ? <Message tone="success">{notice}</Message> : null}{needsSnapshot && loading && !snapshot ? <State text="正在读取专业知识…" /> : null}
    {tab === 'knowledge' ? <AgencyKnowledgeCenter enterprises={enterprises} kind="knowledge" /> : null}{tab === 'search' ? <AgencySearchIntegrationCenter /> : null}{tab === 'policy' ? <AgencyPolicyGovernanceCenter /> : null}
    {snapshot && tab === 'packs' ? <IndustryPackWorkspace items={snapshot.industryKnowledgePacks} knowledge={knowledgeOptions} busy={busy} run={run} /> : null}
    {snapshot && tab === 'annual' ? <AnnualTaskWorkspace items={snapshot.annualTaskTemplates} busy={busy} run={run} /> : null}
    {snapshot && tab === 'sop' ? <SopWorkspace items={snapshot.institutionSops} knowledge={knowledgeOptions} busy={busy} run={run} /> : null}
    {snapshot && tab === 'risk' ? <GovernanceCatalog title="脱敏风险案例" description="仅展示平台确认来源生成的脱敏内容；工作台不录入客户事实或案例正文。" items={snapshot.riskCases} busy={busy} run={run} submit={(item) => submitRiskCase(item.id, item.version)} publish={(item) => publishRiskCase(item.id, item.version)} publishText="请确认内容已完成脱敏，不含客户原始敏感数据。" /> : null}
    {snapshot && tab === 'quality' ? <QualityWorkspace snapshot={snapshot} busy={busy} run={run} /> : null}
  </div>;
}

function IndustryPackWorkspace({ items, knowledge, busy, run }: { items: IndustryKnowledgePack[]; knowledge: Array<{ id: string; title: string }>; busy: boolean; run: Runner }) {
  const [presetId, setPresetId] = useState('general'); const [region, setRegion] = useState('中国大陆'); const [sourceId, setSourceId] = useState('');
  const preset = industryPresets.find((item) => item.id === presetId) || industryPresets[0];
  const form = <FormGrid><Field label="选择标准套件"><select value={presetId} onChange={(event) => setPresetId(event.target.value)}>{industryPresets.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></Field><Field label="适用地区"><select value={region} onChange={(event) => setRegion(event.target.value)}><option>中国大陆</option><option>浙江省</option><option>杭州市</option></select></Field><Field label="引用已发布知识"><select value={sourceId} onChange={(event) => setSourceId(event.target.value)}><option value="">请选择</option>{knowledge.map((item) => <option key={item.id} value={item.id}>{item.title}</option>)}</select></Field><SaveButton disabled={busy || !sourceId} onClick={() => run(() => saveIndustryPack({ name: preset.name, region, industries: [...preset.industries], taxTypes: [...preset.taxTypes], enterpriseTypes: [], knowledgeSourceIds: [sourceId] }), '行业知识包草稿已保存。')} /></FormGrid>;
  return <GovernanceWorkspace title="行业知识包" description="选择标准套件并绑定已发布知识，不在工作台改写正文。" items={items} form={form} busy={busy} run={run} submit={(item) => submitIndustryPack(item.id, item.version)} publish={(item) => publishIndustryPack(item.id, item.version)} publishText="发布后仅供范围匹配的业务协助使用，不会自动修改正式账务。" />;
}

function AnnualTaskWorkspace({ items, busy, run }: { items: AnnualTaskTemplate[]; busy: boolean; run: Runner }) {
  const [presetId, setPresetId] = useState('enterprise_income_tax_settlement'); const [owner, setOwner] = useState('主办会计'); const [reviewer, setReviewer] = useState('审核会计');
  const preset = annualPresets.find((item) => item.id === presetId) || annualPresets[0];
  const form = <FormGrid><Field label="选择标准套件"><select value={presetId} onChange={(event) => setPresetId(event.target.value)}>{annualPresets.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></Field><Field label="负责人角色"><RoleSelect value={owner} onChange={setOwner} /></Field><Field label="确认人角色"><RoleSelect value={reviewer} onChange={setReviewer} /></Field><ReadOnlySummary label="标准资料清单" value={preset.materials.join('、')} /><SaveButton disabled={busy} onClick={() => run(() => saveAnnualTask({ name: preset.name, taskType: preset.id, responsibleRole: owner, reviewerRole: reviewer, materialChecklist: [...preset.materials], applicableEnterpriseTypes: [], industries: [] }), '年度任务草稿已保存。')} /></FormGrid>;
  return <GovernanceWorkspace title="年度任务模板" description="只生成计划、资料清单和待办，不发起外部申报，不写入正式账务。" items={items} form={form} busy={busy} run={run} submit={(item) => submitAnnualTask(item.id, item.version)} publish={(item) => publishAnnualTask(item.id, item.version)} publishText="启用后仅生成年度计划和待办，全部关键环节仍由真实岗位人员负责。" />;
}

function SopWorkspace({ items, knowledge, busy, run }: { items: InstitutionSop[]; knowledge: Array<{ id: string; title: string }>; busy: boolean; run: Runner }) {
  const [presetId, setPresetId] = useState('monthly'); const [cadence, setCadence] = useState('3,7'); const [owner, setOwner] = useState('主办会计'); const [reviewer, setReviewer] = useState('审核会计'); const [sourceId, setSourceId] = useState('');
  const preset = sopPresets.find((item) => item.id === presetId) || sopPresets[0]; const reminderCadenceDays = cadence.split(',').map(Number);
  const form = <FormGrid><Field label="选择标准套件"><select value={presetId} onChange={(event) => setPresetId(event.target.value)}>{sopPresets.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></Field><Field label="提醒节奏"><select value={cadence} onChange={(event) => setCadence(event.target.value)}><option value="1,3">1 天、3 天</option><option value="3,7">3 天、7 天</option><option value="3,7,15">3 天、7 天、15 天</option></select></Field><Field label="负责人角色"><RoleSelect value={owner} onChange={setOwner} /></Field><Field label="确认人角色"><RoleSelect value={reviewer} onChange={setReviewer} /></Field><Field label="引用已发布知识"><select value={sourceId} onChange={(event) => setSourceId(event.target.value)}><option value="">不引用</option>{knowledge.map((item) => <option key={item.id} value={item.id}>{item.title}</option>)}</select></Field><ReadOnlySummary label="标准制度摘要" value={`${preset.materials.join('、')}；${preset.threshold}。`} /><SaveButton disabled={busy} onClick={() => run(() => saveInstitutionSop({ name: preset.name, materialChecklist: [...preset.materials], reminderCadenceDays, responsibleRole: owner, reviewerRole: reviewer, reviewThreshold: preset.threshold, communicationTemplate: preset.message, knowledgeSourceIds: sourceId ? [sourceId] : [], channelState: 'manual' }), '机构制度草稿已保存，当前沟通方式为人工办理。')} /></FormGrid>;
  return <GovernanceWorkspace title="机构制度" description="安全要求与沟通正文不可改写；机构只调整负责人、提醒频率和知识绑定。" items={items} form={form} busy={busy} run={run} validate={(item) => validateInstitutionSop(item.id)} submit={(item) => submitInstitutionSop(item.id, item.version)} publish={(item) => publishInstitutionSop(item.id, item.version)} publishText="发布前将检查负责人与确认人、知识有效性和必要执行要求。" />;
}

function QualityWorkspace({ snapshot, busy, run }: { snapshot: ProfessionalGovernanceSnapshot; busy: boolean; run: Runner }) {
  const resources = useMemo(() => [...snapshot.industryKnowledgePacks.map((item) => ({ id: item.id, label: item.name, type: 'knowledge_pack' })), ...snapshot.annualTaskTemplates.map((item) => ({ id: item.id, label: item.name, type: 'annual_task' })), ...snapshot.institutionSops.map((item) => ({ id: item.id, label: item.name, type: 'institution_sop' })), ...snapshot.riskCases.map((item) => ({ id: item.id, label: item.title, type: 'risk_case' }))], [snapshot]);
  const [resource, setResource] = useState(''); const [outcome, setOutcome] = useState('adopted'); const [note, setNote] = useState('与标准场景一致'); const selected = resources.find((item) => item.id === resource); const quality = snapshot.quality;
  return <div className="grid gap-4"><div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4"><Metric label="当前有效知识" value={quality.dataAvailable ? quality.knowledge.current : '暂无数据'} /><Metric label="待发布或未生效" value={quality.dataAvailable ? quality.knowledge.unpublished : '暂无数据'} /><Metric label="已过期" value={quality.dataAvailable ? quality.knowledge.expired : '暂无数据'} /><Metric label="人工反馈" value={quality.feedbackDataAvailable ? quality.feedbackCount : '暂无反馈'} /></div><section className="management-panel p-4"><h4 className="text-base font-semibold text-ink">记录人工反馈</h4><p className="mt-1 text-sm leading-6 text-muted">反馈不会自动修改知识或正式规则。</p>{resources.length ? <FormGrid><Field label="对象"><select value={resource} onChange={(event) => setResource(event.target.value)}><option value="">请选择</option>{resources.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}</select></Field><Field label="使用结果"><select value={outcome} onChange={(event) => setOutcome(event.target.value)}><option value="adopted">已采纳</option><option value="modified">调整后采纳</option><option value="rejected">未采纳</option></select></Field><Field label="标准说明"><select value={note} onChange={(event) => setNote(event.target.value)}><option>与标准场景一致</option><option>适用范围需人工再核对</option><option>资料不足，未采纳</option></select></Field><SaveButton label="记录反馈" disabled={busy || !selected} onClick={() => run(() => recordProfessionalFeedback({ resourceType: selected?.type, resourceId: selected?.id, outcome, note }), '人工反馈已记录，不会自动修改规则。')} /></FormGrid> : <State text="暂无可反馈的专业资产。" />}</section></div>;
}

function GovernanceWorkspace<T extends RecordItem>(props: { title: string; description: string; items: T[]; form: ReactNode; submit: (item: T) => Promise<unknown>; publish: (item: T) => Promise<unknown>; validate?: (item: T) => Promise<{ ok: boolean; issues: string[] }>; publishText: string; busy: boolean; run: Runner }) {
  return <div className="grid min-w-0 gap-4 xl:grid-cols-[minmax(300px,0.8fr)_minmax(0,1.2fr)]"><section className="management-panel p-4"><h4 className="text-base font-semibold text-ink">选择标准套件</h4><p className="mt-1 text-sm leading-6 text-muted">{props.description}</p><div className="mt-4">{props.form}</div></section><GovernanceCatalog {...props} /></div>;
}
function GovernanceCatalog<T extends RecordItem>({ title, description, items, submit, publish, validate, publishText, busy, run }: { title: string; description: string; items: T[]; submit: (item: T) => Promise<unknown>; publish: (item: T) => Promise<unknown>; validate?: (item: T) => Promise<{ ok: boolean; issues: string[] }>; publishText: string; busy: boolean; run: Runner }) {
  return <section className="management-panel min-w-0"><div className="border-b border-line px-4 py-3"><h4 className="text-base font-semibold text-ink">{title}</h4><p className="mt-1 text-sm leading-6 text-muted">{description}</p></div>{items.length ? <div className="divide-y divide-line">{items.map((item) => <article key={item.id} className="grid gap-3 px-4 py-4 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center"><div className="min-w-0"><p className="truncate text-sm font-semibold text-ink">{'name' in item ? item.name : item.title}</p><p className="mt-1 text-xs text-muted">第 {item.version} 次更新 · {statusLabel(item.status)}</p></div><div className="flex flex-wrap gap-2">{validate && item.status === 'draft' ? <button type="button" className="management-button-secondary" disabled={busy} onClick={() => run(async () => { const result = await validate(item); if (!result.ok) throw new Error(result.issues.join('；')); }, '检查通过，可以提交确认。')}>检查</button> : null}{item.status === 'draft' ? <button type="button" className="management-button-secondary" disabled={busy} onClick={() => run(() => submit(item), '已提交确认。')}>提交确认</button> : null}{item.status === 'pending_review' ? <button type="button" className="management-button-primary" disabled={busy} onClick={() => { if (window.confirm(`${publishText}\n\n确认继续发布？`)) void run(() => publish(item), '已确认并发布。'); }}>确认发布</button> : null}</div></article>)}</div> : <State text="暂无已确认内容。" />}</section>;
}
function RoleSelect({ value, onChange }: { value: string; onChange: (value: string) => void }) { return <select value={value} onChange={(event) => onChange(event.target.value)}><option>主办会计</option><option>审核会计</option><option>财税主管</option><option>客户成功</option></select>; }
function FormGrid({ children }: { children: ReactNode }) { return <div className="grid gap-3">{children}</div>; }
function Field({ label, children }: { label: string; children: ReactNode }) { return <label className="grid gap-1 text-xs font-medium text-muted"><span>{label}</span><span className="professional-field">{children}</span></label>; }
function ReadOnlySummary({ label, value }: { label: string; value: string }) { return <div className="rounded-md bg-blue-50 px-3 py-3" aria-readonly="true"><p className="text-xs font-medium text-muted">{label}</p><p className="mt-1 text-sm leading-6 text-ink">{value}</p></div>; }
function SaveButton({ disabled, onClick, label = '保存草稿' }: { disabled: boolean; onClick: () => void; label?: string }) { return <button type="button" className="management-button-primary" disabled={disabled} onClick={onClick}>{label}</button>; }
function State({ text }: { text: string }) { return <div className="zl-workspace-state"><strong>{text}</strong></div>; }
function Message({ tone, children }: { tone: 'error' | 'success'; children: ReactNode }) { return <div aria-live="polite" className={`rounded-md border px-3 py-2 text-sm ${tone === 'error' ? 'border-red-200 bg-red-50 text-red-800' : 'border-blue-200 bg-blue-50 text-blue-800'}`}>{children}</div>; }
function Metric({ label, value }: { label: string; value: string | number }) { return <div className="management-panel px-4 py-3"><p className="text-xs text-muted">{label}</p><p className="mt-1 text-lg font-semibold text-ink">{value}</p></div>; }
function statusLabel(status: string) { return ({ draft: '草稿', pending_review: '待确认', published: '已发布' } as Record<string, string>)[status] || status; }
function messageOf(cause: unknown) { return cause instanceof Error ? cause.message : '操作失败，请稍后重试。'; }
