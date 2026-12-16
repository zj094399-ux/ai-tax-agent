'use client';

import { useEffect } from 'react';
import { reportClientError } from '../src/components/observability/client-error-reporter';

export default function WorkspaceError({
  error,
  reset
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    reportClientError('render_error', 'workspace', error);
  }, [error]);

  return (
    <main className="route-state-shell" aria-live="assertive">
      <section className="route-state-panel">
        <p className="route-state-eyebrow">页面暂时无法显示</p>
        <h1>请重新加载当前工作区</h1>
        <p>请重新加载；如仍无法使用，请联系机构管理员。</p>
        <button type="button" onClick={reset}>重新加载</button>
      </section>
    </main>
  );
}
