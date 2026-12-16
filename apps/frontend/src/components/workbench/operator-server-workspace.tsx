'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AgencyBootstrap,
  BackendBookkeepingVoucherDraft,
  BackendBusinessCase,
  BackendExecutionAttempt,
  BackendTaxTask,
  BackendT80WorkflowId,
  BackendTicket
} from '@/lib/agency-api';
import {
  assignAgencyTicket,
  logoutCurrentSession,
  replyAgencyTicket,
  returnAgencyInvoiceForSupplement,
  reviewAgencyInvoiceSupplementAttachment,
  reviewAgencyManualReceipt,
  startAgencyManualExecution,
  submitAgencyInvoiceSupplement,
  transitionAgencyTicket,
  updateAgencyTaxTask,
  uploadAgencyManualReceipt
} from '@/lib/agency-api';
import { WorkspaceAccountSettings } from '@/components/workspace/workspace-account-settings';
import {
  canAssignBackendTicket,
  canProcessBackendTicket,
  isBackendAgencyStaff,
  isBackendEnterpriseCustomer,
  shouldDefaultToTeamQueue
} from '@/policies';
import { downloadCustomerAttachment, uploadCustomerAttachment } from '@/lib/customer-api';
import {
  clearClientErrorBusinessContext,
  setClientErrorBusinessContext
} from '@/lib/client-observability-context';
import {
  cancelOperatorExecution,
  reconcileOperatorExecution,
  requireOperatorExecutionReconciliation,
  reviewOperatorAiArtifact,
  type OperatorAiArtifact,
  type OperatorServerSnapshot
} from '@/lib/operator-task-api';
import { OperatorBatchPanel } from './operator-batch-panel';
import { applyQueueView, type QueueViewFilter } from './operator-queue-view';
import { useDeferredOperatorSnapshot } from '@/components/workbench/use-deferred-operator-snapshot';
import {
  legacyResultLayerForArtifact,
  ResultLayerView
} from '@/components/workbench/result-layer-view';
import { TaskStateSummary } from '@/components/workbench/task-state-summary';
import { OperatorCreditSummary } from '@/components/workbench/operator-credit-summary';
import { WorkspaceButton, WorkspacePrimaryNavigation } from '@/components/workspace/workspace-shell-primitives';
import { WorkspaceChoicePresets } from '@/components/workspace/workspace-intelligence';
import { WorkspaceCommitDock } from '@/components/workspace/workspace-operation-primitives';
import {
  operatorPrimaryNavigation,
  workspaceTargetLabel,
  type OperatorNavigationTarget
} from '@/components/workspace/workspace-navigation';
import {
  taskPrimaryActionFromState,
  taskProgressFromState,
  taskStatePresentation,
  type TaskStatePresentation
} from '@/components/workbench/task-state-v2';
import {
  archiveAccountingFilingReceipt,
  checkAccountingFilingPreparation,
  WorkflowApiError,
  decideBookkeepingSuggestion,
  exportAccountingReports,
  generateAccountingStatements,
  generateAccountingTrialBalance,
  loadAccountingBookDetail,
  loadOperatorAccountingFacts,
  postVoucher,
  requestVoucherPosting,
  reviewAccountingDraft,
  reviewPostingRequest,
  submitAccountingDraft,
  updateAccountingDraft,
  type AccountingAccountBook,
  type AccountingBookDetail,
  type AccountingBookFacts,
  type AccountingFilingPreparation,
  type AccountingFilingReceipt,
  type AccountingLine,
  type AccountingTrialBalance,
  type AccountingVoucherDraft,
  type OperatorAccountingFacts,
  type PostingRequest
} from '@/lib/workflow-api';

type WorkspaceId = OperatorNavigationTarget;
type QueueKind = 'ai_artifact' | 'suggestion' | 'draft' | 'posting' | 'ticket' | 'case' | 'tax_task' | 'execution' | 'book' | 'invoice';
type QueueScope = 'mine' | 'team';
type QueueFocus = 'all' | 'review' | 'receipt' | 'exception';

const reviewDecisionReasonPresets: Record<'modify' | 'reject', Array<{ value: string; label: string }>> = {
  modify: [
    { value: '调整会计科目后采纳', label: '调整会计科目' },
    { value: '修正金额或税额后采纳', label: '修正金额税额' },
    { value: '补充凭证摘要后采纳', label: '补充凭证摘要' }
  ],
  reject: [
    { value: '原始资料不完整，需要补充后重新识别', label: '原始资料不完整' },
    { value: '关键信息无法核对，需要重新提供资料', label: '关键信息无法核对' },
    { value: '业务事实需要客户确认后再处理', label: '业务事实待确认' }
  ]
};

type QueueItem = {
  key: string;
  kind: QueueKind;
  sourceId: string;
  businessType?: string;
  enterpriseId: string;
  customer: string;
  title: string;
  status: string;
  period: string;
  source: string;
  risk: string;
  dueAt: string;
  owner: string;
  nextAction: string;
  updatedAt: string;
  taskState?: TaskStatePresentation;
};

type VoucherForm = {
  summary: string;
  occurredAt: string;
  debitAccountCode: string;
  debitAccountName: string;
  debitAmount: string;
  taxAccountCode: string;
  taxAccountName: string;
  taxAmount: string;
  creditAccountCode: string;
  creditAccountName: string;
  creditAmount: string;
};

type InvoiceSupplementHistoryEntry = {
  key: string;
  action: '客户上传' | '退回补充' | '补传替代' | '资料合格';
  attachmentName: string;
  detail: string;
  actor: string;
  tone: 'neutral' | 'warning' | 'current' | 'complete';
};

