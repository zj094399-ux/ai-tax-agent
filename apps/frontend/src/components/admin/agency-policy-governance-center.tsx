'use client';

import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  collectPolicyUpdate,
  listPolicyUpdates,
  reviewPolicyUpdate,
  type PolicyGovernanceSnapshot,
  type PolicySourceDocument,
  type PolicyUpdateTask
} from '@/lib/policy-governance-api';

type ReviewForm = {
  region: string;
  taxTypes: string;
  effectiveFrom: string;
  expiresAt: string;
  sourcePublishedAt: string;
  differenceSummary: string;
  candidateSummary: string;
  reviewNote: string;
};

export function AgencyPolicyGovernanceCenter() {
  const [snapshot, setSnapshot] = useState<PolicyGovernanceSnapshot | null>(null);
  const [selectedId, setSelectedId] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const next = await listPolicyUpdates();
      setSnapshot(next);
      setSelectedId((current) => next.tasks.some((item) => item.id === current)
        ? current
        : next.tasks[0]?.id || '');
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const selected = useMemo(
    () => snapshot?.tasks.find((item) => item.id === selectedId) || null,
    [selectedId, snapshot]
  );

  async function run(action: () => Promise<unknown>, message: string) {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await action();
      await load();
      setNotice(message);
    } catch (cause) {
      const actionError = messageOf(cause);
      await load();
      setError(actionError);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="grid min-w-0 gap-4" data-testid="policy-governance-center" data-review-mode="controlled-options">
      <section className="management-panel px-4 py-4">
        <div>
          <h4 className="text-base font-semibold text-ink">政策复核</h4>
          <p className="mt-1 max-w-3xl text-sm leading-6 text-muted">
            每月收集政府官网公开政策，由有权限的负责人核对后供本机构参考。发布内容不是正式财税规则，不会写入客户账务。
          </p>
        </div>
      </section>

      {error ? <Message tone="error">{error}</Message> : null}
      {notice ? <Message tone="success">{notice}</Message> : null}
      {loading && !snapshot ? <State text="正在读取政策候选…" /> : null}

      {snapshot ? (
        <>
          <section className="grid gap-3 sm:grid-cols-3" aria-label="政策候选概览">
            <Metric label="本月政策主题" value={snapshot.tasks.length} />
            <Metric label="待确认" value={snapshot.tasks.filter((item) => item.status === 'pending_review').length} />
            <Metric label="已复核发布" value={snapshot.tasks.filter((item) => item.status === 'published').length} />
          </section>

          {snapshot.tasks.length ? (
            <section className="management-panel min-w-0">
              <div className="border-b border-line px-4 py-3">
                <h4 className="text-base font-semibold text-ink">本月政策候选</h4>
                <p className="mt-1 text-sm text-muted">只保留政府官网来源；没有可信来源时明确失败。</p>
              </div>
              <div className="divide-y divide-line">
                {snapshot.tasks.map((task) => (
                  <button
                    key={task.id}
                    type="button"
                    className={`grid w-full gap-3 px-4 py-4 text-left transition sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center ${
                      task.id === selectedId ? 'bg-sky-50/70' : 'hover:bg-slate-50'
                    }`}
                    aria-pressed={task.id === selectedId}
                    onClick={() => setSelectedId(task.id)}
                  >
                    <span className="min-w-0">
                      <span className="block text-sm font-semibold text-ink">{task.title}</span>
                      <span className="mt-1 block text-sm text-muted">{task.month} · {task.taxTypes.join('、')}</span>
                    </span>
                    <span className={statusClass(task.status)}>{task.statusLabel}</span>
                  </button>
                ))}
              </div>
            </section>
          ) : <State text="本月暂无政策候选。" />}

          {selected ? (
            <PolicyDetail
              task={selected}
              capabilities={snapshot.capabilities}
              busy={busy}
              run={run}
            />
          ) : null}
        </>
      ) : null}
    </div>
  );
}

