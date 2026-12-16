'use client';

import { useEffect, useMemo, useState } from 'react';
import {
  independentlyReviewGlobalKnowledge,
  initializeGlobalKnowledgeV1,
  listGlobalKnowledge,
  professionallyReviewGlobalKnowledge,
  publishGlobalKnowledge,
  submitGlobalKnowledge,
  type KnowledgeEntry
} from '@/lib/configuration-api';
import { listPlatformPolicyUpdates, type PolicyUpdateTask } from '@/lib/policy-governance-api';

const domains = [
  ['enterprise_taxpayer_basics', '企业与纳税人基础'],
  ['vat', '增值税'],
  ['corporate_income_tax', '企业所得税'],
  ['individual_income_and_surcharges', '个人所得税及附加税费'],
  ['invoice_management', '发票管理'],
  ['accounting_records', '凭证、科目、账簿与报表'],
  ['agency_bookkeeping_operations', '代理记账业务规范'],
  ['risk_and_human_confirmation', '风险案例与人工确认'],
  ['customer_communication_materials', '客户沟通与资料催收'],
  ['annual_tasks_archiving', '年度任务与归档']
] as const;

const statuses: ReadonlyArray<readonly [KnowledgeEntry['status'], string]> = [
  ['draft', '草稿'],
  ['pending_review', '待审核'],
  ['pending_professional_review', '待专业审核'],
  ['pending_independent_review', '待独立复核'],
  ['approved', '待发布'],
  ['published', '已发布']
];

const reviewComments = {
  professionalApprove: '专业口径、来源与适用范围已核对，可进入独立复核。',
  professionalReject: '专业口径或来源仍需补充，请返回标准来源重新整理内容。',
  independentApprove: '独立复核通过，人工确认与禁止动作边界完整。',
  independentReject: '独立复核未通过，请返回标准来源重新整理内容。'
} as const;

const pageSize = 12;

