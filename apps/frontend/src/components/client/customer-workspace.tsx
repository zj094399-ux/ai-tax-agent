'use client';

import { useEffect, useMemo, useState } from 'react';
import type {
  AgencyBootstrap,
  BackendExecutionEvidence,
  BackendInvoice,
  BackendUser
} from '@/lib/agency-api';
import {
  confirmCustomerBusinessObject,
  disputeCustomerBusinessObject,
  uploadCustomerAttachment
} from '@/lib/customer-api';
import { isCustomerAuthoredMessage } from '@/lib/customer-view';
import { isBackendAgencyStaff } from '@/policies';
import { ClientConversationPanel } from './client-conversation-panel';
import {
  businessTypeLabel,
  CustomerProgressPanel,
  CustomerTodoPanel,
  type CustomerMatter,
  type RejectedSupplementAttachment
} from './customer-workspace-panels';
import { WorkspaceIntelligenceBar } from '@/components/workspace/workspace-intelligence';
import { logoutCurrentSession } from '@/lib/agency-api';
import { WorkspaceAccountSettings } from '@/components/workspace/workspace-account-settings';

type CustomerWorkspaceProps = {
  bootstrap: AgencyBootstrap;
  refresh: () => Promise<AgencyBootstrap>;
};

export function CustomerWorkspace({ bootstrap: initialBootstrap, refresh }: CustomerWorkspaceProps) {
  const [bootstrap, setBootstrap] = useState(initialBootstrap);
  const [initialLoading, setInitialLoading] = useState(initialBootstrap.enterprises.length === 0);
  const [initialError, setInitialError] = useState('');

  useEffect(() => setBootstrap(initialBootstrap), [initialBootstrap]);
  useEffect(() => {
    if (initialBootstrap.enterprises.length > 0) {
      setInitialLoading(false);
      setInitialError('');
      return;
    }
    let active = true;
    refresh()
      .then((next) => { if (active) setBootstrap(next); })
      .catch((reason) => { if (active) setInitialError(reason instanceof Error ? reason.message : '服务台加载失败'); })
      .finally(() => { if (active) setInitialLoading(false); });
    return () => { active = false; };
  }, [initialBootstrap.enterprises.length, refresh]);
  const enterprise = bootstrap.enterprises.find((item) => item.id === bootstrap.currentUser.enterpriseId)
    || bootstrap.enterprises[0];
  const sessions = useMemo(() => bootstrap.sessions
    .filter((item) => !enterprise || item.enterpriseId === enterprise.id)
    .sort((left, right) => timestamp(right.updatedAt) - timestamp(left.updatedAt)), [bootstrap.sessions, enterprise]);
  const session = sessions[0];
  const matters = useMemo(() => buildCustomerMatters(bootstrap), [bootstrap]);
  const [selectedMatterId, setSelectedMatterId] = useState<string>();
  const [disputeReason, setDisputeReason] = useState('');
  const [actionError, setActionError] = useState('');
  const [actionPending, setActionPending] = useState(false);
  const [replacementPendingId, setReplacementPendingId] = useState('');
  const [replacementProgress, setReplacementProgress] = useState(0);
  const [replacementError, setReplacementError] = useState('');
  const [activePanel, setActivePanel] = useState<'todos' | 'progress' | null>(null);

  useEffect(() => {
    if (!selectedMatterId || !matters.some((matter) => matter.id === selectedMatterId)) {
      setSelectedMatterId(matters[0]?.id);
    }
  }, [matters, selectedMatterId]);

  const selectedMatter = matters.find((matter) => matter.id === selectedMatterId) || matters[0];
  const missingMaterials = collectMissingMaterials(bootstrap);
  const rejectedSupplements = useMemo(
    () => collectRejectedSupplementAttachments(bootstrap),
    [bootstrap]
  );
  const supplementActionCount = rejectedSupplements.length || missingMaterials.length;
  const waitingConfirmation = matters.filter((matter) => matter.status === 'customer_confirming').length;
  const openTickets = bootstrap.tickets.filter((ticket) => !['resolved', 'closed', 'cancelled'].includes(ticket.status));

  async function handleConfirm() {
    if (!selectedMatter?.businessObjectId) return;
    setActionPending(true);
    setActionError('');
    try {
      await confirmCustomerBusinessObject(selectedMatter.businessObjectId, '企业客户通过网页确认结果');
      setBootstrap(await refresh());
      setActivePanel(null);
    } catch (reason) {
      setActionError(reason instanceof Error ? reason.message : '确认失败，请稍后重试');
    } finally {
      setActionPending(false);
    }
  }

  async function handleDispute() {
    if (!selectedMatter?.businessObjectId) return;
    if (disputeReason.trim().length < 4) {
      setActionError('请填写至少 4 个字符的异议原因');
      return;
    }
    setActionPending(true);
    setActionError('');
    try {
      await disputeCustomerBusinessObject(selectedMatter.businessObjectId, disputeReason.trim());
      setBootstrap(await refresh());
      setDisputeReason('');
    } catch (reason) {
      setActionError(reason instanceof Error ? reason.message : '异议提交失败，请稍后重试');
    } finally {
      setActionPending(false);
    }
  }

  async function handleReplacementUpload(
    item: RejectedSupplementAttachment,
    file?: File
  ) {
    if (!file || replacementPendingId) return;
    setReplacementPendingId(item.attachment.id);
    setReplacementProgress(0);
    setReplacementError('');
    try {
      await uploadCustomerAttachment(
        file,
        item.sessionId,
        setReplacementProgress,
        {
          replacesAttachmentId: item.attachment.id,
          idempotencyKey: `replacement:${item.attachment.id}:${file.size}:${file.lastModified}`
        }
      );
      setBootstrap(await refresh());
    } catch (reason) {
      setReplacementError(reason instanceof Error ? reason.message : '替代文件上传失败，请稍后重试');
    } finally {
      setReplacementPendingId('');
      setReplacementProgress(0);
    }
  }

  function showProgress() {
    setActivePanel('progress');
  }

  function showTodos() {
    const confirming = matters.find((matter) => matter.status === 'customer_confirming');
    if (confirming) setSelectedMatterId(confirming.id);
    setActivePanel('todos');
  }

  async function switchAccount() {
    await logoutCurrentSession();
    window.location.replace('/login');
  }

  const currentTodo = supplementActionCount > 0
    ? { label: '补充资料', detail: `${supplementActionCount} 项待处理`, action: showTodos }
    : waitingConfirmation > 0
      ? { label: '确认结果', detail: `${waitingConfirmation} 项待确认`, action: showTodos }
      : null;
  const guidance = customerGuidance(supplementActionCount, waitingConfirmation, matters.length);

  if (initialLoading) {
    return <CustomerWorkspaceLoading userName={bootstrap.currentUser.name || bootstrap.currentUser.username} />;
  }
  if (initialError) {
    return <main className="customer-service-layout customer-service-loading"><h1>企业客户服务台</h1><p>{initialError}</p><button type="button" onClick={() => window.location.reload()}>重新加载</button></main>;
  }

  return (
    <div
      className="customer-service-layout"
      data-workspace-depth="customer"
      data-guidance-space="customer"
      data-role-journey="customer-service"
      data-progressive-workspace="customer"
      data-business-ready="true"
    >
      <section className="customer-service-header customer-conversation-hero">
        <div className="min-w-0">
          <p className="text-xs font-medium text-muted">企业客户</p>
          <h1 className="mt-1 min-w-0 text-2xl font-semibold leading-8 text-ink">{enterprise?.name || bootstrap.currentUser.company || '当前企业'}</h1>
        </div>
        <div className="customer-service-actions customer-service-orbit-actions" aria-label="客户服务入口">
          <button type="button" data-action="customer-open-todos" onClick={showTodos}>
            <span>我的待办</span>
            <strong>{supplementActionCount + waitingConfirmation}</strong>
          </button>
          <button type="button" data-action="customer-open-progress" onClick={showProgress}>
            <span>服务进度</span>
            <strong>{matters.length}</strong>
          </button>
          <WorkspaceAccountSettings
            userName={bootstrap.currentUser.name || bootstrap.currentUser.username}
            roleLabel="企业客户"
            workspaceOptions={[]}
            onSwitchWorkspace={(href) => window.location.assign(href)}
            onSwitchAccount={switchAccount}
          />
        </div>
      </section>

      {currentTodo ? <WorkspaceIntelligenceBar
        className="customer-current-todo"
        dataGuidanceSpace="customer"
        title={guidance.title}
        detail={guidance.detail}
        operationStateLabel={supplementActionCount || waitingConfirmation ? '等待您的操作' : '服务进行中'}
        operationStateTone={supplementActionCount || waitingConfirmation ? 'warning' : 'success'}
        evidenceLabel="服务记录与当前状态"
        signals={[
          { label: '待补资料', value: supplementActionCount, tone: supplementActionCount ? 'warning' : 'success' },
          { label: '待确认', value: waitingConfirmation, tone: waitingConfirmation ? 'warning' : 'success' },
          { label: '服务事项', value: matters.length }
        ]}
        actions={[
          { label: currentTodo.label, primary: true, onClick: currentTodo.action }
        ]}
      /> : null}

      <div className="min-w-0" data-customer-primary-workspace>
        <ClientConversationPanel
          enterpriseName={enterprise?.name || bootstrap.currentUser.company || '当前企业'}
          session={session}
          onRefresh={refresh}
        />
      </div>

      <CustomerTodoPanel
        open={activePanel === 'todos'}
        onClose={() => setActivePanel(null)}
        missingMaterials={missingMaterials}
        supplementActionCount={supplementActionCount}
        rejectedSupplements={rejectedSupplements}
        replacementPendingId={replacementPendingId}
        replacementProgress={replacementProgress}
        replacementError={replacementError}
        onReplacementUpload={(item, file) => void handleReplacementUpload(item, file)}
        selectedMatter={selectedMatter}
        disputeReason={disputeReason}
        onDisputeReasonChange={setDisputeReason}
        actionPending={actionPending}
        actionError={actionError}
        onConfirm={() => void handleConfirm()}
        onDispute={() => void handleDispute()}
      />
      <CustomerProgressPanel
        open={activePanel === 'progress'}
        onClose={() => setActivePanel(null)}
        matters={matters}
        selectedMatter={selectedMatter}
        onSelectMatter={setSelectedMatterId}
        openTickets={openTickets}
        users={bootstrap.users}
      />
    </div>
  );
}