function PolicyDetail({ task, capabilities, busy, run }: {
  task: PolicyUpdateTask;
  capabilities: PolicyGovernanceSnapshot['capabilities'];
  busy: boolean;
  run: (action: () => Promise<unknown>, message: string) => Promise<void>;
}) {
  const [form, setForm] = useState<ReviewForm>(() => formFrom(task));

  useEffect(() => {
    setForm(formFrom(task));
  }, [task]);

  const canReview = capabilities.canPublish;
  const officialSummary = controlledOfficialSummary(task);
  const defaultDifference = '系统不自动判断与现行口径的差异；办理前必须由财税人员核对政府官网原文。';
  const complete = Boolean(
    form.region.trim()
    && split(form.taxTypes).length
    && form.effectiveFrom
    && form.differenceSummary.trim()
    && form.candidateSummary.trim()
    && form.reviewNote.trim()
  );
  const patch = (value: Partial<ReviewForm>) => setForm((current) => ({ ...current, ...value }));

  return (
    <section className="management-panel min-w-0 p-4" aria-label={`${task.title}详情`}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h4 className="text-lg font-semibold text-ink">{task.title}</h4>
          <p className="mt-1 text-sm leading-6 text-muted">检索主题：{task.query}</p>
        </div>
        {['pending_collection', 'collection_failed', 'rejected', 'no_new_evidence'].includes(task.status) ? (
          <button
            type="button"
            className="management-button-primary"
            disabled={busy || !capabilities.canCollect}
            onClick={() => void run(
              async () => {
                const result = await collectPolicyUpdate(task.id, task.version);
                if (!result.ok) throw new Error(collectionError(result.error));
              },
              '政策检索已完成，请查看本次结果。'
            )}
          >
            {busy ? '正在采集…' : task.status === 'pending_collection' ? '采集公开政策' : '重新采集'}
          </button>
        ) : null}
      </div>

      {!capabilities.canCollect && ['pending_collection', 'collection_failed', 'rejected', 'no_new_evidence'].includes(task.status) ? (
        <Hint>当前账号只能查看或发布，不能发起政策采集。</Hint>
      ) : null}
      {task.status === 'no_new_evidence' ? (
        <Hint>{task.sourceDifference?.classification === 'unchanged' ? '政府官网原文正文与上次一致，未新增确认待办。' : '检索结果与上次相同，未新增确认待办。'}已发布知识的有效期与发布记录保持原样。</Hint>
      ) : null}
      {task.status === 'collection_failed' ? (
        <Hint tone="warning">采集失败：本次没有形成可复核候选。{task.evidence.length ? '政府官网原文未能安全读取，请打开来源核对后重试。' : '请先完成联网检索配置和人工验证，再重新采集。'}</Hint>
      ) : null}
      {task.sourceDifference?.classification === 'substantive_change' ? (
        <Hint tone="warning">政府原文正文已变化；机器检测信号：{differenceSignalLabel(task.sourceDifference.changedSignals)}。请以官网原文人工确认具体影响。</Hint>
      ) : null}

      <div className="mt-4 grid gap-3 sm:grid-cols-3">
        <Fact label="适用地区" value={task.region || '待复核填写'} />
        <Fact label="适用领域" value={task.taxTypes.join('、') || '待复核填写'} />
        <Fact label="更新次数" value={`第 ${task.version} 次`} />
      </div>

      <div className="mt-5">
        <h5 className="text-sm font-semibold text-ink">政府官网依据</h5>
        {task.evidence.length ? (
          <div className="mt-2 divide-y divide-line border-y border-line">
            {task.evidence.map((item) => (
              <article key={item.url} className="py-3">
                <a className="text-sm font-semibold text-sky-700 underline-offset-4 hover:underline" href={item.url} target="_blank" rel="noreferrer">
                  {item.title}
                </a>
                {item.snippet ? <p className="mt-1 text-sm leading-6 text-muted">{item.snippet}</p> : null}
                <p className="mt-1 text-xs text-muted">{item.source || '政府官网'}{item.publishedAt ? ` · ${item.publishedAt}` : ''}</p>
                <SourceDocumentFact document={task.sourceDocuments?.find((document) => document.sourceUrl === item.url)} />
              </article>
            ))}
          </div>
        ) : <State text="暂无可核验的政府官网来源。" />}
      </div>

      {task.status === 'pending_review' ? (
        <div className="mt-5 border-t border-line pt-5">
          <div>
            <h5 className="text-base font-semibold text-ink">确认发布内容</h5>
            <p className="mt-1 text-sm leading-6 text-muted">根据政府官网原文选择适用范围、有效期和结论。单人机构可由当前负责人完成确认。</p>
          </div>
          {!canReview ? (
            <Hint tone="warning">
              当前账号没有知识发布权限。
            </Hint>
          ) : null}
          <div className="mt-4 grid gap-4 sm:grid-cols-2">
            <Field label="适用地区"><select value={form.region} onChange={(event) => patch({ region: event.target.value })}>{uniqueOptions([task.region, '全国', '浙江省', '杭州市']).map((value) => <option key={value} value={value}>{value}</option>)}</select></Field>
            <Field label="适用税种或领域"><select value={form.taxTypes} onChange={(event) => patch({ taxTypes: event.target.value })}>{uniqueOptions([task.taxTypes.join('、'), '增值税、企业所得税', '发票管理、纳税申报', '社保、住房公积金']).map((value) => <option key={value} value={value}>{value}</option>)}</select></Field>
            <Field label="生效日期"><input type="date" value={form.effectiveFrom} onChange={(event) => patch({ effectiveFrom: event.target.value })} /></Field>
            <Field label="失效日期（选填）"><input type="date" value={form.expiresAt} onChange={(event) => patch({ expiresAt: event.target.value })} /></Field>
            <Field label="政策发布日期（选填）"><input type="date" value={form.sourcePublishedAt} onChange={(event) => patch({ sourcePublishedAt: event.target.value })} /></Field>
            <span />
            <Field label="相较现行做法的变化"><select value={form.differenceSummary} onChange={(event) => patch({ differenceSummary: event.target.value })}>{uniqueOptions([task.differenceSummary, defaultDifference, '适用期限或办理口径存在变化，具体差异需财税人员核对政府官网原文。']).map((value) => <option key={value} value={value}>{value}</option>)}</select></Field>
            <Field label="人工整理后的政策摘要"><select value={form.candidateSummary} onChange={(event) => patch({ candidateSummary: event.target.value })}><option value={officialSummary}>使用政府官网原文摘要</option>{task.candidateSummary && task.candidateSummary !== officialSummary ? <option value={task.candidateSummary}>沿用已复核摘要</option> : null}</select></Field>
            <div className="sm:col-span-2">
              <Field label="复核意见"><select value={form.reviewNote} onChange={(event) => patch({ reviewNote: event.target.value })}>{uniqueOptions([task.reviewNote, '已核对政府官网来源、适用范围和日期，同意作为机构办理参考。', '来源或适用范围不足，退回重新采集。']).map((value) => <option key={value} value={value}>{value}</option>)}</select></Field>
            </div>
          </div>
          <div className="mt-4 flex flex-wrap gap-2">
            <button
              type="button"
              className="management-button-primary"
              disabled={busy || !canReview || !complete}
              onClick={() => {
                if (!window.confirm('确认发布该政策参考？发布后仅供本机构业务人员参考，不会成为正式财税规则，也不会写入客户账务。')) return;
                void run(() => reviewPolicyUpdate({
                  taskId: task.id,
                  version: task.version,
                  action: 'publish',
                  reviewNote: form.reviewNote,
                  region: form.region,
                  taxTypes: split(form.taxTypes),
                  effectiveFrom: form.effectiveFrom,
                  expiresAt: form.expiresAt,
                  sourcePublishedAt: form.sourcePublishedAt,
                  differenceSummary: form.differenceSummary,
                  candidateSummary: form.candidateSummary
                }), '政策参考已确认并发布。');
              }}
            >
              确认复核并发布
            </button>
            <button
              type="button"
              className="management-button-danger"
              disabled={busy || !canReview || !form.reviewNote.trim()}
              onClick={() => {
                if (!window.confirm('确认驳回该政策候选并要求重新采集？')) return;
                void run(() => reviewPolicyUpdate({
                  taskId: task.id,
                  version: task.version,
                  action: 'reject',
                  reviewNote: form.reviewNote
                }), '政策候选已驳回，可重新采集。');
              }}
            >
              驳回候选
            </button>
          </div>
        </div>
      ) : null}

      {task.status === 'published' ? (
        <PublishedPolicy task={task} canPublish={capabilities.canPublish} busy={busy} run={run} />
      ) : null}
    </section>
  );
}

