'use client';

import { useEffect } from 'react';
import { reportClientError } from '../src/components/observability/client-error-reporter';

export default function GlobalError({
  error,
  reset
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    reportClientError('render_error', 'global', error);
  }, [error]);

  return (
    <html lang="zh-CN">
      <body>
        <main className="route-state-shell" aria-live="assertive">
          <section className="route-state-panel">
            <p className="route-state-eyebrow">系统暂时无法显示</p>
            <h1>请重新加载页面</h1>
            <p>请重新加载；如仍无法使用，请联系管理员。</p>
            <button type="button" onClick={reset}>重新加载</button>
          </section>
        </main>
      </body>
    </html>
  );
}
