'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useAuthSession } from '@/components/auth/auth-session-context';
import { createLoadingPlatformWorkspaceData, loadPlatformWorkspaceData, type PlatformWorkspaceData, type PlatformWorkspaceScope } from '@/lib/platform-api';
import { logoutCurrentSession } from '@/lib/agency-api';
import { PlatformWorkspaceShell } from './platform-workspace-shell';

export function PlatformProjection() {
  const { bootstrap } = useAuthSession();
  const [data, setData] = useState<PlatformWorkspaceData>(() => createLoadingPlatformWorkspaceData());
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const latestLoad = useRef(0);
  const hasLoadedData = useRef(false);

  const load = useCallback(async (scope: PlatformWorkspaceScope = 'overview') => {
    const requestId = latestLoad.current + 1;
    latestLoad.current = requestId;
    setError('');
    if (!hasLoadedData.current) setLoading(true);
    try {
      const patch = await loadPlatformWorkspaceData(scope);
      setData((current) => ({ ...current, ...patch }));
      hasLoadedData.current = true;
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '平台工作区加载失败');
    } finally {
      if (latestLoad.current === requestId) setLoading(false);
    }
  }, []);

  useEffect(() => { void load('overview'); }, [load]);

  return (
    <PlatformWorkspaceShell
      data={data}
      loading={loading}
      loadError={error}
      currentUserId={bootstrap.currentUser.id}
      currentUserName={bootstrap.currentUser.name || bootstrap.currentUser.username}
      currentOrganizationId={bootstrap.organization.id}
      onReload={load}
      onLogout={async () => {
        await logoutCurrentSession();
        window.location.replace('/login');
      }}
    />
  );
}
