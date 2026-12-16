'use client';

import { useEffect, useRef, useState } from 'react';
import { AgencyApiError, type AgencyBootstrap, type BackendChatSession } from '@/lib/agency-api';
import { customerVisibleMessage, isCustomerAuthoredMessage } from '@/lib/customer-view';
import {
  createCustomerRequestId,
  downloadCustomerAttachment,
  requestCustomerHandoff,
  sendCustomerMessage,
  uploadCustomerAttachment
} from '@/lib/customer-api';
import { WorkspaceButton } from '@/components/workspace/workspace-shell-primitives';

type UploadState = 'ready' | 'uploading' | 'uploaded' | 'failed';

type AttachmentDraft = {
  id: string;
  file: File;
  status: UploadState;
  progress: number;
  error: string;
  retryAllowed?: boolean;
  failureCode?: string;
  serverId?: string;
};

type ClientConversationPanelProps = {
  enterpriseName: string;
  session?: BackendChatSession;
  onRefresh: () => Promise<AgencyBootstrap>;
};

type PendingRequest = {
  fingerprint: string;
  requestId: string;
};

const quickPrompts = [
  { label: '我要开票', message: '我要办理开票，请告诉我需要提交哪些资料。' },
  { label: '咨询问题', message: '' }
];

export function ClientConversationPanel({
  enterpriseName,
  session,
  onRefresh
}: ClientConversationPanelProps) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const submissionLockRef = useRef(false);
  const pendingMessageRef = useRef<PendingRequest | null>(null);
  const pendingHandoffRef = useRef<PendingRequest | null>(null);
  const responseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [activeSessionId, setActiveSessionId] = useState(session?.id);
  const [draft, setDraft] = useState('');
  const [attachments, setAttachments] = useState<AttachmentDraft[]>([]);
  const [sending, setSending] = useState(false);
  const [waitingForAnswer, setWaitingForAnswer] = useState(false);
  const [timedOut, setTimedOut] = useState(false);
  const [localWaitCancelled, setLocalWaitCancelled] = useState(false);
  const [error, setError] = useState('');
  const [handoffRequested, setHandoffRequested] = useState(false);

  useEffect(() => {
    if (session?.id) setActiveSessionId(session.id);
  }, [session?.id]);

  useEffect(() => () => {
    if (responseTimerRef.current) clearTimeout(responseTimerRef.current);
  }, []);

  function beginResponseTimer() {
    if (responseTimerRef.current) clearTimeout(responseTimerRef.current);
    setTimedOut(false);
    responseTimerRef.current = setTimeout(() => setTimedOut(true), 10_000);
  }

  function clearResponseTimer() {
    if (responseTimerRef.current) clearTimeout(responseTimerRef.current);
    responseTimerRef.current = null;
    setTimedOut(false);
  }

  function stopLocalWait() {
    setLocalWaitCancelled(true);
    clearResponseTimer();
  }

  function handleFiles(files: FileList | null) {
    if (!files?.length) return;
    const selected = Array.from(files).slice(0, 8).map((file) => ({
      id: globalThis.crypto?.randomUUID?.() || `${file.name}-${file.lastModified}-${file.size}`,
      file,
      status: 'ready' as const,
      progress: 0,
      error: ''
    }));
    setAttachments((current) => [...current, ...selected].slice(0, 8));
    if (fileInputRef.current) fileInputRef.current.value = '';
  }

  async function uploadOne(id: string, sessionId = activeSessionId): Promise<{ uploaded: boolean; sessionId?: string }> {
    const item = attachments.find((candidate) => candidate.id === id);
    if (!item || item.status === 'uploaded') return { uploaded: true, sessionId };
    setAttachments((current) => current.map((candidate) => candidate.id === id
      ? { ...candidate, status: 'uploading', progress: 1, error: '' }
      : candidate));
    try {
      const result = await uploadCustomerAttachment(item.file, sessionId, (progress) => {
        setAttachments((current) => current.map((candidate) => candidate.id === id
          ? { ...candidate, progress }
          : candidate));
      }, {
        idempotencyKey: `customer-upload:${sessionId || 'new'}:${id}`
      });
      if (result.sessionId) setActiveSessionId(result.sessionId);
      setAttachments((current) => current.map((candidate) => candidate.id === id
        ? {
            ...candidate,
            status: 'uploaded',
            progress: 100,
            serverId: result.attachment?.id,
            error: ''
          }
        : candidate));
      return { uploaded: true, sessionId: result.sessionId || sessionId };
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : '上传失败，请重试';
      const failureCode = reason instanceof AgencyApiError ? reason.code : 'UPLOAD_FAILED';
      const retryAllowed = ![
        'ATTACHMENT_SECURITY_CHECK_REJECTED',
        'ATTACHMENT_SECURITY_CHECK_UNAVAILABLE',
        'ATTACHMENT_STORAGE_UNAVAILABLE',
        'ATTACHMENT_STORAGE_NOT_ENABLED'
      ].includes(failureCode);
      setAttachments((current) => current.map((candidate) => candidate.id === id
        ? { ...candidate, status: 'failed', error: message, failureCode, retryAllowed }
        : candidate));
      setError(message);
      return { uploaded: false, sessionId };
    }
  }

  async function handleRetry(id: string) {
    if (submissionLockRef.current) return;
    submissionLockRef.current = true;
    setSending(true);
    setError('');
    try {
      const result = await uploadOne(id);
      if (result.uploaded) {
        await onRefresh();
        setAttachments((current) => current.filter((item) => item.id !== id));
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '刷新失败，请稍后重试');
    } finally {
      submissionLockRef.current = false;
      setSending(false);
    }
  }

  async function handleSend() {
    if (submissionLockRef.current) return;
    const content = draft.trim();
    if (!content && attachments.length === 0) return;
    submissionLockRef.current = true;
    setSending(true);
    setLocalWaitCancelled(false);
    setTimedOut(false);
    setError('');
    setHandoffRequested(false);
    try {
      let submissionSessionId = activeSessionId;
      for (const item of attachments) {
        if (item.status === 'uploaded') continue;
        const result = await uploadOne(item.id, submissionSessionId);
        submissionSessionId = result.sessionId || submissionSessionId;
        if (!result.uploaded) {
          await onRefresh();
          return;
        }
      }
      if (content) {
        const fingerprint = `${submissionSessionId || 'new'}:${content}`;
        const previous = pendingMessageRef.current;
        const requestId = previous?.fingerprint === fingerprint
          ? previous.requestId
          : createCustomerRequestId();
        pendingMessageRef.current = { fingerprint, requestId };
        setWaitingForAnswer(true);
        beginResponseTimer();
        const result = await sendCustomerMessage({
          message: content,
          sessionId: submissionSessionId,
          requestId
        });
        if (result.sessionId) setActiveSessionId(result.sessionId);
      }
      await onRefresh();
      pendingMessageRef.current = null;
      setDraft('');
      setAttachments([]);
      textareaRef.current?.focus();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '发送失败，请稍后重试');
    } finally {
      clearResponseTimer();
      submissionLockRef.current = false;
      setSending(false);
      setWaitingForAnswer(false);
      setLocalWaitCancelled(false);
    }
  }

  async function handleHumanHandoff(reasonOverride = '') {
    if (submissionLockRef.current) return;
    const reason = reasonOverride || draft.trim() || '客户通过网页主动请求人工协助';
    const fingerprint = `${activeSessionId || 'new'}:${reason}`;
    const previous = pendingHandoffRef.current;
    const requestId = previous?.fingerprint === fingerprint
      ? previous.requestId
      : createCustomerRequestId();
    pendingHandoffRef.current = { fingerprint, requestId };
    submissionLockRef.current = true;
    setSending(true);
    setLocalWaitCancelled(false);
    setError('');
    try {
      const result = await requestCustomerHandoff({
        sessionId: activeSessionId,
        reason,
        requestId
      });
      setHandoffRequested(Boolean(result.ok || result.ticket));
      await onRefresh();
      pendingHandoffRef.current = null;
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '人工转接失败，请稍后重试');
    } finally {
      submissionLockRef.current = false;
      setSending(false);
    }
  }

  function handleComposerKeyDown(event: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      if (!sending) void handleSend();
    }
  }

  return (
    <section className="customer-conversation-panel flex min-w-0 flex-col rounded-lg border border-line bg-white shadow-panel">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-5 py-4">
        <div className="min-w-0">
          <h2 className="truncate text-base font-semibold">咨询与提交资料</h2>
          <p className="mt-1 truncate text-xs text-muted">{enterpriseName}</p>
        </div>
        <WorkspaceButton
          data-action="customer-handoff"
          variant="secondary"
          size="touch"
          aria-label="转人工联系会计"
          disabled={sending}
          onClick={() => void handleHumanHandoff()}
        >
          联系会计
        </WorkspaceButton>
      </div>

      <div className="customer-conversation-messages flex-1 space-y-4 px-4 py-5 sm:px-5" aria-live="polite" aria-busy={sending}>
        {session?.messages?.length ? session.messages.map((message) => {
          const customerAuthored = isCustomerAuthoredMessage(message);
          const sources = customerAuthored ? [] : (message.context?.sources || []);
          const requiresHumanReview = !customerAuthored && Boolean(message.context?.requiresHumanReview);
          const alreadyTransferred = Boolean(message.context?.ticketId);
          return (
          <div key={message.id} className={`flex ${customerAuthored ? 'justify-end' : 'justify-start'}`}>
            <article
              data-answer-state={requiresHumanReview ? 'requires-human-review' : 'complete'}
              className={`min-w-0 max-w-[92%] rounded-lg px-4 py-3 text-sm leading-6 sm:max-w-[82%] ${
              customerAuthored ? 'bg-brand text-white' : 'border border-line bg-canvas text-ink'
            }`}
            >
              <p className="whitespace-pre-wrap break-words [overflow-wrap:anywhere]">{customerVisibleMessage(message)}</p>
              {message.attachment ? (
                <div className={`mt-3 rounded-md px-3 py-2 text-xs ${customerAuthored ? 'bg-white/15' : 'bg-white'}`}>
                  <p className="break-words font-medium [overflow-wrap:anywhere]">{message.attachment.name}</p>
                  <button
                    type="button"
                    className="mt-1 cursor-pointer font-medium underline-offset-2 hover:underline"
                    onClick={() => void downloadCustomerAttachment(message.attachment!.id, message.attachment!.name)
                      .catch((reason) => setError(reason instanceof Error ? reason.message : '附件下载失败'))}
                  >
                    下载附件
                  </button>
                </div>
              ) : null}
              {sources.length ? (
                <div className="mt-4 border-t border-line pt-3" aria-label="回答来源">
                  <p className="text-xs font-semibold text-slate-700">参考来源</p>
                  <ul className="mt-2 space-y-2">
                    {sources.map((source, index) => {
                      const url = safeSourceUrl(source.url);
                      const meta = sourceMeta(source.source, source.publishedAt);
                      return (
                        <li
                          key={`${source.title}-${source.url || index}`}
                          data-answer-source
                          className="min-w-0 rounded-md border border-line bg-white px-3 py-2"
                        >
                          {url ? (
                            <a
                              href={url}
                              target="_blank"
                              rel="noreferrer noopener"
                              className="block break-words text-sm font-medium text-brand underline-offset-4 hover:underline [overflow-wrap:anywhere]"
                            >
                              {source.title || '查看政策来源'}
                            </a>
                          ) : (
                            <p className="break-words text-sm font-medium text-ink [overflow-wrap:anywhere]">
                              {source.title || '政策来源'}
                            </p>
                          )}
                          {meta ? <p className="mt-1 break-words text-xs text-muted [overflow-wrap:anywhere]">{meta}</p> : null}
                        </li>
                      );
                    })}
                  </ul>
                </div>
              ) : null}
              {requiresHumanReview ? (
                <div className="mt-4 rounded-md border border-amber-200 bg-amber-50 px-3 py-3 text-amber-900">
                  <p className="text-sm font-medium">
                    {alreadyTransferred ? '已转交会计，等待人工确认' : '该回答需要财税人员确认'}
                  </p>
                  {!alreadyTransferred ? (
                    <WorkspaceButton
                      data-action="customer-contact-accountant"
                      variant="secondary"
                      size="touch"
                      disabled={sending}
                      onClick={() => void handleHumanHandoff(`请财税人员复核：${customerVisibleMessage(message).slice(0, 120)}`)}
                      className="mt-2"
                    >
                      联系会计
                    </WorkspaceButton>
                  ) : null}
                </div>
              ) : null}
            </article>
          </div>
        );}) : (
          <div className="rounded-md border border-dashed border-line bg-canvas px-4 py-8 text-center text-sm text-muted">
            请说出您要办理或咨询的事项，也可以直接上传资料。
          </div>
        )}
      </div>

      <div className="customer-conversation-composer border-t border-line p-4" data-ui="customer-composer">
        <div className="mb-3 flex flex-wrap gap-2">
          {quickPrompts.map((prompt) => (
            <WorkspaceButton
              key={prompt.label}
              data-action={`customer-prompt-${prompt.label}`}
              variant="secondary"
              size="touch"
              onClick={() => setDraft(prompt.message)}
            >
              {prompt.label}
            </WorkspaceButton>
          ))}
        </div>

        <div className="rounded-lg border border-line bg-canvas p-3 focus-within:border-brand focus-within:ring-2 focus-within:ring-blue-100">
          <textarea
            ref={textareaRef}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={handleComposerKeyDown}
            rows={3}
            placeholder="输入咨询、开票要求或资料说明"
            aria-label="咨询内容"
            className="w-full resize-none bg-transparent text-sm leading-6 text-ink outline-none placeholder:text-slate-400"
          />

          {attachments.length ? (
            <div className="mt-3 space-y-2">
              {attachments.map((item) => (
                <div key={item.id} className="rounded-md border border-line bg-white px-3 py-2">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="truncate text-xs font-medium text-ink">{item.file.name}</p>
                      <p className={`mt-1 text-xs ${item.status === 'failed' ? 'text-red-700' : 'text-muted'}`}>
                        {uploadStatusText(item)}
                      </p>
                    </div>
                    <div className="flex shrink-0 gap-2">
                      {item.status === 'failed' && item.retryAllowed !== false ? (
                        <WorkspaceButton size="compact" variant="ghost" disabled={sending} onClick={() => handleRetry(item.id)}>重试</WorkspaceButton>
                      ) : null}
                      {item.status !== 'uploading' ? (
                        <WorkspaceButton
                          size="compact"
                          variant="ghost"
                          onClick={() => setAttachments((current) => current.filter((candidate) => candidate.id !== item.id))}
                        >
                          移除
                        </WorkspaceButton>
                      ) : null}
                    </div>
                  </div>
                  {item.status === 'uploading' ? (
                    <div className="mt-2 h-1.5 overflow-hidden rounded bg-slate-100">
                      <div className="h-full bg-brand transition-all" style={{ width: `${item.progress}%` }} />
                    </div>
                  ) : null}
                </div>
              ))}
            </div>
          ) : null}

          <div className="mt-3 flex items-center gap-2">
            <input
              ref={fileInputRef}
              type="file"
              accept="application/pdf,image/png,image/jpeg"
              multiple
              className="hidden"
              onChange={(event) => handleFiles(event.target.files)}
            />
            <WorkspaceButton
              data-action="customer-upload"
              variant="secondary"
              size="touch"
              disabled={sending}
              onClick={() => fileInputRef.current?.click()}
            >
              上传资料
            </WorkspaceButton>
            <span className="min-w-0 flex-1" />
            <WorkspaceButton
              data-action="customer-send"
              variant="primary"
              size="touch"
              disabled={sending || (!draft.trim() && attachments.length === 0)}
              onClick={handleSend}
              aria-label="发送问题"
            >
              {sending ? '提交中' : '发送'}
            </WorkspaceButton>
          </div>
        </div>
        <div className="mt-2 min-h-5" aria-live="polite">
          {waitingForAnswer && !localWaitCancelled ? (
            <WorkspaceButton
              data-action="customer-cancel-wait"
              variant="ghost"
              size="compact"
              onClick={stopLocalWait}
            >
              停止页面等待
            </WorkspaceButton>
          ) : null}
          {timedOut && !localWaitCancelled ? (
            <p className="mt-1 text-sm text-amber-800">响应时间较长。您可以停止页面等待，本次问题不会重复提交。</p>
          ) : null}
          {localWaitCancelled ? (
            <p className="text-sm text-muted">已停止页面等待。本次问题仍只提交一次，稍后刷新即可查看回答。</p>
          ) : null}
          {handoffRequested ? <p className="text-sm text-blue-700">已转交会计，等待人工确认。</p> : null}
          {error ? <p aria-live="assertive" className="text-sm text-red-700">{error}</p> : null}
        </div>
      </div>
    </section>
  );
}