function SourceDocumentFact({ document }: { document?: PolicySourceDocument }) {
  if (!document) return <p className="mt-1 text-xs text-muted">本次未执行政府原文正文提取。</p>;
  if (document.status !== 'fetched') return <p className="mt-1 text-xs text-amber-700">原文读取未完成 · {document.errorCode}</p>;
  const facts = [
    ...document.extractedFacts.dates,
    ...document.extractedFacts.deadlines,
    ...document.extractedFacts.amounts,
    ...document.extractedFacts.scopeTerms
  ].slice(0, 8);
  return <p className="mt-1 text-xs text-muted">原文已读取 · 校验值 {document.contentHash.slice(0, 12)}{facts.length ? ` · 检测到 ${facts.join('、')}` : ''}</p>;
}

function differenceSignalLabel(signals: string[]) {
  const labels: Record<string, string> = { dates: '日期', amounts: '金额或比例', deadlines: '期限', scopeTerms: '适用范围', content: '正文内容' };
  return signals.map((item) => labels[item] || '正文内容').join('、') || '正文内容';
}

function PublishedPolicy({ task, canPublish, busy, run }: {
  task: PolicyUpdateTask;
  canPublish: boolean;
  busy: boolean;
  run: (action: () => Promise<unknown>, message: string) => Promise<void>;
}) {
  const [reason, setReason] = useState('已超出有效期，暂停作为办理参考。');
  return (
    <div className="mt-5 border-t border-line pt-5">
      <h5 className="text-base font-semibold text-ink">已发布参考内容</h5>
      <div className="mt-3 grid gap-3 sm:grid-cols-2">
        <Fact label="生效日期" value={task.effectiveFrom || '未记录'} />
        <Fact label="失效日期" value={task.expiresAt || '持续有效，需定期复核'} />
        <Fact label="政策变化" value={task.differenceSummary || '未记录'} />
        <Fact label="政策摘要" value={task.candidateSummary || '未记录'} />
      </div>
      {canPublish ? (
        <div className="mt-4 flex flex-wrap items-end gap-3">
          <div className="min-w-[260px] flex-1">
            <Field label="停用原因"><select value={reason} onChange={(event) => setReason(event.target.value)}><option>已超出有效期，暂停作为办理参考。</option><option>已有新政策内容替代。</option><option>适用范围需重新核对。</option></select></Field>
          </div>
          <button
            type="button"
            className="management-button-danger"
            disabled={busy || !reason.trim()}
            onClick={() => {
              if (!window.confirm('确认停用该政策参考？停用后业务辅助能力将不再引用它，历史记录继续保留。')) return;
              void run(() => reviewPolicyUpdate({
                taskId: task.id,
                version: task.version,
                action: 'deprecate',
                reviewNote: reason
              }), '政策参考已停用，历史记录继续保留。');
            }}
          >
            停用政策参考
          </button>
        </div>
      ) : null}
    </div>
  );
}