const queuePageSize = 4;
const primaryButtonClass = 'operator-primary-button rounded-md px-4 py-2 text-sm font-semibold disabled:cursor-not-allowed disabled:opacity-50';
export function OperatorServerWorkspace({
  bootstrap,
  refreshBootstrap
}: {
  bootstrap: AgencyBootstrap;
  refreshBootstrap: () => Promise<AgencyBootstrap>;
}) {
  const [serverBootstrap, setServerBootstrap] = useState(bootstrap);
  const [facts, setFacts] = useState<OperatorAccountingFacts>({ accountBooks: [], books: [] });
  const [activeWorkspace, setActiveWorkspace] = useState<WorkspaceId>('today');
  const [queueScope, setQueueScope] = useState<QueueScope>(() => (
    shouldDefaultToTeamQueue(bootstrap.currentUser) ? 'team' : 'mine'
  ));
  const [queueFocus, setQueueFocus] = useState<QueueFocus>('all');
  const [queueSearch, setQueueSearch] = useState('');
  const [queueView, setQueueView] = useState<QueueViewFilter>({ enterpriseId: '', period: '', order: 'recent' });
  const [queuePage, setQueuePage] = useState(1);
  const [selectedKey, setSelectedKey] = useState('');
  const [loading, setLoading] = useState(true);
  const operatorServerSnapshot = useDeferredOperatorSnapshot(!loading);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const searchInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => setServerBootstrap(bootstrap), [bootstrap]);

  const reload = useCallback(async (preserveNotice = false) => {
    setLoading(true);
    setError('');
    if (!preserveNotice) setNotice('');
    try {
      const [nextBootstrap, nextFacts] = await Promise.all([
        refreshBootstrap(),
        loadOperatorAccountingFacts()
      ]);
      setServerBootstrap(nextBootstrap);
      setFacts(nextFacts);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setLoading(false);
    }
  }, [refreshBootstrap]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const effectiveBootstrap = useMemo<AgencyBootstrap>(() => ({
    ...serverBootstrap,
    taxTasks: !operatorServerSnapshot.nativeTaskApisAvailable || operatorServerSnapshot.taskLoadFailed
      ? serverBootstrap.taxTasks
      : operatorServerSnapshot.tasks
  }), [operatorServerSnapshot.taskLoadFailed, operatorServerSnapshot.tasks, serverBootstrap]);
  const queue = useMemo(
    () => buildQueue(effectiveBootstrap, facts, operatorServerSnapshot),
    [effectiveBootstrap, facts, operatorServerSnapshot]
  );
  const scopedQueue = useMemo(
    () => queueScope === 'team'
      ? queue
      : queue.filter((item) => (
        item.owner === serverBootstrap.currentUser.name || item.owner === '未分配'
      )),
    [queue, queueScope, serverBootstrap.currentUser.name]
  );
  const operationRecordQueue = useMemo(
    () => scopedQueue.filter((item) => hasDisplayableOperationRecords(item, effectiveBootstrap)),
    [effectiveBootstrap, scopedQueue]
  );
  const operationRecordItemCount = operationRecordQueue.length;
  const workspaceQueue = useMemo(
    () => activeWorkspace === 'records'
      ? operationRecordQueue
      : filterQueue(scopedQueue, activeWorkspace),
    [activeWorkspace, operationRecordQueue, scopedQueue]
  );
  const filteredQueue = useMemo(
    () => {
      const focused = queueFocus === 'all' && ['all', 'results', 'records', 'books'].includes(activeWorkspace)
        ? workspaceQueue
        : focusQueue(workspaceQueue, queueFocus);
      return applyQueueView(focused.filter((item) => matchesQueueSearch(item, queueSearch)), queueView);
    },
    [activeWorkspace, queueFocus, queueSearch, workspaceQueue, queueView]
  );
  const customerOptions = [...new Map(scopedQueue.map((item) => [item.enterpriseId, item.customer])).entries()];
  const periodOptions = [...new Set(scopedQueue.map((item) => item.period).filter(Boolean))].sort().reverse();
  const summaryCounts = useMemo(() => ({
    all: filteredQueue.filter(isPendingQueueItem).length,
    review: filteredQueue.filter(isReviewQueueItem).length,
    receipt: filteredQueue.filter(isReceiptQueueItem).length,
    exception: filteredQueue.filter(isExceptionQueueItem).length
  }), [filteredQueue]);
  const overdueCount = useMemo(() => filteredQueue.filter(isOverdueQueueItem).length, [filteredQueue]);
  const notificationCount = useMemo(
    () => queue.filter((item) => item.kind === 'ticket' && isPendingQueueItem(item)).length,
    [queue]
  );
  const missingMaterialCount = useMemo(
    () => filteredQueue.filter(isMissingMaterialQueueItem).length,
    [filteredQueue]
  );
  const queuePageCount = Math.max(1, Math.ceil(filteredQueue.length / queuePageSize));
  const currentQueuePage = Math.min(queuePage, queuePageCount);
  const pagedQueue = useMemo(
    () => filteredQueue.slice(
      (currentQueuePage - 1) * queuePageSize,
      currentQueuePage * queuePageSize
    ),
    [currentQueuePage, filteredQueue]
  );

  useEffect(() => {
    setQueuePage(1);
  }, [activeWorkspace, queueFocus, queueScope, queueSearch]);

  useEffect(() => {
    function handleShortcut(event: KeyboardEvent) {
      if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'k') return;
      event.preventDefault();
      searchInputRef.current?.focus();
    }
    window.addEventListener('keydown', handleShortcut);
    return () => window.removeEventListener('keydown', handleShortcut);
  }, []);

  useEffect(() => {
    if (!pagedQueue.some((item) => item.key === selectedKey)) {
      setSelectedKey(pagedQueue[0]?.key || '');
    }
  }, [pagedQueue, selectedKey]);

  const selected = pagedQueue.find((item) => item.key === selectedKey) || null;

  useEffect(() => {
    setClientErrorBusinessContext({
      enterpriseId: selected?.enterpriseId,
      taskId: selected?.kind === 'tax_task' ? selected.sourceId : undefined
    });
    return clearClientErrorBusinessContext;
  }, [selected?.enterpriseId, selected?.kind, selected?.sourceId]);

  async function runAction(action: () => Promise<unknown>, successMessage: string) {
    if (busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await action();
      setNotice(successMessage);
      await reload(true);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  }

  function selectWorkspace(workspace: WorkspaceId) {
    setActiveWorkspace(workspace);
    setQueueFocus('all');
    window.scrollTo({ top: 0, left: 0, behavior: 'auto' });
  }

  function selectFocus(focus: QueueFocus) {
    setQueueFocus(focus);
  }

  function showQueueFallback() {
    if (queueSearch) {
      setQueueSearch('');
      return;
    }
    if (activeWorkspace === 'records') {
      selectWorkspace('today');
      return;
    }
    if (queueScope === 'mine') {
      setQueueScope('team');
      return;
    }
    selectWorkspace('all');
  }

  function showNotifications() {
    const notification = queue.find((item) => item.kind === 'ticket' && isPendingQueueItem(item));
    setQueueScope('team');
    setActiveWorkspace('today');
    setQueueFocus('all');
    setQueueSearch('');
    if (notification) setSelectedKey(notification.key);
  }

  async function switchAccount() {
    await logoutCurrentSession();
    window.location.replace('/login');
  }

  return (
    <div
      className="operator-workbench-v51"
      data-page-scroll="true"
      data-guidance-space="operator"
      data-role-journey="operator-review"
      data-progressive-workspace="operator"
      data-business-ready={loading ? 'false' : 'true'}
      aria-busy={loading}
    >
      <header className="operator-workbench-header">
        <div className="operator-workbench-identity">
          <span className="operator-workbench-brand-mark" aria-hidden="true">帐</span>
          <span className="operator-workbench-brand-copy">
            <strong>{serverBootstrap.organization.shortName || serverBootstrap.organization.name}</strong>
            <small>财税作业中心</small>
          </span>
        </div>
        <label className="operator-workbench-search">
          <span className="sr-only">搜索客户或事项</span>
          <input
            ref={searchInputRef}
            type="search"
            value={queueSearch}
            onChange={(event) => setQueueSearch(event.target.value)}
            placeholder="搜索企业、任务、凭证或回执"
          />
          <span className="operator-search-key">⌘ K</span>
        </label>
        <div className="operator-workbench-actions">
          <OperatorCreditSummary />
          <WorkspaceButton
            data-action="operator-notifications"
            variant="ghost"
            className="operator-top-action"
            onClick={showNotifications}
            aria-label={`通知 ${notificationCount} 项`}
          >
            <span>通知</span>{notificationCount > 0 ? <strong>{notificationCount}</strong> : null}
          </WorkspaceButton>
          <WorkspaceAccountSettings
            userName={serverBootstrap.currentUser.name}
            roleLabel={serverBootstrap.currentUser.positionLabel || serverBootstrap.currentUser.roleLabel || '财税人员'}
            busy={loading || busy}
            workspaceOptions={serverBootstrap.currentUser.roles?.includes('organization_admin')
              ? [{ id: 'admin', label: '机构后台', href: '/app/internal/org-admin' }]
              : []}
            onSwitchWorkspace={(href) => window.location.assign(href)}
            onSwitchAccount={switchAccount}
          />
        </div>
      </header>

      <div className="operator-workbench-grid">
        <aside className="operator-workbench-rail">
          <p className="operator-rail-heading">作业导航</p>
          <WorkspacePrimaryNavigation
            ariaLabel="财税工作区"
            items={operatorPrimaryNavigation}
            activeTarget={activeWorkspace}
            onSelectTarget={selectWorkspace}
            variant="operator"
            showSecondary={false}
            countForTarget={(target) => target === 'records'
              ? operationRecordItemCount
              : filterQueue(scopedQueue, target).filter(isPendingQueueItem).length}
          />
          <div className="operator-current-user">
            <div>
              <strong>{serverBootstrap.currentUser.name}</strong>
              <p>{serverBootstrap.currentUser.positionLabel || '财税人员'}</p>
            </div>
          </div>
        </aside>

        <main className="operator-workbench-main">
          <header className="operator-workbench-page-header operator-command-header">
            <div className="operator-task-context">
              <p>财税作业</p>
              <h1>{workspaceTargetLabel(activeWorkspace)}</h1>
              <div className="operator-command-summary" aria-label="当前队列统计">
                <span><strong>{filteredQueue.length}</strong>项可处理</span>
                <span><strong>{summaryCounts.review}</strong>项待复核</span>
                <span data-tone={overdueCount ? 'danger' : 'default'}><strong>{overdueCount}</strong>项逾期</span>
              </div>
            </div>
            <div className="operator-workbench-page-actions">
              <div className="operator-scope-switch" aria-label="队列范围">
                {([
                  ['mine', '我的'],
                  ['team', '团队']
                ] as const).map(([value, label]) => (
                  <button
                    key={value}
                    type="button"
                    aria-pressed={queueScope === value}
                    onClick={() => setQueueScope(value)}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <details className="operator-low-frequency-menu">
                <summary>更多</summary>
                <div>
                  {([
                    ['books', '客户账套'],
                    ['results', '交付结果'],
                    ['posting', '待执行事项'],
                    ['records', '操作记录']
                  ] as const).map(([target, label]) => (
                    <button
                      key={target}
                      type="button"
                      data-workspace-id={target}
                      onClick={(event) => {
                        selectWorkspace(target);
                        event.currentTarget.closest('details')?.removeAttribute('open');
                      }}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </details>
            </div>
          </header>

          <div className="operator-workbench-content" data-density="operational" data-workspace-depth="detail" data-active-workspace={activeWorkspace} data-empty={filteredQueue.length === 0}>
            <section className="operator-workbench-queue" data-records={activeWorkspace === 'records'}>
          <div className="operator-context-filters" aria-label="客户与所属期筛选">
            <label>客户<select aria-label="筛选客户" value={queueView.enterpriseId} onChange={(event) => { setQueuePage(1); setQueueView({ ...queueView, enterpriseId: event.target.value }); }}><option value="">全部客户</option>{customerOptions.map(([id, name]) => <option key={id} value={id}>{name}</option>)}</select></label>
            <label>所属期<select aria-label="筛选所属期" value={queueView.period} onChange={(event) => { setQueuePage(1); setQueueView({ ...queueView, period: event.target.value }); }}><option value="">全部所属期</option>{periodOptions.map((period) => <option key={period} value={period}>{period}</option>)}</select></label>
            <label>排列<select aria-label="事项排列" value={queueView.order} onChange={(event) => { setQueuePage(1); setQueueView({ ...queueView, order: event.target.value as QueueViewFilter['order'] }); }}><option value="recent">最近变化</option><option value="customer_period">客户与所属期</option></select></label>
            {queueView.enterpriseId || queueView.period ? <WorkspaceButton onClick={() => setQueueView({ ...queueView, enterpriseId: '', period: '' })}>清除客户与所属期筛选</WorkspaceButton> : null}
          </div>
          {activeWorkspace === 'today' || activeWorkspace === 'all' ? <OperatorBatchPanel bootstrap={effectiveBootstrap} visibleTicketIds={filteredQueue.filter((item) => item.kind === 'ticket').map((item) => item.sourceId)} visibleTaxTaskIds={filteredQueue.filter((item) => item.kind === 'tax_task').map((item) => item.sourceId)} onComplete={() => reload(true)} /> : null}
              <div className="operator-queue-heading">
                <div>
                  <h2>{['books', 'results', 'records'].includes(activeWorkspace) ? workspaceTargetLabel(activeWorkspace) : '任务队列'}</h2>
                  <p>{filteredQueue.length} {['books', 'results', 'records'].includes(activeWorkspace) ? '条记录' : '项事项'}</p>
                </div>
              </div>
          {activeWorkspace !== 'records' && filteredQueue.length > 0 ? (
            <div className="operator-queue-filters">
              {([
                ['receipt', `待回执 ${summaryCounts.receipt}`]
              ] as const).filter(([focus]) => (
                focus === 'receipt' && summaryCounts.receipt > 0
              )).map(([focus, label]) => (
                <button
                  key={focus}
                  type="button"
                  data-focus={focus}
                  aria-pressed={queueFocus === focus}
                  onClick={() => selectFocus(focus)}
                >
                  {label}
                </button>
              ))}
              {missingMaterialCount > 0 ? (
                <button
                  type="button"
                  className="operator-filter-material"
                  onClick={() => setQueueSearch('资料')}
                >
                  补资料 {missingMaterialCount}
                </button>
              ) : null}
              {operatorServerSnapshot.queueMetrics?.running || operatorServerSnapshot.queueMetrics?.queued ? (
                <span className="operator-filter-runtime">
                  后台处理中 {operatorServerSnapshot.queueMetrics.running + operatorServerSnapshot.queueMetrics.queued}
                </span>
              ) : null}
              {operatorServerSnapshot.queueMetrics?.failed ? (
                <button
                  type="button"
                  className="operator-filter-overdue"
                  onClick={() => selectWorkspace('exceptions')}
                >
                  办理失败 {operatorServerSnapshot.queueMetrics.failed}
                </button>
              ) : null}
            </div>
          ) : null}
          <div className="operator-queue-list">
            {loading ? (
              <EmptyState title="正在加载服务端事项" />
            ) : activeWorkspace === 'ai_review'
              && operatorServerSnapshot.nativeTaskApisAvailable
              && operatorServerSnapshot.artifactLoadFailed
              && workspaceQueue.length === 0 ? (
              <EmptyState
                title="AI 审核事项暂不可用"
                actionLabel="重新加载"
                onAction={() => void reload()}
              />
            ) : filteredQueue.length === 0 ? (
              <EmptyState
                title={activeWorkspace === 'records'
                  ? '当前范围内暂无操作记录'
                  : queueScope === 'mine'
                    ? '当前没有分配给你的事项'
                    : '当前没有待办'}
                detail={queueSearch ? '没有匹配的事项，可清除搜索后继续查看。' : '可切换范围或其他工作区继续查看。'}
                actionLabel={queueSearch
                  ? '清除搜索'
                  : activeWorkspace === 'records'
                    ? '查看今日工作'
                    : queueScope === 'mine'
                      ? '查看团队事项'
                      : '查看全部任务'}
                onAction={showQueueFallback}
              />
            ) : pagedQueue.map((item) => (
              <button
                key={item.key}
                type="button"
                data-queue-key={item.key}
                data-queue-kind={item.kind}
                data-visual-role="row"
                className="operator-workbench-task"
                data-selected={item.key === selectedKey}
                onClick={() => setSelectedKey(item.key)}
              >
                <div className="operator-task-heading"><strong title={item.customer}>{item.customer}</strong></div>
                <p className="operator-task-title">{queueTaskLabel(item)}{activeWorkspace === 'today' && item.key === filteredQueue[0]?.key ? <span className="operator-task-recommendation">推荐</span> : null}</p>
                <div className="operator-task-meta">
                  {item.period && item.period !== '未提供' ? <span className="operator-case-period">{item.period}</span> : null}
                  <span className="operator-task-next">
                    {activeWorkspace === 'records'
                      ? `${operationRecordCountForItem(item, effectiveBootstrap)} 条记录`
                      : item.nextAction}
                  </span>
                  {item.dueAt && item.dueAt !== '未设置' ? <span className="operator-task-due">截止 {item.dueAt}</span> : null}
                  {isExceptionQueueItem(item) ? <span data-risk="true">{queueRiskLabel(item)}</span> : null}
                </div>
              </button>
            ))}
          </div>
          {queuePageCount > 1 ? <div className="operator-queue-pagination" aria-label="事项分页">
            <span>共 {filteredQueue.length} 项</span>
            <div>
              <button
                type="button"
                aria-label="上一页"
                disabled={currentQueuePage <= 1}
                onClick={() => setQueuePage((page) => Math.max(1, page - 1))}
              >
                ‹
              </button>
              {Array.from({ length: queuePageCount }, (_, index) => index + 1).map((page) => (
                <button
                  key={page}
                  type="button"
                  className="operator-page-number"
                  aria-current={page === currentQueuePage ? 'page' : undefined}
                  onClick={() => setQueuePage(page)}
                >
                  {page}
                </button>
              ))}
              <button
                type="button"
                aria-label="下一页"
                disabled={currentQueuePage >= queuePageCount}
                onClick={() => setQueuePage((page) => Math.min(queuePageCount, page + 1))}
              >
                ›
              </button>
            </div>
          </div> : null}
        </section>

        {selected || error || notice ? <section className="operator-workbench-detail">
          {error ? (
            <MessageBar
              tone="error"
              message={error}
              actionLabel="重新加载"
              onAction={() => void reload()}
              onClose={() => setError('')}
            />
          ) : null}
          {notice ? <MessageBar tone="success" message={notice} onClose={() => setNotice('')} /> : null}
          {selected ? (
            <OperationPanel
              item={selected}
              bootstrap={effectiveBootstrap}
              facts={facts}
              artifacts={operatorServerSnapshot.artifacts}
              busy={busy}
              recordOnly={activeWorkspace === 'records'}
              runAction={runAction}
            />
          ) : null}
            </section> : null}
          </div>
        </main>
      </div>
    </div>
  );
}

function OperationPanel({
  item,
  bootstrap,
  facts,
  artifacts,
  busy,
  recordOnly,
  runAction
}: {
  item: QueueItem;
  bootstrap: AgencyBootstrap;
  facts: OperatorAccountingFacts;
  artifacts: OperatorAiArtifact[];
  busy: boolean;
  recordOnly: boolean;
  runAction: (action: () => Promise<unknown>, message: string) => Promise<void>;
}) {
  const bookFacts = facts.books.find((book) => item.kind === 'book'
    ? book.accountBook.accountBookId === item.sourceId
    : book.accountBook.enterpriseId === item.enterpriseId) || null;
  const progress = progressStepsFor(item);
  return (
    <div className="operator-operation-panel" data-record-only={recordOnly}>
      <header className="operator-case-header">
        <div className="operator-case-line">
          <h2>{queueTaskLabel(item)}</h2>
          <p className="operator-case-metadata"><span title={item.customer}>{item.customer}</span>{item.period && item.period !== '未提供' ? <span className="operator-case-period">所属期 {item.period}</span> : null}</p>
        </div>
        {!recordOnly && progress.steps.length > 0 ? <div className="operator-progress-panel operator-progress-track">
          <div className="operator-progress-steps">
            {progress.steps.map((step, index) => (
              <div
                key={step}
                className="operator-progress-step"
                data-state={index < progress.currentIndex ? 'done' : index === progress.currentIndex ? 'current' : 'waiting'}
              >
                {step}
              </div>
            ))}
          </div>
        </div> : null}
      </header>

      <div className="operator-operation-body">
        {!recordOnly && item.kind !== 'book' ? <TaskFocusSummary item={item} /> : null}
        <div
          className="operator-operation-content"
          data-layout={!recordOnly && ['ai_artifact', 'suggestion'].includes(item.kind) ? 'review' : 'standard'}
        >
          {recordOnly ? (
            <OperationRecordPanel item={item} bootstrap={bootstrap} />
          ) : item.kind === 'ai_artifact' ? (
            <AiArtifactPanel
              item={item}
              artifact={artifacts.find((entry) => entry.artifactId === item.sourceId) || null}
              bootstrap={bootstrap}
              busy={busy}
              runAction={runAction}
            />
          ) : item.kind === 'suggestion' ? (
            <SuggestionPanel item={item} bootstrap={bootstrap} bookFacts={bookFacts} busy={busy} runAction={runAction} />
          ) : item.kind === 'draft' ? (
            <DraftReviewPanel item={item} bookFacts={bookFacts} busy={busy} runAction={runAction} />
          ) : item.kind === 'posting' ? (
            <PostingPanel item={item} bookFacts={bookFacts} busy={busy} runAction={runAction} />
          ) : item.kind === 'book' ? (
            <BookPanel
              bookFacts={bookFacts}
              bootstrap={bootstrap}
              busy={busy}
              runAction={runAction}
            />
          ) : item.kind === 'execution' ? (
            <ExecutionCorrectionPanel
              item={item}
              bootstrap={bootstrap}
              busy={busy}
              runAction={runAction}
            />
          ) : item.kind === 'ticket' ? (
            <TicketPanel item={item} bootstrap={bootstrap} busy={busy} runAction={runAction} />
          ) : item.kind === 'invoice' ? (
            <InvoiceSupplementPanel item={item} bootstrap={bootstrap} busy={busy} runAction={runAction} />
          ) : item.kind === 'tax_task' ? (
            <>
              <TaxTaskPanel item={item} bootstrap={bootstrap} busy={busy} runAction={runAction} />
              {item.taskState ? <details className="operator-more-details operator-history-details"><summary>更多详情</summary><TaskStateSummary state={item.taskState} /></details> : null}
            </>
          ) : (
            <ServiceFactPanel item={item} bootstrap={bootstrap} />
          )}
        </div>
      </div>
    </div>
  );
}

function TaskFocusSummary({ item }: { item: QueueItem }) {
  const risk = isExceptionQueueItem(item)
    ? queueRiskLabel(item)
    : isMissingMaterialQueueItem(item)
      ? '存在待核对资料'
      : '暂无已标记风险';
  return (
    <section className="operator-task-focus" aria-label="当前任务重点">
      <div>
        <span>当前要做</span>
        <strong>{item.nextAction}</strong>
      </div>
      <dl>
        <div>
          <dt>必须核对</dt>
          <dd>{taskRequirementLabel(item)}</dd>
        </div>
        <div>
          <dt>风险与缺失</dt>
          <dd data-risk={isExceptionQueueItem(item)}>{risk}</dd>
        </div>
      </dl>
    </section>
  );
}

function OperationRecordPanel({
  item,
  bootstrap
}: {
  item: QueueItem;
  bootstrap: AgencyBootstrap;
}) {
  if (item.kind !== 'invoice') {
    return <EmptyState title="当前事项暂无操作记录" />;
  }
  const invoice = bootstrap.invoices.find((entry) => entry.id === item.sourceId);
  if (!invoice) {
    return <EmptyState title="开票事项已不存在" detail="请刷新事项队列。" />;
  }
  return <InvoiceSupplementHistory bootstrap={bootstrap} invoice={invoice} />;
}

function InvoiceSupplementHistory({
  bootstrap,
  invoice
}: {
  bootstrap: AgencyBootstrap;
  invoice: AgencyBootstrap['invoices'][number];
}) {
  const entries = buildInvoiceSupplementHistory(bootstrap, invoice);
  return (
    <section className="operator-record-panel" aria-labelledby="invoice-supplement-record-title">
      <div className="operator-section-heading">
        <strong id="invoice-supplement-record-title">资料处理记录</strong>
      </div>
      {entries.length ? (
        <ol className="operator-record-list">
          {entries.map((entry, index) => (
            <li key={entry.key} data-tone={entry.tone}>
              <span className="operator-record-order" aria-label={`第 ${index + 1} 步`}>
                {index + 1}
              </span>
              <div className="operator-record-main">
                <div>
                  <strong>{entry.action}</strong>
                  <span>{entry.attachmentName}</span>
                </div>
                {entry.detail ? <p>{entry.detail}</p> : null}
              </div>
              <dl>
                <div>
                  <dt>经办人</dt>
                  <dd>{entry.actor}</dd>
                </div>
              </dl>
            </li>
          ))}
        </ol>
      ) : (
        <EmptyState title="暂无资料处理记录" detail="客户上传补充资料后会在这里按顺序留痕。" />
      )}
    </section>
  );
}

function InvoiceSupplementPanel({
  item,
  bootstrap,
  busy,
  runAction
}: {
  item: QueueItem;
  bootstrap: AgencyBootstrap;
  busy: boolean;
  runAction: (action: () => Promise<unknown>, message: string) => Promise<void>;
}) {
  const invoice = bootstrap.invoices.find((entry) => entry.id === item.sourceId);
  const [reason, setReason] = useState('');
  const [rejectingAttachmentId, setRejectingAttachmentId] = useState('');
  const [attachmentRejectionReason, setAttachmentRejectionReason] = useState('');

  useEffect(() => {
    setReason('');
    setRejectingAttachmentId('');
    setAttachmentRejectionReason('');
  }, [invoice?.id, invoice?.version, invoice?.status]);

  if (!invoice) return <EmptyState title="开票事项已不存在" detail="请刷新事项队列。" />;
  const attachments = activeInvoiceSupplementAttachments(bootstrap, invoice);
  const attachmentReviews = invoice.supplementAttachmentReviews || {};
  const acceptedCount = attachments.filter(
    (attachment) => attachmentReviews[attachment.id]?.status === 'accepted'
  ).length;
  const allAttachmentsAccepted = attachments.length > 0 && acceptedCount === attachments.length;
  const canReturn = ['submitted', 'under_review'].includes(invoice.status);
  const waitingForCustomer = invoice.status === 'supplement_required';
  const waitingForCustomerUpload = waitingForCustomer && !allAttachmentsAccepted;

  return (
    <div className="operator-material-panel">
      <section className="operator-material-summary">
        <div>
          <p>资料状态</p>
          <strong>
            {allAttachmentsAccepted
              ? '资料已核对'
              : waitingForCustomer && attachments.length
                ? '资料核对中'
                : waitingForCustomer
                  ? '待客户补充'
                  : '待人工核对'}
          </strong>
        </div>
        <div>
          <p>核对结果</p>
          <strong>{attachments.length ? `${acceptedCount} / ${attachments.length} 份合格` : '暂未收到新资料'}</strong>
        </div>
      </section>

      {waitingForCustomer ? (
        <section className="operator-material-request">
          <div className="operator-section-heading">
            <strong>{waitingForCustomerUpload ? '待补资料' : '本轮补充要求'}</strong>
          </div>
          <p>{invoice.failureReason || '请客户补充完整资料后再审核。'}</p>
        </section>
      ) : null}

      <section className="operator-material-files">
        <div className="operator-section-heading">
          <strong>客户已上传</strong>
          <span>{attachments.length ? '需逐份人工核对' : '等待客户上传'}</span>
        </div>
        {attachments.length ? (
          <ul>
            {attachments.map((attachment) => {
              const review = attachmentReviews[attachment.id];
              const reviewStatus = review?.status || 'pending';
              const isRejecting = rejectingAttachmentId === attachment.id;
              return (
                <li key={attachment.id} data-review-status={reviewStatus}>
                  <div className="operator-material-file-row">
                    <div className="operator-material-file-name">
                      <strong title={attachment.name}>{attachment.name}</strong>
                      <span>
                        {reviewStatus === 'accepted'
                          ? '资料合格'
                          : reviewStatus === 'rejected'
                            ? `已退回${review.reason ? `：${review.reason}` : ''}`
                            : attachment.replacesAttachmentId
                              ? '客户已补传，待重新核对'
                              : '待人工核对'}
                      </span>
                    </div>
                    {waitingForCustomer ? (
                      <div className="operator-material-file-actions">
                        {reviewStatus !== 'accepted' ? (
                          <button
                            type="button"
                            data-tone="accept"
                            disabled={busy}
                            onClick={() => void runAction(
                              () => reviewAgencyInvoiceSupplementAttachment({
                                invoiceId: invoice.id,
                                invoiceVersion: invoice.version || 1,
                                attachmentId: attachment.id,
                                reviewVersion: review?.version || attachment.reviewVersion || 1,
                                decision: 'accept'
                              }),
                              `“${attachment.name}”已标记为资料合格。`
                            )}
                          >
                            {reviewStatus === 'rejected' ? '改为合格' : '资料合格'}
                          </button>
                        ) : <span className="operator-material-accepted">已合格</span>}
                        <button
                          type="button"
                          data-tone="reject"
                          disabled={busy}
                          onClick={() => {
                            setRejectingAttachmentId(isRejecting ? '' : attachment.id);
                            setAttachmentRejectionReason(review?.reason || '');
                          }}
                        >
                          退回补充
                        </button>
                      </div>
                    ) : null}
                  </div>
                  {isRejecting ? (
                    <div className="operator-material-rejection">
                      <label htmlFor={`attachment-reason-${attachment.id}`}>退回原因</label>
                      <textarea
                        id={`attachment-reason-${attachment.id}`}
                        rows={2}
                        maxLength={500}
                        autoFocus
                        value={attachmentRejectionReason}
                        placeholder="说明缺少或有误的内容"
                        onChange={(event) => setAttachmentRejectionReason(event.target.value)}
                      />
                      <div>
                        <button
                          type="button"
                          onClick={() => {
                            setRejectingAttachmentId('');
                            setAttachmentRejectionReason('');
                          }}
                        >
                          取消
                        </button>
                        <button
                          type="button"
                          data-tone="reject"
                          disabled={busy || attachmentRejectionReason.trim().length < 2}
                          onClick={() => {
                            if (!window.confirm(`确认退回“${attachment.name}”并通知客户补充？`)) return;
                            void runAction(
                              () => reviewAgencyInvoiceSupplementAttachment({
                                invoiceId: invoice.id,
                                invoiceVersion: invoice.version || 1,
                                attachmentId: attachment.id,
                                reviewVersion: review?.version || attachment.reviewVersion || 1,
                                decision: 'reject',
                                reason: attachmentRejectionReason.trim()
                              }),
                              `“${attachment.name}”已退回补充，并记录退回原因。`
                            );
                          }}
                        >
                          确认退回
                        </button>
                      </div>
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        ) : <p className="operator-material-empty">客户尚未上传新的补充资料。</p>}
      </section>

      {canReturn ? (
        <section className="operator-material-action">
          <Field label="需要客户补充什么">
            <textarea
              rows={3}
              maxLength={500}
              value={reason}
              placeholder="逐项填写缺少的资料，例如：6月银行回单、销项发票清单"
              onChange={(event) => setReason(event.target.value)}
            />
          </Field>
          <div>
            <button
              type="button"
              className="operator-danger-button"
              disabled={busy || reason.trim().length < 4}
              onClick={() => {
                if (!window.confirm('确认将该事项退回客户补充资料？')) return;
                void runAction(
                  () => returnAgencyInvoiceForSupplement(invoice.id, invoice.version || 1, reason.trim()),
                  '已退回客户补充资料，并记录退回原因。'
                );
              }}
            >
              退回补充资料
            </button>
          </div>
        </section>
      ) : null}

      {waitingForCustomer && attachments.length ? (
        <footer className="operator-material-submit">
          <div>
            <strong>提交前确认</strong>
            <span>已核对 {acceptedCount} / {attachments.length} 份，全部合格后可提交。</span>
          </div>
          <button
            type="button"
            className={primaryButtonClass}
            disabled={busy || !allAttachmentsAccepted}
            onClick={() => {
              if (!window.confirm('确认已人工核对客户上传的资料并重新提交审核？')) return;
              void runAction(
                () => submitAgencyInvoiceSupplement(invoice.id, invoice.version || 1),
                '资料已核对，事项已重新提交审核。'
              );
            }}
          >
            资料已核对，提交审核
          </button>
        </footer>
      ) : null}
    </div>
  );
}

function TaxTaskPanel({
  item,
  bootstrap,
  busy,
  runAction
}: {
  item: QueueItem;
  bootstrap: AgencyBootstrap;
  busy: boolean;
  runAction: (action: () => Promise<unknown>, message: string) => Promise<void>;
}) {
  const task = bootstrap.taxTasks.find((entry) => entry.id === item.sourceId);
  const evidence = bootstrap.executionEvidenceRecords.find((entry) => {
    if (entry.taskId !== item.sourceId || !['uploaded', 'reviewing'].includes(entry.reviewStatus)) {
      return false;
    }
    const t80ReceiptId = task?.t80Execution?.state.receiptId;
    return task?.t80Execution ? Boolean(t80ReceiptId && entry.id === t80ReceiptId) : true;
  });
  const [comment, setComment] = useState('');
  const [receipt, setReceipt] = useState<Record<string, string>>({});
  const [receiptFile, setReceiptFile] = useState<File>();
  const [uploadProgress, setUploadProgress] = useState(0);
  const [ledgerBalanced, setLedgerBalanced] = useState(false);
  const [legalEffectConfirmed, setLegalEffectConfirmed] = useState(false);
  const [reviewDecision, setReviewDecision] = useState<'approve' | 'reject'>('approve');
  const [inspectedReceiptAttachmentIds, setInspectedReceiptAttachmentIds] = useState<string[]>([]);

  useEffect(() => {
    setComment('');
    setReceipt({});
    setReceiptFile(undefined);
    setUploadProgress(0);
    setLedgerBalanced(false);
    setLegalEffectConfirmed(false);
    setReviewDecision('approve');
    setInspectedReceiptAttachmentIds([]);
  }, [task?.id, task?.version, task?.status]);

  if (!task) return <EmptyState title="财税任务已不存在" detail="请刷新事项队列。" />;
  const taskId = task.id;
  const taskSessionId = task.sessionId;
  const version = task.version || 1;
  const isT80Task = Boolean(task.t80Execution);
  const isV2Task = task.stateModelVersion === 'v2';
  const businessType = receiptBusinessType(task);
  const receiptFields = receiptFieldsFor(businessType);
  const pinnedBusinessPeriod = isT80Task ? task.t80Execution?.businessPeriod || '' : '';
  const receiptValues = pinnedBusinessPeriod ? { ...receipt, period: pinnedBusinessPeriod } : receipt;
  const stateReadOnly = !isT80Task
    && Boolean(item.taskState && item.taskState.projectionStatus !== 'v2_active');
  const legacyReceiptRequired = !isT80Task
    && ['manual_executing', 'receipt_rejected'].includes(task.status);
  const t80ReceiptReady = isT80ReceiptReady(task, bootstrap.currentUser.id);
  const receiptRequired = legacyReceiptRequired || t80ReceiptReady;
  const t80ReceiptRecorded = Boolean(
    isT80Task
    && evidence
    && task.t80Execution?.state.receiptId === evidence.id
    && !task.t80Execution.state.execution?.receiptReviewedBy
  );
  const t80ReceiptReviewCompleted = Boolean(
    isT80Task && task.t80Execution?.state.execution?.receiptReviewedBy
  );
  const receiptReviewRequired = t80ReceiptRecorded
    || (!isT80Task && Boolean(
      evidence && ['receipt_uploaded', 'receipt_reviewing'].includes(task.status)
    ));
  const reviewDecisionForSubmission = isT80Task ? 'approve' : reviewDecision;
  const evidenceReceiptFileRefs = evidence?.receiptFileRefs || [];
  const t80ReviewEvidenceReadable = Boolean(
    !isT80Task
    || (evidence?.externalSystem
      && evidence.externalTaskId
      && evidence.executedAt
      && evidence.receiptSummary
      && Object.keys(evidence.receiptSummary).length
      && evidenceReceiptFileRefs.length)
  );
  const allT80ReceiptAttachmentsInspected = Boolean(
    !isT80Task
    || (evidenceReceiptFileRefs.length
      && evidenceReceiptFileRefs.every((id) => inspectedReceiptAttachmentIds.includes(id)))
  );
  const externalSystemInput = receipt.externalSystem ?? defaultExternalSystem(businessType);
  const effectiveExternalSystem = externalSystemInput.trim();
  const externalTaskId = receipt.externalTaskId?.trim() || '';
  const missingReceiptField = (isT80Task && (!effectiveExternalSystem || !externalTaskId))
    || receiptFields.some((field) => !receiptValues[field.key]?.trim())
    || (businessType === 'bookkeeping' && !ledgerBalanced)
    || ((isT80Task || businessType !== 'bookkeeping') && !receiptFile)
    || (isT80Task && !legalEffectConfirmed);

  async function submitReceipt() {
    if (missingReceiptField) return;
    await runAction(async () => {
      let receiptFileRefs: string[] = [];
      if (receiptFile) {
        const uploaded = await uploadCustomerAttachment(receiptFile, taskSessionId, setUploadProgress, {
          purpose: 'execution_receipt',
          taskId,
          idempotencyKey: `receipt-file:${taskId}:${version}`
        });
        if (!uploaded.attachment?.id) throw new Error('回执附件上传失败。');
        receiptFileRefs = [uploaded.attachment.id];
      }
      return uploadAgencyManualReceipt({
        taskId,
        version,
        businessType,
        businessId: taskId,
        externalSystem: effectiveExternalSystem,
        externalTaskId,
        businessResult: 'succeeded',
        legalEffect: isT80Task ? legalEffectConfirmed : false,
        executedAt: new Date().toISOString(),
        receiptSummary: receiptSummaryFor(businessType, receiptValues, ledgerBalanced),
        receiptFileRefs,
        idempotencyKey: `manual-receipt:${taskId}:${version}`
      });
    }, '办理回执已上传，等待确认。');
  }

  return (
    <div className="space-y-5 pt-5">
      <section>
        <h3 className="text-sm font-semibold text-ink">任务内容</h3>
        <dl className="mt-3 grid gap-x-5 gap-y-4 border-y border-line py-4 text-sm sm:grid-cols-2">
          {serviceFactDetails(item, task).map((detail) => <Fact key={detail.label} label={detail.label} value={detail.value} />)}
          <Fact label="下一步" value={item.nextAction} />
        </dl>
      </section>

      {stateReadOnly ? (
        <section className="operator-state-readonly-notice">
          <strong>请先核验任务状态</strong>
          <p>风险动作和正式结果尚未确认，本页面暂不提供继续办理操作。</p>
        </section>
      ) : null}

      {!stateReadOnly && !isT80Task && (task.status === 'created' || (!isV2Task && task.status === 'processing')) ? (
        <section>
          <h3 className="text-sm font-semibold text-ink">任务确认</h3>
          <Field label="处理意见" className="mt-3"><textarea rows={3} maxLength={500} value={comment} onChange={(event) => setComment(event.target.value)} /></Field>
          <div className="mt-3 flex flex-wrap gap-2">
            {task.status === 'created' ? <button type="button" data-action="tax-task-collect" className="rounded-md border border-line px-4 py-2 text-sm font-semibold text-slate-700" disabled={busy} onClick={() => void runAction(() => updateAgencyTaxTask(task.id, 'collect', comment.trim(), version), '任务已进入资料收集。')}>收集资料</button> : null}
            {!isV2Task ? <button type="button" data-action="tax-task-approve" className={primaryButtonClass} disabled={busy || !comment.trim()} onClick={() => void runAction(() => updateAgencyTaxTask(task.id, 'approve', comment.trim(), version), '任务已确认，等待办理。')}>确认进入办理</button> : null}
          </div>
        </section>
      ) : null}

      {!stateReadOnly && !isT80Task && task.status === 'approved_pending_manual_execution' ? (
        <section>
          <h3 className="text-sm font-semibold text-ink">人工办理</h3>
          <p className="mt-2 text-sm text-muted">开始后请在外部业务系统人工办理，系统不会自动开票、申报或入账。</p>
          <button type="button" data-action="manual-execution-start" className={`${primaryButtonClass} mt-3`} disabled={busy} onClick={() => void runAction(() => startAgencyManualExecution(task.id, version), '已开始人工办理。')}>开始人工办理</button>
        </section>
      ) : null}

      {!stateReadOnly && receiptRequired ? (
        <section>
          <h3 className="text-sm font-semibold text-ink">办理回执</h3>
          <div className="mt-3 grid gap-3 sm:grid-cols-2">
            <Field label="外部系统（必填）"><input required value={externalSystemInput} onChange={(event) => setReceipt({ ...receipt, externalSystem: event.target.value })} /></Field>
            <Field label="外部业务编号（必填）"><input required value={receipt.externalTaskId || ''} onChange={(event) => setReceipt({ ...receipt, externalTaskId: event.target.value })} /></Field>
            {receiptFields.map((field) => {
              const periodPinned = field.key === 'period' && Boolean(pinnedBusinessPeriod);
              return (
                <Field key={field.key} label={field.label}>
                  <input
                    type={field.type}
                    inputMode={field.type === 'number' ? 'numeric' : undefined}
                    value={receiptValues[field.key] || ''}
                    readOnly={periodPinned}
                    onChange={(event) => setReceipt({ ...receipt, [field.key]: event.target.value })}
                  />
                </Field>
              );
            })}
          </div>
          {businessType === 'bookkeeping' ? (
            <label className="mt-3 flex items-center gap-2 text-sm text-slate-700"><input type="checkbox" checked={ledgerBalanced} onChange={(event) => setLedgerBalanced(event.target.checked)} />总账借贷已平衡</label>
          ) : null}
          {isT80Task || businessType !== 'bookkeeping' ? (
            <label className="mt-3 block text-sm text-slate-700">回执附件<input className="mt-2 block w-full text-sm" type="file" accept="application/pdf,image/png,image/jpeg" onChange={(event) => setReceiptFile(event.target.files?.[0])} /></label>
          ) : null}
          {isT80Task ? (
            <label className="mt-3 flex items-start gap-2 text-sm text-slate-700">
              <input
                className="mt-1"
                type="checkbox"
                checked={legalEffectConfirmed}
                onChange={(event) => setLegalEffectConfirmed(event.target.checked)}
              />
              <span>已核对并确认该回执产生真实法律/业务效果</span>
            </label>
          ) : null}
          {uploadProgress > 0 && uploadProgress < 100 ? <p className="mt-2 text-xs text-muted">附件上传 {uploadProgress}%</p> : null}
          <button type="button" data-action="manual-receipt-submit" className={`${primaryButtonClass} mt-4`} disabled={busy || missingReceiptField} onClick={() => void submitReceipt()}>提交回执复核</button>
        </section>
      ) : null}

      {!stateReadOnly && evidence && receiptReviewRequired ? (
        <section>
          <h3 className="text-sm font-semibold text-ink">回执确认</h3>
          {isT80Task ? (
            <div className="mt-3 space-y-3 rounded-md border border-line bg-slate-50 p-3 text-sm text-slate-700">
              <div>
                <strong>请确认回执内容</strong>
                <p className="mt-1">单人机构可由当前负责人确认；多人机构可按内部分工指定确认人。</p>
              </div>
              <dl data-testid="t80-receipt-review-evidence" className="grid gap-2 sm:grid-cols-2">
                <Fact label="经办人" value={evidence.operatorUserId || '未记录'} />
                <Fact label="办理时间" value={formatDateTime(evidence.executedAt || '')} />
                <Fact label="外部系统" value={evidence.externalSystem || '未记录'} />
                <Fact label="外部业务编号" value={evidence.externalTaskId || '未记录'} />
                {Object.entries(evidence.receiptSummary || {}).map(([key, value]) => (
                  <Fact key={key} label={receiptEvidenceLabel(key)} value={formatReceiptEvidenceValue(value)} />
                ))}
              </dl>
              <div>
                <strong>回执附件</strong>
                {evidenceReceiptFileRefs.length ? (
                  <div className="mt-2 flex flex-wrap gap-2">
                    {evidenceReceiptFileRefs.map((attachmentId, index) => {
                      const inspected = inspectedReceiptAttachmentIds.includes(attachmentId);
                      return (
                        <button
                          key={attachmentId}
                          type="button"
                          className={segmentButtonClass(inspected, true)}
                          disabled={busy}
                          onClick={() => void runAction(async () => {
                            await downloadCustomerAttachment(attachmentId, `T80-回执附件-${index + 1}`);
                            setInspectedReceiptAttachmentIds((current) => (
                              current.includes(attachmentId) ? current : [...current, attachmentId]
                            ));
                          }, '回执附件已下载，请核对后再提交复核。')}
                        >{inspected ? '已查看' : '查看'}附件 {index + 1}</button>
                      );
                    })}
                  </div>
                ) : <p className="mt-1 text-risk">未加载可复核的回执附件，已禁止通过。</p>}
              </div>
            </div>
          ) : (
            <div className="mt-3 grid grid-cols-2 rounded-md border border-line p-1">
              <button type="button" className={segmentButtonClass(reviewDecision === 'approve')} onClick={() => setReviewDecision('approve')}>通过</button>
              {!isT80Task ? <button type="button" className={segmentButtonClass(reviewDecision === 'reject', true)} onClick={() => setReviewDecision('reject')}>驳回</button> : null}
            </div>
          )}
          <Field label="确认说明" className="mt-3"><textarea rows={3} value={comment} onChange={(event) => setComment(event.target.value)} /></Field>
          <button type="button" data-action="manual-receipt-review" className={`${primaryButtonClass} mt-3`} disabled={busy || !comment.trim() || !t80ReviewEvidenceReadable || !allT80ReceiptAttachmentsInspected} onClick={() => void runAction(() => reviewAgencyManualReceipt({ taskId: task.id, version, evidenceId: evidence.id, decision: reviewDecisionForSubmission, comment: comment.trim(), failureReason: reviewDecisionForSubmission === 'reject' ? comment.trim() : '', idempotencyKey: `manual-review:${evidence.id}:${evidence.version || 1}:${reviewDecisionForSubmission}` }), reviewDecisionForSubmission === 'approve' ? '回执已确认，等待企业客户确认结果。' : '回执已驳回，等待重新上传。')}>确认回执</button>
        </section>
      ) : null}

      {!stateReadOnly && (task.status === 'completed_with_evidence' || t80ReceiptReviewCompleted) ? <p className="text-sm text-muted">回执已确认，等待企业客户确认结果。</p> : null}
    </div>
  );
}

function ExecutionCorrectionPanel({
  item,
  bootstrap,
  busy,
  runAction
}: {
  item: QueueItem;
  bootstrap: AgencyBootstrap;
  busy: boolean;
  runAction: (action: () => Promise<unknown>, message: string) => Promise<void>;
}) {
  const attempt = bootstrap.businessExecutionAttempts.find((entry) => entry.id === item.sourceId);
  const [reason, setReason] = useState('');
  const [providerEvidenceReference, setProviderEvidenceReference] = useState('');
  const [outcome, setOutcome] = useState<'succeeded' | 'failed'>('succeeded');

  useEffect(() => {
    setReason('');
    setProviderEvidenceReference('');
    setOutcome('succeeded');
  }, [attempt?.id, attempt?.status, attempt?.version]);

  if (!attempt) return <EmptyState title="异常执行事项已不存在" detail="请刷新事项队列。" />;
  const currentAttempt = attempt;

  const cancellable = ['created', 'pending_customer_confirmation', 'submitted', 'pending_review', 'queued', 'approved']
    .includes(currentAttempt.status) && !currentAttempt.externalApiCalled;
  const canOpenReconciliation = currentAttempt.status === 'unknown';
  const canResolveReconciliation = currentAttempt.status === 'manual_reconciliation_required';
  const events = bootstrap.executionAttemptEvents
    .filter((event) => event.executionAttemptId === currentAttempt.id)
    .slice()
    .reverse();
  const reconciliation = bootstrap.reconciliationRecords
    .find((record) => record.executionAttemptId === currentAttempt.id);

  function cancelExecution() {
    if (!globalThis.confirm('确认撤销该待执行事项？仅允许在外部服务尚未开始时撤销，操作会被完整记录。')) return;
    void runAction(
      () => cancelOperatorExecution(currentAttempt.id),
      '待执行事项已撤销并留痕。'
    );
  }

  function openReconciliation() {
    if (!reason.trim()) return;
    if (!globalThis.confirm('确认转人工核对？系统不会假定外部办理成功，需核对真实回执后才能确认最终结果。')) return;
    void runAction(
      () => requireOperatorExecutionReconciliation(currentAttempt.id, reason.trim()),
      '事项已转人工核对，等待录入真实核对结果。'
    );
  }

  function resolveReconciliation() {
    if (!reason.trim() || !providerEvidenceReference.trim()) return;
    const resultLabel = outcome === 'succeeded' ? '办理成功' : '办理失败';
    if (!globalThis.confirm(`确认核对结果为“${resultLabel}”？该结论将依据所填回执编号留痕，提交后不能在此页面直接改写。`)) return;
    void runAction(
      () => reconcileOperatorExecution({
        executionAttemptId: currentAttempt.id,
        outcome,
        providerEvidenceReference: providerEvidenceReference.trim(),
        comment: reason.trim()
      }),
      `人工核对结果已确认为${resultLabel}并留痕。`
    );
  }

  return (
    <div className="operator-execution-correction">
      <section className="operator-result-boundary">
        <strong>外部状态必须以真实回执为准</strong>
        <span>状态未知时不会自动判断成功，也不会写入客户正式账务。</span>
      </section>

      <section className="operator-result-section">
        <div className="operator-section-heading">
          <strong>办理状态</strong>
          <span>{executionResultStatusLabel(attempt)}</span>
        </div>
        <dl className="operator-result-facts">
          <Fact label="业务类型" value={executionBusinessTypeLabel(attempt.businessType)} />
          <Fact label="办理方式" value={executionModeLabel(attempt.mode)} />
          <Fact label="外部提交" value={attempt.externalApiCalled ? '已发起，禁止直接撤销' : '尚未发起'} />
          <Fact label="当前责任" value={executionResponsibility(attempt.status)} />
          <Fact label="异常说明" value={attempt.errorMessage || executionErrorLabel(attempt.errorCode)} />
        </dl>
      </section>

      {cancellable ? (
        <section className="operator-result-section">
          <div className="operator-section-heading">
            <strong>撤销待执行事项</strong>
            <span>仅限外部服务开始前</span>
          </div>
          <p className="operator-result-copy">撤销后本次执行不会继续推进，原审批与操作记录仍会保留。</p>
          <button
            type="button"
            className="operator-danger-button"
            disabled={busy}
            onClick={cancelExecution}
          >
            撤销待执行事项
          </button>
        </section>
      ) : null}

      {canOpenReconciliation ? (
        <section className="operator-result-section">
          <div className="operator-section-heading">
            <strong>转人工核对</strong>
            <span>状态未知</span>
          </div>
          <Field label="需要核对的原因">
            <textarea
              rows={3}
              maxLength={300}
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              placeholder="例如：外部系统已受理，但未返回明确结果"
            />
          </Field>
          <button
            type="button"
            className={primaryButtonClass}
            disabled={busy || !reason.trim()}
            onClick={openReconciliation}
          >
            转人工核对
          </button>
        </section>
      ) : null}

      {canResolveReconciliation ? (
        <section className="operator-result-section">
          <div className="operator-section-heading">
            <strong>确认核对结果</strong>
            <span>需提供真实依据</span>
          </div>
          <div className="operator-reconciliation-options" aria-label="人工核对结果">
            <button type="button" className={segmentButtonClass(outcome === 'succeeded')} onClick={() => setOutcome('succeeded')}>确认办理成功</button>
            <button type="button" className={segmentButtonClass(outcome === 'failed', true)} onClick={() => setOutcome('failed')}>确认办理失败</button>
          </div>
          <Field label="外部回执或业务编号">
            <input
              value={providerEvidenceReference}
              maxLength={160}
              onChange={(event) => setProviderEvidenceReference(event.target.value)}
              placeholder="填写可核对的回执号、流水号或业务编号"
            />
          </Field>
          <Field label="核对说明">
            <textarea
              rows={3}
              maxLength={300}
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              placeholder="说明核对渠道和判断依据"
            />
          </Field>
          <button
            type="button"
            className={primaryButtonClass}
            disabled={busy || !reason.trim() || !providerEvidenceReference.trim()}
            onClick={resolveReconciliation}
          >
            确认核对结果
          </button>
        </section>
      ) : null}

      {reconciliation ? (
        <section className="operator-result-section">
          <div className="operator-section-heading">
            <strong>最终核对记录</strong>
            <span>{reconciliation.outcome === 'succeeded' ? '办理成功' : '办理失败'}</span>
          </div>
          <dl className="operator-result-facts">
            <Fact label="回执或业务编号" value={reconciliation.providerEvidenceReference || '未提供'} />
            <Fact label="核对说明" value={reconciliation.comment || '未提供'} />
            <Fact label="核对人员" value={userNameById(bootstrap, reconciliation.actorUserId || '')} />
          </dl>
        </section>
      ) : null}

      <details className="operator-result-section operator-history-details">
        <summary>
          <strong>状态记录</strong>
          <span>{events.length} 项</span>
        </summary>
        {events.length ? (
          <div className="operator-result-history">
            {events.map((event) => (
              <div key={event.id}>
                <strong>{executionStatusLabel(event.toState)}</strong>
                <span>{event.details?.reason ? executionReasonLabel(event.details.reason) : '状态已更新'}</span>
                <small>{event.actorUserId ? userNameById(bootstrap, event.actorUserId) : '系统'}</small>
              </div>
            ))}
          </div>
        ) : <p className="operator-result-copy">暂无状态记录。</p>}
      </details>
    </div>
  );
}

function TicketPanel({
  item,
  bootstrap,
  busy,
  runAction
}: {
  item: QueueItem;
  bootstrap: AgencyBootstrap;
  busy: boolean;
  runAction: (action: () => Promise<unknown>, message: string) => Promise<void>;
}) {
  const ticket = bootstrap.tickets.find((entry) => entry.id === item.sourceId);
  const team = bootstrap.users.filter(isBackendAgencyStaff);
  const [reply, setReply] = useState('');
  const [comment, setComment] = useState('');
  const [assigneeId, setAssigneeId] = useState(ticket?.assignedTo || '');
  const [changingAssignee, setChangingAssignee] = useState(false);

  useEffect(() => {
    setReply('');
    setComment('');
    setAssigneeId(ticket?.assignedTo || '');
    setChangingAssignee(false);
  }, [ticket?.id, ticket?.version, ticket?.assignedTo]);

  if (!ticket) return <EmptyState title="工单已不存在" detail="请刷新事项队列。" />;
  const ticketId = ticket.id;
  const ticketVersion = ticket.version || 1;
  const canAssign = canAssignBackendTicket(bootstrap.currentUser);
  const canProcess = canProcessBackendTicket(bootstrap.currentUser, ticket);
  const replyable = canProcess && ['open', 'in_progress'].includes(ticket.status);
  const session = bootstrap.sessions.find((entry) => entry.id === ticket.sessionId);
  const latestCustomerMessage = [...(session?.messages || [])].reverse().find((message) => message.role.startsWith('user'));
  const assigneeName = team.find((member) => member.id === ticket.assignedTo)?.name || item.owner;

  function assignTo(assignedTo: string, successMessage: string) {
    return runAction(
      () => assignAgencyTicket(ticketId, assignedTo, ticketVersion),
      successMessage
    );
  }

  function transition(toStatus: string, successMessage: string) {
    return runAction(
      () => transitionAgencyTicket(ticketId, toStatus, ticketVersion, comment.trim()),
      successMessage
    );
  }

  return (
    <div className="space-y-5 pt-5">
      <section className="operator-ticket-context">
        <div>
          <p>客户诉求</p>
          <strong>{customerMessageSummary(ticket.reason || latestCustomerMessage?.content || item.title)}</strong>
        </div>
        <div className="operator-ticket-owner">
          <p>负责人</p>
          <strong>{assigneeName || '待接单'}</strong>
          {canAssign ? (
            <button type="button" onClick={() => setChangingAssignee((value) => !value)}>
              {changingAssignee ? '取消更换' : '更换负责人'}
            </button>
          ) : null}
        </div>
        {changingAssignee ? (
          <div className="operator-ticket-transfer">
            <select value={assigneeId} onChange={(event) => setAssigneeId(event.target.value)}>
              <option value="">请选择负责人</option>
              {team.map((member) => <option key={member.id} value={member.id}>{member.name}</option>)}
            </select>
            <button type="button" data-action="ticket-transfer" className={primaryButtonClass} disabled={busy || !assigneeId || assigneeId === ticket.assignedTo} onClick={() => void assignTo(assigneeId, '负责人已更新。')}>确认更换</button>
          </div>
        ) : null}
      </section>

      {ticket.status === 'open' && ((!ticket.assignedTo && canAssign) || canProcess) ? (
        <section>
          <button type="button" data-action="ticket-start" className={primaryButtonClass} disabled={busy} onClick={() => void transition('in_progress', '工单已进入处理中。')}>开始处理</button>
        </section>
      ) : null}

      {replyable ? (
        <section className="operator-ticket-reply">
          <h3 className="text-sm font-semibold text-ink">最近沟通</h3>
          <div className="operator-conversation">
            <div data-speaker="user">
              <span>客户</span>
              <p>{customerMessageSummary(latestCustomerMessage?.content || ticket.reason)}</p>
            </div>
            <div data-speaker="assistant">
              <span>回复</span>
              <p>{ticket.lastReplyAt ? '已回复客户' : '尚未回复'}</p>
            </div>
          </div>
          <Field label="回复客户" className="mt-4">
            <textarea rows={3} maxLength={2000} value={reply} onChange={(event) => setReply(event.target.value)} />
          </Field>
          <div className="mt-3 flex justify-end">
            <button type="button" data-action="ticket-reply" className="operator-secondary-button" disabled={busy || !reply.trim()} onClick={() => void runAction(() => replyAgencyTicket(ticketId, ticketVersion, reply.trim()), '回复已发送给客户。')}>发送回复</button>
          </div>
        </section>
      ) : null}

      {canProcess ? (
        <section className="operator-ticket-advance">
          <h3 className="text-sm font-semibold text-ink">完成处理</h3>
          <p>处理顺序：发送回复 → 标记问题已解决 → 确认关闭并归档。</p>
          <Field label="处理备注" className="mt-3">
            <textarea rows={3} maxLength={500} value={comment} onChange={(event) => setComment(event.target.value)} />
          </Field>
          <div className="mt-3 flex flex-wrap gap-2">
            {ticket.status === 'in_progress' ? <button type="button" data-action="ticket-resolve" className={primaryButtonClass} disabled={busy || !comment.trim()} onClick={() => void transition('resolved', '工单已标记为已解决。')}>标记已解决</button> : null}
            {ticket.status === 'resolved' ? <button type="button" data-action="ticket-reopen" className="rounded-md border border-line px-4 py-2 text-sm font-semibold text-slate-700" disabled={busy || !comment.trim()} onClick={() => void transition('in_progress', '工单已重新进入处理中。')}>重新处理</button> : null}
            {ticket.status === 'resolved' ? <button type="button" data-action="ticket-close" className={primaryButtonClass} disabled={busy || !comment.trim()} onClick={() => void transition('closed', '工单已关闭。')}>关闭工单</button> : null}
          </div>
        </section>
      ) : null}

      {!canProcess && ticket.assignedTo ? <p className="text-sm text-muted">该工单由其他负责人处理。</p> : null}
      {ticket.status === 'closed' ? <p className="text-sm text-muted">工单已关闭，无可执行动作。</p> : null}
    </div>
  );
}

function AiArtifactPanel({
  item,
  artifact,
  bootstrap,
  busy,
  runAction
}: {
  item: QueueItem;
  artifact: OperatorAiArtifact | null;
  bootstrap: AgencyBootstrap;
  busy: boolean;
  runAction: (action: () => Promise<unknown>, message: string) => Promise<void>;
}) {
  const [comment, setComment] = useState('');

  useEffect(() => {
    setComment('');
  }, [artifact?.artifactId, artifact?.updatedAt]);

  if (!artifact) return <EmptyState title="AI 审核事项已不存在" detail="请刷新事项队列。" />;

  const currentArtifact = artifact;
  const isReviewable = ['draft', 'risk_hint', 'pending_review', 'authorized_instruction'].includes(artifact.status);
  const payloadFacts = artifactPayloadFacts(artifact.outputPayload);
  const resultLayers = artifact.resultLayers?.length
    ? artifact.resultLayers
    : [legacyResultLayerForArtifact(artifact)];
  const requiresComment = (decision: 'approve' | 'reject' | 'handoff') => decision !== 'approve';

  async function submitDecision(decision: 'approve' | 'reject' | 'handoff') {
    if (requiresComment(decision) && !comment.trim()) return;
    const confirmation = {
      approve: currentArtifact.riskLevel === 'L3'
        ? '确认采纳这项高风险 AI 建议？采纳只形成审核结论，不会直接执行正式财税操作。'
        : '确认采纳这项 AI 建议？采纳只形成审核结论，不会直接执行正式财税操作。',
      reject: '确认退回修改？系统会记录审核意见和操作人。',
      handoff: '确认转人工处理？该事项将停止自动推进并保留当前依据。'
    }[decision];
    if (!globalThis.confirm(confirmation)) return;

    if (decision === 'approve') {
      await runAction(() => reviewOperatorAiArtifact({
        artifactId: currentArtifact.artifactId,
        decision: 'approve',
        comment: comment.trim()
      }), 'AI 建议已采纳并留痕，尚未形成正式执行结果。');
      return;
    }
    if (decision === 'reject') {
      await runAction(() => reviewOperatorAiArtifact({
        artifactId: currentArtifact.artifactId,
        decision: 'reject',
        comment: comment.trim()
      }), 'AI 建议已退回修改并留痕。');
      return;
    }
    await runAction(() => reviewOperatorAiArtifact({
      artifactId: currentArtifact.artifactId,
      decision: 'handoff',
      comment: comment.trim()
    }), '事项已转人工处理并保留审核依据。');
  }

  return (
    <div className="operator-ai-artifact-panel">
      <ResultLayerView
        artifact={artifact}
        layers={resultLayers}
        resolveActorName={(actorId) => actorId ? userNameById(bootstrap, actorId) : '系统留痕'}
      />

      <div className="operator-artifact-grid">
        <section className="operator-artifact-section operator-artifact-result">
          <div className="operator-section-heading">
            <strong>建议内容</strong>
            <span>{artifactOutputTypeLabel(artifact.outputType)}</span>
          </div>
          <h3>{artifact.title || item.title}</h3>
          <p>{artifact.summary || '系统已生成结构化建议，等待人工核对。'}</p>
          {payloadFacts.length ? (
            <dl className="operator-artifact-facts">
              {payloadFacts.map((fact) => (
                <div key={fact.label}>
                  <dt>{fact.label}</dt>
                  <dd>{fact.value}</dd>
                </div>
              ))}
            </dl>
          ) : (
            <p className="operator-artifact-empty-copy">暂无可直接展示的结构化字段，请结合原始资料判断。</p>
          )}
        </section>

        <section className="operator-artifact-section operator-artifact-review">
          <div className="operator-section-heading">
            <strong>建议确认</strong>
            <span>{statusLabel(artifact.status)}</span>
          </div>
          <dl className="operator-artifact-review-facts">
            <Fact label="风险等级" value={riskLevelLabel(artifact.riskLevel)} />
            <Fact label="参考置信度" value={formatConfidence(artifact.confidenceBasisPoints)} />
            <Fact label="当前负责人" value={bootstrap.currentUser.name} />
          </dl>

          {isReviewable ? (
            <>
              <Field label="处理说明">
                <textarea
                  rows={4}
                  maxLength={500}
                  value={comment}
                  onChange={(event) => setComment(event.target.value)}
                  placeholder="退回修改或转人工处理时必须填写原因"
                />
              </Field>
              <div className="operator-artifact-actions">
                <button
                  type="button"
                  className={primaryButtonClass}
                  disabled={busy}
                  onClick={() => void submitDecision('approve')}
                >
                  采纳建议
                </button>
                <button
                  type="button"
                  className="operator-secondary-button"
                  disabled={busy || !comment.trim()}
                  onClick={() => void submitDecision('reject')}
                >
                  退回修改
                </button>
                <button
                  type="button"
                  className="operator-secondary-button"
                  disabled={busy || !comment.trim()}
                  onClick={() => void submitDecision('handoff')}
                >
                  转人工处理
                </button>
              </div>
            </>
          ) : (
            <div className="operator-artifact-reviewed">
              <strong>{artifactReviewResultLabel(artifact.reviewStatus)}</strong>
              <p>{artifact.reviewComment || '处理结果已记录。'}</p>
              <span>{artifact.reviewerId ? `确认人：${userNameById(bootstrap, artifact.reviewerId)}` : '无需再次确认'}</span>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

function SuggestionPanel({
  item,
  bootstrap,
  bookFacts,
  busy,
  runAction
}: {
  item: QueueItem;
  bootstrap: AgencyBootstrap;
  bookFacts: AccountingBookFacts | null;
  busy: boolean;
  runAction: (action: () => Promise<unknown>, message: string) => Promise<void>;
}) {
  const suggestion = bootstrap.voucherDrafts.find((draft) => draft.id === item.sourceId);
  const document = suggestion
    ? bootstrap.bookkeepingDocuments.find((entry) => entry.id === suggestion.documentId)
    : null;
  const ocr = suggestion
    ? bootstrap.bookkeepingOcrResults.find((entry) => entry.id === suggestion.ocrResultId)
    : null;
  const [decision, setDecision] = useState<'adopt' | 'modify' | 'reject'>('adopt');
  const [comment, setComment] = useState('');
  const [form, setForm] = useState<VoucherForm>(() => voucherFormFromSuggestion(suggestion));
  const [checkedItems, setCheckedItems] = useState<string[]>([]);
  const [editing, setEditing] = useState(false);

  useEffect(() => {
    setDecision('adopt');
    setComment('');
    setForm(voucherFormFromSuggestion(suggestion));
    setCheckedItems([]);
    setEditing(false);
  }, [suggestion?.id, suggestion?.version]);

  if (!suggestion) return <EmptyState title="AI 建议已不存在" detail="请刷新事项队列。" />;
  const currentSuggestion = suggestion;
  const validation = validateVoucherForm(form);
  const accountBook = bookFacts?.accountBook;

  async function submit() {
    if (!canSubmit) return;
    const amounts = voucherAmounts(form);
    await runAction(() => decideBookkeepingSuggestion({
      voucherDraftId: currentSuggestion.id,
      version: currentSuggestion.version,
      decision,
      comment: comment.trim() || (decision === 'adopt' ? '采纳 AI 建议并提交主管复核' : '修改后采纳并提交主管复核'),
      accountBookId: accountBook?.accountBookId,
      period: form.occurredAt.slice(0, 7),
      occurredAt: form.occurredAt,
      summary: form.summary,
      idempotencyKey: decision === 'reject' ? undefined : `bookkeeping:${currentSuggestion.id}:${currentSuggestion.version}:${decision}`,
      patch: decision === 'modify' ? {
        summary: form.summary,
        debitAccount: form.debitAccountName,
        creditAccount: form.creditAccountName,
        amountCents: amounts.debitCents,
        taxAmountCents: amounts.taxCents,
        occurredAt: form.occurredAt
      } : undefined,
      lines: decision === 'reject' ? undefined : voucherLines(form)
    }), decision === 'reject' ? 'AI 建议已驳回并留痕。' : '已提交主管审核，当前状态为待主管审核。');
  }

  const reviewer = independentReviewerName(bootstrap);
  const checkItems = [
    {
      id: 'recognition',
      title: `AI 识别结果 · 置信度 ${formatConfidence(ocr?.confidenceBasisPoints)}`,
      detail: document?.fileName ? `原始附件：${document.fileName}` : '原始资料尚未关联附件'
    },
    {
      id: 'voucher',
      title: '凭证科目与借贷金额核对',
      detail: `${form.debitAccountName || '借方科目待确认'} / ${form.creditAccountName || '贷方科目待确认'}`
    }
  ];
  const reviewComplete = checkedItems.length === checkItems.length;
  const canSubmit = decision === 'reject'
    ? Boolean(comment.trim())
    : Boolean(reviewComplete && accountBook && !validation);
  const submitBlockedReason = busy
    ? '正在提交，请稍候'
    : decision === 'reject' && !comment.trim()
      ? '请填写退回原因'
      : decision !== 'reject' && !reviewComplete
        ? `仍有 ${checkItems.length - checkedItems.length} 项待标记核对`
        : decision !== 'reject' && !accountBook
          ? '当前企业尚未关联可入账账套'
          : decision !== 'reject' && validation
            ? validation
            : '';
  const reviewProgressText = checkedItems.length < checkItems.length
    ? `仍有 ${checkItems.length - checkedItems.length} 项待标记核对`
    : '核对项已全部标记';

  function toggleChecked(id: string) {
    setCheckedItems((items) => items.includes(id)
      ? items.filter((itemId) => itemId !== id)
      : [...items, id]);
  }

  function chooseDecision(value: 'adopt' | 'modify' | 'reject') {
    setDecision(value);
    if (value === 'adopt') setComment('');
    if (value === 'modify') setEditing(true);
  }

  const decisionReasonPresets = decision === 'adopt' ? [] : reviewDecisionReasonPresets[decision];

  return (
    <div className="operator-ai-review-panel">
      <div className="operator-review-main">
        <section className="operator-check-section">
          <div className="operator-section-heading">
            <strong>待我核对</strong>
            <span>{checkedItems.length} / {checkItems.length} 已核对</span>
          </div>
          <div className="operator-check-list">
            {checkItems.map((check) => {
              const checked = checkedItems.includes(check.id);
              return (
                <div className="operator-check-item" key={check.id}>
                  <div>
                    <strong>{check.title}</strong>
                    <span>{check.detail}</span>
                  </div>
                  <button type="button" data-checked={checked} onClick={() => toggleChecked(check.id)}>
                    {checked ? '已核对' : '标记已核对'}
                  </button>
                </div>
              );
            })}
          </div>
        </section>

        <section className="operator-decision-section">
          <div className="operator-section-heading">
            <strong>审核结论</strong>
          </div>
          <div className="operator-ai-suggestion">
            <strong>AI 建议</strong>
            <p>{form.summary || '系统已完成资料识别并生成待审核凭证建议。'}</p>
            <span>依据：原始资料、识别结果、历史账套数据</span>
          </div>
          <div className="operator-human-decision" data-selection-first="operator-review-decision">
            <strong>处理结论</strong>
            <div className="operator-decision-options">
              {([
                ['adopt', '采纳建议'],
                ['modify', '修改后采纳'],
                ['reject', '退回资料']
              ] as const).map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  data-action={`suggestion-${value}`}
                  data-selected={decision === value}
                  onClick={() => chooseDecision(value)}
                  disabled={busy}
                >
                  {label}
                </button>
              ))}
            </div>
            {decision !== 'adopt' ? (
              <div>
                <WorkspaceChoicePresets
                  label={decision === 'reject' ? '选择退回原因' : '选择修改说明'}
                  value={decisionReasonPresets.some((preset) => preset.value === comment) ? comment : ''}
                  options={decisionReasonPresets}
                  onChange={setComment}
                  testId="operator-review-reason-presets"
                />
                <details className="workspace-selection-custom">
                  <summary>补充其他说明</summary>
                  <textarea
                    className="operator-review-input"
                    aria-label={decision === 'reject' ? '驳回原因' : '复核备注'}
                    placeholder="只补充预设未覆盖的事实"
                    value={comment}
                    onChange={(event) => setComment(event.target.value)}
                  />
                </details>
              </div>
            ) : null}
          </div>
        </section>
      </div>

      <dl className="operator-compact-facts">
        <Fact label="影响期间" value={item.period} />
        <Fact label="资料完整度" value={`${formatConfidence(ocr?.confidenceBasisPoints)} · ${checkItems.length - checkedItems.length} 项待确认`} />
        <Fact label="外部办理授权" value="执行前核验" />
        <Fact label="确认人" value={reviewer} />
      </dl>

      <WorkspaceCommitDock
        className="operator-review-actions"
        eyebrow="结果确认"
        title={`已核对 ${checkedItems.length} / ${checkItems.length} 项`}
        detail={submitBlockedReason || reviewProgressText}
        stateLabel={busy ? '提交中' : canSubmit ? '可以提交' : '尚未就绪'}
        stateTone={busy || !canSubmit ? 'warning' : 'success'}
        secondaryAction={{
          label: '退回补充资料',
          danger: true,
          disabled: busy,
          disabledReason: '当前正在提交',
          onClick: () => chooseDecision('reject')
        }}
        primaryAction={{
          label: busy ? '提交中...' : decision === 'reject' ? '确认退回资料' : '确认并继续',
          dataAction: editing ? undefined : 'suggestion-submit',
          disabled: busy || !canSubmit || editing,
          disabledReason: editing ? '请先完成或关闭人工修改' : submitBlockedReason,
          danger: decision === 'reject',
          onClick: () => void submit()
        }}
      />

      {editing ? (
        <div className="operator-editor-backdrop">
          <dialog open className="operator-editor-dialog" aria-labelledby="operator-editor-title">
            <div className="operator-editor-heading">
              <div>
                <p>人工修改</p>
                <h3 id="operator-editor-title">修改凭证建议后提交</h3>
              </div>
              <button type="button" onClick={() => { setEditing(false); setDecision('adopt'); }}>关闭</button>
            </div>
            <VoucherFormFields form={form} setForm={setForm} />
            {validation ? <p className="operator-validation-message">{validation}</p> : null}
            <div className="operator-editor-actions">
              <button type="button" onClick={() => { setEditing(false); setDecision('adopt'); }}>取消修改</button>
              <button
                type="button"
                data-action="suggestion-submit"
                className="operator-submit-button"
                disabled={busy || !canSubmit}
                onClick={() => void submit()}
              >
                {busy ? '提交中...' : '修改后提交主管复核'}
              </button>
            </div>
          </dialog>
        </div>
      ) : null}
    </div>
  );
}

function DraftReviewPanel({
  item,
  bookFacts,
  busy,
  runAction
}: {
  item: QueueItem;
  bookFacts: AccountingBookFacts | null;
  busy: boolean;
  runAction: (action: () => Promise<unknown>, message: string) => Promise<void>;
}) {
  const draft = bookFacts?.voucherDrafts.find((entry) => entry.voucherDraftId === item.sourceId) || null;
  const [decision, setDecision] = useState<'approve' | 'reject'>('approve');
  const [comment, setComment] = useState('');
  const [form, setForm] = useState<VoucherForm>(() => voucherFormFromAccountingDraft(draft));

  useEffect(() => {
    setDecision('approve');
    setComment('');
    setForm(voucherFormFromAccountingDraft(draft));
  }, [draft?.voucherDraftId, draft?.version]);

  if (!draft) return <EmptyState title="凭证草稿已不存在" detail="请刷新事项队列。" />;
  const currentDraft = draft;
  const events = bookFacts?.events.filter((event) => event.resourceId === draft.voucherDraftId) ?? [];
  const canReview = draft.allowedActions.includes('review');
  const canRequestPosting = draft.allowedActions.includes('request_posting');
  const canRevise = draft.allowedActions.includes('update') && draft.allowedActions.includes('submit_review');
  const validation = validateVoucherForm(form);

  async function reviseAndSubmit() {
    if (validation) return;
    await runAction(async () => {
      const updated = await updateAccountingDraft({
        voucherDraftId: currentDraft.voucherDraftId,
        version: currentDraft.version,
        period: form.occurredAt.slice(0, 7),
        occurredAt: form.occurredAt,
        summary: form.summary,
        lines: voucherLines(form)
      });
      return submitAccountingDraft({
        voucherDraftId: updated.voucherDraft.voucherDraftId,
        version: updated.voucherDraft.version
      });
    }, '修订已提交，当前状态为待主管审核。');
  }

  return (
    <div className="space-y-5 pt-5">
      <section>
        <div className="flex items-center justify-between gap-3">
          <h3 className="text-sm font-semibold text-ink">凭证分录</h3>
          <span className="text-xs text-muted">第 {draft.version} 次修改</span>
        </div>
        <VoucherLinesTable draft={draft} />
      </section>

      {canReview ? (
        <section className="border-t border-line pt-5">
          <h3 className="text-sm font-semibold text-ink">主管复核</h3>
          <div className="mt-3 grid grid-cols-2 rounded-md border border-line p-1">
            <button type="button" data-action="draft-approve" className={segmentButtonClass(decision === 'approve')} onClick={() => setDecision('approve')}>批准草稿</button>
            <button type="button" data-action="draft-reject" className={segmentButtonClass(decision === 'reject', true)} onClick={() => setDecision('reject')}>驳回草稿</button>
          </div>
          <Field label={decision === 'reject' ? '驳回原因' : '复核意见'} className="mt-3">
            <textarea rows={3} value={comment} onChange={(event) => setComment(event.target.value)} />
          </Field>
          <div className="mt-4 flex justify-end">
            <button
              type="button"
              data-action="draft-review-submit"
              className={primaryButtonClass}
              disabled={busy || (decision === 'reject' && !comment.trim())}
              onClick={() => void runAction(
                () => reviewAccountingDraft({ voucherDraftId: draft.voucherDraftId, version: draft.version, decision, comment }),
                decision === 'approve' ? '草稿已批准，尚未正式入账。' : '草稿已驳回，可修改后重新提交。'
              )}
            >
              {busy ? '处理中...' : '提交复核结果'}
            </button>
          </div>
        </section>
      ) : null}

      {!canReview && canRevise ? (
        <section className="border-t border-line pt-5">
          <h3 className="text-sm font-semibold text-ink">修改并重新提交</h3>
          <VoucherFormFields form={form} setForm={setForm} />
          {validation ? <p className="operator-validation-message mt-2 text-sm">{validation}</p> : null}
          <div className="mt-4 flex justify-end">
            <button type="button" className={primaryButtonClass} disabled={busy || Boolean(validation)} onClick={() => void reviseAndSubmit()}>
              {busy ? '提交中...' : '重新提交主管审核'}
            </button>
          </div>
        </section>
      ) : null}

      {!canReview && !canRevise && canRequestPosting ? (
        <section className="border-t border-line pt-5">
          <h3 className="text-sm font-semibold text-ink">正式入账申请</h3>
          <p className="mt-2 text-sm text-slate-600">将创建入账确认事项，不会立即写入正式凭证。</p>
          <div className="mt-4 flex justify-end">
            <button
              type="button"
              data-action="posting-request"
              className={primaryButtonClass}
              disabled={busy}
              onClick={() => void runAction(
                () => requestVoucherPosting({
                  voucherDraftId: draft.voucherDraftId,
                  idempotencyKey: `posting:${draft.voucherDraftId}:${draft.version}`,
                  approvalReason: '正式入账会写入凭证、总账和报表，需要在执行前确认'
                }),
                '正式入账申请已提交，等待执行前确认。'
              )}
            >
              发起入账审批
            </button>
          </div>
        </section>
      ) : null}

      {!canReview && !canRevise && !canRequestPosting ? (
        <p className="border-t border-line pt-5 text-sm text-muted">{draftStatusAction(draft)}</p>
      ) : null}

      <HistoryList title="审核历史" rows={events.map((event) => ({ id: event.eventId, action: event.action, actor: event.actorUserId, at: event.createdAt }))} />
    </div>
  );
}

function PostingPanel({
  item,
  bookFacts,
  busy,
  runAction
}: {
  item: QueueItem;
  bookFacts: AccountingBookFacts | null;
  busy: boolean;
  runAction: (action: () => Promise<unknown>, message: string) => Promise<void>;
}) {
  const request = bookFacts?.postingRequests.find((entry) => entry.approvalRequestId === item.sourceId) || null;
  const [decision, setDecision] = useState<'approve' | 'reject'>('approve');
  const [reason, setReason] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  if (!request) return <EmptyState title="入账审批已不存在" detail="请刷新事项队列。" />;

  return (
    <div className="space-y-5 pt-5">
      <section>
        <h3 className="text-sm font-semibold text-ink">影响范围</h3>
        <dl className="mt-3 grid grid-cols-2 gap-3 border-y border-line py-3 text-sm">
          <Fact label="风险等级" value={riskLevelLabel(request.businessCommand.riskLevel)} />
          <Fact label="办理状态" value={statusLabel(request.businessCommand.status)} />
          <Fact label="审批状态" value={statusLabel(request.status)} />
          <Fact label="凭证摘要" value={request.voucherDraft?.summary || '未关联'} />
        </dl>
      </section>

      {request.canReview ? (
        <section>
          <h3 className="text-sm font-semibold text-ink">执行前确认</h3>
          <div className="mt-3 grid grid-cols-2 rounded-md border border-line p-1">
            <button type="button" data-action="posting-approve" className={segmentButtonClass(decision === 'approve')} onClick={() => setDecision('approve')}>批准入账</button>
            <button type="button" data-action="posting-reject" className={segmentButtonClass(decision === 'reject', true)} onClick={() => setDecision('reject')}>拒绝入账</button>
          </div>
          <Field label="审批意见" className="mt-3">
            <textarea rows={3} value={reason} onChange={(event) => setReason(event.target.value)} />
          </Field>
          <div className="mt-4 flex justify-end">
            <button
              type="button"
              data-action="posting-review-submit"
              className={primaryButtonClass}
              disabled={busy || !reason.trim()}
              onClick={() => void runAction(
                () => reviewPostingRequest({ approvalRequestId: request.approvalRequestId, version: request.version, decision, reason }),
                decision === 'approve' ? '入账审批已批准，等待正式入账。' : '入账审批已拒绝。'
              )}
            >
              提交审批结果
            </button>
          </div>
        </section>
      ) : null}

      {!request.canReview && request.canPost ? (
        <section className="border-t border-line pt-5">
          <h3 className="text-sm font-semibold text-ink">正式入账</h3>
          <label className="operator-risk-confirm mt-3 flex items-start gap-3 rounded-md border p-3 text-sm">
            <input type="checkbox" className="mt-0.5 h-4 w-4" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} />
            <span>我已核对凭证分录和审批结果，确认写入正式凭证、总账并刷新报表。</span>
          </label>
          <div className="mt-4 flex justify-end">
            <button
              type="button"
              data-action="posting-confirm"
              className={primaryButtonClass}
              disabled={busy || !confirmed || !request.voucherDraft}
              onClick={() => {
                if (!window.confirm('确认将该凭证写入正式账务？入账后将同步更新总账和报表。')) return;
                void runAction(
                  () => postVoucher({
                    voucherDraftId: request.voucherDraft!.voucherDraftId,
                    businessCommandId: request.businessCommand.businessCommandId,
                    idempotencyKey: `post:${request.businessCommand.businessCommandId}`,
                    refreshReports: true
                  }),
                  '正式入账成功，凭证、总账和报表已刷新。'
                );
              }}
            >
              {busy ? '入账中...' : '确认正式入账'}
            </button>
          </div>
        </section>
      ) : null}

      {!request.canReview && !request.canPost ? (
        <p className="text-sm text-muted">当前审批状态没有可执行动作。</p>
      ) : null}
    </div>
  );
}

function ServiceFactPanel({ item, bootstrap }: { item: QueueItem; bootstrap: AgencyBootstrap }) {
  const fact = item.kind === 'ticket'
    ? bootstrap.tickets.find((entry) => entry.id === item.sourceId)
    : item.kind === 'case'
      ? bootstrap.businessCases.find((entry) => entry.id === item.sourceId)
      : bootstrap.taxTasks.find((entry) => entry.id === item.sourceId);
  const details = serviceFactDetails(item, fact);
  return (
    <div className="pt-5">
      <h3 className="text-sm font-semibold text-ink">事项内容</h3>
      <dl className="mt-3 grid gap-x-5 gap-y-4 rounded-md border border-line bg-slate-50 p-4 text-sm sm:grid-cols-2">
        {details.map((detail) => <Fact key={detail.label} label={detail.label} value={detail.value} />)}
      </dl>
      <p className="mt-3 text-sm text-muted">该事项的执行动作已合并到对应财税任务或客户工单。</p>
    </div>
  );
}

function BookPanel({
  bookFacts,
  bootstrap,
  busy,
  runAction
}: {
  bookFacts: AccountingBookFacts | null;
  bootstrap: AgencyBootstrap;
  busy: boolean;
  runAction: (action: () => Promise<unknown>, message: string) => Promise<void>;
}) {
  const [detail, setDetail] = useState<AccountingBookDetail | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!bookFacts) return;
    const controller = new AbortController();
    void loadAccountingBookDetail(
      bookFacts.accountBook,
      bookFacts.accountBook.currentPeriod || currentPeriod(),
      controller.signal
    ).then(setDetail).catch((cause) => {
      if (!controller.signal.aborted) setError(errorMessage(cause));
    });
    return () => controller.abort();
  }, [bookFacts]);
  if (!bookFacts) return <EmptyState title="未找到授权账套" />;
  return (
    <div className="space-y-5 pt-5">
      {error ? <MessageBar tone="error" message={error} onClose={() => setError('')} /> : null}
      <section>
        <h3 className="text-sm font-semibold text-ink">正式凭证</h3>
        <div className="mt-3 divide-y divide-line border-y border-line">
          {bookFacts.voucherEntries.length ? bookFacts.voucherEntries.map((entry) => (
            <div key={entry.voucherEntryId} className="flex items-center justify-between gap-3 py-3 text-sm">
              <span>{entry.voucherNo} · {entry.summary}</span>
              <span className="text-muted">{entry.period}</span>
            </div>
          )) : <p className="py-4 text-sm text-muted">当前期间暂无正式凭证。</p>}
        </div>
      </section>
      <section>
        <h3 className="text-sm font-semibold text-ink">总账</h3>
        <div className="mt-3 overflow-x-auto">
          <table className="min-w-full text-left text-sm">
            <thead className="text-xs text-muted"><tr><th className="py-2">科目</th><th>借方</th><th>贷方</th><th>余额</th></tr></thead>
            <tbody className="divide-y divide-line">
              {(detail?.ledger.generalLedger ?? []).map((row) => (
                <tr key={row.accountCode}><td className="py-2">{row.accountCode} {row.accountName}</td><td>{money(row.debitCents)}</td><td>{money(row.creditCents)}</td><td>{money(row.balanceCents)}</td></tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
      <AccountingResultChain
        bookFacts={bookFacts}
        bootstrap={bootstrap}
        busy={busy}
        detail={detail}
        setDetail={setDetail}
        runAction={runAction}
      />
    </div>
  );
}

function AccountingResultChain({
  bookFacts,
  bootstrap,
  busy,
  detail,
  setDetail,
  runAction
}: {
  bookFacts: AccountingBookFacts;
  bootstrap: AgencyBootstrap;
  busy: boolean;
  detail: AccountingBookDetail | null;
  setDetail: (detail: AccountingBookDetail) => void;
  runAction: (action: () => Promise<unknown>, message: string) => Promise<void>;
}) {
  const [filingPreparation, setFilingPreparation] = useState<AccountingFilingPreparation | null>(null);
  const [filingReceipt, setFilingReceipt] = useState<AccountingFilingReceipt | null>(null);
  const [receiptAttachmentId, setReceiptAttachmentId] = useState('');
  const [archiveNote, setArchiveNote] = useState('');
  const [selectedStatementType, setSelectedStatementType] = useState('balance_sheet');
  const period = bookFacts.accountBook.currentPeriod || currentPeriod();
  const scope = {
    enterpriseId: bookFacts.accountBook.enterpriseId,
    accountBookId: bookFacts.accountBook.accountBookId,
    period
  };
  const statements = Object.values(detail?.latestStatements ?? {});
  const selectedStatement = detail?.latestStatements[selectedStatementType] || statements[0] || null;
  const receiptAttachments = bootstrap.sessions
    .filter((session) => session.enterpriseId === bookFacts.accountBook.enterpriseId)
    .flatMap((session) => session.messages)
    .flatMap((message) => message.attachment ? [message.attachment] : [])
    .filter((attachment) => ['application/pdf', 'image/png', 'image/jpeg'].includes(attachment.mimeType || ''));

  useEffect(() => {
    setFilingPreparation(null);
    setFilingReceipt(null);
    setReceiptAttachmentId('');
    setArchiveNote('');
  }, [bookFacts.accountBook.accountBookId, period]);

  async function refreshDetail() {
    const next = await loadAccountingBookDetail(bookFacts.accountBook, period);
    setDetail(next);
    return next;
  }

  function generateTrialBalance() {
    void runAction(async () => {
      await generateAccountingTrialBalance(scope);
      return refreshDetail();
    }, '试算平衡已由正式账务系统生成并留痕。');
  }

  function generateStatements() {
    if (!globalThis.confirm('确认根据当前期间的正式凭证和总账生成三大报表？本操作只生成报表草稿，不会提交税务申报。')) return;
    void runAction(async () => {
      await generateAccountingStatements(scope);
      return refreshDetail();
    }, '三大报表已生成，可继续核对或执行申报准备检查。');
  }

  function exportReports() {
    void runAction(async () => {
      const result = await exportAccountingReports(scope);
      downloadAccountingReport(result.export.exportId, result.statements);
      return result;
    }, '报表数据已从正式账务系统导出。');
  }

  function checkFilingPreparation() {
    if (!globalThis.confirm('确认检查申报准备情况？此操作只核对试算平衡、报表和资料，不会提交税务申报。')) return;
    void runAction(async () => {
      const result = await checkAccountingFilingPreparation({ ...scope, filingType: 'vat' });
      setFilingPreparation({ ...result.filingPreparation, checks: result.checks });
      setFilingReceipt(null);
      return result;
    }, '申报准备检查已完成，不代表已经提交申报。');
  }

  function archiveReceipt() {
    if (!filingPreparation || !receiptAttachmentId || !archiveNote.trim()) return;
    if (!globalThis.confirm('确认归档该申报回执？请确保文件来自真实外部办理结果；归档只保存证据，不会再次提交申报。')) return;
    void runAction(async () => {
      const result = await archiveAccountingFilingReceipt({
        filingPreparationId: filingPreparation.filingPreparationId,
        attachmentId: receiptAttachmentId,
        archiveNote: archiveNote.trim()
      });
      setFilingPreparation(result.filingPreparation);
      setFilingReceipt(result.filingReceipt);
      setReceiptAttachmentId('');
      setArchiveNote('');
      return result;
    }, '真实申报回执已归档并留痕。');
  }

  return (
    <section className="operator-accounting-results">
      <div className="operator-section-heading">
        <strong>报表与申报结果链</strong>
        <span>数据来自正式账务系统</span>
      </div>

      <div className="operator-result-boundary">
        <strong>不会提交税务申报</strong>
        <span>这里只生成报表、检查申报准备并归档人工办理回执。</span>
      </div>

      <div className="operator-result-actions">
        <button type="button" className="operator-secondary-button" disabled={busy} onClick={generateTrialBalance}>
          生成试算平衡
        </button>
        <button
          type="button"
          className={primaryButtonClass}
          disabled={busy || !detail?.latestTrialBalance}
          onClick={generateStatements}
        >
          生成三大报表
        </button>
        <button
          type="button"
          className="operator-secondary-button"
          disabled={busy || statements.length === 0}
          onClick={exportReports}
        >
          导出报表数据
        </button>
        <button type="button" className="operator-secondary-button" disabled={busy} onClick={checkFilingPreparation}>
          检查申报准备
        </button>
      </div>

      <div className="operator-result-grid">
        <section className="operator-result-section">
          <div className="operator-section-heading">
            <strong>试算平衡</strong>
            <span>{detail?.latestTrialBalance
              ? detail.latestTrialBalance.balanced ? '借贷平衡' : '借贷不平'
              : '尚未生成'}</span>
          </div>
          {detail?.latestTrialBalance ? (
            <dl className="operator-result-facts">
              <Fact label="所属期" value={detail.latestTrialBalance.period} />
              <Fact label="借方合计" value={money(trialBalanceDebit(detail.latestTrialBalance))} />
              <Fact label="贷方合计" value={money(trialBalanceCredit(detail.latestTrialBalance))} />
              <Fact label="核对结论" value={detail.latestTrialBalance.balanced ? '借贷平衡' : '需要检查分录'} />
            </dl>
          ) : <p className="operator-result-copy">生成后可核对借贷合计，再继续生成报表。</p>}
        </section>

        <section className="operator-result-section">
          <div className="operator-section-heading">
            <strong>三大报表</strong>
            <span>{statements.length}/3 已生成</span>
          </div>
          {statements.length ? (
            <>
              <div className="operator-statement-tabs" aria-label="报表类型">
                {statements.map((statement) => (
                  <button
                    key={statement.statementId}
                    type="button"
                    aria-selected={selectedStatement?.statementId === statement.statementId}
                    onClick={() => setSelectedStatementType(statement.statementType)}
                  >
                    {statementLabel(statement.statementType)}
                  </button>
                ))}
              </div>
              {selectedStatement ? (
                <div className="operator-statement-lines">
                  {selectedStatement.lines.map((line) => (
                    <div key={line.code}>
                      <span>{line.label}</span>
                      <strong>{money(line.amountCents)}</strong>
                    </div>
                  ))}
                </div>
              ) : null}
            </>
          ) : <p className="operator-result-copy">当前期间尚未生成三大报表。</p>}
        </section>
      </div>

      {filingPreparation ? (
        <section className="operator-result-section">
          <div className="operator-section-heading">
            <strong>申报准备检查</strong>
            <span>{filingPreparation.status === 'ready_for_review' ? '可提交人工复核' : '存在缺项'}</span>
          </div>
          <div className="operator-filing-checks">
            {(filingPreparation.checks || []).map((check) => (
              <div key={check.code} data-status={check.status}>
                <strong>{check.label}</strong>
                <span>{check.status === 'pass' ? '已通过' : '未通过'}</span>
                <small>{filingCheckDetail(check.detail)}</small>
              </div>
            ))}
          </div>
          {filingPreparation.status === 'ready_for_review' && !filingReceipt ? (
            <div className="operator-receipt-archive">
              <h4>归档申报回执</h4>
              <p>仅选择已经通过企业资料入口上传、并经人工核对的真实回执。</p>
              <label>
                回执资料
                <select value={receiptAttachmentId} onChange={(event) => setReceiptAttachmentId(event.target.value)}>
                  <option value="">请选择已上传回执</option>
                  {receiptAttachments.map((attachment) => (
                    <option key={attachment.id} value={attachment.id}>{attachment.name}</option>
                  ))}
                </select>
              </label>
              {!receiptAttachments.length ? <p>该企业尚未上传可归档的 PDF、PNG 或 JPG 回执。</p> : null}
              <Field label="归档说明">
                <textarea
                  rows={3}
                  maxLength={500}
                  value={archiveNote}
                  onChange={(event) => setArchiveNote(event.target.value)}
                  placeholder="填写申报所属期、外部办理渠道及核对说明"
                />
              </Field>
              <button
                type="button"
                className={primaryButtonClass}
                disabled={busy || !receiptAttachmentId || !archiveNote.trim()}
                onClick={archiveReceipt}
              >
                归档申报回执
              </button>
            </div>
          ) : null}
        </section>
      ) : null}

      {filingReceipt ? (
        <section className="operator-result-section">
          <div className="operator-section-heading">
            <strong>回执归档结果</strong>
            <span>已归档</span>
          </div>
          <dl className="operator-result-facts">
            <Fact label="回执类型" value="外部申报回执" />
            <Fact label="归档说明" value={filingReceipt.archiveNote || '已留痕'} />
          </dl>
        </section>
      ) : null}
    </section>
  );
}

function VoucherFormFields({ form, setForm }: { form: VoucherForm; setForm: (value: VoucherForm) => void }) {
  return (
    <div className="mt-3 grid gap-3 sm:grid-cols-2">
      <Field label="摘要" className="sm:col-span-2"><input value={form.summary} onChange={(event) => setForm({ ...form, summary: event.target.value })} /></Field>
      <Field label="业务日期"><input type="date" value={form.occurredAt} onChange={(event) => setForm({ ...form, occurredAt: event.target.value })} /></Field>
      <Field label="借方金额"><input inputMode="decimal" value={form.debitAmount} onChange={(event) => setForm({ ...form, debitAmount: event.target.value })} /></Field>
      <Field label="借方科目编码"><input value={form.debitAccountCode} onChange={(event) => setForm({ ...form, debitAccountCode: event.target.value })} /></Field>
      <Field label="借方科目"><input value={form.debitAccountName} onChange={(event) => setForm({ ...form, debitAccountName: event.target.value })} /></Field>
      <Field label="贷方科目编码"><input value={form.creditAccountCode} onChange={(event) => setForm({ ...form, creditAccountCode: event.target.value })} /></Field>
      <Field label="贷方科目"><input value={form.creditAccountName} onChange={(event) => setForm({ ...form, creditAccountName: event.target.value })} /></Field>
      <Field label="贷方金额"><input inputMode="decimal" value={form.creditAmount} onChange={(event) => setForm({ ...form, creditAmount: event.target.value })} /></Field>
      <Field label="税额"><input inputMode="decimal" value={form.taxAmount} onChange={(event) => setForm({ ...form, taxAmount: event.target.value })} /></Field>
    </div>
  );
}

function VoucherLinesTable({ draft }: { draft: AccountingVoucherDraft }) {
  return (
    <div className="mt-3 overflow-x-auto">
      <table className="min-w-full text-left text-sm">
        <thead className="border-y border-line text-xs text-muted"><tr><th className="py-2">科目</th><th>借方金额</th><th>贷方金额</th></tr></thead>
        <tbody className="divide-y divide-line">
          {draft.lines.map((line, index) => (
            <tr key={`${line.accountCode}-${index}`}><td className="py-2">{line.accountCode} {line.accountName}</td><td>{money(line.debitCents)}</td><td>{money(line.creditCents)}</td></tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function HistoryList({ title, rows }: { title: string; rows: Array<{ id: string; action: string; actor: string; at: string }> }) {
  return (
    <details className="operator-history-details border-t border-line pt-5">
      <summary>
        <strong>{title}</strong>
        <span>{rows.length} 条</span>
      </summary>
      <div className="mt-3 divide-y divide-line">
        {rows.length ? rows.map((row) => (
          <div key={row.id} className="grid grid-cols-[minmax(0,1fr)_auto] gap-3 py-2 text-xs">
            <span className="truncate text-slate-700">{eventLabel(row.action)} · {row.actor}</span>
            <time className="text-muted">{formatDateTime(row.at)}</time>
          </div>
        )) : <p className="py-3 text-sm text-muted">暂无处理记录。</p>}
      </div>
    </details>
  );
}

function Field({ label, children, className = '' }: { label: string; children: React.ReactNode; className?: string }) {
  return (
    <label className={`block text-sm ${className}`}>
      <span className="mb-1.5 block text-xs font-medium text-slate-600">{label}</span>
      <span className="block [&_input]:w-full [&_input]:rounded-md [&_input]:border [&_input]:border-line [&_input]:px-3 [&_input]:py-2 [&_input]:outline-none [&_input]:focus:border-brand [&_input]:disabled:bg-slate-50 [&_textarea]:w-full [&_textarea]:rounded-md [&_textarea]:border [&_textarea]:border-line [&_textarea]:px-3 [&_textarea]:py-2 [&_textarea]:outline-none [&_textarea]:focus:border-brand">{children}</span>
    </label>
  );
}

function Fact({ label, value, mono = false }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted">{label}</dt>
      <dd className={`mt-1 truncate text-sm text-slate-700 ${mono ? 'font-mono text-xs' : ''}`} title={value}>{value}</dd>
    </div>
  );
}

function MessageBar({
  tone,
  message,
  actionLabel,
  onAction,
  onClose
}: {
  tone: 'error' | 'success';
  message: string;
  actionLabel?: string;
  onAction?: () => void;
  onClose: () => void;
}) {
  return (
    <div className="operator-message-bar" data-tone={tone} aria-live={tone === 'error' ? 'assertive' : 'polite'}>
      <span>{message}</span>
      <div>
        {actionLabel && onAction ? (
          <button type="button" className="operator-message-action" onClick={onAction}>
            {actionLabel}
          </button>
        ) : null}
        <button type="button" className="font-medium" onClick={onClose} aria-label="关闭提示">×</button>
      </div>
    </div>
  );
}

function EmptyState({
  title,
  detail,
  actionLabel,
  onAction
}: {
  title: string;
  detail?: string;
  actionLabel?: string;
  onAction?: () => void;
}) {
  return (
    <div className="flex min-h-44 flex-col items-center justify-center px-4 text-center">
      <p className="text-sm font-medium text-slate-700">{title}</p>
      {detail ? <p className="mt-1 text-xs text-muted">{detail}</p> : null}
      {actionLabel && onAction ? (
        <button type="button" className="operator-empty-action" onClick={onAction}>
          {actionLabel}
        </button>
      ) : null}
    </div>
  );
}

function buildQueue(
  bootstrap: AgencyBootstrap,
  facts: OperatorAccountingFacts,
  operatorServerSnapshot: OperatorServerSnapshot
): QueueItem[] {
  const customerCompanyNames = new Map(
    bootstrap.users
      .filter((user) => user.enterpriseId && user.company)
      .map((user) => [user.enterpriseId!, user.company!])
  );
  const enterpriseNames = new Map(
    bootstrap.enterprises.map((enterprise) => [
      enterprise.id,
      enterpriseDisplayName(enterprise, customerCompanyNames)
    ])
  );
  const userNames = new Map(bootstrap.users.map((user) => [user.id, user.name]));
  const businessCaseByTask = new Map(bootstrap.businessCases.map((item) => [item.sourceTaskId, item]));
  const ocrById = new Map(bootstrap.bookkeepingOcrResults.map((item) => [item.id, item]));
  const items: QueueItem[] = [];
  const linkedVoucherDraftIds = new Set(
    operatorServerSnapshot.artifacts
      .map((artifact) => artifactPayloadText(artifact.outputPayload, 'voucherDraftId'))
      .filter(Boolean)
  );

  for (const artifact of operatorServerSnapshot.artifacts) {
    items.push(aiArtifactQueueItem(artifact, enterpriseNames, userNames));
  }

  for (const suggestion of bootstrap.voucherDrafts) {
    if (!['draft', 'pending_review'].includes(suggestion.status)) continue;
    if (linkedVoucherDraftIds.has(suggestion.id)) continue;
    const ocr = ocrById.get(suggestion.ocrResultId || '');
    const linkedCase = businessCaseByTask.get(suggestion.id);
    items.push({
      key: `suggestion:${suggestion.id}`,
      kind: 'suggestion',
      sourceId: suggestion.id,
      enterpriseId: suggestion.enterpriseId,
      customer: enterpriseNames.get(suggestion.enterpriseId) || suggestion.enterpriseId,
      title: suggestion.title || suggestion.summary,
      status: suggestion.status,
      period: periodFromDate(suggestion.occurredAt || suggestion.createdAt),
      source: 'AI 做账建议',
      risk: confidenceRisk(ocr?.confidenceBasisPoints),
      dueAt: payloadText(linkedCase?.payload, 'dueAt') || '未设置',
      owner: ownerName(linkedCase, userNames) || userNames.get(suggestion.createdBy || '') || '未分配',
      nextAction: '复核建议',
      updatedAt: suggestion.updatedAt
    });
  }

  for (const book of facts.books) {
    items.push({
      key: `book:${book.accountBook.accountBookId}`,
      kind: 'book',
      sourceId: book.accountBook.accountBookId,
      enterpriseId: book.accountBook.enterpriseId,
      customer: enterpriseNames.get(book.accountBook.enterpriseId) || book.accountBook.enterpriseId,
      title: book.accountBook.name,
      status: book.accountBook.status || 'active',
      period: book.accountBook.currentPeriod || '未提供',
      source: '客户账套',
      risk: '未标记',
      dueAt: '未设置',
      owner: '账套授权人员',
      nextAction: '查看凭证、总账和报表',
      updatedAt: ''
    });
    for (const draft of book.voucherDrafts) {
      items.push(accountingDraftQueueItem(draft, enterpriseNames, userNames));
    }
    for (const request of book.postingRequests) {
      items.push(postingQueueItem(request, enterpriseNames, userNames));
    }
  }

  for (const ticket of bootstrap.tickets) items.push(ticketQueueItem(ticket, enterpriseNames, userNames));
  for (const invoice of bootstrap.invoices) {
    if (['submitted', 'under_review', 'supplement_required'].includes(invoice.status)) {
      items.push(invoiceQueueItem(invoice, enterpriseNames, bootstrap));
    }
  }
  const serverTasks = !operatorServerSnapshot.nativeTaskApisAvailable || operatorServerSnapshot.taskLoadFailed
    ? bootstrap.taxTasks
    : operatorServerSnapshot.tasks;
  for (const task of serverTasks.filter((task) => !isAiAnsweredConsultation(task))) {
    items.push(taxTaskQueueItem(task, enterpriseNames, userNames));
  }
  for (const attempt of bootstrap.businessExecutionAttempts) {
    items.push(executionQueueItem(attempt, enterpriseNames, userNames));
  }

  return items.sort((left, right) => queuePriority(right) - queuePriority(left)
    || String(right.updatedAt).localeCompare(String(left.updatedAt)));
}

function isAiAnsweredConsultation(task: BackendTaxTask) {
  return task.type === 'consultation'
    && task.status === 'done'
    && task.source === 'tax_ai_orchestrator';
}

function aiArtifactQueueItem(
  artifact: OperatorAiArtifact,
  enterprises: Map<string, string>,
  users: Map<string, string>
): QueueItem {
  return {
    key: `ai-artifact:${artifact.artifactId}`,
    kind: 'ai_artifact',
    sourceId: artifact.artifactId,
    enterpriseId: artifact.enterpriseId,
    customer: enterprises.get(artifact.enterpriseId) || artifact.enterpriseId,
    title: artifact.title || artifactOutputTypeLabel(artifact.outputType),
    status: artifact.resultLayer?.isFormalResult
      ? 'completed'
      : artifact.resultLayer?.executionMode === 'sandbox_validation'
        ? 'sandbox_validated'
        : artifact.status,
    period: artifactPayloadText(artifact.outputPayload, 'period') || periodFromDate(artifact.createdAt),
    source: 'AI 审核事项',
    risk: riskLevelLabel(artifact.riskLevel),
    dueAt: '未设置',
    owner: users.get(artifact.reviewerId || '')
      || (artifact.reviewStatus === 'pending_review' ? '未分配' : '审核已完成'),
    nextAction: artifactNextAction(artifact),
    updatedAt: artifact.updatedAt || artifact.createdAt
  };
}

function executionQueueItem(
  attempt: BackendExecutionAttempt,
  enterprises: Map<string, string>,
  users: Map<string, string>
): QueueItem {
  const requiresReconciliation = ['unknown', 'manual_reconciliation_required', 'timed_out', 'interrupted']
    .includes(attempt.status);
  return {
    key: `execution:${attempt.id}`,
    kind: 'execution',
    sourceId: attempt.id,
    enterpriseId: attempt.enterpriseId,
    customer: enterprises.get(attempt.enterpriseId) || attempt.enterpriseId,
    title: attempt.mode === 'sandbox'
      ? `${executionBusinessTypeLabel(attempt.businessType)}沙箱验证`
      : `${executionBusinessTypeLabel(attempt.businessType)}办理核对`,
    status: attempt.status,
    period: periodFromDate(attempt.startedAt),
    source: '外部办理事项',
    risk: requiresReconciliation ? '需人工核对' : attempt.status === 'failed' ? '办理失败' : '未标记',
    dueAt: '未设置',
    owner: users.get(attempt.actorUserId || '') || '财税人员',
    nextAction: executionNextAction(attempt),
    updatedAt: attempt.finishedAt || attempt.startedAt || ''
  };
}

function enterpriseDisplayName(
  enterprise: AgencyBootstrap['enterprises'][number],
  customerCompanyNames: Map<string, string>
) {
  const name = String(enterprise.name || '').trim();
  const customerCompany = String(customerCompanyNames.get(enterprise.id) || '').trim();
  const looksLikeTaskText = isTaskLikeEnterpriseName(name);

  if (!looksLikeTaskText && name) return name;
  if (!isTaskLikeEnterpriseName(customerCompany) && customerCompany) return customerCompany;
  return '企业客户';
}

function isTaskLikeEnterpriseName(value: string) {
  return value.length > 36
    || /(?:上传|生成|请补充|请处理|请审核|任务)[\s\S]*(?:附件|资料|审核|核对)/.test(value)
    || /\.(?:png|jpe?g|pdf|xlsx?|docx?)\b/i.test(value);
}

function invoiceQueueItem(
  invoice: AgencyBootstrap['invoices'][number],
  enterprises: Map<string, string>,
  bootstrap: AgencyBootstrap
): QueueItem {
  const waitingForCustomer = invoice.status === 'supplement_required';
  const attachments = activeInvoiceSupplementAttachments(bootstrap, invoice);
  const reviews = invoice.supplementAttachmentReviews || {};
  const readyForSubmission = waitingForCustomer
    && attachments.length > 0
    && attachments.every((attachment) => reviews[attachment.id]?.status === 'accepted');
  return {
    key: `invoice:${invoice.id}`,
    kind: 'invoice',
    sourceId: invoice.id,
    enterpriseId: invoice.enterpriseId,
    customer: enterprises.get(invoice.enterpriseId) || invoice.enterpriseId,
    title: invoice.title || '核对开票资料',
    status: readyForSubmission ? 'supplement_ready' : invoice.status,
    period: periodFromDate(invoice.updatedAt || invoice.createdAt),
    source: '开票资料',
    risk: readyForSubmission ? '资料齐全' : waitingForCustomer ? '待补资料' : '未标记',
    dueAt: '未设置',
    owner: readyForSubmission ? '财税人员' : waitingForCustomer ? '客户' : '财税人员',
    nextAction: readyForSubmission
      ? '提交审核'
      : waitingForCustomer
        ? '等待客户补充资料'
        : '核对资料完整性',
    updatedAt: invoice.updatedAt
  };
}

function activeInvoiceSupplementAttachments(
  bootstrap: AgencyBootstrap,
  invoice: AgencyBootstrap['invoices'][number]
) {
  const attachments = invoiceSupplementAttachments(bootstrap, invoice);
  const supersededAttachmentIds = new Set(
    attachments
      .map((attachment) => attachment.replacesAttachmentId)
      .filter((attachmentId): attachmentId is string => Boolean(attachmentId))
  );
  return attachments.filter((attachment) => !supersededAttachmentIds.has(attachment.id));
}

function invoiceSupplementAttachments(
  bootstrap: AgencyBootstrap,
  invoice: AgencyBootstrap['invoices'][number]
) {
  const session = bootstrap.sessions.find((entry) => entry.id === invoice.sessionId);
  return (session?.messages || [])
    .filter((message) => (
      message.role.startsWith('user')
      && message.content.startsWith('补充开票资料：')
      && message.attachment
      && (!message.attachment.invoiceId || message.attachment.invoiceId === invoice.id)
      && (!invoice.supplementCycle
        || !message.attachment.supplementCycle
        || message.attachment.supplementCycle === invoice.supplementCycle)
      && (!invoice.supplementRequestedAt
        || new Date(message.createdAt).getTime() >= new Date(invoice.supplementRequestedAt).getTime())
    ))
    .map((message) => message.attachment!);
}

function buildInvoiceSupplementHistory(
  bootstrap: AgencyBootstrap,
  invoice: AgencyBootstrap['invoices'][number]
): InvoiceSupplementHistoryEntry[] {
  const attachments = new Map(
    invoiceSupplementAttachments(bootstrap, invoice)
      .map((attachment) => [attachment.id, attachment])
  );
  const supportedActions = new Set([
    'invoice:supplement_attachment_uploaded',
    'invoice:supplement_attachment_rejected',
    'invoice:supplement_attachment_replaced',
    'invoice:supplement_attachment_accepted'
  ]);
  return bootstrap.auditLogs
    .filter((log) => (
      String(log.resourceId || '') === invoice.id
      && supportedActions.has(String(log.action || ''))
    ))
    .sort((left, right) => (
      new Date(String(left.createdAt || 0)).getTime()
      - new Date(String(right.createdAt || 0)).getTime()
    ))
    .map((log, index) => {
      const action = String(log.action || '');
      const detail = parseAuditDetail(log.detail);
      const attachmentId = auditText(detail.attachmentId);
      const replacesAttachmentId = auditText(detail.replacesAttachmentId);
      const attachmentName = auditText(detail.attachmentName)
        || attachments.get(attachmentId)?.name
        || '补充资料';
      const replacesAttachmentName = auditText(detail.replacesAttachmentName)
        || attachments.get(replacesAttachmentId)?.name
        || '原资料';
      const reason = auditText(detail.reason);
      const common = {
        key: auditText(log.id) || `${action}:${auditText(log.createdAt)}:${index}`,
        attachmentName,
        actor: actorLabelForAudit(bootstrap, log)
      };
      if (action === 'invoice:supplement_attachment_rejected') {
        return {
          ...common,
          action: '退回补充',
          detail: reason ? `退回原因：${reason}` : '资料未通过人工核对',
          tone: 'warning'
        };
      }
      if (action === 'invoice:supplement_attachment_replaced') {
        return {
          ...common,
          action: '补传替代',
          detail: `替代原资料：${replacesAttachmentName}`,
          tone: 'current'
        };
      }
      if (action === 'invoice:supplement_attachment_accepted') {
        return {
          ...common,
          action: '资料合格',
          detail: attachments.get(attachmentId)?.replacesAttachmentId
            ? '替代资料已重新核对通过'
            : '资料已人工核对通过',
          tone: 'complete'
        };
      }
      return {
        ...common,
        action: '客户上传',
        detail: '等待财税人员人工核对',
        tone: 'neutral'
      };
    });
}

function parseAuditDetail(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value !== 'string' || !value.trim()) return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

function auditText(value: unknown): string {
  return typeof value === 'string' || typeof value === 'number'
    ? String(value).trim()
    : '';
}

function actorLabelForAudit(
  bootstrap: AgencyBootstrap,
  log: AgencyBootstrap['auditLogs'][number]
) {
  const actorId = auditText(log.actorUserId) || auditText(log.actorId);
  const actor = bootstrap.users.find((user) => user.id === actorId);
  if (isBackendEnterpriseCustomer(actor)) return '企业客户';
  return actor?.name || '系统记录';
}

function accountingDraftQueueItem(draft: AccountingVoucherDraft, enterprises: Map<string, string>, users: Map<string, string>): QueueItem {
  return {
    key: `draft:${draft.voucherDraftId}`,
    kind: 'draft',
    sourceId: draft.voucherDraftId,
    enterpriseId: draft.enterpriseId,
    customer: enterprises.get(draft.enterpriseId) || draft.enterpriseId,
    title: draft.summary,
    status: draft.status,
    period: draft.period,
    source: '凭证草稿',
    risk: '未标记',
    dueAt: '未设置',
    owner: users.get(draft.createdBy) || draft.createdBy || '未分配',
    nextAction: draftStatusAction(draft),
    updatedAt: draft.updatedAt || draft.createdAt
  };
}

function postingQueueItem(request: PostingRequest, enterprises: Map<string, string>, users: Map<string, string>): QueueItem {
  return {
    key: `posting:${request.approvalRequestId}`,
    kind: 'posting',
    sourceId: request.approvalRequestId,
    enterpriseId: request.enterpriseId,
    customer: enterprises.get(request.enterpriseId) || request.enterpriseId,
    title: request.voucherDraft?.summary || '正式入账审批',
    status: request.status,
    period: request.voucherDraft?.period || '未提供',
    source: '入账审批',
    risk: riskLevelLabel(request.businessCommand.riskLevel),
    dueAt: '未设置',
    owner: users.get(request.businessCommand.requestedBy) || request.businessCommand.requestedBy || '未分配',
    nextAction: request.canReview ? '确认是否入账' : request.canPost ? '正式入账' : '查看状态',
    updatedAt: request.createdAt
  };
}

function ticketQueueItem(ticket: BackendTicket, enterprises: Map<string, string>, users: Map<string, string>): QueueItem {
  return {
    key: `ticket:${ticket.id}`,
    kind: 'ticket',
    sourceId: ticket.id,
    enterpriseId: ticket.enterpriseId,
    customer: enterprises.get(ticket.enterpriseId) || ticket.enterpriseId,
    title: ticketTaskTitle(ticket),
    status: ticket.status,
    period: periodFromDate(ticket.createdAt),
    source: ticket.typeLabel || '客户工单',
    risk: isNormalPriority(ticket.priorityLabel || ticket.priority) ? '未标记' : (ticket.priorityLabel || ticket.priority || '未标记'),
    dueAt: '未设置',
    owner: users.get(ticket.assignedTo || '') || (ticket.assignedTo ? ticket.assignedTo : '未分配'),
    nextAction: ticketNextAction(ticket),
    updatedAt: ticket.updatedAt
  };
}

function ticketNextAction(ticket: BackendTicket) {
  if (ticket.status === 'open') return '开始处理';
  if (ticket.status === 'in_progress') return '回复或解决';
  if (ticket.status === 'resolved') return '关闭或重新处理';
  return '已结束';
}

function ticketTaskTitle(ticket: BackendTicket) {
  if (ticket.type.includes('handoff')) return '回复客户人工咨询';
  if (ticket.reason.includes('开票')) return '核对客户开票诉求';
  if (ticket.reason.includes('资料')) return '确认客户补充资料';
  return '处理客户服务工单';
}

function isNormalPriority(priority: string | undefined) {
  return !priority || ['normal', 'low', '普通', '低'].includes(priority);
}

function taxTaskQueueItem(task: BackendTaxTask, enterprises: Map<string, string>, users: Map<string, string>): QueueItem {
  const presentedTaskState = task.t80Execution ? undefined : taskStatePresentation(task) || undefined;
  const t80OwnerUserId = task.t80Execution?.state.owner?.userId || '';
  const t80Owner = t80OwnerUserId ? users.get(t80OwnerUserId) || t80OwnerUserId : '';
  const taskState = presentedTaskState
    ? {
        ...presentedTaskState,
        owner: presentedTaskState.owner === '待分配责任人'
          ? presentedTaskState.owner
          : users.get(presentedTaskState.owner) || '已分配责任人'
      }
    : undefined;
  return {
    key: `tax:${task.id}`,
    kind: 'tax_task',
    businessType: task.type,
    sourceId: task.id,
    enterpriseId: task.enterpriseId,
    customer: enterprises.get(task.enterpriseId) || task.enterpriseId,
    title: task.title || task.summary || serviceTypeLabel(task.type),
    status: task.t80Execution?.state.mainStatus || task.status,
    period: task.t80Execution?.businessPeriod || '未提供',
    source: task.type === 'risk' ? '风险任务' : '财税任务',
    risk: task.type === 'risk' ? '需复核' : '未标记',
    dueAt: '未设置',
    owner: t80Owner || (taskState?.owner && taskState.owner !== '待分配责任人'
      ? users.get(taskState.owner) || taskState.owner
      : users.get(task.reviewedBy || '') || (task.reviewedBy ? task.reviewedBy : '未分配')),
    nextAction: task.t80Execution
      ? taxTaskNextAction(task)
      : taskState
        ? taskStateQueueAction(taskState)
        : taxTaskNextAction(task),
    updatedAt: task.updatedAt,
    taskState
  };
}

function taskStateQueueAction(state: TaskStatePresentation) {
  return taskPrimaryActionFromState(state);
}

function taxTaskNextAction(task: BackendTaxTask) {
  const t80State = task.t80Execution?.state;
  const t80WorkflowId = task.t80Execution?.workflowId;
  if (t80State) {
    if (t80State.execution?.receiptReviewedBy) return '回执已确认';
    if (t80State.receiptId) return '确认回执';
    if (t80State.mainStatus === 'processing'
      && t80State.reviewStatus === 'approved'
      && t80WorkflowId
      && T80_RECEIPT_BUSINESS_TYPE_BY_WORKFLOW[t80WorkflowId]) {
      return '上传办理回执';
    }
    if (t80State.mainStatus === 'completed') return '处理已完成';
    if (t80State.mainStatus === 'failed') return '处理失败，需人工跟进';
    if (t80State.reviewStatus === 'pending') return '等待专业复核';
    if (t80State.authorizationStatus === 'pending') return '等待客户授权';
    return t80State.mainStatus === 'processing' ? '服务处理中' : '等待服务处理';
  }
  if (task.status === 'created') return '收集并核对所需资料';
  if (task.status === 'processing') return '核对资料与业务内容';
  if (task.status === 'approved_pending_manual_execution') return '开始人工办理';
  if (['manual_executing', 'receipt_rejected'].includes(task.status)) return '上传办理回执';
  if (['receipt_uploaded', 'receipt_reviewing'].includes(task.status)) return '确认回执';
  if (task.status === 'completed_with_evidence') return '等待客户确认';
  return '查看处理状态';
}

type T80ReceiptBusinessType =
  | 'customer_handover'
  | 'invoice'
  | 'bookkeeping'
  | 'tax_filing'
  | 'responsibility_transfer'
  | 'service_archive';

const T80_RECEIPT_BUSINESS_TYPE_BY_WORKFLOW: Partial<
  Record<BackendT80WorkflowId, T80ReceiptBusinessType>
> = {
  customer_acceptance_handover: 'customer_handover',
  invoice_application_review: 'invoice',
  bookkeeping_review_posting: 'bookkeeping',
  filing_authorization_receipt: 'tax_filing',
  employee_departure_transfer: 'responsibility_transfer',
  customer_pause_termination_archive: 'service_archive'
};

function isT80ReceiptReady(task: BackendTaxTask, currentUserId: string) {
  const state = task.t80Execution?.state;
  const workflowId = task.t80Execution?.workflowId;
  const externalAuthorizationReady = ![
    'invoice_application_review',
    'filing_authorization_receipt'
  ].includes(workflowId || '') || Boolean(
    state?.authorizationStatus === 'approved'
    && state.externalAuthorizationId
    && state.authorization?.validUntil
    && Date.parse(state.authorization.validUntil) > Date.now()
  );
  const accountingWriteReady = workflowId !== 'bookkeeping_review_posting'
    || Boolean(state?.accountingServiceWriteId
      || state?.execution?.accountingServiceWriteId);
  return Boolean(
    state
    && workflowId
    && T80_RECEIPT_BUSINESS_TYPE_BY_WORKFLOW[workflowId]
    && state.mainStatus === 'processing'
    && state.reviewStatus === 'approved'
    && state.owner?.userId === currentUserId
    && !state.receiptId
    && externalAuthorizationReady
    && accountingWriteReady
  );
}

function receiptBusinessType(task: BackendTaxTask) {
  const workflowId = task.t80Execution?.workflowId;
  if (workflowId) return T80_RECEIPT_BUSINESS_TYPE_BY_WORKFLOW[workflowId] || '';
  if (['invoice', 'invoice_issue'].includes(task.type)) return 'invoice';
  if (['tax', 'filing', 'declaration', 'tax_filing'].includes(task.type)) return 'tax_filing';
  if (task.type === 'bookkeeping') return 'bookkeeping';
  if (['invoice_verification', 'verification'].includes(task.type)) return 'invoice_verification';
  return task.type;
}

function defaultExternalSystem(type: string) {
  if (type === 'customer_handover') return '客户交接系统';
  if (type === 'invoice') return '开票系统';
  if (type === 'tax_filing') return '电子税务局';
  if (type === 'bookkeeping') return '财务软件';
  if (type === 'invoice_verification') return '发票查验平台';
  if (type === 'responsibility_transfer') return '责任交接系统';
  if (type === 'service_archive') return '客户服务档案系统';
  return '外部业务系统';
}

function receiptFieldsFor(type: string): Array<{ key: string; label: string; type: 'text' | 'date' | 'month' | 'number' }> {
  if (type === 'invoice') return [
    { key: 'invoice_number', label: '发票号码', type: 'text' },
    { key: 'invoice_date', label: '开票日期', type: 'date' },
    { key: 'buyer_name', label: '购买方名称', type: 'text' },
    { key: 'amount_cents', label: '价税合计（分）', type: 'number' },
    { key: 'tax_cents', label: '税额（分）', type: 'number' }
  ];
  if (type === 'tax_filing') return [
    { key: 'declaration_type', label: '申报类型', type: 'text' },
    { key: 'period', label: '所属期', type: 'month' },
    { key: 'acceptance_number', label: '受理编号', type: 'text' },
    { key: 'declared_amount_cents', label: '申报金额（分）', type: 'number' },
    { key: 'payment_status', label: '缴款状态（paid/unpaid/pending/not_required）', type: 'text' }
  ];
  if (type === 'bookkeeping') return [
    { key: 'period', label: '所属期', type: 'month' },
    { key: 'voucher_count', label: '凭证数量', type: 'number' },
    { key: 'closing_record_ref', label: '结账记录引用', type: 'text' }
  ];
  if (type === 'customer_handover') return [
    { key: 'handover_record_ref', label: '交接签收记录引用', type: 'text' },
    { key: 'confirmed_parties', label: '完成确认的交接双方', type: 'text' }
  ];
  if (type === 'responsibility_transfer') return [
    { key: 'responsibility_inventory_ref', label: '责任和未结事项清单引用', type: 'text' },
    { key: 'outgoing_owner', label: '原责任人', type: 'text' },
    { key: 'incoming_owner', label: '接任责任人', type: 'text' },
    { key: 'handover_record_ref', label: '责任交接记录引用', type: 'text' }
  ];
  if (type === 'service_archive') return [
    { key: 'service_decision_ref', label: '暂停或终止服务决定引用', type: 'text' },
    { key: 'effective_date', label: '生效日期', type: 'date' },
    { key: 'open_items_ref', label: '未结事项清单引用', type: 'text' },
    { key: 'archive_record_ref', label: '归档记录引用', type: 'text' }
  ];
  return [
    { key: 'invoice_number', label: '发票号码', type: 'text' },
    { key: 'verification_time', label: '查验时间', type: 'text' },
    { key: 'verification_result', label: '查验结果', type: 'text' }
  ];
}

function receiptSummaryFor(type: string, values: Record<string, string>, ledgerBalanced: boolean) {
  const summary: Record<string, unknown> = {};
  for (const field of receiptFieldsFor(type)) {
    const value = values[field.key]?.trim();
    summary[field.key] = field.type === 'number' ? Number(value) : value;
  }
  if (type === 'bookkeeping') summary.ledger_balanced = ledgerBalanced;
  return summary;
}

function receiptEvidenceLabel(key: string) {
  const field = [
    ...receiptFieldsFor('invoice'),
    ...receiptFieldsFor('tax_filing'),
    ...receiptFieldsFor('bookkeeping'),
    ...receiptFieldsFor('customer_handover'),
    ...receiptFieldsFor('responsibility_transfer'),
    ...receiptFieldsFor('service_archive')
  ].find((item) => item.key === key);
  if (field) return field.label;
  if (key === 'ledger_balanced') return '总账借贷平衡';
  if (key === 'authorizationId') return '外部授权标识';
  return key;
}

function formatReceiptEvidenceValue(value: unknown) {
  if (value === null || value === undefined || value === '') return '未记录';
  if (typeof value === 'boolean') return value ? '是' : '否';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

function filterQueue(queue: QueueItem[], workspace: WorkspaceId): QueueItem[] {
  if (workspace === 'today') return queue.filter(isPendingQueueItem);
  if (workspace === 'all') return queue;
  if (workspace === 'ai_review') return queue.filter((item) => (
    ['ai_artifact', 'suggestion', 'draft'].includes(item.kind)
  ) && isPendingQueueItem(item));
  if (workspace === 'posting') {
    return queue.filter((item) => item.kind === 'posting'
      || (item.kind === 'execution' && !['succeeded', 'failed', 'cancelled'].includes(item.status))
      || (item.kind === 'tax_task' && ['approved_pending_manual_execution', 'manual_executing'].includes(item.status)));
  }
  if (workspace === 'books') return queue.filter((item) => item.kind === 'book');
  if (workspace === 'results') return queue.filter((item) => item.kind !== 'book' && (!isPendingQueueItem(item) || isReceiptQueueItem(item)));
  if (workspace === 'exceptions') return queue.filter(isExceptionQueueItem);
  return queue;
}

function operationRecordCountForItem(item: QueueItem, bootstrap: AgencyBootstrap): number {
  if (item.kind !== 'invoice') return 0;
  const invoice = bootstrap.invoices.find((entry) => entry.id === item.sourceId);
  return invoice ? buildInvoiceSupplementHistory(bootstrap, invoice).length : 0;
}

function hasDisplayableOperationRecords(item: QueueItem, bootstrap: AgencyBootstrap): boolean {
  return operationRecordCountForItem(item, bootstrap) > 0;
}

function focusQueue(queue: QueueItem[], focus: QueueFocus): QueueItem[] {
  if (focus === 'review') return queue.filter(isReviewQueueItem);
  if (focus === 'receipt') return queue.filter(isReceiptQueueItem);
  if (focus === 'exception') return queue.filter(isExceptionQueueItem);
  return queue.filter(isPendingQueueItem);
}

function matchesQueueSearch(item: QueueItem, search: string): boolean {
  const keyword = search.trim().toLocaleLowerCase('zh-CN');
  if (!keyword) return true;
  return [
    item.customer,
    item.title,
    item.status,
    item.period,
    item.source,
    item.risk,
    item.owner,
    item.nextAction
  ].some((value) => value.toLocaleLowerCase('zh-CN').includes(keyword));
}

function isReviewQueueItem(item: QueueItem): boolean {
  return ['ai_artifact', 'suggestion', 'draft', 'posting', 'invoice'].includes(item.kind)
    || ['pending_review', 'needs_review', 'receipt_reviewing', 'pending_approval'].includes(item.status);
}

function isReceiptQueueItem(item: QueueItem): boolean {
  return ['manual_executing', 'receipt_rejected', 'receipt_uploaded', 'receipt_reviewing', 'completed_with_evidence'].includes(item.status)
    || (item.kind === 'tax_task' && ['上传办理回执', '确认回执'].includes(item.nextAction));
}

function isExceptionQueueItem(item: QueueItem): boolean {
  return [
    'rejected',
    'failed',
    'execution_failed',
    'blocked',
    'receipt_rejected',
    'supplement_required',
    'timed_out',
    'interrupted',
    'unknown',
    'manual_reconciliation_required'
  ].includes(item.status) || ['高', '需复核', '需人工核对', '办理失败'].includes(item.risk);
}

function isOverdueQueueItem(item: QueueItem): boolean {
  if (!item.dueAt || item.dueAt === '未设置') return false;
  const dueAt = new Date(item.dueAt);
  return !Number.isNaN(dueAt.getTime()) && dueAt.getTime() < Date.now() && isPendingQueueItem(item);
}

function isMissingMaterialQueueItem(item: QueueItem): boolean {
  if (item.status === 'supplement_ready') return false;
  return item.status === 'supplement_required';
}

function queueRiskLabel(item: QueueItem) {
  if (item.risk === '高') return '高风险';
  if (item.risk === '需复核') return '需风险复核';
  return item.risk === '未标记' ? '存在异常' : item.risk;
}

function queueTaskLabel(item: QueueItem): string {
  if (item.kind === 'ai_artifact') return item.title || '审核 AI 建议';
  if (item.kind === 'suggestion') return '审核做账建议';
  if (item.kind === 'draft') return '审核凭证草稿';
  if (item.kind === 'posting') return '审批正式入账';
  if (item.kind === 'execution') return '核对外部办理结果';
  if (item.kind === 'invoice') return '核对开票资料';
  if (item.kind === 'book') return '查看账套结果';
  if (item.kind === 'tax_task' && item.source === '风险任务') return '复核财税风险';
  if (item.kind === 'tax_task') return item.title.trim() || '待分类事项';
  return item.title;
}

function taskRequirementLabel(item: QueueItem): string {
  const labels: Record<QueueKind, string> = {
    ai_artifact: 'AI 建议、来源依据和风险',
    suggestion: '原始资料、科目和借贷金额',
    draft: '凭证分录、期间和审核意见',
    posting: '影响范围、执行前确认和授权',
    ticket: '客户诉求、最近沟通和责任人',
    case: '业务资料、责任人和办理要求',
    tax_task: '任务资料、授权和办理回执',
    execution: '外部状态、真实回执和经办记录',
    book: '正式凭证、总账和报表',
    invoice: '客户上传资料和缺失项'
  };
  return labels[item.kind];
}

function progressStepsFor(item: QueueItem): { steps: string[]; current: string; currentIndex: number } {
  if (item.kind === 'book' || ['consultation', 'customer_service'].includes(item.businessType || '')) return { steps: [], current: '', currentIndex: 0 };
  const taskStateProgress = taskProgressFromState(item.taskState);
  if (taskStateProgress) {
    return {
      ...taskStateProgress,
      current: taskStateProgress.steps[taskStateProgress.currentIndex]
    };
  }
  if (item.kind === 'ticket') {
    const steps = ['客户发起', '待响应', '处理中', '已回复', '已关闭'];
    let currentIndex = 1;
    if (item.status === 'in_progress') currentIndex = 2;
    if (item.status === 'resolved') currentIndex = 3;
    if (item.status === 'closed') currentIndex = 4;
    return { steps, current: steps[currentIndex], currentIndex };
  }
  const steps = ['收集资料', 'AI 整理', '结果确认', '风险确认', '执行', '回执归档'];
  if (item.kind === 'ai_artifact') {
    let currentIndex = isPendingQueueItem(item) ? 2 : 3;
    if (item.status === 'authorized_instruction') currentIndex = 4;
    if (item.status === 'sandbox_validated') currentIndex = 4;
    if (item.status === 'completed') currentIndex = 5;
    return { steps, current: steps[currentIndex], currentIndex };
  }
  if (item.kind === 'invoice') {
    const currentIndex = item.status === 'supplement_required' ? 0 : 2;
    return { steps, current: steps[currentIndex], currentIndex };
  }
  if (item.kind === 'tax_task') {
    let currentIndex = 0;
    if (item.status === 'processing') currentIndex = 2;
    if (item.status === 'approved_pending_manual_execution') currentIndex = 4;
    if (['manual_executing'].includes(item.status)) currentIndex = 4;
    if (isReceiptQueueItem(item) || !isPendingQueueItem(item)) currentIndex = 5;
    return { steps, current: steps[currentIndex], currentIndex };
  }
  if (item.kind === 'execution') {
    const currentIndex = ['succeeded', 'failed', 'cancelled'].includes(item.status) ? 5 : 4;
    return { steps, current: steps[currentIndex], currentIndex };
  }
  let currentIndex = 2;
  if (item.kind === 'draft') currentIndex = 3;
  if (item.kind === 'posting' || ['approved_pending_manual_execution', 'manual_executing'].includes(item.status)) currentIndex = 4;
  if (isReceiptQueueItem(item) || !isPendingQueueItem(item)) currentIndex = 5;
  return { steps, current: steps[currentIndex], currentIndex };
}

function customerMessageSummary(content: string) {
  const normalized = content.trim();
  if (/上传.*(?:附件|文件)/.test(normalized) && /(?:OCR|识别|凭证|审核)/i.test(normalized)) {
    return '客户已上传业务资料，等待核对。';
  }
  return normalized;
}

function independentReviewerName(bootstrap: AgencyBootstrap): string {
  const reviewer = bootstrap.users.find((user) => (
    user.id !== bootstrap.currentUser.id
    && isBackendAgencyStaff(user)
    && (user.positionLabel?.includes('主管') || user.roles?.includes('reviewer'))
  ));
  return reviewer?.name || '待分配主管';
}

function voucherFormFromSuggestion(suggestion?: BackendBookkeepingVoucherDraft): VoucherForm {
  const debit = centsToInput(suggestion?.amountCents || 0);
  const tax = centsToInput(suggestion?.taxAmountCents || 0);
  const credit = centsToInput((suggestion?.amountCents || 0) + (suggestion?.taxAmountCents || 0));
  return {
    summary: suggestion?.summary || '',
    occurredAt: String(suggestion?.occurredAt || '').slice(0, 10),
    debitAccountCode: accountCodeForName(suggestion?.debitAccount || ''),
    debitAccountName: suggestion?.debitAccount || '',
    debitAmount: debit,
    taxAccountCode: '222101',
    taxAccountName: '应交税费-待认证进项税额',
    taxAmount: tax,
    creditAccountCode: accountCodeForName(suggestion?.creditAccount || ''),
    creditAccountName: suggestion?.creditAccount || '',
    creditAmount: credit
  };
}

function voucherFormFromAccountingDraft(draft: AccountingVoucherDraft | null): VoucherForm {
  const debitLines = draft?.lines.filter((line) => line.debitCents > 0) || [];
  const creditLine = draft?.lines.find((line) => line.creditCents > 0);
  const primaryDebit = debitLines[0];
  const taxDebit = debitLines[1];
  return {
    summary: draft?.summary || '',
    occurredAt: String(draft?.occurredAt || '').slice(0, 10),
    debitAccountCode: primaryDebit?.accountCode || '',
    debitAccountName: primaryDebit?.accountName || '',
    debitAmount: centsToInput(primaryDebit?.debitCents || 0),
    taxAccountCode: taxDebit?.accountCode || '222101',
    taxAccountName: taxDebit?.accountName || '应交税费-待认证进项税额',
    taxAmount: centsToInput(taxDebit?.debitCents || 0),
    creditAccountCode: creditLine?.accountCode || '',
    creditAccountName: creditLine?.accountName || '',
    creditAmount: centsToInput(creditLine?.creditCents || 0)
  };
}

function voucherLines(form: VoucherForm): AccountingLine[] {
  const amounts = voucherAmounts(form);
  const lines: AccountingLine[] = [{
    accountCode: form.debitAccountCode.trim(),
    accountName: form.debitAccountName.trim(),
    debitCents: amounts.debitCents,
    creditCents: 0
  }];
  if (amounts.taxCents > 0) {
    lines.push({
      accountCode: form.taxAccountCode.trim(),
      accountName: form.taxAccountName.trim(),
      debitCents: amounts.taxCents,
      creditCents: 0
    });
  }
  lines.push({
    accountCode: form.creditAccountCode.trim(),
    accountName: form.creditAccountName.trim(),
    debitCents: 0,
    creditCents: amounts.creditCents
  });
  return lines;
}

function voucherAmounts(form: VoucherForm) {
  return {
    debitCents: inputToCents(form.debitAmount),
    taxCents: inputToCents(form.taxAmount),
    creditCents: inputToCents(form.creditAmount)
  };
}

function validateVoucherForm(form: VoucherForm): string {
  if (!form.summary.trim()) return '请填写摘要。';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(form.occurredAt)) return '请选择业务日期。';
  if (!form.debitAccountCode.trim() || !form.debitAccountName.trim()) return '请填写借方科目编码和名称。';
  if (!form.creditAccountCode.trim() || !form.creditAccountName.trim()) return '请填写贷方科目编码和名称。';
  const amounts = voucherAmounts(form);
  if (amounts.debitCents <= 0 || amounts.creditCents <= 0) return '借贷金额必须大于 0。';
  if (amounts.debitCents + amounts.taxCents !== amounts.creditCents) return '借贷金额不平，不能提交。';
  return '';
}

function inputToCents(value: string): number {
  const normalized = value.trim();
  if (!/^\d+(\.\d{1,2})?$/.test(normalized)) return 0;
  const [whole, fraction = ''] = normalized.split('.');
  return Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
}

function centsToInput(value: number): string {
  return (Number(value || 0) / 100).toFixed(2);
}

function currentPeriod() {
  return new Date().toISOString().slice(0, 7);
}

function periodFromDate(value?: string | null) {
  const period = String(value || '').slice(0, 7);
  return /^\d{4}-\d{2}$/.test(period) ? period : '未提供';
}

function payloadText(payload: Record<string, unknown> | undefined, key: string) {
  const value = payload?.[key];
  return typeof value === 'string' && value.trim() ? value : '';
}

function ownerName(item: BackendBusinessCase | undefined, users: Map<string, string>) {
  if (!item) return '';
  return item.currentOwnerName || users.get(item.currentOwnerUserId || '') || '';
}

function queuePriority(item: QueueItem) {
  let score = isPendingQueueItem(item) ? 20 : 0;
  if (['L3', '高', '紧急'].some((token) => item.risk.includes(token))) score += 30;
  if (item.kind === 'posting') score += 15;
  if (item.kind === 'execution' && isExceptionQueueItem(item)) score += 25;
  if (item.kind === 'ai_artifact') score += 12;
  if (item.kind === 'suggestion') score += 10;
  return score;
}

function isPendingQueueItem(item: QueueItem) {
  if (item.kind === 'book') return false;
  if (item.kind === 'ai_artifact') {
    return ['draft', 'risk_hint', 'pending_review', 'authorized_instruction'].includes(item.status);
  }
  return !['completed', 'done', 'succeeded', 'posted', 'rejected', 'closed', 'failed', 'cancelled'].includes(item.status);
}

function statusLabel(status: string) {
  const labels: Record<string, string> = {
    draft: '草稿',
    pending: '待审批',
    pending_review: '待主管审核',
    approved: '草稿已批准',
    rejected: '已驳回',
    reviewing: '审核中',
    not_started: '尚未开始',
    ready: '资料齐全',
    disputed: '客户有异议',
    receipt_reviewing: '回执审核中',
    receipt_approved: '回执已通过',
    receipt_rejected: '回执已驳回',
    posted: '正式入账',
    succeeded: '已完成',
    completed: '已完成',
    open: '待处理',
    assigned: '已分配',
    needs_review: '待复核',
    active: '服务中',
    failed: '失败',
    waiting_confirmation: '待确认',
    pending_approval: '待审批',
    recorded: '已记录',
    supplement_ready: '待提交审核',
    suggestion: 'AI 建议',
    risk_hint: '待风险复核',
    authorized_instruction: '待人工确认',
    manual_handoff: '已转人工处理',
    execution_succeeded: '执行已完成',
    execution_failed: '执行失败',
    created: '等待办理',
    pending_customer_confirmation: '待客户确认',
    submitted: '已提交审核',
    queued: '等待执行',
    calling: '外部办理中',
    timed_out: '外部结果超时',
    interrupted: '办理中断',
    unknown: '外部结果未知',
    manual_reconciliation_required: '待人工核对',
    cancelled: '已撤销'
  };
  return labels[status] || '未提供';
}

function executionStatusLabel(status: string) {
  const labels: Record<string, string> = {
    created: '等待办理',
    pending_customer_confirmation: '待客户确认',
    submitted: '已提交审核',
    pending_review: '待客户确认',
    queued: '等待执行',
    approved: '已授权执行',
    calling: '外部办理中',
    succeeded: '办理成功',
    failed: '办理失败',
    timed_out: '等待外部结果超时',
    interrupted: '办理过程已中断',
    unknown: '外部结果未知',
    manual_reconciliation_required: '待人工核对',
    cancelled: '已撤销'
  };
  return labels[status] || '状态待核对';
}

function executionResultStatusLabel(attempt: BackendExecutionAttempt) {
  if (attempt.mode === 'sandbox' && attempt.status === 'succeeded') return '沙箱验证';
  return executionStatusLabel(attempt.status);
}

function executionModeLabel(mode?: string) {
  const labels: Record<string, string> = {
    sandbox: '沙箱验证',
    sandbox_validation: '沙箱验证',
    manual: '人工办理',
    manual_processing: '人工办理',
    accounting_service: '正式账务服务',
    production: '生产服务办理',
    production_provider: '生产服务办理',
    disabled: '未启用'
  };
  return mode ? labels[mode] || '按规则办理' : '按规则办理';
}

function executionBusinessTypeLabel(type: string) {
  const labels: Record<string, string> = {
    invoice: '开票',
    invoice_issue: '开票',
    declaration: '申报',
    tax_filing: '申报',
    filing: '申报',
    bookkeeping: '做账',
    invoice_verification: '发票查验'
  };
  return labels[type] || '财税业务';
}

function executionNextAction(attempt: BackendExecutionAttempt) {
  if (['created', 'pending_customer_confirmation', 'submitted', 'pending_review', 'queued', 'approved'].includes(attempt.status)
    && !attempt.externalApiCalled) return '核对后可撤销待执行事项';
  if (attempt.status === 'unknown') return '转人工核对外部结果';
  if (attempt.status === 'manual_reconciliation_required') return '依据真实回执确认结果';
  if (['timed_out', 'interrupted', 'calling'].includes(attempt.status)) return '等待状态更新或人工接管';
  if (attempt.status === 'succeeded' && attempt.mode === 'sandbox') return '查看沙箱验证记录';
  if (attempt.status === 'succeeded') return '查看最终办理记录';
  if (attempt.status === 'failed') return '查看失败原因和核对记录';
  if (attempt.status === 'cancelled') return '查看撤销记录';
  return '查看办理状态';
}

function executionResponsibility(status: string) {
  if (['unknown', 'manual_reconciliation_required', 'timed_out', 'interrupted'].includes(status)) return '财税人员人工核对';
  if (status === 'calling') return '等待外部办理结果';
  if (['succeeded', 'failed', 'cancelled'].includes(status)) return '结果已留痕';
  return '当前经办人';
}

function executionErrorLabel(code?: string | null) {
  const labels: Record<string, string> = {
    PROCESS_RESTART_INTERRUPTED: '办理过程中断，需要核对外部结果',
    RECONCILIATION_REQUIRED: '外部结果不明确，需要人工核对',
    PROVIDER_TIMEOUT: '等待外部办理结果超时',
    PROVIDER_UNAVAILABLE: '外部办理服务暂不可用'
  };
  return code ? labels[code] || '需要核对外部办理结果' : '无异常说明';
}

function executionReasonLabel(reason: string) {
  const labels: Record<string, string> = {
    'execution created': '执行事项已创建',
    'manual cancellation before external call': '外部服务开始前由人工撤销',
    'process restart recovery': '办理中断后进入人工核对',
    'manual reconciliation required': '已转人工核对',
    'manual reconciliation opened': '已转人工核对'
  };
  if (reason.startsWith('manual reconciliation:')) return '人工核对结果已确认';
  return labels[reason] || '状态已由系统更新';
}

function statusTone(status: string): 'default' | 'review' | 'complete' | 'warning' | 'risk' {
  if (['rejected', 'failed', 'execution_failed', 'blocked', 'receipt_rejected', 'timed_out', 'interrupted', 'unknown', 'manual_reconciliation_required'].includes(status)) return 'risk';
  if (['approved', 'execution_succeeded', 'posted', 'succeeded', 'completed', 'done', 'closed'].includes(status)) return 'complete';
  if (['pending', 'open', 'waiting_confirmation', 'pending_approval'].includes(status)) return 'warning';
  if (['pending_review', 'needs_review', 'receipt_reviewing'].includes(status)) return 'review';
  if (status === 'supplement_ready') return 'complete';
  return 'default';
}

function segmentButtonClass(active: boolean, danger = false) {
  return `operator-segment-button ${active ? (danger ? 'operator-segment-danger' : 'operator-segment-active') : ''}`;
}

function draftStatusAction(draft: AccountingVoucherDraft) {
  if (draft.status === 'pending_review') return '等待有权限的负责人确认';
  if (draft.status === 'approved') return '发起正式入账审批';
  if (draft.status === 'rejected') return '修改后重新提交';
  if (draft.status === 'posted') return '查看正式凭证';
  return '编辑并提交主管审核';
}

function confidenceRisk(value?: number) {
  if (!Number.isFinite(value)) return '未标记';
  if (Number(value) < 7000) return '高';
  if (Number(value) < 8500) return '中';
  return '低';
}

function riskLevelLabel(value?: string) {
  if (value === 'L3') return '高';
  if (value === 'L2') return '中';
  if (value === 'L1') return '低';
  return value || '未标记';
}

function artifactNextAction(artifact: OperatorAiArtifact) {
  if (artifact.resultLayer?.isFormalResult) return '核对正式结果和回执依据';
  if (artifact.resultLayer?.executionMode === 'sandbox_validation') return '核对沙箱记录，不得作为正式结果';
  if (artifact.resultLayer?.layerType === 'authorized_instruction') return '等待人工确认办理并取得真实回执';
  if (artifact.reviewStatus === 'pending_review') return '核对依据并给出人工结论';
  if (artifact.reviewStatus === 'approved') return '等待后续人工办理';
  if (artifact.reviewStatus === 'rejected') return '等待修改后重新提交';
  if (artifact.reviewStatus === 'manual_handoff') return '由人工继续处理';
  return '查看建议内容';
}

function artifactOutputTypeLabel(outputType: string) {
  const labels: Record<string, string> = {
    customer_answer: '客户回复建议',
    material_checklist: '资料清单',
    voucher_draft: '凭证草稿',
    account_subject_suggestion: '会计科目建议',
    report_explanation: '报表说明',
    risk_hint: '风险提示',
    filing_preparation_draft: '申报准备草稿',
    declaration_draft: '申报准备草稿',
    invoice_draft: '开票信息草稿',
    execution_suggestion: '办理建议',
    workflow_summary: '事项摘要',
    handoff_note: '人工接管说明'
  };
  return labels[outputType] || 'AI 建议';
}

function artifactReviewResultLabel(reviewStatus: OperatorAiArtifact['reviewStatus']) {
  const labels: Record<OperatorAiArtifact['reviewStatus'], string> = {
    not_required: '无需再次确认',
    pending_review: '待客户确认',
    approved: '人工已采纳',
    rejected: '已退回修改',
    manual_handoff: '已转人工处理'
  };
  return labels[reviewStatus];
}

function userNameById(bootstrap: AgencyBootstrap, userId: string) {
  return bootstrap.users.find((user) => user.id === userId)?.name || '已授权审核人';
}

function artifactPayloadText(payload: Record<string, unknown>, key: string) {
  const value = payload?.[key];
  return typeof value === 'string' && value.trim() ? value.trim() : '';
}

function artifactPayloadFacts(payload: Record<string, unknown>) {
  const hiddenKeys = /(?:password|token|secret|authorization|cookie|apiKey|model|prompt|tool|actionType|proposedOperation|aiActionId|Id$|Ref$)/i;
  return Object.entries(payload || {})
    .filter(([key, value]) => !hiddenKeys.test(key) && value !== null && value !== undefined && value !== '')
    .map(([key, value]) => {
      const label = artifactPayloadLabel(key);
      return label ? { label, value: artifactPayloadValue(key, value) } : null;
    })
    .filter((fact): fact is { label: string; value: string } => Boolean(fact))
    .slice(0, 6);
}

function artifactPayloadLabel(key: string) {
  const labels: Record<string, string> = {
    answer: '建议回复',
    summary: '识别摘要',
    period: '所属期',
    reason: '判断原因',
    recommendation: '建议处理方式',
    missingFields: '缺失信息',
    requiredData: '待补资料',
    riskCode: '风险类型',
    amountCents: '涉及金额',
    taxAmountCents: '涉及税额',
    confidence: '可信程度',
    lines: '凭证明细'
  };
  return labels[key] || '';
}

function artifactPayloadValue(key: string, value: unknown) {
  if (key === 'riskCode' && typeof value === 'string') {
    const labels: Record<string, string> = {
      invoice_amount_abnormal: '发票金额异常',
      material_missing: '资料不完整',
      period_mismatch: '所属期不一致'
    };
    return labels[value] || '需人工判断的风险';
  }
  if (typeof value === 'number') return key.toLowerCase().endsWith('cents') ? money(value) : String(value);
  if (typeof value === 'boolean') return value ? '是' : '否';
  if (typeof value === 'string') return value.length > 120 ? `${value.slice(0, 120)}…` : value;
  if (Array.isArray(value)) {
    if (value.every((item) => ['string', 'number'].includes(typeof item))) {
      return value.slice(0, 5).join('、');
    }
    return `${value.length} 项明细`;
  }
  return '已生成结构化内容';
}

function formatConfidence(value?: number) {
  return Number.isFinite(value) ? `${(Number(value) / 100).toFixed(0)}%` : '未提供';
}

function accountCodeForName(name: string) {
  if (name.includes('银行存款')) return '1002';
  if (name.includes('应收账款')) return '1122';
  if (name.includes('应付账款')) return '2202';
  if (name.includes('主营业务收入')) return '6001';
  if (name.includes('管理费用')) return '6602';
  return '';
}

function money(value: number) {
  return new Intl.NumberFormat('zh-CN', { style: 'currency', currency: 'CNY' }).format(Number(value || 0) / 100);
}

function eventLabel(action: string) {
  const labels: Record<string, string> = {
    'voucher:draft_generated': 'AI 生成建议',
    'voucher:approved': '建议已采纳',
    'voucher:rejected': '建议已驳回',
    'accounting:voucher_draft_created': '创建凭证草稿',
    'accounting:voucher_draft_updated': '修改草稿',
    'accounting:voucher_submitted_for_review': '提交主管审核',
    'accounting:voucher_draft_approved': '主管批准草稿',
    'accounting:voucher_draft_rejected': '主管驳回草稿'
  };
  return labels[action] || action;
}

function formatDateTime(value: string) {
  const time = new Date(value);
  return Number.isNaN(time.getTime()) ? value : time.toLocaleString('zh-CN', { hour12: false });
}

function statementLabel(type: string) {
  const labels: Record<string, string> = {
    balance_sheet: '资产负债表',
    income_statement: '利润表',
    cash_flow_statement: '现金流量表'
  };
  return labels[type] || type;
}

function trialBalanceDebit(trialBalance: AccountingTrialBalance) {
  return Number(trialBalance.totals?.periodDebitCents ?? trialBalance.totals?.debitTotalCents ?? 0);
}

function trialBalanceCredit(trialBalance: AccountingTrialBalance) {
  return Number(trialBalance.totals?.periodCreditCents ?? trialBalance.totals?.creditTotalCents ?? 0);
}

function filingCheckDetail(detail: string) {
  const labels: Record<string, string> = {
    '由 Accounting OS 生成': '由正式账务数据生成',
    '按正式凭证和总账汇总': '按正式凭证和总账核对',
    'balance_sheet': '资产负债表',
    'income_statement': '利润表',
    'cash_flow_statement': '现金流量表',
    '已齐全': '三大报表已齐全'
  };
  if (labels[detail]) return labels[detail];
  return detail
    .split(',')
    .map((value) => labels[value] || '待补报表')
    .join('、');
}

function downloadAccountingReport(
  exportId: string,
  statements: Array<{ statementType: string; period: string; lines: Array<{ code: string; label: string; amountCents: number }> }>
) {
  if (typeof document === 'undefined') return;
  const payload = {
    exportId,
    source: '正式账务数据',
    statements: statements.map((statement) => ({
      type: statementLabel(statement.statementType),
      period: statement.period,
      lines: statement.lines.map((line) => ({
        code: line.code,
        label: line.label,
        amountCents: line.amountCents
      }))
    }))
  };
  const url = URL.createObjectURL(new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = `财务报表-${statements[0]?.period || currentPeriod()}.json`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

function errorMessage(cause: unknown) {
  const code = cause && typeof cause === 'object' && 'code' in cause ? String(cause.code || '') : '';
  if (code === 'T81_USER_CREDIT_LIMIT_EXCEEDED') return '额度不足，任务未创建，请联系机构管理员。';
  if (code === 'T81_CREDITS_INSUFFICIENT') return '机构额度不足，任务未创建，请联系机构管理员。';
  if (code === 'T81_BILLING_DISABLED') return '任务额度服务已停用，任务未创建，请联系机构管理员。';
  if (cause instanceof WorkflowApiError) return cause.message;
  if (cause instanceof TypeError && /fetch|network|load failed/i.test(cause.message)) {
    return '网络连接失败，请重试。';
  }
  return cause instanceof Error ? cause.message : '操作失败，请稍后重试。';
}

function serviceFactDetails(item: QueueItem, value: BackendTicket | BackendBusinessCase | BackendTaxTask | undefined) {
  if (!value) return [{ label: '当前状态', value: '事项已更新，请刷新' }];
  if (item.kind === 'ticket') {
    const ticket = value as BackendTicket;
    return [
      { label: '问题说明', value: ticket.reason || item.title },
      { label: '工单类型', value: ticket.typeLabel || serviceTypeLabel(ticket.type) },
      { label: '优先级', value: ticket.priorityLabel || priorityLabel(ticket.priority) },
      { label: '当前状态', value: ticket.statusLabel || statusLabel(ticket.status) }
    ];
  }
  if (item.kind === 'case') {
    const businessCase = value as BackendBusinessCase;
    return [
      { label: '业务类型', value: serviceTypeLabel(businessCase.businessType) },
      { label: '资料状态', value: statusLabel(businessCase.materialStatus || '') },
      { label: '审核状态', value: statusLabel(businessCase.reviewStatus || '') },
      { label: '客户确认', value: statusLabel(businessCase.customerConfirmationStatus || '') }
    ];
  }
  const task = value as BackendTaxTask;
  return [
    { label: '事项说明', value: task.summary || task.title || serviceTypeLabel(task.type) },
    { label: '事项类型', value: serviceTypeLabel(task.type) },
    { label: '当前状态', value: task.statusLabel || statusLabel(task.status) },
    { label: '所需资料', value: task.requiredData?.length ? task.requiredData.join('、') : '暂无补充要求' }
  ];
}

function serviceTypeLabel(type: string) {
  const labels: Record<string, string> = {
    consultation: '客户咨询',
    customer_service: '客户服务',
    human_handoff: '人工跟进',
    invoice: '开票',
    bookkeeping: '做账',
    tax: '申报',
    tax_filing: '申报',
    risk: '风险复核',
    collection: '收费跟进'
  };
  return labels[type] || '服务事项';
}

function priorityLabel(priority: string) {
  const labels: Record<string, string> = { normal: '普通', high: '重要', urgent: '紧急' };
  return labels[priority] || '普通';
}
