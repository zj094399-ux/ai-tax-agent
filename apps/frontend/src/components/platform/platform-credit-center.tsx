'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  activatePlatformCredits,
  createCreditMutationId,
  disablePlatformCredits,
  loadPlatformCreditLedger,
  loadPlatformCreditSummary,
  loadPlatformProviderCosts,
  reversePlatformConsumedCredit,
  reversePlatformTopUpBatch,
  topUpPlatformCredits,
  type CreditLedgerItem,
  type PlatformCreditSummary,
  type ProviderCostItem
} from '@/lib/credit-api';
import type { PlatformPlan, PlatformTenant } from '@/lib/platform-api';

const TOP_UP_OPTIONS = [100, 500, 1000] as const;

export function PlatformCreditCenter({
  tenants,
  plans,
  organizationId,
  view,
  onReload
}: {
  tenants: PlatformTenant[];
  plans: PlatformPlan[];
  organizationId: string;
  view: 'overview' | 'adjustment' | 'ledger';
  onReload: () => Promise<void>;
}) {
  const [summary, setSummary] = useState<PlatformCreditSummary>();
  const [ledger, setLedger] = useState<CreditLedgerItem[]>([]);
  const [providerCosts, setProviderCosts] = useState<ProviderCostItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [planId, setPlanId] = useState('');
  const [effectiveAt, setEffectiveAt] = useState(() => toLocalDateTime(new Date()));
  const [topUpAmount, setTopUpAmount] = useState<(typeof TOP_UP_OPTIONS)[number]>(100);
  const [topUpReason, setTopUpReason] = useState('');
  const [topUpBatchId, setTopUpBatchId] = useState('');
  const [topUpReverseReason, setTopUpReverseReason] = useState('');
  const [disableReason, setDisableReason] = useState('');
  const [rootTaskId, setRootTaskId] = useState('');
  const [reverseReason, setReverseReason] = useState('');
  const topUpIdempotencyKey = useRef('');

  const selectedTenant = useMemo(
    () => tenants.find((tenant) => (tenant.organizationId || tenant.id) === organizationId),
    [organizationId, tenants]
  );

  const load = useCallback(async () => {
    if (!organizationId) {
      setSummary(undefined);
      setLedger([]);
      setProviderCosts([]);
      return;
    }
    setLoading(true);
    setError('');
    try {
      const [nextSummary, nextLedger, nextCosts] = await Promise.all([
        loadPlatformCreditSummary(organizationId),
        loadPlatformCreditLedger(organizationId),
        loadPlatformProviderCosts(organizationId)
      ]);
      setSummary(nextSummary);
      setLedger(nextLedger.items);
      setProviderCosts(nextCosts.items);
      setPlanId((current) => current || nextSummary.planId || selectedTenant?.plan?.id || '');
    } catch (cause) {
      setSummary(undefined);
      setLedger([]);
      setProviderCosts([]);
      setError(messageOf(cause));
    } finally {
      setLoading(false);
    }
  }, [organizationId, selectedTenant?.plan?.id]);

  useEffect(() => {
    void load();
  }, [load]);

  async function run(action: () => Promise<unknown>, success: string) {
    if (busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await action();
      setNotice(success);
      await Promise.all([load(), onReload()]);
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setBusy(false);
    }
  }

  async function activate() {
    if (!organizationId || !planId || !effectiveAt) return;
    if (!window.confirm('确认启用额度？启用时间会成为机构逐月滚动周期锚点，历史任务不追溯扣减。')) return;
    await run(() => activatePlatformCredits({
      organizationId,
      planId,
      billingEffectiveAt: new Date(effectiveAt).toISOString(),
      timeZone: 'Asia/Shanghai'
    }), '机构额度已启用。');
  }

  async function topUp() {
    if (!organizationId || !topUpReason.trim()) return;
    if (!window.confirm(`确认向该机构补充 ${topUpAmount} 额度？补充额度默认 30 天有效。`)) return;
    if (!topUpIdempotencyKey.current) topUpIdempotencyKey.current = createCreditMutationId('platform-top-up');
    const requestKey = topUpIdempotencyKey.current;
    await run(async () => {
      await topUpPlatformCredits({
        organizationId,
        credits: topUpAmount,
        reason: topUpReason.trim(),
        idempotencyKey: requestKey
      });
      topUpIdempotencyKey.current = '';
      setTopUpReason('');
    }, `已补充 ${topUpAmount} 额度。`);
  }

  return (
    <section className="management-panel" data-testid="platform-credit-center">
      <div className="management-section-header">
        <div>
          <h3>机构额度</h3>
        </div>
      </div>
      {error ? <div className="management-alert mx-4 mt-3" data-tone="error" aria-live="assertive">{error}<button type="button" onClick={() => void load()}>重新加载</button></div> : null}
      {notice ? <p className="management-alert mx-4 mt-3" data-tone="success" aria-live="polite">{notice}</p> : null}
      {view === 'overview' && (loading ? <p className="px-4 py-6 text-sm text-muted">正在加载额度事实…</p> : summary ? (
        <>
          <div className="grid gap-3 px-4 py-4 sm:grid-cols-2 xl:grid-cols-6">
            <CreditFact label="当前套餐" value={summary.planName || selectedTenant?.plan?.name || '未绑定'} />
            <CreditFact label="可用" value={summary.availableCredits} />
            <CreditFact label="预占" value={summary.reservedCredits} />
            <CreditFact label="待人工核对" value={summary.unknownCredits} tone={summary.unknownCredits ? 'warning' : undefined} />
            <CreditFact label="已消费" value={summary.consumedCredits} />
            <CreditFact label="状态" value={summary.billingStatus === 'active' ? '已启用' : '已停用'} />
          </div>
          <p className="border-t border-line px-4 py-3 text-xs leading-5 text-muted">
            滚动周期：{formatPeriod(summary)}；周期额度 {summary.cycleCredits ?? selectedTenant?.plan?.cycleCredits ?? '未设置'}，周期额度不结转。
          </p>
        </>
      ) : organizationId ? <p className="px-4 py-6 text-sm text-muted">额度摘要暂不可用</p> : <p className="px-4 py-6 text-sm text-muted">请选择机构查看额度</p>)}

      {view === 'adjustment' ? <div className="grid border-t border-line lg:grid-cols-3">
        <fieldset className="grid content-start gap-3 border-b border-line p-4 lg:border-b-0 lg:border-r">
          <legend className="sr-only">启用或停用额度</legend>
          <h4 className="text-sm font-semibold text-ink">周期与状态</h4>
          <label className="text-sm text-slate-700">套餐
            <select className="management-input mt-1 w-full" value={planId} onChange={(event) => setPlanId(event.target.value)}>
              <option value="">请选择套餐</option>
              {plans.filter((plan) => plan.status === 'active').map((plan) => <option key={plan.id} value={plan.id}>{plan.name}</option>)}
            </select>
          </label>
          <label className="text-sm text-slate-700">启用时间（上海时区）
            <input className="management-input mt-1 w-full" type="datetime-local" value={effectiveAt} onChange={(event) => setEffectiveAt(event.target.value)} />
          </label>
          <button type="button" className="management-button-primary" disabled={busy || !organizationId || !planId || !effectiveAt} onClick={() => void activate()}>启用额度</button>
          <label className="text-sm text-slate-700">停用原因
            <input className="management-input mt-1 w-full" value={disableReason} onChange={(event) => setDisableReason(event.target.value)} />
          </label>
          <button
            type="button"
            className="management-button-secondary"
            disabled={busy || !organizationId || !disableReason.trim()}
            onClick={() => {
              if (!window.confirm('确认停用额度？机构将不能创建新的计费根任务，已有任务继续按原状态处理。')) return;
              void run(() => disablePlatformCredits({ organizationId, reason: disableReason.trim() }), '机构额度已停用。');
            }}
          >停用额度</button>
        </fieldset>

        <fieldset className="grid content-start gap-3 border-b border-line p-4 lg:border-b-0 lg:border-r">
          <legend className="sr-only">补充额度</legend>
          <h4 className="text-sm font-semibold text-ink">固定额度补充</h4>
          <div className="grid grid-cols-3 gap-2" aria-label="补充数量">
            {TOP_UP_OPTIONS.map((amount) => (
              <button key={amount} type="button" className={amount === topUpAmount ? 'management-button-primary' : 'management-button-secondary'} aria-pressed={amount === topUpAmount} onClick={() => { setTopUpAmount(amount); topUpIdempotencyKey.current = ''; }}>{amount}</button>
            ))}
          </div>
          <p className="text-xs text-muted">仅支持 100 / 500 / 1000，默认 30 天有效，按最早到期优先使用。</p>
          {summary?.billingStatus !== 'active' ? <p className="text-xs text-amber-700">请先为该机构绑定并启用套餐。</p> : null}
          <label className="text-sm text-slate-700">补充原因
            <input className="management-input mt-1 w-full" value={topUpReason} onChange={(event) => { setTopUpReason(event.target.value); topUpIdempotencyKey.current = ''; }} />
          </label>
          <button type="button" className="management-button-primary" disabled={busy || !organizationId || summary?.billingStatus !== 'active' || !topUpReason.trim()} onClick={() => void topUp()}>确认补充</button>
          <div className="mt-2 border-t border-line pt-3">
            <h5 className="text-sm font-semibold text-ink">撤销补充批次</h5>
            <p className="mt-1 text-xs leading-5 text-muted">只冲正仍未使用且未被预占的余额；保留原补充批次和原发放流水。</p>
          </div>
          <label className="text-sm text-slate-700">补充批次编号
            <input className="management-input mt-1 w-full" value={topUpBatchId} onChange={(event) => setTopUpBatchId(event.target.value)} />
          </label>
          <label className="text-sm text-slate-700">撤销原因
            <input className="management-input mt-1 w-full" value={topUpReverseReason} onChange={(event) => setTopUpReverseReason(event.target.value)} />
          </label>
          <button
            type="button"
            className="management-button-secondary"
            disabled={busy || !organizationId || !topUpBatchId.trim() || !topUpReverseReason.trim()}
            onClick={() => {
              if (!window.confirm('确认撤销该补充批次的未使用余额？原补充事实和流水会保留。')) return;
              void run(async () => {
                await reversePlatformTopUpBatch({
                  organizationId,
                  batchId: topUpBatchId.trim(),
                  reason: topUpReverseReason.trim()
                });
                setTopUpBatchId('');
                setTopUpReverseReason('');
              }, '补充批次未使用余额已冲正。');
            }}
          >确认撤销补充</button>
        </fieldset>

        <fieldset className="grid content-start gap-3 p-4">
          <legend className="sr-only">冲正已消费任务</legend>
          <h4 className="text-sm font-semibold text-ink">冲正已消费任务</h4>
          <p className="text-xs leading-5 text-muted">仅用于已消费根任务，操作会保留原流水并新增冲正记录。</p>
          <label className="text-sm text-slate-700">根任务编号
            <input className="management-input mt-1 w-full" value={rootTaskId} onChange={(event) => setRootTaskId(event.target.value)} />
          </label>
          <label className="text-sm text-slate-700">冲正原因
            <input className="management-input mt-1 w-full" value={reverseReason} onChange={(event) => setReverseReason(event.target.value)} />
          </label>
          <button
            type="button"
            className="management-button-secondary"
            disabled={busy || !organizationId || !rootTaskId.trim() || !reverseReason.trim()}
            onClick={() => {
              if (!window.confirm('确认冲正该已消费任务？该操作不会删除原流水。')) return;
              void run(async () => {
                await reversePlatformConsumedCredit({ organizationId, rootTaskId: rootTaskId.trim(), reason: reverseReason.trim() });
                setRootTaskId('');
                setReverseReason('');
              }, '任务额度已冲正。');
            }}
          >确认冲正</button>
        </fieldset>
      </div> : null}

      {view === 'ledger' ? <div className="grid border-t border-line xl:grid-cols-2">
        <section className="min-w-0 border-b border-line xl:border-b-0 xl:border-r">
          <div className="management-section-header"><div><h4>额度流水</h4><p>按时间倒序，记录发放、预占、消费、释放、待核对与冲正</p></div></div>
          <div className="max-h-80 overflow-auto">
            {ledger.slice(0, 40).map((item) => (
              <div key={item.id} className="grid gap-1 border-t border-line px-4 py-3 text-sm sm:grid-cols-[120px_72px_minmax(0,1fr)_150px]">
                <span className="font-medium text-ink">{ledgerAction(item.action)}</span>
                <span>{item.credits}</span>
                <span className="truncate text-muted" title={item.rootTaskId || item.batchId || item.reason}>{item.rootTaskId || item.batchId || item.reason || '—'}</span>
                <time className="text-xs text-muted" dateTime={item.createdAt}>{formatDateTime(item.createdAt)}</time>
              </div>
            ))}
            {!ledger.length ? <p className="px-4 py-6 text-sm text-muted">暂无额度流水</p> : null}
          </div>
        </section>
        <section className="min-w-0">
          <div className="management-section-header"><div><h4>外部供应商成本</h4><p>与任务额度分开核算，不折算、不抵扣</p></div></div>
          <p className="border-t border-line px-4 py-3 text-sm">累计记录：{formatMicros(summary?.providerCostMicros || 0)}</p>
          <div className="max-h-64 overflow-auto">
            {providerCosts.slice(0, 30).map((item) => (
              <div key={item.id} className="grid gap-1 border-t border-line px-4 py-3 text-sm sm:grid-cols-[minmax(0,1fr)_110px_150px]">
                <span className="truncate text-ink">{item.provider} · {item.capability}</span>
                <span>{formatMicros(item.costMicros)}</span>
                <time className="text-xs text-muted" dateTime={item.createdAt}>{formatDateTime(item.createdAt)}</time>
              </div>
            ))}
            {!providerCosts.length ? <p className="px-4 py-6 text-sm text-muted">暂无外部成本记录</p> : null}
          </div>
        </section>
      </div> : null}
    </section>
  );
}