function formFrom(task: PolicyUpdateTask): ReviewForm {
  const officialSummary = controlledOfficialSummary(task);
  return {
    region: task.region || '全国',
    taxTypes: task.taxTypes.join('、'),
    effectiveFrom: task.effectiveFrom || '',
    expiresAt: task.expiresAt || '',
    sourcePublishedAt: task.sourcePublishedAt || '',
    differenceSummary: task.differenceSummary || '系统不自动判断与现行口径的差异；办理前必须由财税人员核对政府官网原文。',
    candidateSummary: task.candidateSummary || officialSummary,
    reviewNote: task.reviewNote || '已核对政府官网来源、适用范围和日期，同意作为机构办理参考。'
  };
}

function controlledOfficialSummary(task: PolicyUpdateTask) {
  const sourceSummary = task.evidence.map((item) => item.snippet.trim()).filter(Boolean).join(' ').slice(0, 3000);
  const scope = `${task.region || '全国'}${task.taxTypes.length ? ` ${task.taxTypes.join('、')}` : ''}`;
  return `${sourceSummary || task.title}。本条仅作为${scope}办理参考；具体执行必须由财税人员核对政府官网原文并人工确认。`;
}

function uniqueOptions(values: Array<string | undefined>) {
  return [...new Set(values.map((value) => value?.trim()).filter((value): value is string => Boolean(value)))];
}