function CustomerWorkspaceLoading({ userName }: { userName: string }) {
  return (
    <main className="customer-service-layout customer-service-loading" data-progressive-workspace="customer" data-business-ready="false" aria-busy="true">
      <header className="customer-service-header"><div><p className="text-xs font-medium text-muted">企业客户</p><h1>企业客户服务台</h1></div><span className="text-sm text-muted">{userName}</span></header>
      <section className="customer-service-loading-main" aria-live="polite"><strong>服务台已打开</strong><p>正在准备对话和服务进度…</p></section>
    </main>
  );
}

function customerGuidance(
  supplementActionCount: number,
  waitingConfirmation: number,
  matterCount: number
): { title: string; detail: string } {
  if (supplementActionCount > 0) {
    return {
      title: `${supplementActionCount} 项资料需要补充`,
      detail: '系统已定位待补内容，可直接选择文件提交；无需重复说明已知事项。'
    };
  }
  if (waitingConfirmation > 0) {
    return {
      title: `${waitingConfirmation} 项服务结果等待确认`,
      detail: '确认前可查看进度与结果；如有异议，先选择常见原因，必要时再补充文字。'
    };
  }
  if (matterCount > 0) {
    return {
      title: '当前没有需要立即处理的事项',
      detail: '服务正在按流程推进，有新待办时会自动出现在这里。'
    };
  }
  return {
    title: '可以直接咨询或提交服务需求',
    detail: '选择常用问题可快速开始，也可以在对话区说明具体事项。'
  };
}

