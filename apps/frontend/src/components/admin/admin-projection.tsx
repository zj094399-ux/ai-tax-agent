'use client';

import { useAuthSession } from '@/components/auth/auth-session-context';
import { AgencyServerWorkspace } from '@/components/admin/agency-server-workspace';

export function AdminProjection({ tenantId: _tenantId }: { tenantId: string }) {
  const { bootstrap, refresh } = useAuthSession();
  return <AgencyServerWorkspace bootstrap={bootstrap} refreshBootstrap={refresh} />;
}
