'use client';

import { useEffect, useState } from 'react';
import type {
  BackendBusinessCase,
  BackendBusinessObject,
  BackendChatAttachment,
  BackendExecutionEvidence,
  BackendInvoice,
  BackendInvoiceSupplementReview,
  BackendTaxTask,
  BackendTicket,
  BackendUser
} from '@/lib/agency-api';
import { WorkspaceDrawer } from '@/components/workspace/workspace-shell-primitives';
import { WorkspaceChoicePresets } from '@/components/workspace/workspace-intelligence';

const customerDisputeReasonPresets = [
  { value: '金额或税额与确认内容不一致', label: '金额或税额不一致' },
  { value: '资料内容需要更正或补充', label: '资料需要更正' },
  { value: '服务结果与已约定事项不一致', label: '与约定不一致' }
];

export type CustomerMatter = {
  id: string;
  sourceTaskId: string;
  businessObjectId?: string;
  title: string;
  type: string;
  status: string;
  updatedAt: string;
  ownerName: string;
  task?: BackendTaxTask;
  businessCase?: BackendBusinessCase;
  businessObject?: BackendBusinessObject;
  evidence?: BackendExecutionEvidence;
};

export type RejectedSupplementAttachment = {
  invoice: BackendInvoice;
  sessionId: string;
  attachment: BackendChatAttachment;
  review: BackendInvoiceSupplementReview;
};

type TodoPanelProps = {
  open: boolean;
  onClose: () => void;
  missingMaterials: string[];
  supplementActionCount: number;
  rejectedSupplements: RejectedSupplementAttachment[];
  replacementPendingId: string;
  replacementProgress: number;
  replacementError: string;
  onReplacementUpload: (item: RejectedSupplementAttachment, file?: File) => void;
  selectedMatter?: CustomerMatter;
  disputeReason: string;
  onDisputeReasonChange: (value: string) => void;
  actionPending: boolean;
  actionError: string;
  onConfirm: () => void;
  onDispute: () => void;
};

export function CustomerTodoPanel({
  open,
  onClose,
  missingMaterials,
  supplementActionCount,
  rejectedSupplements,
  replacementPendingId,
  replacementProgress,
  replacementError,
  onReplacementUpload,
  selectedMatter,
  disputeReason,
  onDisputeReasonChange,
  actionPending,
  actionError,
  onConfirm,
  onDispute
}: TodoPanelProps) {
  const [showCustomReason, setShowCustomReason] = useState(false);

  useEffect(() => {
    if (!open) {
      setShowCustomReason(false);
      return;
    }
    setShowCustomReason(Boolean(disputeReason)
      && !customerDisputeReasonPresets.some((preset) => preset.value === disputeReason));
  }, [open, selectedMatter?.id]);

  return (
    <WorkspaceDrawer open={open} title="我的待办" onClose={onClose}>
      <div className="space-y-5">
        <section>
          <div className="flex items-center justify-between gap-3">
            <h2 className="text-sm font-semibold">待补充资料</h2>
            <span className="text-xs text-muted">{supplementActionCount} 项</span>
          </div>
          {missingMaterials.length ? (
            <ul className="mt-3 space-y-2">
              {missingMaterials.map((item) => (
                <li key={item} className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800">{item}</li>
              ))}
            </ul>
          ) : <p className="mt-3 text-sm text-muted">暂无明确待补资料</p>}
          {rejectedSupplements.length ? (
            <div className="mt-3 space-y-2 border-t border-line pt-3">
              {rejectedSupplements.map((item) => {
                const inputId = `replacement-${item.attachment.id}`;
                const uploading = replacementPendingId === item.attachment.id;
                return (
                  <article key={item.attachment.id} className="rounded-md border border-red-100 bg-red-50/60 px-3 py-3">
                    <p className="break-words text-sm font-medium text-ink">{item.attachment.name}</p>
                    <p className="mt-1 break-words text-xs leading-5 text-red-700">
                      退回原因：{item.review.reason || '资料内容需要重新补充'}
                    </p>
                    <input
                      id={inputId}
                      type="file"
                      accept="application/pdf,image/png,image/jpeg"
                      disabled={Boolean(replacementPendingId)}
                      className="hidden"
                      onChange={(event) => {
                        const file = event.target.files?.[0];
                        event.target.value = '';
                        onReplacementUpload(item, file);
                      }}
                    />
                    <button
                      type="button"
                      data-action="customer-upload-replacement"
                      disabled={Boolean(replacementPendingId)}
                      onClick={() => document.getElementById(inputId)?.click()}
                      className="mt-3 rounded-md border border-line bg-white px-3 py-2 text-xs font-semibold text-slate-700 transition hover:border-brand hover:text-brand disabled:cursor-not-allowed disabled:text-slate-400"
                    >
                      {uploading ? `替代文件上传中 ${replacementProgress}%` : '补传替代文件'}
                    </button>
                  </article>
                );
              })}
              {replacementError ? <p className="text-xs leading-5 text-red-700">{replacementError}</p> : null}
            </div>
          ) : null}
        </section>

        {selectedMatter?.status === 'customer_confirming' && selectedMatter.businessObjectId ? (
          <section className="border-t border-line pt-5" data-selection-first="customer-dispute">
            <h3 className="text-sm font-semibold">确认结果</h3>
            <p className="mt-2 text-sm text-muted">{selectedMatter.title}</p>
            <div className="customer-dispute-presets mt-3">
              <WorkspaceChoicePresets
                label="如有异议，请先选择原因"
                value={showCustomReason ? '' : disputeReason}
                options={customerDisputeReasonPresets}
                onChange={(reason) => {
                  setShowCustomReason(false);
                  onDisputeReasonChange(reason);
                }}
                testId="customer-dispute-preset"
              />
              <button
                type="button"
                className="workspace-choice-preset customer-dispute-custom-trigger mt-2"
                data-action="customer-dispute-preset-custom"
                aria-pressed={showCustomReason}
                onClick={() => {
                  setShowCustomReason(true);
                  onDisputeReasonChange('');
                }}
              >
                <span><strong>其他原因</strong></span>
                <span className="workspace-choice-check" aria-hidden="true">✓</span>
              </button>
            </div>
            {showCustomReason ? (
              <textarea
                value={disputeReason}
                onChange={(event) => onDisputeReasonChange(event.target.value)}
                rows={3}
                aria-label="其他异议原因"
                placeholder="请补充需要核对的事实"
                className="mt-3 w-full resize-none rounded-md border border-line px-3 py-2 text-sm outline-none focus:border-brand focus:ring-2 focus:ring-blue-100"
              />
            ) : null}
            <div className="mt-3 grid grid-cols-2 gap-2">
              <button
                type="button"
                data-action="customer-confirm"
                disabled={actionPending}
                onClick={() => { if (window.confirm('确认该服务结果？')) onConfirm(); }}
                className="rounded-md bg-brand px-3 py-2 text-sm font-semibold text-white disabled:cursor-not-allowed disabled:bg-slate-300"
              >确认结果</button>
              <button
                type="button"
                data-action="customer-dispute"
                disabled={actionPending}
                onClick={onDispute}
                className="rounded-md border border-line bg-white px-3 py-2 text-sm font-semibold text-slate-700 hover:border-brand hover:text-brand disabled:cursor-not-allowed"
              >提出异议</button>
            </div>
            {actionError ? <p className="mt-2 text-sm text-red-700">{actionError}</p> : null}
          </section>
        ) : null}
      </div>
    </WorkspaceDrawer>
  );
}

