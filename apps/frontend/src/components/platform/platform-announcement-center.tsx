'use client';

import { useState, type ReactNode } from 'react';
import { AgencyApiError } from '@/lib/agency-api';
import {
  publishPlatformAnnouncement,
  savePlatformAnnouncementDraft,
  submitPlatformAnnouncement,
  withdrawPlatformAnnouncement,
  type PlatformAnnouncement,
  type PlatformResource,
  type PlatformTenant
} from '@/lib/platform-api';

const statusLabels: Record<PlatformAnnouncement['status'], string> = {
  draft: '草稿',
  pending_review: '待另一名管理员发布',
  published: '已发布',
  withdrawn: '已撤回'
};

export function PlatformAnnouncementCenter({
  resource,
  tenants,
  currentUserId,
  onReload
}: {
  resource: PlatformResource<{ ok: true; announcements: PlatformAnnouncement[]; total: number }>;
  tenants: PlatformTenant[];
  currentUserId: string;
  onReload: () => Promise<void>;
}) {
  const items = resource.status === 'ready' ? resource.data.announcements : [];
  const [selectedId, setSelectedId] = useState('');
  const selected = items.find((item) => item.id === selectedId) || items[0];
  const waitingForOtherAdmin = selected?.status === 'pending_review'
    && (selected.createdBy === currentUserId || selected.submittedBy === currentUserId);
  const [editing, setEditing] = useState(false);
  const [editingId, setEditingId] = useState<string>();
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [confirmAction, setConfirmAction] = useState<'publish' | 'withdraw'>();
  const [withdrawReason, setWithdrawReason] = useState('');
  const [form, setForm] = useState({
    title: '',
    content: '',
    category: 'service' as PlatformAnnouncement['category'],
    audienceType: 'all' as PlatformAnnouncement['audienceType'],
    organizationIds: [] as string[]
  });

  function create() {
    setForm({ title: '', content: '', category: 'service', audienceType: 'all', organizationIds: [] });
    setEditingId(undefined);
    setEditing(true);
    setError('');
  }

  function edit(item: PlatformAnnouncement) {
    setSelectedId(item.id);
    setEditingId(item.id);
    setForm({
      title: item.title,
      content: item.content,
      category: item.category,
      audienceType: item.audienceType,
      organizationIds: item.organizationIds
    });
    setEditing(true);
    setError('');
  }

  async function run(key: string, operation: () => Promise<unknown>, success: string) {
    setBusy(key);
    setError('');
    try {
      await operation();
      setNotice(success);
      setEditing(false);
      setConfirmAction(undefined);
      setWithdrawReason('');
      await onReload();
    } catch (caught) {
      setError(announcementError(caught));
      setConfirmAction(undefined);
    } finally {
      setBusy('');
    }
  }

  if (resource.status === 'error') {
    return <CenterState text={resource.message} action="重新加载" onAction={onReload} />;
  }

  return (
    <div className="grid gap-4">
      {notice ? <p className="management-alert" aria-live="polite">{notice}</p> : null}
      {error ? <p className="management-alert" data-tone="error" aria-live="assertive">{error}</p> : null}
      <div className="grid min-w-0 gap-4 xl:grid-cols-[minmax(300px,0.75fr)_minmax(0,1.25fr)]">
        <section className="management-panel min-w-0">
          <div className="management-section-header">
            <div><h3>公告列表</h3><p>{items.length} 条服务端记录</p></div>
            <button type="button" className="management-button-primary" onClick={create}>新建公告</button>
          </div>
          {!items.length ? <CenterState text="暂无平台公告" action="新建公告" onAction={create} /> : (
            <div className="divide-y divide-line">
              {items.map((item) => (
                <button type="button" key={item.id} onClick={() => setSelectedId(item.id)} className="block w-full cursor-pointer px-4 py-4 text-left transition hover:bg-sky-50/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400" data-selected={selected?.id === item.id}>
                  <span className="flex items-start justify-between gap-3">
                    <strong className="min-w-0 truncate text-sm text-ink">{item.title}</strong>
                    <span className="shrink-0 rounded-full bg-slate-100 px-2 py-1 text-xs text-slate-600">{statusLabels[item.status]}</span>
                  </span>
                  <span className="mt-2 block truncate text-xs text-muted">{item.audienceType === 'all' ? '全部机构' : `${item.organizationIds.length} 家指定机构`}</span>
                </button>
              ))}
            </div>
          )}
        </section>
        <section className="management-panel min-w-0 p-5">
          {!selected ? <CenterState text="选择一条公告查看详情" /> : (
            <>
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-xs font-medium text-sky-700">{statusLabels[selected.status]}</p>
                  <h3 className="mt-2 text-xl font-semibold text-ink">{selected.title}</h3>
                  <p className="mt-2 text-sm text-muted">{selected.audienceType === 'all' ? '发布给全部机构' : `发布给 ${selected.organizationIds.length} 家指定机构`}</p>
                </div>
                <div className="flex flex-wrap gap-2">
                  {['draft', 'withdrawn'].includes(selected.status) ? <button type="button" className="management-button-secondary" onClick={() => edit(selected)}>编辑草稿</button> : null}
                  {selected.status === 'draft' ? <button type="button" className="management-button-primary" disabled={Boolean(busy)} onClick={() => void run('submit', () => submitPlatformAnnouncement(selected.id, selected.version), '公告已提交，等待另一名管理员发布。')}>提交审核</button> : null}
                  {selected.status === 'pending_review' ? (
                    <button
                      type="button"
                      className="management-button-primary"
                      disabled={Boolean(busy) || waitingForOtherAdmin}
                      title={waitingForOtherAdmin ? '公告创建人不能发布自己的公告' : undefined}
                      onClick={() => setConfirmAction('publish')}
                    >
                      {waitingForOtherAdmin ? '等待另一名管理员' : '审核并发布'}
                    </button>
                  ) : null}
                  {['pending_review', 'published'].includes(selected.status) ? <button type="button" className="management-button-danger" disabled={Boolean(busy)} onClick={() => setConfirmAction('withdraw')}>撤回公告</button> : null}
                </div>
              </div>
              <div className="mt-5 rounded-md border border-line bg-canvas p-4 text-sm leading-7 text-slate-700 whitespace-pre-wrap">{selected.content}</div>
              {waitingForOtherAdmin ? <p className="management-disabled-reason mt-4">当前账号是公告创建人，请由另一名平台管理员完成审核发布。</p> : null}
            </>
          )}
        </section>
      </div>

      {editing ? (
        <dialog open className="fixed inset-0 z-50 m-0 flex h-screen w-screen max-w-none items-center justify-center border-0 bg-slate-950/30 p-4">
          <form method="dialog" className="w-full max-w-2xl rounded-lg border border-line bg-white shadow-xl" onSubmit={(event) => event.preventDefault()}>
            <div className="management-section-header"><div><h3>{editingId ? '编辑公告草稿' : '新建平台公告'}</h3><p>保存后提交给另一名管理员审核发布</p></div></div>
            <div className="grid max-h-[70vh] gap-4 overflow-y-auto p-5 sm:grid-cols-2">
              <Field label="公告标题" wide><input value={form.title} onChange={(event) => setForm({ ...form, title: event.target.value })} /></Field>
              <Field label="公告类型"><select value={form.category} onChange={(event) => setForm({ ...form, category: event.target.value as PlatformAnnouncement['category'] })}><option value="service">服务通知</option><option value="maintenance">维护通知</option><option value="version">系统更新通知</option></select></Field>
              <Field label="发布范围"><select value={form.audienceType} onChange={(event) => setForm({ ...form, audienceType: event.target.value as PlatformAnnouncement['audienceType'], organizationIds: [] })}><option value="all">全部机构</option><option value="whitelist">指定机构</option></select></Field>
              {form.audienceType === 'whitelist' ? <fieldset className="sm:col-span-2 rounded-md border border-line p-3"><legend className="px-1 text-sm font-medium text-slate-700">选择机构</legend><div className="grid gap-2 sm:grid-cols-2">{tenants.filter((tenant) => tenant.id !== 'platform_org').map((tenant) => <label key={tenant.id} className="flex cursor-pointer items-center gap-2 text-sm text-slate-700"><input type="checkbox" checked={form.organizationIds.includes(tenant.id)} onChange={() => setForm({ ...form, organizationIds: form.organizationIds.includes(tenant.id) ? form.organizationIds.filter((id) => id !== tenant.id) : [...form.organizationIds, tenant.id] })} />{tenant.name}</label>)}</div></fieldset> : null}
              <Field label="公告内容" wide><textarea rows={7} value={form.content} onChange={(event) => setForm({ ...form, content: event.target.value })} /></Field>
            </div>
            <footer className="flex justify-end gap-2 border-t border-line bg-canvas px-5 py-4">
              <button type="button" className="management-button-secondary" disabled={Boolean(busy)} onClick={() => setEditing(false)}>取消</button>
              <button type="button" className="management-button-primary" disabled={Boolean(busy) || !form.title.trim() || !form.content.trim() || (form.audienceType === 'whitelist' && !form.organizationIds.length)} onClick={() => void run('save', () => savePlatformAnnouncementDraft({ ...(editingId ? { announcementId: editingId } : {}), ...form }), '公告草稿已由服务端保存。')}>{busy === 'save' ? '保存中…' : '保存草稿'}</button>
            </footer>
          </form>
        </dialog>
      ) : null}

      {confirmAction && selected ? (
        <dialog open className="fixed inset-0 z-[60] m-0 flex h-screen w-screen max-w-none items-center justify-center border-0 bg-slate-950/35 p-4">
          <section className="w-full max-w-md rounded-lg border border-line bg-white p-5 shadow-xl">
            <h3 className="text-lg font-semibold text-ink">{confirmAction === 'publish' ? '确认审核并发布公告' : '确认撤回公告'}</h3>
            <p className="mt-2 text-sm leading-6 text-muted">{confirmAction === 'publish' ? '公告将按当前机构范围正式发布。编辑人不能发布自己的公告。' : '撤回后机构将不再看到这条公告，操作会写入记录。'}</p>
            {confirmAction === 'withdraw' ? <label className="management-field-control mt-4 grid gap-2 text-sm font-medium text-slate-700">撤回原因<textarea rows={3} value={withdrawReason} onChange={(event) => setWithdrawReason(event.target.value)} /></label> : null}
            <footer className="mt-5 flex justify-end gap-2">
              <button type="button" className="management-button-secondary" disabled={Boolean(busy)} onClick={() => setConfirmAction(undefined)}>取消</button>
              <button type="button" className={confirmAction === 'publish' ? 'management-button-primary' : 'management-button-danger'} disabled={Boolean(busy) || (confirmAction === 'withdraw' && !withdrawReason.trim())} onClick={() => void (confirmAction === 'publish' ? run('publish', () => publishPlatformAnnouncement(selected.id, selected.version), '公告已正式发布。') : run('withdraw', () => withdrawPlatformAnnouncement(selected.id, selected.version, withdrawReason), '公告已撤回。'))}>{busy ? '提交中…' : confirmAction === 'publish' ? '确认审核并发布' : '确认撤回公告'}</button>
            </footer>
          </section>
        </dialog>
      ) : null}
    </div>
  );
}

