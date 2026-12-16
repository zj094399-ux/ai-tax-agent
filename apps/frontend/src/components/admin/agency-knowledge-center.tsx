'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { listKnowledge, type KnowledgeEntry } from '@/lib/configuration-api';
import {
  createGovernedKnowledge,
  listGovernedKnowledge,
  publishGovernedKnowledge,
  type GovernedKnowledgeSource,
  type KnowledgeCapabilityId,
  type KnowledgeSourceType
} from '@/lib/knowledge-governance-api';

export type AgencyContentKind = 'pricing' | 'contract' | 'process' | 'knowledge';
type EnterpriseOption = { id: string; name: string };
type DisplayItem = { id: string; title: string; summary: string; source: '平台标准' | '机构补充'; status: string; updatedAt: string };

const definitions: Record<AgencyContentKind, {
  title: string;
  description: string;
  sourceType: KnowledgeSourceType;
  category: string;
  examples: Array<{ title: string; summary: string }>;
  capabilities: KnowledgeCapabilityId[];
}> = {
  pricing: {
    title: '项目与价格', description: '维护本机构的服务项目、收费和适用条件。', sourceType: 'service_pricing', category: '服务价格',
    capabilities: ['customer_service', 'service_coordination', 'fee_management'],
    examples: [{ title: '小规模纳税人基础代账', summary: '包含月度记账、纳税申报和月度财税报告；开票与年度项目按签约内容确认。' }, { title: '一般纳税人基础代账', summary: '包含月度账务处理、税费申报、风险检查和月度报告；具体价格以客户业务量为准。' }]
  },
  contract: {
    title: '合同', description: '维护签约、变更和终止服务时使用的合同内容。', sourceType: 'contract_template', category: '合同范本',
    capabilities: ['customer_service', 'service_coordination', 'fee_management'],
    examples: [{ title: '代理记账服务合同', summary: '包含服务项目、服务期限、双方资料交接、收费、变更与终止约定。' }, { title: '服务变更确认单', summary: '记录服务内容、价格、生效时间和未完事项的变更结果。' }]
  },
  process: {
    title: '服务流程', description: '在平台标准流程上，补充本机构的交接和服务习惯。', sourceType: 'service_process', category: '机构流程',
    capabilities: ['customer_service', 'material_management', 'service_coordination'],
    examples: [{ title: '每月资料交接', summary: '每月按服务日历发送清单，收到后自动检查缺失项，异常资料由负责人确认。' }, { title: '客户问题响应', summary: '常规问题由系统先行整理答复；涉及税务判断或对外办理时，由负责人确认。' }]
  },
  knowledge: {
    title: '常用知识', description: '平台财税知识自动可用，这里只补充本机构的服务经验。', sourceType: 'service_knowledge', category: '机构经验',
    capabilities: ['customer_service', 'service_coordination'],
    examples: [{ title: '客户资料命名与归档', summary: '客户上传资料时按月份、资料类型和企业名称整理，无法识别的文件进入待确认清单。' }, { title: '服务沟通约定', summary: '涉及开票、申报、纳税和账务调整的消息，应明确列出待确认内容和截止时间。' }]
  }
};