function CreditFact({ label, value, tone }: { label: string; value: string | number; tone?: 'warning' }) {
  return <div className={`rounded-md border p-3 ${tone === 'warning' ? 'border-amber-200 bg-amber-50' : 'border-line bg-canvas'}`}><p className="text-xs text-muted">{label}</p><strong className="mt-1 block text-lg text-ink">{value}</strong></div>;
}

function ledgerAction(action: string) {
  return ({ cycle_granted: '周期发放', top_up_granted: '补充', reserved: '预占', consumed: '已消费', released_safe: '已释放', unknown: '待核对', reversed: '已冲正' } as Record<string, string>)[action] || action;
}

function formatPeriod(summary: PlatformCreditSummary) {
  if (summary.periodStartAt && summary.periodEndAt) return `${formatDate(summary.periodStartAt)} 至 ${formatDate(summary.periodEndAt)}`;
  if (summary.billingEffectiveAt) return `${formatDate(summary.billingEffectiveAt)}起按启用日逐月滚动`;
  return '尚未启用';
}

function formatDate(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '—' : new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium' }).format(date);
}

function formatDateTime(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '—' : new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' }).format(date);
}

function formatMicros(value: number) {
  return new Intl.NumberFormat('zh-CN', { style: 'currency', currency: 'CNY', minimumFractionDigits: 4 }).format(Number(value || 0) / 1_000_000);
}

function toLocalDateTime(date: Date) {
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 16);
}

function messageOf(cause: unknown) {
  return cause instanceof Error ? cause.message : '操作未完成，请稍后重试。';
}
