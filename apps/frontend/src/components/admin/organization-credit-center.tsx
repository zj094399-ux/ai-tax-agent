'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import type { BackendUser } from '@/lib/agency-api';
import { isBackendAgencyStaff } from '@/policies';
import {
  loadOrganizationCreditLedger,
  loadOrganizationCreditSummary,
  updateOrganizationUserCreditLimit,
  type CreditLedgerItem,
  type CreditSummary,
  type CreditUserLimit
} from '@/lib/credit-api';

export function OrganizationCreditCenter({ users }: { users: BackendUser[] }) {
  const [summary, setSummary] = useState<CreditSummary>();
  const [ledger, setLedger] = useState<CreditLedgerItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const [nextSummary, nextLedger] = await Promise.all([
        loadOrganizationCreditSummary(),
        loadOrganizationCreditLedger()
      ]);
      setSummary(nextSummary);
      setLedger(nextLedger.items);
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const staff = useMemo(() => users.filter((user) => (
    isBackendAgencyStaff(user) && user.status !== 'deleted'
  )), [users]);
  const userLimits = new Map((summary?.userLimits || []).map((item) => [item.userId, item]));
  const usersById = new Map(users.map((user) => [user.id, user]));

  return (
    <section className="management-panel" data-testid="organization-credit-center">
      <div className="management-section-header">
        <div><h3>机构额度</h3><p>查看当前套餐和可用额度；客户不会看到这里的信息。</p></div>
      </div>
      {error ? <div className="management-alert mx-4 mt-3" data-tone="error" aria-live="assertive">{error}<button type="button" onClick={() => void load()}>重新加载</button></div> : null}
      {notice ? <p className="management-alert mx-4 mt-3" data-tone="success" aria-live="polite">{notice}</p> : null}
      {loading && !summary ? <p className="px-4 py-6 text-sm text-muted">正在加载机构额度…</p> : summary ? (
        <>
          <div className="grid gap-3 px-4 py-4 sm:grid-cols-3">
            <Fact label="当前套餐" value={summary.planName || '未绑定'} />
            <Fact label="可用额度" value={summary.availableCredits} />
            <Fact label={summary.unknownCredits > 0 ? '需要核对' : '本周期额度'} value={summary.unknownCredits > 0 ? `${summary.unknownCredits} 笔` : (summary.cycleCredits ?? '未设置')} warning={summary.unknownCredits > 0} />
          </div>
          <div className="border-t border-line px-4 py-3 text-sm text-muted">
            <p><span className="font-medium text-ink">滚动周期：</span>{formatPeriod(summary)}</p>
            <p className="mt-1">{summary.billingStatus === 'active'
              ? summary.availableCredits > 0
                ? '每次新建服务事项使用 1 额度，同一事项的后续步骤不会重复计算。'
                : '机构额度不足，请联系平台补充额度；系统不会展示假成功。'
              : '机构额度尚未启用，请联系平台处理。'}</p>
          </div>
        </>
      ) : null}

      <div className="border-t border-line">
        <section className="min-w-0">
          {staff.length === 1 ? (
            <div className="px-4 py-4 text-sm text-muted"><strong className="text-ink">单人机构无需分配人员额度</strong><p className="mt-1">当前人员直接使用机构可用额度，不需要额外设置。</p></div>
          ) : <>
          <div className="management-section-header"><div><h4>人员额度</h4><p>多人机构可为每位人员设置本周期最多可新建的服务事项数。</p></div></div>
          <div className="management-data-grid">
            <div className="hidden grid-cols-[minmax(130px,1fr)_90px_90px_minmax(160px,220px)] gap-3 bg-canvas px-4 py-3 text-xs font-medium text-muted md:grid">
              {['人员', '已用', '剩余', '本周期上限'].map((label) => <span key={label}>{label}</span>)}
            </div>
            {staff.map((user) => (
              <UserLimitRow
                key={user.id}
                user={user}
                value={userLimits.get(user.id)}
                onSaved={async (message) => {
                  setNotice(message);
                  await load();
                }}
                onError={setError}
              />
            ))}
            {!staff.length ? <p className="px-4 py-6 text-sm text-muted">暂无可配置的财税人员</p> : null}
          </div>
          </>}
        </section>
      </div>

      <section className="border-t border-line">
        <div className="management-section-header"><div><h4>机构额度流水</h4><p>异常状态保留原记录，由平台人工核对</p></div></div>
        <div className="max-h-64 overflow-auto">
          {ledger.length ? (
            <div className="hidden grid-cols-[100px_70px_minmax(120px,0.8fr)_minmax(140px,1fr)_minmax(180px,1.5fr)_150px] gap-2 bg-canvas px-4 py-3 text-xs font-medium text-muted lg:grid">
              {['动作', '额度', '企业归属', '操作人', '关联任务 / 原因', '时间'].map((label) => <span key={label}>{label}</span>)}
            </div>
          ) : null}
          {ledger.slice(0, 30).map((item) => (
            <div key={item.id} className="grid gap-2 border-t border-line px-4 py-3 text-sm lg:grid-cols-[100px_70px_minmax(120px,0.8fr)_minmax(140px,1fr)_minmax(180px,1.5fr)_150px]">
              <span><small className="mr-2 text-muted lg:hidden">动作</small><strong className="font-medium text-ink">{actionLabel(item.action)}</strong></span>
              <span><small className="mr-2 text-muted lg:hidden">额度</small>{item.credits}</span>
              <span className="min-w-0 truncate"><small className="mr-2 text-muted lg:hidden">企业归属</small>{item.enterpriseId ? '企业客户' : '机构'}</span>
              <span className="min-w-0 truncate"><small className="mr-2 text-muted lg:hidden">操作人</small>{actorLabel(usersById, item.actorUserId)}</span>
              <span className="min-w-0 truncate text-muted"><small className="mr-2 lg:hidden">关联任务 / 原因</small>{ledgerReasonLabel(item)}</span>
              <time className="text-xs text-muted" dateTime={item.createdAt}><small className="mr-2 lg:hidden">时间</small>{formatDateTime(item.createdAt)}</time>
            </div>
          ))}
          {!ledger.length ? <p className="px-4 py-6 text-sm text-muted">暂无机构额度流水</p> : null}
        </div>
      </section>
    </section>
  );
}