export function PlatformKnowledgeCenter({ currentUserId }: { currentUserId: string }) {
  const [section, setSection] = useState<'knowledge' | 'updates'>('knowledge');
  const [items, setItems] = useState<KnowledgeEntry[]>([]);
  const [selectedId, setSelectedId] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [query, setQuery] = useState('');
  const [domain, setDomain] = useState('all');
  const [status, setStatus] = useState('all');
  const [page, setPage] = useState(1);

  const filteredItems = useMemo(() => {
    const keyword = query.trim().toLocaleLowerCase('zh-CN');
    return items.filter((entry) => {
      if (domain !== 'all' && entry.domain !== domain) return false;
      if (status !== 'all' && entry.status !== status) return false;
      if (!keyword) return true;
      return [entry.title, entry.summary, entry.category, entry.sourceTitle, ...(entry.keywords || [])]
        .join(' ')
        .toLocaleLowerCase('zh-CN')
        .includes(keyword);
    });
  }, [domain, items, query, status]);
  const pageCount = Math.max(1, Math.ceil(filteredItems.length / pageSize));
  const visibleItems = filteredItems.slice((page - 1) * pageSize, page * pageSize);
  const selected = filteredItems.find((entry) => entry.id === selectedId) || filteredItems[0];

  async function load(preferredId = '') {
    setLoading(true);
    setError('');
    try {
      const result = await listGlobalKnowledge();
      setItems(result.items);
      setSelectedId((current) => {
        const target = preferredId || current;
        return result.items.some((entry) => entry.id === target) ? target : result.items[0]?.id || '';
      });
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { void load(); }, []);
  useEffect(() => { setPage(1); }, [domain, query, status]);
  useEffect(() => { setPage((current) => Math.min(current, pageCount)); }, [pageCount]);

  async function run(action: string, operation: () => Promise<unknown>, success: string, preferredId = selected?.id || '') {
    if (busy) return;
    setBusy(action);
    setError('');
    setNotice('');
    try {
      await operation();
      await load(preferredId);
      setNotice(success);
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setBusy('');
    }
  }

  async function initialize() {
    if (!window.confirm('确认导入平台标准知识包？系统只建立待审核草稿，仍需专业审核、独立复核和发布。')) return;
    await run('initialize', () => initializeGlobalKnowledgeV1(), '标准知识包已同步；新增条目仍保持草稿状态。');
  }

  const clearFilters = () => { setQuery(''); setDomain('all'); setStatus('all'); setPage(1); };

  if (section === 'updates') return <PlatformUpdateRecords onShowKnowledge={() => setSection('knowledge')} />;

  if (loading && !items.length) return <State title="正在读取平台知识目录" />;
  if (error && !items.length) return <State title="平台知识目录暂时无法加载" detail={error} action="重新加载" onAction={() => void load()} />;

  return (
    <div className="grid min-w-0 gap-4" data-knowledge-mode="catalog-only">
      <section className="management-panel px-4 py-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="text-lg font-semibold text-ink">财税知识</h2>
            <p className="mt-1 text-sm leading-6 text-muted">平台统一更新通用财税知识，确认后供所有符合条件的机构使用。</p>
          </div>
          <div className="flex flex-wrap gap-2"><button type="button" className="management-button-secondary" onClick={() => setSection('updates')}>更新记录</button><button type="button" className="management-button-primary" disabled={Boolean(busy)} onClick={() => void initialize()}>{busy === 'initialize' ? '同步中…' : '同步标准内容'}</button></div>
        </div>
      </section>

      {error ? <p className="management-alert" data-tone="error" aria-live="assertive">{error}</p> : null}
      {notice ? <p className="management-alert" aria-live="polite">{notice}</p> : null}

      <section className="management-panel">
        <div className="grid gap-3 border-b border-line px-4 py-3 lg:grid-cols-[minmax(220px,1fr)_220px_180px_auto] lg:items-end">
          <label className="text-xs font-medium text-muted">搜索知识<input aria-label="搜索知识" type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索标题、分类或关键词" className="mt-1 block w-full rounded-md border border-line bg-white px-3 text-sm" /></label>
          <label className="text-xs font-medium text-muted">知识领域<select aria-label="知识领域筛选" value={domain} onChange={(event) => setDomain(event.target.value)} className="mt-1 block w-full rounded-md border border-line bg-white px-3 text-sm"><option value="all">全部领域</option>{domains.map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
          <label className="text-xs font-medium text-muted">内容状态<select aria-label="内容状态筛选" value={status} onChange={(event) => setStatus(event.target.value)} className="mt-1 block w-full rounded-md border border-line bg-white px-3 text-sm"><option value="all">全部状态</option>{statuses.map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
          <button type="button" className="management-button-secondary" disabled={!query && domain === 'all' && status === 'all'} onClick={clearFilters}>清除筛选</button>
        </div>
        <p className="border-b border-line px-4 py-3 text-sm text-muted">当前结果 {filteredItems.length} / 全部 {items.length}</p>
        <div className="grid min-w-0 xl:grid-cols-[340px_minmax(0,1fr)]">
          <div className="management-data-grid border-b border-line xl:border-b-0 xl:border-r">
            {visibleItems.map((entry) => (
              <button key={entry.id} type="button" className="management-customer-row" data-active={selected?.id === entry.id} onClick={() => setSelectedId(entry.id)}>
                <span><strong>{entry.title}</strong><small>{domainLabel(entry.domain)} · {sourceStatusLabel(entry)}</small></span>
                <span>{statusLabel(entry.status)}</span>
              </button>
            ))}
            {!filteredItems.length ? <State title="没有符合条件的知识" detail="调整搜索或筛选条件后重试。" action="清除筛选" onAction={clearFilters} /> : null}
            {filteredItems.length > pageSize ? (
              <div className="knowledge-catalog-pagination">
                <span>第 {page} / {pageCount} 页</span>
                <div>
                  <button type="button" className="management-button-secondary" disabled={page === 1} onClick={() => setPage((value) => value - 1)}>上一页</button>
                  <button type="button" className="management-button-secondary" disabled={page === pageCount} onClick={() => setPage((value) => value + 1)}>下一页</button>
                </div>
              </div>
            ) : null}
          </div>
          <div className="min-w-0 p-5">{selected ? <KnowledgeDetail entry={selected} currentUserId={currentUserId} busy={busy} run={run} /> : <State title="选择知识查看发布信息" />}</div>
        </div>
      </section>
    </div>
  );
}

function KnowledgeDetail({ entry, currentUserId, busy, run }: {
  entry: KnowledgeEntry;
  currentUserId: string;
  busy: string;
  run: (action: string, operation: () => Promise<unknown>, success: string, preferredId?: string) => Promise<void>;
}) {
  const selfAuthored = entry.createdBy === currentUserId;
  const selfSubmitted = entry.submittedBy === currentUserId;
  const professionalReviewBlocked = selfAuthored || selfSubmitted;
  const independentReviewBlocked = professionalReviewBlocked
    || entry.professionalReview?.reviewerUserId === currentUserId;
  const publishBlocked = selfAuthored || selfSubmitted;
  return (
    <article aria-readonly="true">
      <header className="flex flex-wrap items-start justify-between gap-3 border-b border-line pb-4">
        <div><h3 className="text-lg font-semibold text-ink">{entry.title}</h3><p className="mt-1 text-sm text-muted">{domainLabel(entry.domain)} · 第 {entry.contentVersion || entry.version} 次更新</p></div>
        <span className="management-status">{statusLabel(entry.status)}</span>
      </header>

      <dl className="grid sm:grid-cols-2">
        <Fact label="来源类型" value={sourceTypeLabel(entry.sourceType)} />
        <Fact label="来源状态" value={sourceStatusLabel(entry)} />
        <Fact label="适用地区" value={(entry.regions || []).join('、') || '全国'} />
        <Fact label="适用税种" value={(entry.taxTypes || []).join('、') || '通用'} />
        <Fact label="生效日期" value={dateLabel(entry.effectiveFrom)} />
        <Fact label="复核期限" value={dateLabel(entry.reviewDueAt)} />
      </dl>

      <section className="border-t border-line py-4"><h4 className="text-base font-semibold text-ink">知识摘要</h4><p className="mt-2 text-sm leading-6 text-muted">{entry.summary || '标准知识包未提供摘要。'}</p></section>
      <section className="border-t border-line py-4"><h4 className="text-base font-semibold text-ink">允许输出</h4><div className="mt-3 flex flex-wrap gap-2">{(entry.allowedOutputs || []).map((item) => <span key={item} className="rounded-md bg-blue-50 px-2.5 py-1.5 text-sm text-blue-700">{item}</span>)}</div></section>
      <section className="border-t border-line py-4"><h4 className="text-base font-semibold text-ink">人工确认场景</h4><ul className="mt-2 grid gap-2 text-sm leading-6 text-muted">{(entry.humanConfirmationScenarios || []).map((item) => <li key={item} className="flex gap-2"><span className="text-amber-600">•</span><span>{item}</span></li>)}</ul></section>

      <div className="flex flex-wrap gap-2 border-t border-line pt-4" aria-label="内容审核操作">
        {entry.status === 'draft' ? <button type="button" className="management-button-primary" disabled={Boolean(busy)} onClick={() => void run('submit', () => submitGlobalKnowledge(entry.id, entry.version), '已提交专业审核。', entry.id)}>提交专业审核</button> : null}
        {entry.status === 'pending_professional_review' ? <><button type="button" className="management-button-primary" disabled={Boolean(busy) || professionalReviewBlocked} title={professionalReviewBlocked ? '编写人不能审核自己整理的内容；提交人也必须回避' : undefined} onClick={() => void run('professional-approve', () => professionallyReviewGlobalKnowledge(entry.id, entry.version, true, reviewComments.professionalApprove), '专业审核已通过。', entry.id)}>专业审核通过</button><button type="button" className="management-button-danger" disabled={Boolean(busy) || professionalReviewBlocked} onClick={() => void run('professional-reject', () => professionallyReviewGlobalKnowledge(entry.id, entry.version, false, reviewComments.professionalReject), '已退回标准来源。', entry.id)}>退回重新整理</button></> : null}
        {entry.status === 'pending_independent_review' ? <><button type="button" className="management-button-primary" disabled={Boolean(busy) || independentReviewBlocked} title={independentReviewBlocked ? '编写人、提交人或专业审核人不能独立复核同一内容' : undefined} onClick={() => void run('independent-approve', () => independentlyReviewGlobalKnowledge(entry.id, entry.version, true, reviewComments.independentApprove), '独立复核已通过。', entry.id)}>独立复核通过</button><button type="button" className="management-button-danger" disabled={Boolean(busy) || independentReviewBlocked} onClick={() => void run('independent-reject', () => independentlyReviewGlobalKnowledge(entry.id, entry.version, false, reviewComments.independentReject), '已退回标准来源。', entry.id)}>退回重新整理</button></> : null}
        {entry.status === 'approved' ? <button type="button" className="management-button-primary" disabled={Boolean(busy) || publishBlocked} title={publishBlocked ? '等待另一名管理员发布' : undefined} onClick={() => { if (window.confirm('确认发布已完成双人复核的知识内容？')) void run('publish', () => publishGlobalKnowledge(entry.id, entry.version), '正式知识内容已发布并冻结。', entry.id); }}>发布已复核内容</button> : null}
        {entry.status === 'published' ? <span className="text-sm leading-10 text-muted">当前内容已锁定；如需变更，请由标准内容来源生成新内容后重新审核。</span> : null}
      </div>
    </article>
  );
}

function PlatformUpdateRecords({ onShowKnowledge }: { onShowKnowledge: () => void }) {
  const [tasks, setTasks] = useState<PolicyUpdateTask[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  async function load() {
    setLoading(true);
    setError('');
    try {
      const result = await listPlatformPolicyUpdates();
      setTasks(result.tasks);
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { void load(); }, []);

  return <div className="grid min-w-0 gap-4">
    <section className="management-panel px-4 py-3">
      <div className="flex flex-wrap items-center justify-between gap-3"><div><h2 className="text-lg font-semibold text-ink">更新记录</h2><p className="mt-1 text-sm text-muted">按月查看政策搜集、核对和发布结果。</p></div><button type="button" className="management-button-secondary" onClick={onShowKnowledge}>返回财税知识</button></div>
    </section>
    {error ? <div className="management-alert" data-tone="warning"><span>{error}</span><button type="button" className="management-button-secondary" onClick={() => void load()}>重新加载</button></div> : null}
    <section className="management-panel">
      <div className="management-section-header"><h3>月度更新</h3><span>{tasks.length} 项</span></div>
      <div className="management-data-grid">
        {tasks.map((task) => <div key={task.id} className="management-customer-row"><span><strong>{task.title}</strong><small>{task.month} · {task.region || '全国'}</small></span><span>{task.statusLabel}{task.status === 'no_new_evidence' ? <small>{task.sourceDifference?.classification === 'unchanged' ? '政府原文正文校验值与上次一致，未延长有效期' : '仅检索结果相同，未延长有效期'}</small> : null}{task.sourceDifference?.classification === 'substantive_change' ? <small>政府原文正文已变化，等待机构核对发布</small> : null}</span></div>)}
        {!tasks.length && !loading ? <State title="暂无更新记录" detail="每月更新后会在这里留下记录。" /> : null}
        {loading ? <State title="正在读取更新记录" /> : null}
      </div>
    </section>
  </div>;
}

function State({ title, detail, action, onAction }: { title: string; detail?: string; action?: string; onAction?: () => void }) {
  return <div className="zl-workspace-state"><strong>{title}</strong>{detail ? <p>{detail}</p> : null}{action ? <button type="button" className="management-button-secondary" onClick={onAction}>{action}</button> : null}</div>;
}

function Fact({ label, value }: { label: string; value: string }) {
  return <div className="border-b border-line py-3 sm:odd:pr-4 sm:even:pl-4"><dt className="text-xs text-muted">{label}</dt><dd className="mt-1 text-sm font-medium text-ink">{value}</dd></div>;
}

function domainLabel(value = '') { return domains.find(([id]) => id === value)?.[1] || '未分类'; }
function statusLabel(value: KnowledgeEntry['status']) { return statuses.find(([id]) => id === value)?.[1] || value; }
function sourceTypeLabel(value: KnowledgeEntry['sourceType']) {
  return ({ official_law: '法律', official_regulation: '行政法规', official_guidance: '官方政策与办事指引', professional_standard: '专业规范', platform_safety_policy: '平台安全规则', platform_sop: '平台标准流程' } as const)[value || 'official_guidance'];
}
function sourceStatusLabel(entry: KnowledgeEntry) {
  if (entry.sourceStatus === 'verified_current') return '已核验且在复核期内';
  if (entry.reviewDueAt && entry.reviewDueAt < new Date().toISOString().slice(0, 10)) return '复核已过期';
  return '待人工核验 · 当前不可使用';
}
function dateLabel(value?: string | null) {
  if (!value) return '待核验';
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp)
    ? new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium' }).format(timestamp)
    : '待核验';
}
function messageOf(cause: unknown) { return cause instanceof Error ? cause.message : '操作未完成，请稍后重试。'; }
