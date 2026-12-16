'use client';

import { useState, type ReactNode } from 'react';
import { AgencyApiError } from '@/lib/agency-api';
import {
  publishPlatformRollout,
  rollbackPlatformRollout,
  savePlatformRolloutDraft,
  submitPlatformRollout,
  validatePlatformRollout,
  type PlatformResource,
  type PlatformRollout,
  type PlatformRolloutFeature,
  type PlatformTenant
} from '@/lib/platform-api';

const statusLabels: Record<PlatformRollout['status'], string> = {
  draft: '草稿',
  pending_review: '待另一名管理员发布',
  published: '分批开放中',
  rolled_back: '已回滚'
};

export function PlatformRolloutCenter({
  resource,
  tenants,
  currentUserId,
  onReload
}: {
  resource: PlatformResource<{ ok: true; rollouts: PlatformRollout[]; total: number; features: PlatformRolloutFeature[] }>;
  tenants: PlatformTenant[];
  currentUserId: string;
  onReload: () => Promise<void>;
}) {
  const data = resource.status === 'ready' ? resource.data : undefined;
  const items = data?.rollouts || [];
  const features = data?.features || [];
  const [selectedId, setSelectedId] = useState('');
  const selected = items.find((item) => item.id === selectedId) || items[0];
  const waitingForOtherAdmin = selected?.status === 'pending_review'
    && (selected.createdBy === currentUserId || selected.submittedBy === currentUserId);
  const [editing, setEditing] = useState(false);
  const [editingId, setEditingId] = useState<string>();
  const [busy, setBusy] = useState('');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [confirmAction, setConfirmAction] = useState<'publish' | 'rollback'>();
  const [rollbackReason, setRollbackReason] = useState('');
  const [form, setForm] = useState({
    featureKey: features[0]?.key || 'knowledge_suggestions',
    name: '',
    reason: '',
    audienceType: 'whitelist' as PlatformRollout['audienceType'],
    organizationIds: [] as string[]
  });
  const formFeature = features.find((feature) => feature.key === form.featureKey);
  const formIsTaskStateV2Pilot = isTaskStateV2PilotFeature(formFeature);

  function create() {
    setForm({ featureKey: features[0]?.key || 'knowledge_suggestions', name: '', reason: '', audienceType: 'whitelist', organizationIds: [] });
    setEditingId(undefined);
    setEditing(true);
    setError('');
  }

  function edit(item: PlatformRollout) {
    setSelectedId(item.id);
    setEditingId(item.id);
    setForm({
      featureKey: item.featureKey,
      name: item.name,
      reason: item.reason,
      audienceType: isTaskStateV2PilotFeature(item) ? 'whitelist' : item.audienceType,
      organizationIds: isTaskStateV2PilotFeature(item) ? item.organizationIds.slice(0, 1) : item.organizationIds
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
      setRollbackReason('');
      await onReload();
    } catch (caught) {
      setError(rolloutError(caught));
      setConfirmAction(undefined);
    } finally {
      setBusy('');
    }
  }

  if (resource.status === 'error') return <CenterState text={resource.message} action="重新加载" onAction={onReload} />;

  return (
    <section className="management-panel">
      <div className="management-section-header">
        <div><h3>功能分批开放</h3><p>只开放预置的低风险业务功能，不启用外部服务或修改正式账务</p></div>
        <button type="button" className="management-button-primary" onClick={create}>新建开放计划</button>
      </div>
      {notice ? <p className="management-alert mx-4 mt-4" aria-live="polite">{notice}</p> : null}
      {error ? <p className="management-alert mx-4 mt-4" data-tone="error" aria-live="assertive">{error}</p> : null}
      {!items.length ? <CenterState text="暂无开放计划" action="新建开放计划" onAction={create} /> : (
        <div className="grid min-w-0 xl:grid-cols-[minmax(280px,0.7fr)_minmax(0,1.3fr)]">
          <div className="divide-y divide-line border-r border-line">
            {items.map((item) => (
              <button type="button" key={item.id} onClick={() => setSelectedId(item.id)} className="block w-full cursor-pointer px-4 py-4 text-left transition hover:bg-sky-50/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400">
                <span className="flex items-start justify-between gap-2"><strong className="truncate text-sm text-ink">{item.name}</strong><span className="shrink-0 text-xs text-sky-700">{statusLabels[item.status]}</span></span>
                <span className="mt-2 block text-xs text-muted">{item.featureName} · {item.audienceType === 'all' ? '全部机构' : `${item.organizationIds.length} 家机构`}</span>
              </button>
            ))}
          </div>
          <div className="min-w-0 p-5">
            {selected ? (
              <>
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div><p className="text-xs font-medium text-sky-700">{statusLabels[selected.status]}</p><h4 className="mt-1 text-lg font-semibold text-ink">{selected.name}</h4><p className="mt-2 text-sm text-muted">{selected.featureName} · {selected.audienceType === 'all' ? '全部机构' : `${selected.organizationIds.length} 家指定机构`}</p></div>
                  <div className="flex flex-wrap gap-2">
                    {['draft', 'rolled_back'].includes(selected.status) ? <button type="button" className="management-button-secondary" onClick={() => edit(selected)}>编辑草稿</button> : null}
                    {selected.status === 'draft' ? <button type="button" className="management-button-secondary" disabled={Boolean(busy)} onClick={() => void run('validate', async () => { const checked = await validatePlatformRollout(selected.id); if (!checked.ok) throw new Error(checked.issues.join('；')); }, '开放范围和安全边界校验通过。')}>校验</button> : null}
                    {selected.status === 'draft' ? <button type="button" className="management-button-primary" disabled={Boolean(busy)} onClick={() => void run('submit', () => submitPlatformRollout(selected.id, selected.version), '开放计划已提交，等待另一名管理员发布。')}>提交审核</button> : null}
                    {selected.status === 'pending_review' ? (
                      <button
                        type="button"
                        className="management-button-primary"
                        disabled={Boolean(busy) || waitingForOtherAdmin}
                        title={waitingForOtherAdmin ? '计划创建人不能发布自己的开放计划' : undefined}
                        onClick={() => setConfirmAction('publish')}
                      >
                        {waitingForOtherAdmin ? '等待另一名管理员' : '审核并发布'}
                      </button>
                    ) : null}
                    {selected.status === 'published' ? <button type="button" className="management-button-danger" disabled={Boolean(busy)} onClick={() => setConfirmAction('rollback')}>停止开放</button> : null}
                  </div>
                </div>
                <div className="mt-4 rounded-md border border-line bg-canvas p-4">
                  <p className="text-sm font-semibold text-ink">开放原因</p><p className="mt-2 text-sm leading-6 text-muted">{selected.reason}</p>
                </div>
                <div className="mt-4 grid gap-3 sm:grid-cols-3">
                  <Boundary label="外部服务" value="不会启用" />
                  <Boundary label="正式账务" value="不会修改" />
                  <Boundary label="人工审核" value="始终保留" />
                </div>
                {waitingForOtherAdmin ? <p className="management-disabled-reason mt-4">当前账号是计划创建人，请由另一名平台管理员完成审核发布。</p> : null}
              </>
            ) : <CenterState text="选择一条开放计划查看详情" />}
          </div>
        </div>
      )}

      {editing ? (
        <dialog open className="fixed inset-0 z-50 m-0 flex h-screen w-screen max-w-none items-center justify-center border-0 bg-slate-950/30 p-4">
          <form method="dialog" className="w-full max-w-2xl rounded-lg border border-line bg-white shadow-xl" onSubmit={(event) => event.preventDefault()}>
            <div className="management-section-header"><div><h3>{editingId ? '编辑开放计划' : '新建开放计划计划'}</h3><p>发布必须由另一名平台管理员完成</p></div></div>
            <div className="grid max-h-[70vh] gap-4 overflow-y-auto p-5 sm:grid-cols-2">
              <Field label="业务功能"><select value={form.featureKey} onChange={(event) => {
                const featureKey = event.target.value;
                const feature = features.find((item) => item.key === featureKey);
                setForm({
                  ...form,
                  featureKey,
                  audienceType: isTaskStateV2PilotFeature(feature) ? 'whitelist' : form.audienceType,
                  organizationIds: isTaskStateV2PilotFeature(feature) ? form.organizationIds.slice(0, 1) : form.organizationIds
                });
              }}>{features.map((feature) => <option key={feature.key} value={feature.key}>{feature.name}</option>)}</select></Field>
              <Field label="计划名称"><input value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} /></Field>
              <Field label="发布范围"><select value={form.audienceType} disabled={formIsTaskStateV2Pilot} onChange={(event) => setForm({ ...form, audienceType: event.target.value as PlatformRollout['audienceType'], organizationIds: [] })}><option value="whitelist">{formIsTaskStateV2Pilot ? '单一内部试点机构' : '指定机构'}</option>{formIsTaskStateV2Pilot ? null : <option value="all">全部机构</option>}</select></Field>
              <Field label="开放原因"><input value={form.reason} onChange={(event) => setForm({ ...form, reason: event.target.value })} /></Field>
              {form.audienceType === 'whitelist' ? <fieldset className="sm:col-span-2 rounded-md border border-line p-3"><legend className="px-1 text-sm font-medium text-slate-700">{formIsTaskStateV2Pilot ? '选择唯一试点机构' : '选择机构'}</legend><div className="grid gap-2 sm:grid-cols-2">{tenants.filter((tenant) => tenant.id !== 'platform_org').map((tenant) => <label key={tenant.id} className={formIsTaskStateV2Pilot && tenant.status !== 'active' ? 'flex cursor-not-allowed items-center gap-2 text-sm text-muted' : 'flex cursor-pointer items-center gap-2 text-sm text-slate-700'}>{formIsTaskStateV2Pilot ? <input type="radio" name="task-state-v2-pilot-organization" disabled={tenant.status !== 'active'} checked={form.organizationIds.includes(tenant.id)} onChange={() => setForm({ ...form, organizationIds: [tenant.id] })} /> : <input type="checkbox" checked={form.organizationIds.includes(tenant.id)} onChange={() => setForm({ ...form, organizationIds: form.organizationIds.includes(tenant.id) ? form.organizationIds.filter((id) => id !== tenant.id) : [...form.organizationIds, tenant.id] })} />}{tenant.name}{tenant.status === 'active' ? '' : '（已停用）'}</label>)}</div>{formIsTaskStateV2Pilot ? <p className="mt-3 text-sm leading-6 text-amber-800">内部试点必须且只能选择一个机构，且机构必须处于启用状态。</p> : null}</fieldset> : null}
              <div className="sm:col-span-2 rounded-md border border-sky-100 bg-sky-50 px-4 py-3 text-sm leading-6 text-sky-900">{formIsTaskStateV2Pilot ? '试点只影响发布后新创建的任务，必须由另一名平台管理员完成发布；不会启用外部服务，也不会写入正式账务。' : '分批开放只影响所选业务功能的展示范围。外部服务仍按正式可用状态控制，正式账务仍只能由正式账务服务写入。'}</div>
            </div>
            <footer className="flex justify-end gap-2 border-t border-line bg-canvas px-5 py-4">
              <button type="button" className="management-button-secondary" disabled={Boolean(busy)} onClick={() => setEditing(false)}>取消</button>
              <button type="button" className="management-button-primary" disabled={Boolean(busy) || !form.name.trim() || !form.reason.trim() || (form.audienceType === 'whitelist' && !form.organizationIds.length) || (formIsTaskStateV2Pilot && form.organizationIds.length !== 1)} onClick={() => void run('save', () => savePlatformRolloutDraft({ ...(editingId ? { rolloutId: editingId } : {}), ...form }), '开放计划草稿已由服务端保存。')}>{busy === 'save' ? '保存中…' : '保存草稿'}</button>
            </footer>
          </form>
        </dialog>
      ) : null}

      {confirmAction && selected ? (
        <dialog open className="fixed inset-0 z-[60] m-0 flex h-screen w-screen max-w-none items-center justify-center border-0 bg-slate-950/35 p-4">
          <section className="w-full max-w-md rounded-lg border border-line bg-white p-5 shadow-xl">
            <h3 className="text-lg font-semibold text-ink">{confirmAction === 'publish' ? '确认审核并开放' : '确认停止开放'}</h3>
            <p className="mt-2 text-sm leading-6 text-muted">{confirmAction === 'publish' ? (isTaskStateV2PilotFeature(selected) ? '必须由另一名平台管理员完成发布。发布后只影响所选机构新创建的任务，不会启用外部服务，也不会写入正式账务。' : '发布后仅影响所选机构的业务功能范围，不会启用外部服务。') : '停止后该开放范围立即失效，原因会写入操作记录。'}</p>
            {confirmAction === 'rollback' ? <label className="management-field-control mt-4 grid gap-2 text-sm font-medium text-slate-700">停止原因<textarea rows={3} value={rollbackReason} onChange={(event) => setRollbackReason(event.target.value)} /></label> : null}
            <footer className="mt-5 flex justify-end gap-2">
              <button type="button" className="management-button-secondary" disabled={Boolean(busy)} onClick={() => setConfirmAction(undefined)}>取消</button>
              <button type="button" className={confirmAction === 'publish' ? 'management-button-primary' : 'management-button-danger'} disabled={Boolean(busy) || (confirmAction === 'rollback' && !rollbackReason.trim())} onClick={() => void (confirmAction === 'publish' ? run('publish', () => publishPlatformRollout(selected.id, selected.version), '开放计划已正式发布。') : run('rollback', () => rollbackPlatformRollout(selected.id, selected.version, rollbackReason), '开放计划已回滚。'))}>{busy ? '提交中…' : confirmAction === 'publish' ? '确认审核并发布' : '确认停止开放'}</button>
            </footer>
          </section>
        </dialog>
      ) : null}
    </section>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return <label className="management-field-control grid gap-2 text-sm font-medium text-slate-700">{label}<span>{children}</span></label>;
}

function Boundary({ label, value }: { label: string; value: string }) {
  return <div className="rounded-md border border-line bg-white px-3 py-3"><p className="text-xs text-muted">{label}</p><p className="mt-1 text-sm font-semibold text-ink">{value}</p></div>;
}

function CenterState({ text, action, onAction }: { text: string; action?: string; onAction?: () => void | Promise<void> }) {
  return <div className="flex min-h-40 flex-col items-center justify-center gap-3 px-4 text-center text-sm text-muted"><p>{text}</p>{action && onAction ? <button type="button" className="management-button-secondary" onClick={() => void onAction()}>{action}</button> : null}</div>;
}

function rolloutError(error: unknown) {
  if (error instanceof AgencyApiError && error.code === 'ROLLOUT_SELF_PUBLISH_FORBIDDEN') {
    return '为避免误操作，请由另一名平台管理员完成审核和发布。';
  }
  const message = error instanceof Error ? error.message : '操作失败';
  if (message.includes('ROLLOUT_SELF_PUBLISH_FORBIDDEN')) return '为避免误操作，请由另一名平台管理员完成审核和发布。';
  if (message.includes('ROLLOUT_VERSION_CONFLICT')) return '开放计划已被其他人更新，请刷新后重试。';
  return message;
}

function isTaskStateV2PilotFeature(
  feature?: PlatformRolloutFeature | PlatformRollout
) {
  return Boolean(feature?.taskStateV2CapabilityId);
}