function uploadStatusText(item: AttachmentDraft): string {
  if (item.status === 'uploading') return `上传中 ${item.progress}%`;
  if (item.status === 'uploaded') return item.serverId ? `已上传 · ${item.serverId}` : '已上传';
  if (item.status === 'failed') return `上传失败：${item.error}`;
  return `${formatFileSize(item.file.size)} · 等待上传`;
}

function formatFileSize(size: number): string {
  if (size >= 1024 * 1024) return `${(size / 1024 / 1024).toFixed(1)} MB`;
  if (size >= 1024) return `${Math.ceil(size / 1024)} KB`;
  return `${size} B`;
}

function safeSourceUrl(value?: string): string {
  if (!value) return '';
  try {
    const parsed = new URL(value);
    return ['http:', 'https:'].includes(parsed.protocol) ? parsed.toString() : '';
  } catch {
    return '';
  }
}

function sourceMeta(source?: string, publishedAt?: string | null): string {
  const values = [source?.trim(), formatSourceDate(publishedAt)].filter(Boolean);
  return values.join(' · ');
}

function formatSourceDate(value?: string | null): string {
  if (!value) return '';
  const matched = value.match(/^(\d{4})-(\d{2})-(\d{2})/);
  return matched ? `${matched[1]}年${matched[2]}月${matched[3]}日` : '';
}
