'use client';

import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  AgencyApiError,
  createMinimalAgencyBootstrap,
  loadAgencyBootstrap,
  loadAgencySessionContext,
  type AgencyBootstrap
} from '@/lib/agency-api';
import { TaskOsShell } from '@/components/task-os/task-os-shell';
import type { RoleProjection, Space } from '@/policies';
import { AuthSessionProvider } from './auth-session-context';
import { canOpenProjection, defaultWorkspaceForProjection, projectionForBackendUser } from '@/policies';

export function AuthenticatedTaskOsShell({
  initialSpace,
  initialProjection
}: {
  initialSpace: Space;
  initialProjection: RoleProjection;
}) {
  return (
    <AuthenticatedWorkspaceBoundary requiredProjection={initialProjection}>
      <TaskOsShell initialSpace={initialSpace} initialProjection={initialProjection} />
    </AuthenticatedWorkspaceBoundary>
  );
}

function AuthenticatedWorkspaceBoundary({
  requiredProjection,
  children
}: {
  requiredProjection: RoleProjection;
  children: ReactNode;
}) {
  const [bootstrap, setBootstrap] = useState<AgencyBootstrap>();
  const [error, setError] = useState('');
  const [deniedWorkspace, setDeniedWorkspace] = useState('');

  const refresh = useCallback(async () => {
    const next = await loadAgencyBootstrap();
    setBootstrap(next);
    return next;
  }, []);

  useEffect(() => {
    let active = true;
    loadAgencySessionContext()
      .then((session) => {
        if (!active) return;
        const projection = projectionForBackendUser(session.currentUser);
        if (!canOpenProjection(projection, requiredProjection)) {
          setDeniedWorkspace(defaultWorkspaceForProjection(projection));
          return;
        }
        setBootstrap(createMinimalAgencyBootstrap(session));
      })
      .catch((reason) => {
        if (!active) return;
        if (reason instanceof AgencyApiError && reason.status === 401) {
          const next = encodeURIComponent(window.location.pathname);
          window.location.replace(`/login?next=${next}`);
          return;
        }
        setError(workspaceBoundaryErrorMessage(reason));
      });
    return () => {
      active = false;
    };
  }, [requiredProjection]);

  const value = useMemo(() => bootstrap ? { bootstrap, refresh } : null, [bootstrap, refresh]);

  if (deniedWorkspace) {
    return (
      <main className="flex min-h-screen items-center justify-center bg-canvas p-6 text-ink">
        <section className="w-full max-w-md rounded-lg border border-line bg-white p-6 text-center shadow-panel">
          <h1 className="text-lg font-semibold">没有访问此工作区的权限</h1>
          <p className="mt-3 text-sm text-muted">当前账号不会加载此工作区的企业、任务或财税数据。</p>
          <button
            type="button"
            onClick={() => window.location.replace(deniedWorkspace)}
            className="mt-5 rounded-md bg-brand px-4 py-2 text-sm font-semibold text-white"
          >
            返回可访问工作区
          </button>
        </section>
      </main>
    );
  }

  if (error) {
    return (
      <main className="flex min-h-screen items-center justify-center bg-canvas p-6 text-ink">
        <section className="w-full max-w-md rounded-lg border border-line bg-white p-6 text-center shadow-panel">
          <h1 className="text-lg font-semibold">工作区暂时不可用</h1>
          <p className="mt-3 text-sm text-muted">{error}</p>
          <button type="button" onClick={() => window.location.reload()} className="mt-5 rounded-md bg-brand px-4 py-2 text-sm font-semibold text-white">
            重新加载
          </button>
        </section>
      </main>
    );
  }

  if (!value) {
    return (
      <main className="flex min-h-screen items-center justify-center bg-canvas text-sm text-muted">
        正在进入工作台
      </main>
    );
  }

  return <AuthSessionProvider value={value}>{children}</AuthSessionProvider>;
}

function workspaceBoundaryErrorMessage(reason: unknown) {
  if (reason instanceof TypeError && /fetch|network|load failed/i.test(reason.message)) {
    return '网络连接失败，请重试。';
  }
  if (reason instanceof AgencyApiError) return reason.message;
  return '工作区加载失败，请稍后重试。';
}