function buildCustomerMatters(bootstrap: AgencyBootstrap): CustomerMatter[] {
  const taskById = new Map(bootstrap.taxTasks.map((task) => [task.id, task]));
  const objectByTaskId = new Map(bootstrap.businessObjects.map((item) => [item.sourceTaskId, item]));
  const evidenceByTaskId = new Map<string, BackendExecutionEvidence>();
  [...bootstrap.executionEvidenceRecords]
    .filter((item) => item.reviewStatus === 'approved')
    .sort((left, right) => evidenceTimestamp(right) - evidenceTimestamp(left))
    .forEach((item) => {
      if (!evidenceByTaskId.has(item.taskId)) evidenceByTaskId.set(item.taskId, item);
    });
  const caseTaskIds = new Set(bootstrap.businessCases.map((item) => item.sourceTaskId));
  const fromCases = bootstrap.businessCases.map((businessCase) => {
    const task = taskById.get(businessCase.sourceTaskId);
    const businessObject = businessCase.businessObjectId
      ? bootstrap.businessObjects.find((item) => item.id === businessCase.businessObjectId)
      : objectByTaskId.get(businessCase.sourceTaskId);
    return {
      id: businessCase.id,
      sourceTaskId: businessCase.sourceTaskId,
      businessObjectId: businessObject?.id || businessCase.businessObjectId || undefined,
      title: payloadText(businessCase.payload, 'title') || task?.title || businessTypeLabel(businessCase.businessType),
      type: businessCase.businessType,
      status: businessCase.status,
      updatedAt: businessCase.updatedAt,
      ownerName: businessCase.currentOwnerName || ownerNameForCase(bootstrap.users, businessCase.currentOwnerUserId),
      task,
      businessCase,
      businessObject,
      evidence: evidenceByTaskId.get(businessCase.sourceTaskId)
    } satisfies CustomerMatter;
  });
  const fromTasks = bootstrap.taxTasks
    .filter((task) => !caseTaskIds.has(task.id))
    .map((task) => ({
      id: task.id,
      sourceTaskId: task.id,
      businessObjectId: objectByTaskId.get(task.id)?.id,
      title: task.title || businessTypeLabel(task.type),
      type: task.type,
      status: objectByTaskId.get(task.id)?.status || task.status,
      updatedAt: task.updatedAt,
      ownerName: ownerNameForCase(bootstrap.users, task.reviewedBy),
      task,
      businessObject: objectByTaskId.get(task.id),
      evidence: evidenceByTaskId.get(task.id)
    } satisfies CustomerMatter));
  return [...fromCases, ...fromTasks].sort((left, right) => timestamp(right.updatedAt) - timestamp(left.updatedAt));
}

