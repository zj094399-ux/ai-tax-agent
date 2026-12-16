'use client';

import { useEffect, useState } from 'react';
import {
  commitAgencyCustomerImport,
  loadAgencyCustomerImports,
  preflightAgencyCustomerImport,
  type CustomerImportAccount,
  type CustomerImportJob,
  type CustomerImportPreflight,
  type CustomerImportPreflightError
} from '@/lib/agency-api';
import {
  buildCustomerCredentialCsv,
  buildCustomerImportTemplate,
  parseCustomerImportCsv,
  type CustomerImportRow
} from '@/lib/customer-import-csv';

const pageSize = 10;

export function CustomerBatchImportWorkspace({
  team,
  onClose,
  onImported
}: {
  team: Array<{ userId: string; name: string; positionLabel?: string }>;
  onClose: () => void;
  onImported: () => Promise<void>;
}) {
  const [fileName, setFileName] = useState('');
  const [rows, setRows] = useState<CustomerImportRow[]>([]);
  const [responsibleUserId, setResponsibleUserId] = useState('');
  const [preflight, setPreflight] = useState<CustomerImportPreflight>();
  const [confirmationText, setConfirmationText] = useState('');
  const [idempotencyKey, setIdempotencyKey] = useState('');
  const [credentials, setCredentials] = useState<CustomerImportAccount[]>([]);
  const [completedJob, setCompletedJob] = useState<CustomerImportJob>();
  const [history, setHistory] = useState<CustomerImportJob[]>([]);
  const [historyError, setHistoryError] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState<'parse' | 'preflight' | 'commit' | ''>('');
  const [page, setPage] = useState(1);

  useEffect(() => {
    let active = true;
    void loadAgencyCustomerImports()
      .then((jobs) => {
        if (active) setHistory(jobs);
      })
      .catch((cause) => {
        if (active) setHistoryError(messageOf(cause));
      });
    return () => {
      active = false;
    };
  }, []);

  const visibleRows = preflight?.errors.length
    ? preflight.errors
    : preflight?.preview || rows.map(({ company, contactName, username }) => ({
      company,
      contactName,
      username
    }));
  const pageCount = Math.max(1, Math.ceil(visibleRows.length / pageSize));
  const pageRows = visibleRows.slice((page - 1) * pageSize, page * pageSize);
  const selectedOwner = team.find((member) => member.userId === responsibleUserId);
  const currentStep = completedJob ? 4 : preflight ? 3 : rows.length ? 2 : 1;

  async function chooseFile(file?: File) {
    resetAfterInput();
    if (!file) return;
    if (!file.name.toLowerCase().endsWith('.csv')) {
      setError('当前仅支持 CSV 文件，请下载模板后填写');
      return;
    }
    if (file.size > 1024 * 1024) {
      setError('文件不能超过 1 MB');
      return;
    }
    setBusy('parse');
    try {
      const parsed = parseCustomerImportCsv(await file.text());
      if (!parsed.length) throw new Error('文件中没有可导入的数据');
      if (parsed.length > 100) throw new Error('单次最多导入 100 家企业客户');
      setFileName(file.name);
      setRows(parsed);
      setIdempotencyKey(globalThis.crypto?.randomUUID?.() || `customer-import-${Date.now()}`);
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setBusy('');
    }
  }

  async function runPreflight() {
    if (!rows.length || !responsibleUserId || busy) return;
    setBusy('preflight');
    setError('');
    setCredentials([]);
    setCompletedJob(undefined);
    try {
      const result = await preflightAgencyCustomerImport({
        responsibleUserId,
        rows,
        fileName
      });
      setPreflight(result);
      setConfirmationText('');
      setPage(1);
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setBusy('');
    }
  }

  async function commit() {
    if (
      !preflight?.ok
      || confirmationText !== '确认导入'
      || !idempotencyKey
      || busy
    ) return;
    setBusy('commit');
    setError('');
    try {
      const result = await commitAgencyCustomerImport({
        responsibleUserId,
        rows,
        fileName,
        confirmationText,
        idempotencyKey,
        preflightHash: preflight.preflightHash
      });
      setCredentials(result.accounts);
      setCompletedJob(result.job);
      setHistory((current) => [
        result.job,
        ...current.filter((item) => item.id !== result.job.id)
      ]);
      setPage(1);
      await onImported();
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setBusy('');
    }
  }

  function resetAfterInput() {
    setFileName('');
    setRows([]);
    setPreflight(undefined);
    setConfirmationText('');
    setIdempotencyKey('');
    setCredentials([]);
    setCompletedJob(undefined);
    setError('');
    setPage(1);
  }

  return (
    <div className="management-workspace" data-testid="customer-batch-import">
      <section className="management-panel">
        <div className="management-section-header">
          <div>
            <h3>批量导入客户</h3>
            <p>一次最多 100 家；导入前先检查，任一行失败都不会创建账号</p>
          </div>
          <button type="button" className="management-button-secondary" onClick={onClose}>
            返回客户列表
          </button>
        </div>
        <ol className="grid border-t border-line sm:grid-cols-4" aria-label="导入步骤">
          {['选择文件', '选择负责人', '检查并确认', '查看账号'].map((label, index) => (
            <li
              key={label}
              className="flex min-h-12 items-center gap-2 border-b border-line px-4 text-sm sm:border-b-0 sm:border-r last:sm:border-r-0"
              data-active={currentStep === index + 1}
            >
              <span className={`grid size-6 place-items-center rounded-full text-xs font-semibold ${currentStep >= index + 1 ? 'bg-blue-600 text-white' : 'bg-slate-100 text-slate-500'}`}>
                {index + 1}
              </span>
              <span className={currentStep === index + 1 ? 'font-semibold text-slate-900' : 'text-slate-600'}>{label}</span>
            </li>
          ))}
        </ol>
      </section>

      {error ? <Notice tone="error">{error}</Notice> : null}

      {!completedJob ? (
        <section className="management-panel p-5">
          <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(260px,0.55fr)]">
            <div>
              <div className="flex flex-wrap items-center gap-3">
                <label htmlFor="customer-import-file" className="management-button-primary cursor-pointer">
                  选择 CSV 文件
                </label>
                <input
                  id="customer-import-file"
                  className="sr-only"
                  type="file"
                  accept=".csv,text/csv"
                  disabled={Boolean(busy)}
                  onChange={(event) => void chooseFile(event.target.files?.[0])}
                />
                <button
                  type="button"
                  className="management-button-secondary"
                  onClick={() => downloadText('客户批量导入模板.csv', buildCustomerImportTemplate())}
                >
                  下载导入模板
                </button>
              </div>
              <p className="mt-3 text-sm text-slate-600">
                {fileName ? `${fileName} · ${rows.length} 行` : '请使用模板中的企业名称、联系人、登录账号、初始密码四列表头'}
              </p>
              <p className="mt-1 text-xs text-muted">
                初始密码可留空，由系统生成；密码不会显示在预检表格中
              </p>
            </div>
            <div>
              <label className="block text-sm font-medium text-slate-700" htmlFor="customer-import-owner">
                选择统一负责人
              </label>
              <select
                id="customer-import-owner"
                className="mt-2 min-h-10 w-full rounded-md border border-line bg-white px-3 text-sm"
                value={responsibleUserId}
                onChange={(event) => {
                  setResponsibleUserId(event.target.value);
                  setPreflight(undefined);
                  setConfirmationText('');
                }}
              >
                <option value="">请选择财税人员</option>
                {team.map((member) => (
                  <option key={member.userId} value={member.userId}>
                    {member.name}{member.positionLabel ? ` · ${member.positionLabel}` : ''}
                  </option>
                ))}
              </select>
            </div>
          </div>
          <div className="mt-5 flex flex-wrap items-center justify-between gap-3 border-t border-line pt-4">
            <p className="text-sm text-slate-600">
              {selectedOwner ? `导入后由 ${selectedOwner.name} 负责这批客户` : '导入前必须指定真实负责人'}
            </p>
            <button
              type="button"
              className="management-button-primary"
              disabled={!rows.length || !responsibleUserId || Boolean(busy)}
              onClick={() => void runPreflight()}
            >
              {busy === 'preflight' ? '正在检查…' : '检查导入内容'}
            </button>
          </div>
        </section>
      ) : null}

      {preflight && !completedJob ? (
        <>
          <section className="management-panel">
            <div className="management-summary-strip">
              <Metric label="数据行" value={preflight.summary.totalRows} />
              <Metric label="可导入" value={preflight.summary.validRows} tone="success" />
              <Metric label="需修改" value={preflight.summary.errorRows} tone={preflight.summary.errorRows ? 'danger' : 'muted'} />
            </div>
            <div className="management-section-header border-t border-line">
              <div>
                <h3>{preflight.errors.length ? '需要修改的内容' : '导入预览'}</h3>
                <p>{preflight.errors.length ? '请修改原文件后重新选择' : '请核对企业、账号和负责人后再导入'}</p>
              </div>
              <span className="text-sm text-muted">第 {page} / {pageCount} 页</span>
            </div>
            <ImportTable rows={pageRows} errorMode={preflight.errors.length > 0} />
            {visibleRows.length > pageSize ? (
              <div className="flex items-center justify-end gap-2 border-t border-line p-4">
                <button type="button" className="management-button-secondary" disabled={page <= 1} onClick={() => setPage((value) => value - 1)}>上一页</button>
                <button type="button" className="management-button-secondary" disabled={page >= pageCount} onClick={() => setPage((value) => value + 1)}>下一页</button>
              </div>
            ) : null}
          </section>

          {preflight.ok ? (
            <section className="management-panel p-5">
              <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_320px] lg:items-end">
                <div>
                  <h3 className="text-base font-semibold text-slate-900">确认创建 {preflight.summary.validRows} 个客户账号</h3>
                  <p className="mt-2 text-sm leading-6 text-slate-600">
                    账号、企业和负责人会一次性创建；提交后不能在本页撤回。请输入“确认导入”。
                  </p>
                </div>
                <div>
                  <label className="block text-sm font-medium text-slate-700" htmlFor="customer-import-confirmation">确认文字</label>
                  <input
                    id="customer-import-confirmation"
                    className="mt-2 min-h-10 w-full rounded-md border border-line px-3 text-sm"
                    value={confirmationText}
                    onChange={(event) => setConfirmationText(event.target.value)}
                    placeholder="确认导入"
                    autoComplete="off"
                  />
                </div>
              </div>
              <div className="mt-4 flex justify-end">
                <button
                  type="button"
                  className="management-button-primary"
                  disabled={confirmationText !== '确认导入' || Boolean(busy)}
                  onClick={() => void commit()}
                >
                  {busy === 'commit' ? '正在导入…' : `确认导入 ${preflight.summary.validRows} 家客户`}
                </button>
              </div>
            </section>
          ) : null}
        </>
      ) : null}

      {completedJob ? (
        <section className="management-panel">
          <div className="management-section-header">
            <div>
              <h3>{credentials.length ? '客户账号已创建' : '本次导入已处理'}</h3>
              <p>
                {credentials.length
                  ? '初始密码只显示一次，请立即下载并妥善交付'
                  : '重复提交未创建新账号；初始密码不会再次显示，如需登录请在账号管理中重置密码'}
              </p>
            </div>
            {credentials.length ? (
              <button
                type="button"
                className="management-button-primary"
                onClick={() => downloadText(
                  `客户账号清单-${new Date().toISOString().slice(0, 10)}.csv`,
                  buildCustomerCredentialCsv(credentials)
                )}
              >
                下载账号清单
              </button>
            ) : null}
          </div>
          {credentials.length ? <CredentialTable rows={credentials} /> : <Empty text="本次请求没有新增账号" />}
          <div className="flex justify-end border-t border-line p-4">
            <button type="button" className="management-button-secondary" onClick={onClose}>完成并返回客户列表</button>
          </div>
        </section>
      ) : null}

      {!completedJob ? (
        <section className="management-panel">
          <div className="management-section-header">
            <div><h3>最近导入记录</h3><p>这里只显示结果和数量，不保存初始密码</p></div>
          </div>
          {historyError ? <Notice tone="error">{historyError}</Notice> : null}
          {history.length ? (
            <div className="management-data-grid">
              {history.slice(0, 5).map((job) => (
                <div key={job.id} className="grid gap-2 border-t border-line px-4 py-3 text-sm sm:grid-cols-[minmax(0,1fr)_120px_180px] sm:items-center">
                  <span className="min-w-0">
                    <strong className="block truncate text-slate-900">{job.source || '客户导入'}</strong>
                    <small className="text-muted">{job.id}</small>
                  </span>
                  <span>已导入 {job.payloadSummary.importedRows || 0} 家</span>
                  <span className="text-muted">{formatDate(job.createdAt)}</span>
                </div>
              ))}
            </div>
          ) : <Empty text="暂无批量导入记录" />}
        </section>
      ) : null}
    </div>
  );
}

