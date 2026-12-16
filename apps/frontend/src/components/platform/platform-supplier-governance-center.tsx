'use client';

import { useMemo, useState, type ReactNode } from 'react';
import {
  recordPlatformSupplierCost,
  upsertPlatformSupplier,
  type PlatformResource,
  type PlatformSupplier,
  type PlatformSupplierStage
} from '@/lib/platform-api';

const stageLabels: Record<PlatformSupplierStage, string> = {
  candidate_evaluation: '候选评估',
  contract_negotiation: '合同洽谈',
  test_integration: '接入校验',
  production_validation: '生产验证',
  active: '正式启用',
  paused: '暂停使用',
  terminated: '已终止'
};

const capabilityNames: Record<string, string> = {
  model: '智能处理服务',
  ocr: '票据识别服务',
  object_storage: '文件存储服务',
  enterprise_messaging: '企业消息服务',
  alerting: '外部告警服务',
  central_logging: '运行记录服务',
  payment: '支付服务',
  tax_interface: '税务办理接口'
};

export function PlatformSupplierGovernanceCenter({
  resource,
  onReload
}: {
  resource: PlatformResource<{ ok: true; suppliers: PlatformSupplier[]; total: number; stages: PlatformSupplierStage[] }>;
  onReload: () => Promise<void>;
}) {
  const suppliers = resource.status === 'ready' ? resource.data.suppliers : [];
  const [selectedId, setSelectedId] = useState('');
  const selected = suppliers.find((item) => item.id === selectedId) || suppliers[0];
  const [editing, setEditing] = useState(false);
  const [editingId, setEditingId] = useState<string>();
  const [recordingCost, setRecordingCost] = useState(false);
  const [busy, setBusy] = useState('');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [form, setForm] = useState({
    capabilityId: 'ocr',
    name: '',
    stage: 'candidate_evaluation' as PlatformSupplierStage,
    owner: '',
    nextAction: '',
    note: ''
  });
  const [cost, setCost] = useState({
    periodMonth: new Date().toISOString().slice(0, 7),
    amountYuan: '',
    source: '',
    note: ''
  });
  const totalCost = useMemo(
    () => (selected?.costs || []).reduce((sum, item) => sum + item.amountCents, 0),
    [selected]
  );

  function beginCreate() {
    setForm({ capabilityId: 'ocr', name: '', stage: 'candidate_evaluation', owner: '', nextAction: '', note: '' });
    setEditingId(undefined);
    setError('');
    setEditing(true);
  }

  function beginEdit(item: PlatformSupplier) {
    setForm({
      capabilityId: item.capabilityId,
      name: item.name,
      stage: item.stage,
      owner: item.owner,
      nextAction: item.nextAction || '',
      note: item.note || ''
    });
    setSelectedId(item.id);
    setEditingId(item.id);
    setError('');
    setEditing(true);
  }

  async function save() {
    if (!form.name.trim() || !form.owner.trim()) return;
    setBusy('save');
    setError('');
    try {
      await upsertPlatformSupplier({ ...(editingId ? { supplierId: editingId } : {}), ...form });
      setNotice('服务方记录已保存。');
      setEditing(false);
      await onReload();
    } catch (caught) {
      setError(governanceError(caught));
    } finally {
      setBusy('');
    }
  }

  async function saveCost() {
    if (!selected || !cost.source.trim() || !cost.amountYuan.trim()) return;
    setBusy('cost');
    setError('');
    try {
      await recordPlatformSupplierCost({
        supplierId: selected.id,
        periodMonth: cost.periodMonth,
        amountCents: Math.round(Number(cost.amountYuan) * 100),
        currency: 'CNY',
        source: cost.source,
        note: cost.note
      });
      setNotice('成本已记录为运营口径，不作为财务确认。');
      setRecordingCost(false);
      setCost({ ...cost, amountYuan: '', source: '', note: '' });
      await onReload();
    } catch (caught) {
      setError(governanceError(caught));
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
      <section className="management-panel">
        <div className="management-section-header">
          <div>
            <h3>服务方管理</h3>
            <p>维护候选、验证、暂停和成本口径；不保存任何接入凭据</p>
          </div>
          <button type="button" className="management-button-primary" onClick={beginCreate}>新增候选</button>
        </div>
        {!suppliers.length ? <CenterState text="暂无服务方记录" action="新增候选" onAction={beginCreate} /> : (
          <div className="management-data-grid">
            <div className="management-data-head grid-cols-[1.3fr_0.9fr_0.8fr_0.9fr_1.2fr]">
              <span>供应商</span><span>业务能力</span><span>阶段</span><span>负责人</span><span>下一步</span>
            </div>
            {suppliers.map((item) => (
              <button
                type="button"
                key={item.id}
                onClick={() => setSelectedId(item.id)}
                className="management-data-row grid-cols-[1.3fr_0.9fr_0.8fr_0.9fr_1.2fr] text-left"
                data-selected={selected?.id === item.id}
              >
                <strong className="truncate text-ink">{item.name}</strong>
                <span>{capabilityNames[item.capabilityId] || '其他服务'}</span>
                <span>{stageLabels[item.stage]}</span>
                <span>{item.owner}</span>
                <span className="truncate">{item.nextAction || '待安排'}</span>
              </button>
            ))}
          </div>
        )}
      </section>

      {selected ? (
        <section className="management-panel p-5">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <p className="text-xs font-medium text-muted">当前记录</p>
              <h3 className="mt-1 text-lg font-semibold text-ink">{selected.name}</h3>
              <p className="mt-1 text-sm text-muted">
                {stageLabels[selected.stage]} · {selected.capabilityState === 'available' ? '运行状态已验证' : '运行能力未正式可用'}
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              <button type="button" className="management-button-secondary" onClick={() => beginEdit(selected)}>编辑记录</button>
              <button type="button" className="management-button-secondary" onClick={() => { setError(''); setRecordingCost(true); }}>记录成本</button>
            </div>
          </div>
          <div className="mt-5 grid gap-3 sm:grid-cols-3">
            <Fact label="负责人" value={selected.owner} />
            <Fact label="下一步" value={selected.nextAction || '待安排'} />
            <Fact label="累计运营成本" value={selected.costs.length ? `¥${(totalCost / 100).toFixed(2)}` : '暂无记录'} />
          </div>
          <p className="mt-4 border-t border-line pt-3 text-xs leading-5 text-muted">成本均为运营人工录入，非财务确认；供应商阶段不等于外部能力已经启用。</p>
        </section>
      ) : null}

      {editing ? (
        <dialog open className="fixed inset-0 z-50 m-0 flex h-screen w-screen max-w-none items-center justify-center border-0 bg-slate-950/30 p-4">
          <form method="dialog" className="w-full max-w-2xl rounded-lg border border-line bg-white shadow-xl" onSubmit={(event) => event.preventDefault()}>
            <div className="management-section-header"><div><h3>{editingId ? '编辑服务方' : '新增候选服务方'}</h3><p>仅维护业务与审批信息，不填写密钥和凭据</p></div></div>
            <div className="grid gap-4 p-5 sm:grid-cols-2">
              <Field label="供应商名称"><input value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} /></Field>
              <Field label="业务能力"><select value={form.capabilityId} onChange={(event) => setForm({ ...form, capabilityId: event.target.value })}>{Object.entries(capabilityNames).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></Field>
              <Field label="合作阶段"><select value={form.stage} onChange={(event) => setForm({ ...form, stage: event.target.value as PlatformSupplierStage })}>{Object.entries(stageLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></Field>
              <Field label="负责人"><input value={form.owner} onChange={(event) => setForm({ ...form, owner: event.target.value })} /></Field>
              <Field label="下一步" wide><input value={form.nextAction} onChange={(event) => setForm({ ...form, nextAction: event.target.value })} /></Field>
              <Field label="运营备注" wide><textarea rows={3} value={form.note} onChange={(event) => setForm({ ...form, note: event.target.value })} /></Field>
            </div>
            <footer className="flex justify-end gap-2 border-t border-line bg-canvas px-5 py-4">
              <button type="button" className="management-button-secondary" disabled={Boolean(busy)} onClick={() => setEditing(false)}>取消</button>
              <button type="button" className="management-button-primary" disabled={Boolean(busy) || !form.name.trim() || !form.owner.trim()} onClick={() => void save()}>{busy === 'save' ? '保存中…' : '确认保存'}</button>
            </footer>
          </form>
        </dialog>
      ) : null}

      {recordingCost && selected ? (
        <dialog open className="fixed inset-0 z-50 m-0 flex h-screen w-screen max-w-none items-center justify-center border-0 bg-slate-950/30 p-4">
          <form method="dialog" className="w-full max-w-lg rounded-lg border border-line bg-white shadow-xl" onSubmit={(event) => event.preventDefault()}>
            <div className="management-section-header"><div><h3>记录服务成本</h3><p>{selected.name} · 运营录入，非财务确认</p></div></div>
            <div className="grid gap-4 p-5 sm:grid-cols-2">
              <Field label="统计月份"><input type="month" value={cost.periodMonth} onChange={(event) => setCost({ ...cost, periodMonth: event.target.value })} /></Field>
              <Field label="金额（元）"><input type="number" min="0" step="0.01" value={cost.amountYuan} onChange={(event) => setCost({ ...cost, amountYuan: event.target.value })} /></Field>
              <Field label="数据来源" wide><input value={cost.source} onChange={(event) => setCost({ ...cost, source: event.target.value })} placeholder="例如：供应商月度对账单" /></Field>
              <Field label="备注" wide><textarea rows={3} value={cost.note} onChange={(event) => setCost({ ...cost, note: event.target.value })} /></Field>
            </div>
            <footer className="flex justify-end gap-2 border-t border-line bg-canvas px-5 py-4">
              <button type="button" className="management-button-secondary" disabled={Boolean(busy)} onClick={() => setRecordingCost(false)}>取消</button>
              <button type="button" className="management-button-primary" disabled={Boolean(busy) || !cost.amountYuan || !cost.source.trim()} onClick={() => void saveCost()}>{busy === 'cost' ? '记录中…' : '确认记录成本'}</button>
            </footer>
          </form>
        </dialog>
      ) : null}
    </div>
  );
}

function Field({ label, wide, children }: { label: string; wide?: boolean; children: ReactNode }) {
  return <label className={`management-field-control grid gap-2 text-sm font-medium text-slate-700 ${wide ? 'sm:col-span-2' : ''}`}>{label}<span>{children}</span></label>;
}

function Fact({ label, value }: { label: string; value: string }) {
  return <div className="rounded-md border border-line bg-canvas px-3 py-3"><p className="text-xs text-muted">{label}</p><p className="mt-1 text-sm font-semibold text-ink">{value}</p></div>;
}

function CenterState({ text, action, onAction }: { text: string; action?: string; onAction?: () => void | Promise<void> }) {
  return <div className="flex min-h-40 flex-col items-center justify-center gap-3 px-4 text-sm text-muted"><p>{text}</p>{action && onAction ? <button type="button" className="management-button-secondary" onClick={() => void onAction()}>{action}</button> : null}</div>;
}

function governanceError(error: unknown) {
  const message = error instanceof Error ? error.message : '操作失败';
  if (message.includes('SUPPLIER_CAPABILITY_NOT_AVAILABLE')) return '该外部服务尚未完成生产验证，不能标记为正式启用。';
  if (message.includes('SUPPLIER_SECRET_FIELD_FORBIDDEN')) return '服务方记录不能保存密钥、令牌、密码或凭据。';
  return message;
}