export function AgencyKnowledgeCenter({ enterprises: _enterprises, kind }: { enterprises: EnterpriseOption[]; kind: AgencyContentKind }) {
  const definition = definitions[kind];
  const [items, setItems] = useState<DisplayItem[]>([]);
  const [selectedId, setSelectedId] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState('');
  const [summary, setSummary] = useState('');
  const returnFocusRef = useRef<HTMLButtonElement>(null);
  const selected = useMemo(() => items.find((item) => item.id === selectedId) || items[0], [items, selectedId]);

  async function load(preferredId = '') {
    setLoading(true);
    setError('');
    const [organizationResult, platformResult] = await Promise.allSettled([
      listGovernedKnowledge({ status: 'published' }),
      kind === 'knowledge' ? listKnowledge({ status: 'published', scope: 'global' }) : Promise.resolve({ items: [] as KnowledgeEntry[] })
    ]);
    const organization = organizationResult.status === 'fulfilled'
      ? organizationResult.value.sources.filter((item) => item.sourceType === definition.sourceType).map(organizationItem)
      : [];
    const platform = platformResult.status === 'fulfilled' ? platformResult.value.items.map(platformItem) : [];
    const next = [...organization, ...platform];
    setItems(next);
    const target = preferredId || selectedId;
    setSelectedId(next.some((item) => item.id === target) ? target : next[0]?.id || '');
    if (organizationResult.status === 'rejected' && platformResult.status === 'rejected') setError('内容暂时无法读取，请稍后重试。');
    setLoading(false);
  }

  useEffect(() => { void load(); }, [kind]);

  function useExample(example: { title: string; summary: string }) {
    setTitle(example.title);
    setSummary(example.summary);
  }

  function startWithExample(example: { title: string; summary: string }) {
    useExample(example);
    setEditing(true);
  }

  async function importFile(file?: File) {
    if (!file) return;
    const text = (await file.text()).trim();
    if (!text) { setError('文件中没有可用内容。'); return; }
    setTitle(file.name.replace(/\.[^.]+$/, '').slice(0, 200));
    setSummary(text.slice(0, 4000));
    setEditing(true);
  }

  async function saveAndPublish() {
    if (!title.trim() || !summary.trim()) { setError('请选择示例或导入内容。'); return; }
    if (!window.confirm(`确认发布“${title.trim()}”？`)) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const created = await createGovernedKnowledge({
        sourceType: definition.sourceType,
        scope: 'tenant',
        knowledgeLayer: 'organization_policy',
        region: '中国大陆',
        taxTypes: [], industries: [], enterpriseTypes: [], responsibleUserId: '', reviewerUserId: '',
        sensitivity: 'internal', allowedCapabilityIds: definition.capabilities,
        humanConfirmationRequired: ['开票、入账、申报和纳税等风险操作执行前确认'],
        category: definition.category, title: title.trim(), summary: summary.trim(), sourceUri: 'institution-content'
      });
      const published = await publishGovernedKnowledge(created.source.knowledgeSourceId, created.version.knowledgeVersionId, created.source.latestVersionNo);
      setEditing(false); setTitle(''); setSummary('');
      await load(published.source.knowledgeSourceId);
      setNotice('内容已发布，本机构现在可以使用。');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '发布未完成，请稍后重试。');
    } finally {
      setBusy(false);
    }
  }

  return <div className="grid min-w-0 gap-4" data-knowledge-mode="catalog-only" data-knowledge-catalog>
    <section className="management-panel px-4 py-3">
      <div className="flex flex-wrap items-center justify-between gap-3"><div><h2 className="text-lg font-semibold text-ink">{definition.title}</h2><p className="mt-1 text-sm text-muted">{definition.description}</p></div><div className="flex gap-2"><label className="management-button-secondary cursor-pointer">导入<input type="file" accept=".txt,.md,.csv,.json,text/plain,text/csv,application/json" className="sr-only" onChange={(event) => void importFile(event.target.files?.[0])} /></label><button ref={returnFocusRef} type="button" className="management-button-primary" onClick={() => setEditing(true)}>新增</button></div></div>
    </section>
    {error ? <p className="management-alert" data-tone="error" aria-live="assertive">{error}</p> : null}
    {notice ? <p className="management-alert" aria-live="polite">{notice}</p> : null}
    {editing ? <section className="management-panel p-5" aria-label={`新增${definition.title}`}>
      <div className="flex items-start justify-between gap-3"><div><h3 className="text-base font-semibold text-ink">选择示例或导入文件</h3><p className="mt-1 text-sm text-muted">示例可直接使用，发布前只需核对本机构内容。</p></div><button type="button" className="management-button-secondary" onClick={() => { setEditing(false); requestAnimationFrame(() => returnFocusRef.current?.focus()); }}>关闭</button></div>
      <div className="mt-4 grid gap-3 md:grid-cols-2">{definition.examples.map((example) => <button key={example.title} type="button" className="management-customer-row text-left" data-active={title === example.title} onClick={() => useExample(example)}><span><strong>{example.title}</strong><small>{example.summary}</small></span><span>使用</span></button>)}</div>
      <div className="mt-5 grid gap-4"><label className="text-sm font-medium text-ink">名称<input value={title} maxLength={200} onChange={(event) => setTitle(event.target.value)} className="mt-2 block min-h-10 w-full rounded-md border border-line bg-white px-3" /></label><label className="text-sm font-medium text-ink">内容<textarea value={summary} maxLength={4000} rows={5} onChange={(event) => setSummary(event.target.value)} className="mt-2 block w-full rounded-md border border-line bg-white px-3 py-2 text-sm leading-6" /></label></div>
      <div className="mt-5 flex justify-end"><button type="button" className="management-button-primary" disabled={busy} onClick={() => void saveAndPublish()}>{busy ? '发布中…' : '确认发布'}</button></div>
    </section> : null}
    {!items.length && !loading ? <section className="management-panel p-5">
      <div className="mx-auto flex max-w-3xl flex-col items-center py-3 text-center">
        <span className="management-status">快速开始</span>
        <h3 className="mt-4 text-lg font-semibold text-ink">选择常用内容，核对后即可发布</h3>
        <p className="mt-2 text-sm leading-6 text-muted">先选一个常用示例，也可以导入已有资料。</p>
        <div className="mt-4 grid w-full gap-3 md:grid-cols-2">
          {definition.examples.map((example) => <button key={example.title} type="button" className="management-customer-row text-left" onClick={() => startWithExample(example)}><span><strong>{example.title}</strong><small>{example.summary}</small></span><span>使用</span></button>)}
        </div>
      </div>
    </section> : <div className="grid min-w-0 gap-4 xl:grid-cols-[320px_minmax(0,1fr)]">
      <section className="management-panel min-w-0"><div className="management-section-header"><h3>可用内容</h3><span>{items.length} 项</span></div><div className="management-data-grid">{items.map((item) => <button key={item.id} type="button" className="management-customer-row" data-active={selected?.id === item.id} onClick={() => setSelectedId(item.id)}><span><strong>{item.title}</strong><small>{item.source}提供</small></span><span>{item.status}</span></button>)}{!items.length && !loading ? <State title="暂无内容" detail="可以使用示例或导入机构自有内容。" /> : null}{loading ? <State title="正在准备内容" detail="请稍候。" /> : null}</div></section>
      <section className="management-panel min-w-0 p-5">{selected ? <article aria-readonly="true"><header className="flex items-start justify-between gap-3 border-b border-line pb-4"><div><h3 className="text-lg font-semibold text-ink">{selected.title}</h3><p className="mt-1 text-sm text-muted">{selected.source}提供</p></div><span className="management-status">{selected.status}</span></header><section className="mt-5"><h4 className="text-sm font-semibold text-ink">内容</h4><p className="mt-2 whitespace-pre-wrap text-sm leading-6 text-muted">{selected.summary}</p></section><p className="mt-5 border-t border-line pt-4 text-xs text-muted">风险操作仍会在执行前要求确认。</p></article> : <State title="选择内容查看详情" detail="不会展示无关说明。" />}</section>
    </div>}
  </div>;
}

function organizationItem(source: GovernedKnowledgeSource): DisplayItem {
  const version = source.versions.find((item) => item.knowledgeVersionId === source.publishedVersionId) || source.versions[0];
  return { id: source.knowledgeSourceId, title: source.title, summary: version?.summary || '', source: '机构补充', status: source.status === 'published' ? '已发布' : '草稿', updatedAt: source.updatedAt };
}
function platformItem(entry: KnowledgeEntry): DisplayItem { return { id: entry.id, title: entry.title, summary: entry.summary || entry.answer, source: '平台标准', status: '已发布', updatedAt: entry.updatedAt }; }
function State({ title, detail }: { title: string; detail: string }) { return <div className="zl-workspace-state"><strong>{title}</strong><p>{detail}</p></div>; }