function Field({ label, wide, children }: { label: string; wide?: boolean; children: ReactNode }) {
  return <label className={`management-field-control grid gap-2 text-sm font-medium text-slate-700 ${wide ? 'sm:col-span-2' : ''}`}>{label}<span>{children}</span></label>;
}

function CenterState({ text, action, onAction }: { text: string; action?: string; onAction?: () => void | Promise<void> }) {
  return <div className="flex min-h-48 flex-col items-center justify-center gap-3 px-4 text-center text-sm text-muted"><p>{text}</p>{action && onAction ? <button type="button" className="management-button-secondary" onClick={() => void onAction()}>{action}</button> : null}</div>;
}

function announcementError(error: unknown) {
  if (error instanceof AgencyApiError && error.code === 'ANNOUNCEMENT_SELF_PUBLISH_FORBIDDEN') {
    return '为避免误发布，请由另一名平台管理员完成审核和发布。';
  }
  const message = error instanceof Error ? error.message : '操作失败';
  if (message.includes('ANNOUNCEMENT_SELF_PUBLISH_FORBIDDEN')) return '为避免误发布，请由另一名平台管理员完成审核和发布。';
  if (message.includes('ANNOUNCEMENT_VERSION_CONFLICT')) return '公告已被其他人更新，请刷新后重试。';
  return message;
}