function ImportTable({
  rows,
  errorMode
}: {
  rows: Array<
    CustomerImportPreflightError
    | Pick<CustomerImportRow, 'company' | 'contactName' | 'username'>
  >;
  errorMode: boolean;
}) {
  if (!rows.length) return <Empty text="暂无预览数据" />;
  if (errorMode) {
    return (
      <div className="management-data-grid">
        <div className="hidden grid-cols-[90px_150px_160px_minmax(0,1fr)] gap-3 bg-slate-50 px-4 py-3 text-xs font-medium text-muted sm:grid">
          <span>文件行</span><span>字段</span><span>错误类型</span><span>修改建议</span>
        </div>
        {rows.map((row, index) => {
          const error = row as CustomerImportPreflightError;
          return (
            <div key={`${error.rowNumber}-${error.code}-${index}`} className="grid gap-2 border-t border-line px-4 py-3 text-sm sm:grid-cols-[90px_150px_160px_minmax(0,1fr)] sm:gap-3">
              <span>{Number(error.rowNumber) || '全部'}</span>
              <span>{fieldLabel(String(error.field || ''))}</span>
              <span className="text-red-700">{String(error.code || '')}</span>
              <span>{String(error.message || '')}</span>
            </div>
          );
        })}
      </div>
    );
  }
  return (
    <div className="management-data-grid">
      <div className="hidden grid-cols-[minmax(200px,1fr)_160px_180px] gap-3 bg-slate-50 px-4 py-3 text-xs font-medium text-muted sm:grid">
        <span>企业名称</span><span>联系人</span><span>登录账号</span>
      </div>
      {rows.map((row, index) => {
        const preview = row as Pick<CustomerImportRow, 'company' | 'contactName' | 'username'>;
        return (
          <div key={`${preview.username}-${index}`} className="grid gap-2 border-t border-line px-4 py-3 text-sm sm:grid-cols-[minmax(200px,1fr)_160px_180px] sm:gap-3">
            <strong className="text-slate-900">{preview.company}</strong>
            <span>{preview.contactName}</span>
            <span className="text-slate-600">{preview.username}</span>
          </div>
        );
      })}
    </div>
  );
}

