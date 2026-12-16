'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import {
  createServiceTemplate,
  importServiceTemplates,
  listServiceTemplates,
  publishServiceTemplate,
  rollbackServiceTemplate,
  type ServiceTemplate
} from '@/lib/configuration-api';

type CreateMode = 'closed' | 'create' | 'import';

export function PlatformServiceTemplateCenter() {
  const [items, setItems] = useState<ServiceTemplate[]>([]);
  const [selectedId, setSelectedId] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [mode, setMode] = useState<CreateMode>('closed');
  const [baseTemplateId, setBaseTemplateId] = useState('');
  const [name, setName] = useState('');
  const returnFocusRef = useRef<HTMLButtonElement>(null);
  const selected = useMemo(() => items.find((item) => item.id === selectedId) || items[0], [items, selectedId]);
  const standardItems = items.filter((item) => !item.custom);

  async function load(preferredId = '') {
    setLoading(true);
    setError('');
    try {
      const result = await listServiceTemplates();
      setItems(result.templates);
      const target = preferredId || selectedId;
      setSelectedId(result.templates.some((item) => item.id === target) ? target : result.templates[0]?.id || '');
      setBaseTemplateId((current) => current || result.templates.find((item) => !item.custom)?.id || '');
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { void load(); }, []);

  function open(nextMode: Exclude<CreateMode, 'closed'>) {
    setMode(nextMode);
    setError('');
    setNotice('');
    setName('');
  }

  function close() {
    setMode('closed');
    requestAnimationFrame(() => returnFocusRef.current?.focus());
  }

  async function create() {
    if (!baseTemplateId || !name.trim()) {
      setError('请选择参照流程并填写名称。');
      return;
    }
    setBusy('create');
    setError('');
    try {
      const result = await createServiceTemplate(baseTemplateId, name.trim());
      close();
      await load(result.template.id);
      setNotice('新流程已建立，可核对后发布。');
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setBusy('');
    }
  }

  async function importFile(file?: File) {
    if (!file) return;
    setBusy('import');
    setError('');
    try {
      const parsed = parseImport(await file.text(), file.name, standardItems);
      const result = await importServiceTemplates(parsed);
      close();
      await load(result.created[0]?.id || '');
      setNotice(`已导入 ${result.createdCount} 项服务流程。`);
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setBusy('');
    }
  }

  async function publish() {
    if (!selected || !window.confirm(`确认发布“${selected.name}”？`)) return;
    setBusy('publish');
    setError('');
    try {
      const result = await publishServiceTemplate(selected.id, selected);
      if (!result.ok) throw new Error(result.issues?.join('；') || '发布前检查未通过');
      await load(selected.id);
      setNotice('服务流程已发布。');
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setBusy('');
    }
  }

  async function rollback() {
    if (!selected?.previousPublished || !window.confirm(`确认恢复“${selected.name}”的上一版？`)) return;
    setBusy('rollback');
    setError('');
    try {
      const result = await rollbackServiceTemplate(selected.id);
      if (!result.ok) throw new Error(result.message || '暂无可恢复内容');
      await load(selected.id);
      setNotice('已恢复上一版。');
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setBusy('');
    }
  }

  if (loading && !items.length) return <State text="正在准备服务流程…" />;
  if (error && !items.length) return <State text={error} action="重新加载" onAction={() => void load()} />;

  return (
    <div className="grid min-w-0 gap-4">
      <section className="management-panel px-4 py-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div><h2 className="text-lg font-semibold text-ink">服务流程</h2><p className="mt-1 text-sm text-muted">选择行业标准流程，确认后供机构使用。</p></div>
          <div className="flex flex-wrap gap-2">
            <button ref={returnFocusRef} type="button" className="management-button-secondary" onClick={() => open('import')}>导入</button>
            <button type="button" className="management-button-primary" onClick={() => open('create')}>新增</button>
          </div>
        </div>
      </section>

      {mode !== 'closed' ? (
        <section className="management-panel p-5" aria-label={mode === 'create' ? '新增服务流程' : '导入服务流程'}>
          <div className="flex items-start justify-between gap-3">
            <div><h3 className="text-base font-semibold text-ink">{mode === 'create' ? '新增服务流程' : '导入服务流程'}</h3><p className="mt-1 text-sm text-muted">{mode === 'create' ? '从已有标准流程开始，无需从空白填写。' : '支持 JSON 或 CSV，每项只需流程名称和参照流程。'}</p></div>
            <button type="button" className="management-button-secondary" onClick={close}>关闭</button>
          </div>
          {mode === 'create' ? (
            <div className="mt-5 grid gap-4 lg:grid-cols-2">
              <label className="text-sm font-medium text-ink">参照流程<select autoFocus value={baseTemplateId} onChange={(event) => setBaseTemplateId(event.target.value)} className="mt-2 block min-h-10 w-full rounded-md border border-line bg-white px-3"><option value="">请选择</option>{standardItems.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
              <label className="text-sm font-medium text-ink">流程名称<input value={name} onChange={(event) => setName(event.target.value)} maxLength={80} placeholder="例如：小微企业月度记账" className="mt-2 block min-h-10 w-full rounded-md border border-line bg-white px-3" /></label>
              <div className="lg:col-span-2 flex justify-end"><button type="button" className="management-button-primary" disabled={busy === 'create'} onClick={() => void create()}>{busy === 'create' ? '建立中…' : '建立流程'}</button></div>
            </div>
          ) : (
            <div className="mt-5">
              <label className="flex min-h-28 cursor-pointer flex-col items-center justify-center rounded-lg border border-dashed border-line bg-slate-50 px-4 text-center text-sm text-muted">
                <strong className="text-ink">{busy === 'import' ? '正在导入…' : '选择 JSON 或 CSV 文件'}</strong><span className="mt-1">CSV 格式：流程名称,参照流程</span>
                <input type="file" accept=".json,.csv,application/json,text/csv" className="sr-only" disabled={busy === 'import'} onChange={(event) => void importFile(event.target.files?.[0])} />
              </label>
            </div>
          )}
        </section>
      ) : null}

      {error ? <p className="management-alert" data-tone="error" aria-live="assertive">{error}</p> : null}
      {notice ? <p className="management-alert" aria-live="polite">{notice}</p> : null}

      <div className="grid min-w-0 gap-4 xl:grid-cols-[320px_minmax(0,1fr)]">
        <section className="management-panel min-w-0">
          <div className="management-section-header"><h3>全部流程</h3><span>{items.length} 项</span></div>
          <div className="management-data-grid">
            {items.map((item) => <button key={item.id} type="button" data-active={item.id === selected?.id} className="management-customer-row" onClick={() => setSelectedId(item.id)}><span><strong>{item.name}</strong><small>{item.custom ? '平台补充' : '行业标准'}</small></span><span>{item.status === 'published' ? '已发布' : '待发布'}</span></button>)}
          </div>
        </section>
        <section className="management-panel min-w-0 p-5">
          {selected ? <><label className="sr-only">服务类型<select value={selected.id} onChange={(event) => setSelectedId(event.target.value)}>{items.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label><ServiceFlowDetail item={selected} busy={busy} onPublish={publish} onRollback={rollback} /></> : <State text="暂无服务流程" />}
        </section>
      </div>
    </div>
  );
}

function ServiceFlowDetail({ item, busy, onPublish, onRollback }: { item: ServiceTemplate; busy: string; onPublish: () => Promise<void>; onRollback: () => Promise<void> }) {
  return <article aria-readonly="true">
    <header className="flex flex-wrap items-start justify-between gap-3 border-b border-line pb-4"><div><h3 className="text-lg font-semibold text-ink">{item.name}</h3><p className="mt-1 text-sm text-muted">{item.custom ? '平台补充流程' : '行业标准流程'}</p></div><span className="management-status">{item.status === 'published' ? '已发布' : '待发布'}</span></header>
    <div className="mt-5 grid gap-6">
      <ReadOnlyFact label="服务类型" value={item.name} />
      <ReadOnlyFact label="标准服务目标" value={item.objective} />
      <ReadOnlyFact label="当前方案" value={`第 ${item.publishedVersion || item.draftVersion || 1} 次更新`} />
      <ReadOnlyList label="办理步骤" items={item.steps} ordered />
      <div className="grid gap-5 border-t border-line pt-5 lg:grid-cols-2"><ReadOnlyList label="需要确认" items={item.reviewRules} /><ReadOnlyList label="交付内容" items={item.outputRequirements} /></div>
      <ReadOnlyFact label="异常处理" value={item.fallbackPolicy} />
    </div>
    <footer className="management-sticky-actions"><span className="management-action-status">风险操作会在执行前要求确认</span><div>{item.previousPublished ? <button type="button" className="management-button-secondary" disabled={Boolean(busy)} onClick={() => void onRollback()}>{busy === 'rollback' ? '恢复中…' : '恢复上一版'}</button> : null}<button type="button" className="management-button-primary" disabled={Boolean(busy) || item.status === 'published'} onClick={() => void onPublish()}>{busy === 'publish' ? '发布中…' : item.status === 'published' ? '已发布' : '确认发布'}</button></div></footer>
  </article>;
}

function ReadOnlyFact({ label, value }: { label: string; value: string }) { return <div><p className="text-sm font-semibold text-ink">{label}</p><p className="mt-1 text-sm leading-6 text-muted">{value}</p></div>; }
function ReadOnlyList({ label, items, ordered = false }: { label: string; items: string[]; ordered?: boolean }) { return <div><p className="text-sm font-semibold text-ink">{label}</p><ol className="mt-2 grid gap-2 text-sm leading-6 text-muted">{items.map((item, index) => <li key={`${item}-${index}`} className="flex gap-2"><span className="text-brand">{ordered ? `${index + 1}.` : '•'}</span><span>{item}</span></li>)}</ol></div>; }
function State({ text, action, onAction }: { text: string; action?: string; onAction?: () => void }) { return <div className="zl-workspace-state"><strong>{text}</strong>{action ? <button type="button" className="management-button-secondary" onClick={onAction}>{action}</button> : null}</div>; }

function parseImport(text: string, filename: string, standards: ServiceTemplate[]) {
  const byName = new Map(standards.map((item) => [item.name, item.id]));
  const defaultId = standards[0]?.id || '';
  let rows: Array<{ name?: unknown; baseTemplateId?: unknown; baseTemplate?: unknown }>;
  if (filename.toLowerCase().endsWith('.json')) {
    const value = JSON.parse(text) as unknown;
    rows = Array.isArray(value) ? value : [value as { name?: unknown }];
  } else {
    rows = text.split(/\r?\n/).filter(Boolean).slice(1).map((line) => {
      const [name, baseTemplate] = line.split(',').map((item) => item.trim());
      return { name, baseTemplate };
    });
  }
  const result = rows.map((row) => ({
    name: row && typeof row.name === 'string' ? row.name.trim() : '',
    baseTemplateId: row && typeof row.baseTemplateId === 'string'
      ? row.baseTemplateId
      : byName.get(row && typeof row.baseTemplate === 'string' ? row.baseTemplate.trim() : '') || defaultId
  })).filter((row) => row.name && row.baseTemplateId);
  if (!result.length) throw new Error('文件中没有可导入的服务流程。');
  if (result.length > 50) throw new Error('每次最多导入 50 项服务流程。');
  return result;
}

function messageOf(cause: unknown) { return cause instanceof Error ? cause.message : '操作未完成，请稍后重试。'; }
