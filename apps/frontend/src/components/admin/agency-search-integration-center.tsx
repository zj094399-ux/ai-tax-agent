'use client';

import { useCallback, useEffect, useState, type ReactNode } from 'react';
import {
  loadSearchIntegrationStatus,
  testSearchIntegration,
  type SearchIntegrationState,
  type SearchIntegrationStatus,
  type SearchIntegrationTestResponse
} from '@/lib/search-integration-api';

const stateLabels: Record<SearchIntegrationState, string> = {
  disabled: '安全停用',
  not_configured: '尚未配置',
  unverified: '等待验证',
  verified: '验证通过',
  error: '验证失败'
};

const stateDescriptions: Record<SearchIntegrationState, string> = {
  disabled: '公开政策查询当前关闭，不会向互联网发送问题。',
  not_configured: '系统尚未准备好稳定的政策查询服务。',
  unverified: '搜索服务已配置，但还没有近期有效的验证结果。',
  verified: '近期验证已返回政府官网来源，可以进入受限使用评审。',
  error: '最近一次验证失败，联网问答将继续转人工处理。'
};

export function AgencySearchIntegrationCenter() {
  const [status, setStatus] = useState<SearchIntegrationStatus | null>(null);
  const [query, setQuery] = useState('2026年小微企业增值税优惠政策');
  const [result, setResult] = useState<SearchIntegrationTestResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      setStatus(await loadSearchIntegrationStatus());
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  async function runTest() {
    if (!status || busy || status.state === 'disabled' || status.state === 'not_configured') return;
    setBusy(true);
    setError('');
    setResult(null);
    try {
      const next = await testSearchIntegration(query.trim());
      setResult(next);
      setStatus(next.status);
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="grid min-w-0 gap-4" data-testid="search-integration-center">
      <div className="management-panel px-5 py-5">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="max-w-3xl">
            <h3 className="text-lg font-semibold text-ink">公开政策查询</h3>
            <p className="mt-2 text-sm leading-6 text-muted">
              仅用于查找政府官网公开政策。系统不会保存或显示密钥，也不会把采集内容直接作为正式规则或财税结论。
            </p>
          </div>
          <button type="button" className="management-button-secondary" disabled={loading || busy} onClick={() => void load()}>
            刷新状态
          </button>
        </div>
      </div>

      {error ? <Message tone="error">{error}</Message> : null}
      {loading && !status ? <State text="正在读取公开政策查询状态…" /> : null}

      {status ? (
        <>
          <div className="management-panel overflow-hidden">
            <div className="grid gap-px bg-line sm:grid-cols-2 xl:grid-cols-4">
              <StatusFact label="当前状态" value={stateLabels[status.state]} strong />
              <StatusFact label="查询服务" value={status.provider.name || '未准备好'} />
              <StatusFact label="最近检查" value={status.lastTest ? dateTime(status.lastTest.testedAt) : '尚未检查'} />
              <StatusFact label="来源限制" value="仅政府官网" />
            </div>
            <div className="border-t border-line bg-sky-50/70 px-5 py-4 text-sm leading-6 text-slate-700">
              {stateDescriptions[status.state]}
              {status.lastTest ? ` 最近验证：${dateTime(status.lastTest.testedAt)}，政府官网来源 ${status.lastTest.resultCount} 条。` : ''}
            </div>
          </div>

          <div className="management-panel px-5 py-5">
            <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_auto] xl:items-end">
              <label className="grid gap-2 text-sm font-medium text-slate-700">
                <span>校验公开政策问题</span>
                <input
                  value={query}
                  maxLength={80}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder="例如：2026年小微企业增值税优惠政策"
                  aria-describedby="search-test-help"
                />
              </label>
              <button
                type="button"
                className="management-button-primary"
                data-testid="search-integration-test-button"
                disabled={busy || status.state === 'disabled' || status.state === 'not_configured' || !query.trim()}
                onClick={() => void runTest()}
              >
                {busy ? '正在验证…' : '验证搜索服务'}
              </button>
            </div>
            <p id="search-test-help" className="mt-3 text-sm leading-6 text-muted">
              请勿输入客户名称、税号、身份证号、手机号、银行卡、邮箱或聊天原文。验证只保留政府官网来源。
            </p>
          </div>

          {result ? <SearchTestResult result={result} /> : null}
        </>
      ) : null}
    </section>
  );
}

function SearchTestResult({ result }: { result: SearchIntegrationTestResponse }) {
  return (
    <div className="management-panel overflow-hidden" aria-live="polite">
      <div className={`border-b px-5 py-4 ${result.ok ? 'border-sky-100 bg-sky-50' : 'border-amber-100 bg-amber-50'}`}>
        <p className="font-semibold text-ink">{result.ok ? '验证通过' : '验证未通过'}</p>
        <p className="mt-1 text-sm leading-6 text-muted">{result.message}</p>
      </div>
      {result.result?.items?.length ? (
        <ul className="divide-y divide-line">
          {result.result.items.map((item) => (
            <li key={item.url} className="px-5 py-4">
              <a className="font-medium text-sky-700 hover:text-sky-800 hover:underline" href={item.url} target="_blank" rel="noreferrer">
                {item.title}
              </a>
              <p className="mt-1 text-sm text-muted">{item.source || '政府官网'}{item.publishedAt ? ` · ${dateOnly(item.publishedAt)}` : ''}</p>
              {item.snippet ? <p className="mt-2 text-sm leading-6 text-slate-700">{item.snippet}</p> : null}
            </li>
          ))}
        </ul>
      ) : (
        <div className="px-5 py-5 text-sm leading-6 text-muted">没有获得可采用的政府官网来源，智能回答继续转人工处理。</div>
      )}
    </div>
  );
}

function StatusFact({ label, value, strong = false }: { label: string; value: string; strong?: boolean }) {
  return (
    <div className="bg-white px-5 py-4">
      <p className="text-sm text-muted">{label}</p>
      <p className={`mt-2 break-words ${strong ? 'text-lg font-semibold text-sky-700' : 'font-medium text-ink'}`}>{value}</p>
    </div>
  );
}

function Message({ children, tone }: { children: ReactNode; tone: 'error' | 'success' }) {
  return <div className={`rounded-md border px-4 py-3 text-sm ${tone === 'error' ? 'border-red-200 bg-red-50 text-red-700' : 'border-sky-200 bg-sky-50 text-sky-800'}`}>{children}</div>;
}

function State({ text }: { text: string }) {
  return <div className="management-panel px-5 py-8 text-center text-sm text-muted">{text}</div>;
}

function dateTime(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '时间未知' : date.toLocaleString('zh-CN', { hour12: false });
}

function dateOnly(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleDateString('zh-CN');
}

function messageOf(value: unknown) {
  return value instanceof Error ? value.message : '公开政策查询暂时不可用。';
}
