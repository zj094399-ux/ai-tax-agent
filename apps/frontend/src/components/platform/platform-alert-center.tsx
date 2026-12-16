'use client';

import { useEffect, useMemo, useState } from 'react';
import {
  transitionOperationalAlert,
  type OperationalAlert,
  type OperationalAlertAction,
  type OperationalAlertAssignee,
  type OperationalAlertSeverity,
  type OperationalAlertStatus,
  type PlatformReadiness,
  type PlatformResource,
  type PlatformTenant
} from '@/lib/platform-api';

const PAGE_SIZE = 6;
const statusOptions: Array<{ value: 'all' | OperationalAlertStatus; label: string }> = [
  { value: 'all', label: '全部状态' },
  { value: 'open', label: '待认领' },
  { value: 'acknowledged', label: '处理中' },
  { value: 'closed', label: '已关闭' }
];
const severityOptions: Array<{ value: 'all' | OperationalAlertSeverity; label: string }> = [
  { value: 'all', label: '全部级别' },
  { value: 'critical', label: '重大' },
  { value: 'warning', label: '关注' },
  { value: 'info', label: '提示' }
];

export function PlatformAlertCenter({
  resource,
  readinessResource,
  tenants,
  currentOrganizationId,
  onReload
}: {
  resource: PlatformResource<{
    ok: true;
    alerts: OperationalAlert[];
    assignees: OperationalAlertAssignee[];
  }>;
  readinessResource: PlatformResource<PlatformReadiness>;
  tenants: PlatformTenant[];
  currentOrganizationId: string;
  onReload: () => Promise<void>;
}) {
  const [status, setStatus] = useState<'all' | OperationalAlertStatus>('all');
  const [severity, setSeverity] = useState<'all' | OperationalAlertSeverity>('all');
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(1);
  const [selectedId, setSelectedId] = useState('');
  const [dialog, setDialog] = useState<AlertDialogState>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const tenantNames = useMemo(() => new Map(tenants.map((tenant) => [tenant.id, tenant.name])), [tenants]);
  const data = resource.status === 'ready' ? resource.data : undefined;
  const filtered = useMemo(() => {
    const normalizedQuery = query.trim().toLowerCase();
    return (data?.alerts || []).filter((alert) => {
      if (status !== 'all' && alert.status !== status) return false;
      if (severity !== 'all' && alert.severity !== severity) return false;
      if (!normalizedQuery) return true;
      const searchable = [
        alert.summary,
        alert.ruleCode,
        tenantNames.get(alert.organizationId) || alert.organizationId
      ].join(' ').toLowerCase();
      return searchable.includes(normalizedQuery);
    });
  }, [data?.alerts, query, severity, status, tenantNames]);
  const pageCount = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const currentPage = Math.min(page, pageCount);
  const visible = filtered.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE);
  const selected = filtered.find((alert) => alert.id === selectedId)
    || visible[0]
    || filtered[0];
  const alerting = readinessResource.status === 'ready'
    ? readinessResource.data.dependencies.optional.find((item) => item.id === 'alerting')
    : undefined;
  const centralizedLogging = readinessResource.status === 'ready'
    ? readinessResource.data.dependencies.optional.find((item) => item.id === 'central_logging')
    : undefined;

  useEffect(() => {
    setPage(1);
  }, [query, severity, status]);

  useEffect(() => {
    if (!selectedId && visible[0]) setSelectedId(visible[0].id);
    if (selectedId && filtered.every((alert) => alert.id !== selectedId)) setSelectedId(visible[0]?.id || '');
  }, [filtered, selectedId, visible]);

  async function submitDialog() {
    if (!dialog) return;
    setBusy(true);
    setMessage('');
    try {
      await transitionOperationalAlert({
        alertId: dialog.alert.id,
        action: dialog.action,
        ...(dialog.action === 'transferred' ? { assigneeUserId: dialog.assigneeUserId } : {}),
        ...(dialog.action !== 'claimed' ? { comment: dialog.comment.trim() } : {})
      });
      setDialog(undefined);
      setMessage(alertActionSuccess(dialog.action));
      await onReload();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '告警处置失败，请重试。');
    } finally {
      setBusy(false);
    }
  }

  if (resource.status === 'error') {
    return <CenterState tone="error" text={resource.message} action="重新加载" onAction={onReload} />;
  }

  return (
    <div className="grid min-w-0 gap-4" data-testid="platform-alert-center">
      <section className="management-alert !mb-0" data-tone={alerting?.state === 'available' ? undefined : 'warning'}>
        <div>
          <strong className="block font-semibold">系统内部运行告警</strong>
          <span className="mt-1 block leading-5">
            当前{alerting?.state === 'available' ? '已接入外部告警服务' : '外部告警服务未启用'}，
            {centralizedLogging?.state === 'available' ? '运行记录服务可用' : '运行记录服务未启用'}。
            页面操作会留下系统操作记录，但不代表外部通知已经送达。
          </span>
        </div>
        <button type="button" className="management-button-secondary shrink-0" disabled={busy} onClick={() => void onReload()}>
          刷新告警
        </button>
      </section>

      {message ? (
        <div className="management-alert !mb-0" data-tone={message.includes('失败') || message.includes('请') ? 'error' : undefined} aria-live="polite">
          <span>{message}</span>
          <button type="button" className="font-semibold" onClick={() => setMessage('')}>关闭提示</button>
        </div>
      ) : null}

      <section className="management-panel">
        <div className="management-section-header flex-wrap">
          <div>
            <h3>告警列表</h3>
            <p>按状态、级别和机构筛选；每页最多 {PAGE_SIZE} 项。</p>
          </div>
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <label className="sr-only" htmlFor="alert-status-filter">告警状态</label>
            <select id="alert-status-filter" className="min-h-9 rounded-md border border-line bg-white px-3 text-sm text-ink" value={status} onChange={(event) => setStatus(event.target.value as typeof status)}>
              {statusOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
            </select>
            <label className="sr-only" htmlFor="alert-severity-filter">告警级别</label>
            <select id="alert-severity-filter" className="min-h-9 rounded-md border border-line bg-white px-3 text-sm text-ink" value={severity} onChange={(event) => setSeverity(event.target.value as typeof severity)}>
              {severityOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
            </select>
            <label className="sr-only" htmlFor="alert-query">搜索告警</label>
            <input id="alert-query" className="min-h-9 w-52 max-w-full rounded-md border border-line bg-white px-3 text-sm text-ink outline-none focus:border-blue-400" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索机构或告警" />
          </div>
        </div>

        {filtered.length ? (
          <div className="management-split-workspace gap-0">
            <div className="min-w-0 border-b border-line lg:border-b-0 lg:border-r">
              <div className="divide-y divide-line">
                {visible.map((alert) => (
                  <button
                    key={alert.id}
                    type="button"
                    data-visual-role="row"
                    className={`block min-h-[92px] w-full border-l-2 px-4 py-3 text-left transition-colors hover:bg-blue-50/60 ${selected?.id === alert.id ? 'border-blue-500 bg-blue-50/70' : 'border-transparent bg-white'}`}
                    data-selected={selected?.id === alert.id}
                    onClick={() => setSelectedId(alert.id)}
                  >
                    <div className="flex min-w-0 items-center justify-between gap-3">
                      <span className="truncate text-sm font-semibold text-ink">{tenantNames.get(alert.organizationId) || '平台运行环境'}</span>
                      <AlertBadge label={alertStatusLabel(alert.status)} tone={alert.status === 'closed' ? 'muted' : alert.status === 'open' ? 'danger' : 'brand'} />
                    </div>
                    <p className="mt-2 line-clamp-2 text-sm leading-5 text-slate-600">{alert.summary}</p>
                    <div className="mt-2 flex items-center justify-between gap-3 text-xs text-muted">
                      <span>{severityLabel(alert.severity)} · 发生 {alert.occurrenceCount} 次</span>
                      <span>{formatDateTime(alert.lastSeenAt)}</span>
                    </div>
                  </button>
                ))}
              </div>
              <footer className="flex items-center justify-between gap-3 border-t border-line px-4 py-3 text-sm text-muted">
                <span>第 {currentPage} / {pageCount} 页 · 共 {filtered.length} 项</span>
                <div className="flex gap-2">
                  <button type="button" className="management-button-secondary" disabled={currentPage <= 1} onClick={() => setPage((value) => Math.max(1, value - 1))}>上一页</button>
                  <button type="button" className="management-button-secondary" disabled={currentPage >= pageCount} onClick={() => setPage((value) => Math.min(pageCount, value + 1))}>下一页</button>
                </div>
              </footer>
            </div>
            {selected ? (
              <AlertDetail
                alert={selected}
                assignees={data?.assignees || []}
                organizationName={tenantNames.get(selected.organizationId) || '平台运行环境'}
                canManage={selected.organizationId === currentOrganizationId}
                busy={busy}
                onAction={(action) => setDialog(createDialogState(selected, action, data?.assignees || []))}
              />
            ) : null}
          </div>
        ) : <CenterState text="当前筛选条件下没有运行告警。" />}
      </section>

      {dialog ? (
        <AlertActionDialog
          state={dialog}
          assignees={data?.assignees || []}
          busy={busy}
          onChange={setDialog}
          onClose={() => setDialog(undefined)}
          onSubmit={() => void submitDialog()}
        />
      ) : null}
    </div>
  );
}

function AlertDetail({
  alert,
  assignees,
  organizationName,
  canManage,
  busy,
  onAction
}: {
  alert: OperationalAlert;
  assignees: OperationalAlertAssignee[];
  organizationName: string;
  canManage: boolean;
  busy: boolean;
  onAction: (action: AlertDialogState['action']) => void;
}) {
  const assigneeName = assignees.find((item) => item.id === alert.acknowledgedBy)?.name || (alert.acknowledgedBy ? '已分配处理人' : '待认领');
  return (
    <article className="min-w-0 p-5" aria-live="polite">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-xs font-semibold text-blue-700">{severityLabel(alert.severity)}运行告警</p>
          <h3 className="mt-1 text-lg font-semibold leading-7 text-ink">{alert.summary}</h3>
          <p className="mt-1 text-sm text-muted">{organizationName} · {ruleLabel(alert.ruleCode)}</p>
        </div>
        <AlertBadge label={alertStatusLabel(alert.status)} tone={alert.status === 'closed' ? 'muted' : alert.status === 'open' ? 'danger' : 'brand'} />
      </div>

      <dl className="mt-5 grid gap-3 rounded-lg bg-slate-50 p-4 sm:grid-cols-2">
        <Evidence label="当前负责人" value={assigneeName} />
        <Evidence label="发生次数" value={`${alert.occurrenceCount} 次`} />
        <Evidence label="首次发现" value={formatDateTime(alert.firstSeenAt)} />
        <Evidence label="最近发现" value={formatDateTime(alert.lastSeenAt)} />
      </dl>

      {canManage ? (
        <div className="mt-5 flex flex-wrap gap-2">
          {alert.status === 'open' ? <button type="button" className="management-button-primary" disabled={busy} onClick={() => onAction('claimed')}>认领告警</button> : null}
          {alert.status !== 'closed' && assignees.length > 1 ? <button type="button" className="management-button-secondary" disabled={busy} onClick={() => onAction('transferred')}>转交处理</button> : null}
          {alert.status !== 'closed' ? <button type="button" className="management-button-danger" disabled={busy} onClick={() => onAction('closed')}>关闭告警</button> : null}
          {alert.status === 'closed' ? <button type="button" className="management-button-secondary" disabled={busy} onClick={() => onAction('reopened')}>重新打开</button> : null}
        </div>
      ) : (
        <p className="mt-5 rounded-md border border-line bg-slate-50 px-3 py-2 text-sm text-muted">
          跨机构告警仅供查看，请由对应机构负责人处置。
        </p>
      )}

      <section className="mt-6 border-t border-line pt-5">
        <h4 className="text-sm font-semibold text-ink">处置记录</h4>
        {alert.events.length ? (
          <ol className="mt-3 space-y-3">
            {alert.events.slice(0, 8).map((event) => (
              <li key={event.id} className="border-l-2 border-blue-100 pl-3 text-sm">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <strong className="font-semibold text-slate-700">{eventActionLabel(event.action)}</strong>
                  <span className="text-xs text-muted">{formatDateTime(event.createdAt)}</span>
                </div>
                {event.details.comment ? <p className="mt-1 leading-5 text-muted">{event.details.comment}</p> : null}
              </li>
            ))}
          </ol>
        ) : <p className="mt-3 text-sm text-muted">暂无处置记录。</p>}
      </section>
    </article>
  );
}

type AlertDialogState = {
  alert: OperationalAlert;
  action: 'claimed' | 'transferred' | 'closed' | 'reopened';
  assigneeUserId: string;
  comment: string;
};

function AlertActionDialog({
  state,
  assignees,
  busy,
  onChange,
  onClose,
  onSubmit
}: {
  state: AlertDialogState;
  assignees: OperationalAlertAssignee[];
  busy: boolean;
  onChange: (state: AlertDialogState) => void;
  onClose: () => void;
  onSubmit: () => void;
}) {
  const commentRequired = state.action !== 'claimed';
  const disabled = busy
    || (state.action === 'transferred' && !state.assigneeUserId)
    || (commentRequired && state.comment.trim().length < 2);
  return (
    <dialog open aria-labelledby="alert-action-title" className="fixed inset-0 z-50 m-0 flex h-screen w-screen max-w-none items-center justify-center border-0 bg-slate-950/30 p-4">
      <div className="w-full max-w-lg overflow-hidden rounded-lg border border-line bg-white shadow-xl">
        <header className="border-b border-line px-5 py-4">
          <h3 id="alert-action-title" className="text-base font-semibold text-ink">{dialogTitle(state.action)}</h3>
          <p className="mt-1 text-sm leading-5 text-muted">{state.alert.summary}</p>
        </header>
        <div className="grid gap-4 p-5">
          {state.action === 'transferred' ? (
            <label className="management-field-control grid gap-2 text-sm font-medium text-ink">
              新负责人
              <select value={state.assigneeUserId} onChange={(event) => onChange({ ...state, assigneeUserId: event.target.value })}>
                <option value="">请选择负责人</option>
                {assignees.filter((item) => item.id !== state.alert.acknowledgedBy).map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
              </select>
            </label>
          ) : null}
          {commentRequired ? (
            <label className="management-field-control grid gap-2 text-sm font-medium text-ink">
              {state.action === 'closed' ? '处置结论' : state.action === 'reopened' ? '重新打开原因' : '转交说明'}
              <textarea rows={4} maxLength={300} value={state.comment} onChange={(event) => onChange({ ...state, comment: event.target.value })} placeholder="请填写事实、处理结果或下一步安排" />
              <span className="text-right text-xs font-normal text-muted">{state.comment.length} / 300</span>
            </label>
          ) : (
            <p className="rounded-lg bg-blue-50 px-4 py-3 text-sm leading-6 text-blue-800">认领后你将成为当前负责人，后续关闭或转交都会写入操作记录。</p>
          )}
        </div>
        <footer className="flex justify-end gap-2 border-t border-line bg-slate-50 px-5 py-4">
          <button type="button" className="management-button-secondary" disabled={busy} onClick={onClose}>取消</button>
          <button type="button" className={state.action === 'closed' ? 'management-button-danger' : 'management-button-primary'} disabled={disabled} onClick={onSubmit}>
            {busy ? '提交中…' : dialogSubmitLabel(state.action)}
          </button>
        </footer>
      </div>
    </dialog>
  );
}

function createDialogState(
  alert: OperationalAlert,
  action: AlertDialogState['action'],
  assignees: OperationalAlertAssignee[]
): AlertDialogState {
  return {
    alert,
    action,
    assigneeUserId: action === 'transferred'
      ? assignees.find((item) => item.id !== alert.acknowledgedBy)?.id || ''
      : '',
    comment: ''
  };
}

function Evidence({ label, value }: { label: string; value: string }) {
  return <div><dt className="text-xs text-muted">{label}</dt><dd className="mt-1 text-sm font-semibold text-slate-700">{value}</dd></div>;
}

function AlertBadge({ label, tone }: { label: string; tone: 'danger' | 'brand' | 'muted' }) {
  const className = tone === 'danger'
    ? 'border-red-200 bg-red-50 text-red-700'
    : tone === 'brand'
      ? 'border-blue-200 bg-blue-50 text-blue-700'
      : 'border-slate-200 bg-slate-50 text-slate-600';
  return <span className={`inline-flex shrink-0 rounded-md border px-2 py-1 text-xs font-semibold ${className}`}>{label}</span>;
}

function CenterState({ text, action, onAction, tone }: { text: string; action?: string; onAction?: () => void | Promise<void>; tone?: 'error' }) {
  return (
    <section className={`management-panel flex min-h-48 flex-col items-center justify-center gap-3 px-5 text-center text-sm ${tone === 'error' ? 'border-red-200 text-red-700' : 'text-muted'}`}>
      <p>{text}</p>
      {action && onAction ? <button type="button" className="management-button-secondary" onClick={() => void onAction()}>{action}</button> : null}
    </section>
  );
}

function alertStatusLabel(status: OperationalAlertStatus) {
  return status === 'open' ? '待认领' : status === 'acknowledged' ? '处理中' : '已关闭';
}

function severityLabel(severity: OperationalAlertSeverity) {
  return severity === 'critical' ? '重大' : severity === 'warning' ? '关注' : '提示';
}

function ruleLabel(code: string) {
  const labels: Record<string, string> = {
    EXTERNAL_CALL_FAILURE_BURST: '外部办理连续失败',
    EXTERNAL_TIMEOUT_BURST: '外部办理超时',
    UNKNOWN_EXECUTION_STALE: '办理结果长时间未核查',
    APPROVAL_BACKLOG: '人工审批积压',
    CREDENTIAL_LEAK_SUSPECTED: '敏感凭据疑似泄露',
    IDEMPOTENCY_CONFLICT_BURST: '重复提交冲突',
    TENANT_ISOLATION_ANOMALY: '机构隔离异常',
    CALLBACK_SIGNATURE_FAILURE: '外部回传校验失败',
    CALLBACK_REPLAY_ATTACK: '外部回传疑似重复',
    MANUAL_RECONCILIATION_BACKLOG: '人工核对积压',
    KILL_SWITCH_CHANGED: '外部服务开关发生变化',
    CREDENTIAL_LOAD_FAILURE: '外部服务凭据加载失败',
    PROVIDER_WHITELIST_DENIAL: '外部服务访问被拒绝',
    ADMIN_BYPASS_ATTEMPT: '检测到绕过审批尝试',
    DATABASE_RECOVERY_FAILURE: '数据恢复验证失败'
  };
  return labels[code] || '系统运行告警';
}

function eventActionLabel(action: OperationalAlertAction) {
  const labels: Record<OperationalAlertAction, string> = {
    created: '发现告警',
    repeated: '再次发生',
    acknowledged: '确认处理',
    claimed: '认领告警',
    transferred: '转交处理',
    closed: '关闭告警',
    reopened: '重新打开'
  };
  return labels[action];
}

function dialogTitle(action: AlertDialogState['action']) {
  return action === 'claimed' ? '认领运行告警' : action === 'transferred' ? '转交运行告警' : action === 'closed' ? '关闭运行告警' : '重新打开运行告警';
}

function dialogSubmitLabel(action: AlertDialogState['action']) {
  return action === 'claimed' ? '确认认领' : action === 'transferred' ? '确认转交' : action === 'closed' ? '确认关闭告警' : '确认重新打开';
}

function alertActionSuccess(action: AlertDialogState['action']) {
  return action === 'claimed' ? '告警已认领。' : action === 'transferred' ? '告警已转交。' : action === 'closed' ? '告警已关闭并保留处置结论。' : '告警已重新打开。';
}

function formatDateTime(value?: string | null) {
  if (!value) return '暂无记录';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '时间未知';
  return new Intl.DateTimeFormat('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).format(date);
}