type ProgressPanelProps = {
  open: boolean;
  onClose: () => void;
  matters: CustomerMatter[];
  selectedMatter?: CustomerMatter;
  onSelectMatter: (matterId: string) => void;
  openTickets: BackendTicket[];
  users: BackendUser[];
};

export function CustomerProgressPanel({
  open,
  onClose,
  matters,
  selectedMatter,
  onSelectMatter,
  openTickets,
  users
}: ProgressPanelProps) {
  return (
    <WorkspaceDrawer open={open} title="服务进度" onClose={onClose}>
      <div className="space-y-5">
        <section className="border-b border-line pb-5">
          <div className="flex items-center justify-between gap-3 border-b border-line px-4 py-3">
            <h2 className="text-sm font-semibold">事项进度</h2>
            <span className="text-xs text-muted">{matters.length} 项</span>
          </div>
          <div className="customer-progress-timeline" data-component="progress-timeline">
            {matters.map((matter) => (
              <button
                key={matter.id}
                type="button"
                data-matter-id={matter.id}
                data-active={selectedMatter?.id === matter.id}
                onClick={() => onSelectMatter(matter.id)}
                className="customer-progress-step"
              >
                <span className="customer-progress-step-marker" aria-hidden="true" />
                <span className="customer-progress-step-copy"><strong>{matter.title}</strong><small>{businessTypeLabel(matter.type)} · {formatDate(matter.updatedAt)}</small></span>
                <span className={`shrink-0 rounded-md px-2 py-1 text-xs font-medium ${statusClass(matter.status)}`}>{statusLabel(matter.status)}</span>
              </button>
            ))}
            {!matters.length ? <p className="px-3 py-8 text-center text-sm text-muted">暂无服务事项</p> : null}
          </div>
        </section>

        {selectedMatter ? (
          <section>
            <div className="flex items-start justify-between gap-3">
              <h2 className="min-w-0 truncate text-sm font-semibold">{selectedMatter.title}</h2>
              <span className={`shrink-0 rounded-md px-2 py-1 text-xs font-medium ${statusClass(selectedMatter.status)}`}>
                {statusLabel(selectedMatter.status)}
              </span>
            </div>
            <dl className="customer-progress-facts mt-4">
              <FactRow label="负责人" value={selectedMatter.ownerName} />
              <FactRow label="当前阶段" value={statusLabel(selectedMatter.status)} />
              <FactRow label="下一步" value={nextAction(selectedMatter.status)} />
              <FactRow label="更新时间" value={formatDateTime(selectedMatter.updatedAt)} />
            </dl>
            {selectedMatter.evidence ? (
              <div className="mt-4 rounded-md border border-emerald-200 bg-emerald-50 p-3">
                <p className="text-xs font-medium text-emerald-800">服务回执</p>
                <p className="mt-2 text-sm leading-6 text-emerald-800">{receiptText(selectedMatter.evidence)}</p>
              </div>
            ) : null}
          </section>
        ) : null}

        {openTickets.length ? (
          <section className="border-t border-line pt-5">
            <h2 className="text-sm font-semibold">人工跟进</h2>
            <div className="mt-3 space-y-2">
              {openTickets.slice(0, 4).map((ticket) => (
                <div key={ticket.id} className="customer-progress-ticket">
                  <p className="text-sm font-medium text-ink">{ticket.typeLabel || '人工工单'}</p>
                  <p className="mt-1 line-clamp-2 text-xs leading-5 text-muted">{ticket.reason}</p>
                  <p className="mt-2 text-xs text-muted">
                    {ticket.statusLabel || ticket.status} · {assignedUserName(users, ticket.assignedTo)}
                  </p>
                </div>
              ))}
            </div>
          </section>
        ) : null}
      </div>
    </WorkspaceDrawer>
  );
}

function FactRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="customer-progress-fact">
      <dt>{label}</dt>
      <dd>{value}</dd>
    </div>
  );
}

export function businessTypeLabel(type: string): string {
  return {
    invoice: '开票', tax: '申报', tax_filing: '申报', bookkeeping: '做账', risk: '风险复核', consultation: '客户咨询'
  }[type] || '服务事项';
}

function statusLabel(status: string): string {
  return {
    created: '已提交', generated: '已提交', materials_pending: '待补资料', drafting: '处理中',
    draft_reviewing: '待复核', reviewing: '待复核', draft_rejected: '需补充', rejected: '需补充',
    authorized: '已审核', approved: '已审核', manual_executing: '办理中', provider_executing: '办理中',
    receipt_uploaded: '回执待复核', receipt_reviewing: '回执待复核', receipt_rejected: '回执需补充',
    execution_failed: '办理异常', customer_confirming: '待您确认', customer_confirmed: '已确认',
    customer_disputed: '异议处理中', completed: '已完成', archived: '已归档'
  }[status] || status || '状态待更新';
}

function nextAction(status: string): string {
  if (['created', 'generated', 'drafting'].includes(status)) return '等待财税人员处理';
  if (['materials_pending', 'draft_rejected', 'rejected', 'receipt_rejected'].includes(status)) return '按待补资料清单补充';
  if (['draft_reviewing', 'reviewing', 'receipt_uploaded', 'receipt_reviewing'].includes(status)) return '等待负责人复核';
  if (['authorized', 'approved', 'manual_executing', 'provider_executing'].includes(status)) return '等待业务办理和回执';
  if (status === 'customer_confirming') return '确认结果或提交异议';
  if (status === 'customer_disputed') return '等待财税人员跟进异议';
  if (['customer_confirmed', 'completed', 'archived'].includes(status)) return '无需操作';
  return '联系负责人确认';
}

function statusClass(status: string): string {
  if (['customer_confirmed', 'completed', 'archived'].includes(status)) return 'bg-emerald-50 text-emerald-700';
  if (['draft_rejected', 'rejected', 'receipt_rejected', 'execution_failed', 'customer_disputed'].includes(status)) return 'bg-red-50 text-red-700';
  if (status === 'customer_confirming') return 'bg-blue-50 text-brand';
  return 'bg-amber-50 text-amber-700';
}

function receiptText(evidence: BackendExecutionEvidence): string {
  const summary = evidence.receiptSummary || {};
  const values = [
    summary.invoice_number ? `发票号 ${summary.invoice_number}` : '',
    summary.invoice_date ? `日期 ${summary.invoice_date}` : '',
    summary.buyer_name ? `购方 ${summary.buyer_name}` : '',
    typeof summary.amount_cents === 'number' ? `金额 ¥${(summary.amount_cents / 100).toFixed(2)}` : ''
  ].filter(Boolean);
  return values.join('；') || '回执已通过人工复核';
}

function assignedUserName(users: BackendUser[], userId?: string | null): string {
  if (!userId) return '待分配负责人';
  return users.find((item) => item.id === userId)?.name || '待分配负责人';
}

function formatDate(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '-';
  return new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit' }).format(date);
}

function formatDateTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '-';
  return new Intl.DateTimeFormat('zh-CN', {
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false
  }).format(date);
}