function CredentialTable({ rows }: { rows: CustomerImportAccount[] }) {
  return (
    <div className="management-data-grid" aria-label="一次性客户账号清单">
      <div className="hidden grid-cols-[minmax(200px,1fr)_150px_180px_200px] gap-3 bg-slate-50 px-4 py-3 text-xs font-medium text-muted md:grid">
        <span>企业名称</span><span>联系人</span><span>登录账号</span><span>初始密码</span>
      </div>
      {rows.map((row) => (
        <div key={row.id} className="grid gap-2 border-t border-line px-4 py-3 text-sm md:grid-cols-[minmax(200px,1fr)_150px_180px_200px] md:gap-3">
          <strong className="text-slate-900">{row.company}</strong>
          <span>{row.contactName}</span>
          <span>{row.username}</span>
          <code className="break-all text-blue-700">{row.initialPassword}</code>
        </div>
      ))}
    </div>
  );
}

function Metric({
  label,
  value,
  tone = 'muted'
}: {
  label: string;
  value: number;
  tone?: 'success' | 'danger' | 'muted';
}) {
  const color = tone === 'success' ? 'text-blue-700' : tone === 'danger' ? 'text-red-700' : 'text-slate-900';
  return <div><p>{label}</p><strong className={color}>{value}</strong></div>;
}

function Notice({ tone, children }: { tone: 'error'; children: React.ReactNode }) {
  return <div className="management-alert" data-tone={tone} aria-live="assertive">{children}</div>;
}

function Empty({ text }: { text: string }) {
  return <p className="px-4 py-6 text-sm text-muted">{text}</p>;
}

function downloadText(name: string, content: string) {
  const url = URL.createObjectURL(new Blob([content], { type: 'text/csv;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

function fieldLabel(value: string) {
  return ({
    company: '企业名称',
    contactName: '联系人',
    username: '登录账号',
    initialPassword: '初始密码'
  } as Record<string, string>)[value] || '整批数据';
}

function formatDate(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '时间未知';
  return new Intl.DateTimeFormat('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit'
  }).format(date);
}

function messageOf(cause: unknown) {
  return cause instanceof Error ? cause.message : '操作失败，请稍后重试';
}