function collectMissingMaterials(bootstrap: AgencyBootstrap): string[] {
  const items = bootstrap.invoices.flatMap((invoice) => {
    const issues = (invoice.complianceResult?.issues || [])
      .filter((issue) => issue.type === 'missing')
      .map((issue) => issue.message || issue.field || '资料待补充');
    if (invoice.status === 'supplement_required'
      && invoice.failureReason
      && !invoiceHasActiveReplacementUpload(bootstrap, invoice)) {
      issues.unshift(invoice.failureReason);
    }
    return issues;
  });
  return [...new Set(items)];
}

function invoiceHasActiveReplacementUpload(
  bootstrap: AgencyBootstrap,
  invoice: BackendInvoice
): boolean {
  if (!invoice.sessionId) return false;
  const session = bootstrap.sessions.find((item) => item.id === invoice.sessionId);
  if (!session) return false;
  const requestedAt = invoice.supplementRequestedAt
    ? new Date(invoice.supplementRequestedAt).getTime()
    : 0;
  return session.messages.some((message) => (
    isCustomerAuthoredMessage(message)
    && message.content.startsWith('补充开票资料：')
    && message.attachment?.replacesAttachmentId
    && (!message.attachment.invoiceId || message.attachment.invoiceId === invoice.id)
    && (!invoice.supplementCycle
      || !message.attachment.supplementCycle
      || message.attachment.supplementCycle === invoice.supplementCycle)
    && (!requestedAt || new Date(message.createdAt).getTime() >= requestedAt)
  ));
}

function collectRejectedSupplementAttachments(
  bootstrap: AgencyBootstrap
): RejectedSupplementAttachment[] {
  const result: RejectedSupplementAttachment[] = [];
  for (const invoice of bootstrap.invoices) {
    if (invoice.status !== 'supplement_required' || !invoice.sessionId) continue;
    const session = bootstrap.sessions.find((item) => item.id === invoice.sessionId);
    if (!session) continue;
    const requestedAt = invoice.supplementRequestedAt
      ? new Date(invoice.supplementRequestedAt).getTime()
      : 0;
    const attachments = session.messages
      .filter((message) => (
        isCustomerAuthoredMessage(message)
        && message.content.startsWith('补充开票资料：')
        && message.attachment
        && (!message.attachment.invoiceId || message.attachment.invoiceId === invoice.id)
        && (!invoice.supplementCycle
          || !message.attachment.supplementCycle
          || message.attachment.supplementCycle === invoice.supplementCycle)
        && (!requestedAt || new Date(message.createdAt).getTime() >= requestedAt)
      ))
      .map((message) => message.attachment!);
    const supersededIds = new Set(
      attachments
        .map((attachment) => attachment.replacesAttachmentId)
        .filter((attachmentId): attachmentId is string => Boolean(attachmentId))
    );
    for (const attachment of attachments) {
      if (supersededIds.has(attachment.id)) continue;
      const review = invoice.supplementAttachmentReviews?.[attachment.id];
      if (review?.status !== 'rejected') continue;
      result.push({ invoice, sessionId: session.id, attachment, review });
    }
  }
  return result.sort((left, right) => (
    timestamp(right.review.reviewedAt) - timestamp(left.review.reviewedAt)
  ));
}

function ownerNameForCase(users: BackendUser[], userId?: string | null): string {
  if (!userId) return '机构待分配';
  const user = users.find((item) => item.id === userId);
  if (!isBackendAgencyStaff(user)) return '机构待分配';
  return user?.name || '机构待分配';
}

function payloadText(payload: Record<string, unknown> | undefined, key: string): string {
  const value = payload?.[key];
  return typeof value === 'string' ? value : '';
}

function timestamp(value: string | undefined): number {
  return new Date(value || 0).getTime();
}

function evidenceTimestamp(evidence: BackendExecutionEvidence): number {
  return timestamp(evidence.reviewedAt || evidence.createdAt);
}