function UserLimitRow({
  user,
  value,
  onSaved,
  onError
}: {
  user: BackendUser;
  value?: CreditUserLimit;
  onSaved: (message: string) => Promise<void>;
  onError: (message: string) => void;
}) {
  const [draft, setDraft] = useState(value?.limit === null || value?.limit === undefined ? '' : String(value.limit));
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setDraft(value?.limit === null || value?.limit === undefined ? '' : String(value.limit));
  }, [value?.limit]);

  const valid = /^\d+$/.test(draft) && Number.isSafeInteger(Number(draft));
  return (
    <div className="grid items-center gap-3 border-t border-line px-4 py-3 text-sm md:grid-cols-[minmax(130px,1fr)_90px_90px_minmax(160px,220px)]">
      <span className="min-w-0"><strong className="block truncate text-ink">{user.name || user.username}</strong><small className="text-muted">{user.status === 'disabled' ? '已停用' : '在职'}</small></span>
      <span><small className="mr-2 text-muted md:hidden">已用</small>{value?.used ?? '未返回'}</span>
      <span><small className="mr-2 text-muted md:hidden">剩余</small>{value?.remaining ?? '未设上限'}</span>
      <span className="flex gap-2">
        <input className="management-input min-w-0 flex-1" aria-label={`${user.name || user.username}本周期任务上限`} type="number" min="0" step="1" value={draft} onChange={(event) => setDraft(event.target.value)} />
        <button
          type="button"
          className="management-button-secondary"
          disabled={busy || user.status === 'disabled' || !valid || Number(draft) === value?.limit}
          onClick={async () => {
            if (!window.confirm(`确认将“${user.name || user.username}”本周期任务上限设为 ${draft}？`)) return;
            setBusy(true);
            onError('');
            try {
              await updateOrganizationUserCreditLimit({ userId: user.id, limit: Number(draft) });
              await onSaved('人员任务上限已更新。');
            } catch (cause) {
              onError(messageOf(cause));
            } finally {
              setBusy(false);
            }
          }}
        >保存</button>
      </span>
    </div>
  );
}

function Fact({ label, value, warning = false }: { label: string; value: string | number; warning?: boolean }) {
  return <div className={`rounded-md border p-3 ${warning ? 'border-amber-200 bg-amber-50' : 'border-line bg-canvas'}`}><p className="text-xs text-muted">{label}</p><strong className="mt-1 block text-lg text-ink">{value}</strong></div>;
}

function formatPeriod(summary: CreditSummary) {
  if (summary.periodStartAt && summary.periodEndAt) return `${formatDate(summary.periodStartAt)} 至 ${formatDate(summary.periodEndAt)}`;
  if (summary.billingEffectiveAt) return `${formatDate(summary.billingEffectiveAt)}起按启用日逐月滚动`;
  return '尚未启用';
}

function actionLabel(action: string) {
  return ({ cycle_granted: '周期发放', top_up_granted: '补充', reserved: '预占', consumed: '已消费', released_safe: '已释放', unknown: '待核对', reversed: '已冲正' } as Record<string, string>)[action] || action;
}

function actorLabel(usersById: Map<string, BackendUser>, actorUserId: string) {
  const user = usersById.get(actorUserId);
  if (user) return user.name || user.username;
  if (actorUserId === 'system') return '系统自动处理';
  return '机构操作';
}

function ledgerReasonLabel(item: CreditLedgerItem) {
  const reasons: Record<string, string> = {
    periodic_plan_grant: '套餐周期发放',
    plan_grant: '套餐额度发放',
    manual_top_up: '平台补充额度',
    task_reservation: '新建服务事项',
    task_consumed: '服务事项已完成',
    task_released: '服务事项已取消'
  };
  if (item.reason && reasons[item.reason]) return reasons[item.reason];
  if (item.rootTaskId) return '关联服务事项';
  return '机构额度调整';
}

function formatDate(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '—' : new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium' }).format(date);
}

function formatDateTime(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '—' : new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' }).format(date);
}

function messageOf(cause: unknown) {
  return cause instanceof Error ? cause.message : '额度数据暂不可用，请稍后重试。';
}
