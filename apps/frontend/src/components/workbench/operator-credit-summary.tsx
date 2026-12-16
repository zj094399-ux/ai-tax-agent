'use client';

import { useCallback, useEffect, useState } from 'react';
import { loadWorkbenchCreditSummary, type WorkbenchCreditSummary } from '@/lib/credit-api';

export function OperatorCreditSummary() {
  const [summary, setSummary] = useState<WorkbenchCreditSummary>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      setSummary(await loadWorkbenchCreditSummary());
    } catch (cause) {
      setSummary(undefined);
      setError(cause instanceof Error ? cause.message : '本人任务额度暂不可用');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const limitText = summary?.limit === null || summary?.limit === undefined ? '未设置' : summary.limit;
  const usedText = summary?.used ?? '—';
  const remainingText = summary?.remaining === null || summary?.remaining === undefined ? '未设置' : summary.remaining;
  const exhausted = summary?.remaining === 0;

  return (
    <details className="operator-top-details" data-testid="operator-credit-summary">
      <summary className="operator-top-action">额度</summary>
      <div className="operator-top-menu min-w-64">
        <p>本周期本人任务上限</p>
        {loading ? <span>正在加载本人用量…</span> : error ? (
          <><span>{error}</span><button type="button" onClick={() => void load()}>重新加载</button></>
        ) : (
          <>
            <dl>
              <div><dt>本人上限</dt><dd>{limitText}</dd></div>
              <div><dt>本人已消耗</dt><dd>{usedText}</dd></div>
              <div><dt>本人剩余</dt><dd>{remainingText}</dd></div>
            </dl>
            {exhausted ? <span className="text-red-700" aria-live="assertive">额度不足，不能创建新的根任务，请联系机构管理员。</span> : null}
            <span>内部步骤、重试、审核与回执不重复计入。</span>
          </>
        )}
      </div>
    </details>
  );
}