function statusClass(status: PolicyUpdateTask['status']) {
  const tone = {
    pending_collection: 'border-slate-200 bg-slate-50 text-slate-700',
    collection_failed: 'border-amber-200 bg-amber-50 text-amber-800',
    pending_review: 'border-sky-200 bg-sky-50 text-sky-800',
    no_new_evidence: 'border-slate-200 bg-slate-50 text-slate-700',
    rejected: 'border-rose-200 bg-rose-50 text-rose-800',
    published: 'border-blue-200 bg-blue-50 text-blue-800',
    deprecated: 'border-slate-200 bg-slate-100 text-slate-600'
  }[status];
  return `inline-flex min-h-8 items-center rounded-md border px-2.5 text-xs font-medium ${tone}`;
}

function collectionError(code?: string) {
  const messages: Record<string, string> = {
    SEARCH_EXECUTION_DISABLED: '联网检索尚未启用，未生成政策候选。',
    SEARCH_PROVIDER_NOT_CONFIGURED: '联网检索服务尚未配置，未生成政策候选。',
    SEARCH_PROVIDER_UNVERIFIED: '联网检索尚未通过人工验证，未生成政策候选。',
    SEARCH_PROVIDER_TIMEOUT: '联网检索超时，未生成政策候选。',
    SEARCH_PROVIDER_NO_OFFICIAL_RESULTS: '没有找到政府官网来源，未生成政策候选。',
    POLICY_SOURCE_NOT_OFFICIAL: '检索结果不是 HTTPS 政府官网，未读取原文。',
    POLICY_SOURCE_REDIRECT_NOT_OFFICIAL: '政府网页跳转到非政府域名，已停止读取。',
    POLICY_SOURCE_FETCH_FAILED: '政府官网原文读取失败，请稍后重试。',
    POLICY_SOURCE_TIMEOUT: '政府官网原文读取超时，请稍后重试。',
    POLICY_SOURCE_TOO_LARGE: '政府官网原文超过读取上限，请人工打开来源核对。',
    POLICY_SOURCE_CONTENT_TYPE_UNSUPPORTED: '政府官网来源格式暂不支持自动提取，请人工打开来源核对。',
    POLICY_SOURCE_TEXT_EMPTY: '政府官网页面没有提取到可核验正文，请人工打开来源核对。'
  };
  return messages[code || ''] || '没有形成可复核的政策候选。';
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return <label className="grid gap-1 text-xs font-medium text-muted"><span>{label}</span><span className="professional-field">{children}</span></label>;
}
function Fact({ label, value }: { label: string; value: string }) {
  return <div className="rounded-md border border-line bg-slate-50/60 px-3 py-3"><p className="text-xs text-muted">{label}</p><p className="mt-1 whitespace-pre-wrap text-sm leading-6 text-ink">{value}</p></div>;
}
function Metric({ label, value }: { label: string; value: number }) {
  return <div className="management-panel px-4 py-3"><p className="text-xs text-muted">{label}</p><p className="mt-1 text-xl font-semibold text-ink">{value}</p></div>;
}
function Hint({ children, tone = 'neutral' }: { children: ReactNode; tone?: 'neutral' | 'warning' }) {
  return <div className={`mt-3 rounded-md border px-3 py-2 text-sm leading-6 ${tone === 'warning' ? 'border-amber-200 bg-amber-50 text-amber-900' : 'border-slate-200 bg-slate-50 text-slate-700'}`}>{children}</div>;
}
function State({ text }: { text: string }) {
  return <div className="px-4 py-10 text-center text-sm text-muted">{text}</div>;
}
function Message({ tone, children }: { tone: 'error' | 'success'; children: ReactNode }) {
  return <div aria-live="polite" className={`rounded-md border px-3 py-2 text-sm ${tone === 'error' ? 'border-red-200 bg-red-50 text-red-800' : 'border-blue-200 bg-blue-50 text-blue-800'}`}>{children}</div>;
}
function split(value: string) {
  return value.split(/[,，、\n]/).map((item) => item.trim()).filter(Boolean);
}
function messageOf(cause: unknown) {
  return cause instanceof Error ? cause.message : '操作失败，请稍后重试。';
}
