'use client';

import { useMemo, useState } from 'react';
import { useAuthSession } from '@/components/auth/auth-session-context';
import {
  buildUiPolicyContext,
  getUiNavigation,
  type RoleProjection,
  type Space
} from '@/policies';
import { AdminProjection } from '@/components/admin/admin-projection';
import { CustomerWorkspace } from '@/components/client/customer-workspace';
import { PlatformProjection } from '@/components/platform/platform-projection';
import { OperatorServerWorkspace } from '@/components/workbench/operator-server-workspace';

type TaskOsShellProps = {
  initialSpace?: Space;
  initialProjection?: RoleProjection;
};

export function TaskOsShell({
  initialSpace = 'internal',
  initialProjection = 'operator'
}: TaskOsShellProps) {
  const { bootstrap, refresh } = useAuthSession();
  const [space] = useState<Space>(initialSpace);
  const [projection] = useState<RoleProjection>(initialProjection);
  const context = buildUiPolicyContext({ space, projection, displayMode: 'focus' });
  const navItems = getUiNavigation(context);
  const tenant = {
    id: bootstrap.organization.id,
    shortName: bootstrap.organization.shortName || bootstrap.organization.name
  };
  const customerEnterpriseName = useMemo(() => {
    const enterprise = bootstrap.enterprises.find((item) => item.id === bootstrap.currentUser.enterpriseId)
      || bootstrap.enterprises[0];
    return enterprise?.name || bootstrap.currentUser.company || `${tenant?.shortName ?? '当前'}客户`;
  }, [bootstrap.currentUser.company, bootstrap.currentUser.enterpriseId, bootstrap.enterprises, tenant]);
  const isImmersiveWorkspace = context.space === 'customer'
    || context.space === 'platform'
    || (context.space === 'internal' && ['operator', 'org_admin'].includes(context.projection));
  const isFullBleedWorkspace = isImmersiveWorkspace;

  return (
    <main className="min-h-screen bg-canvas text-ink">
      <div className={isFullBleedWorkspace
        ? 'flex min-h-screen w-full flex-col'
        : 'mx-auto flex w-full max-w-7xl flex-col gap-4 px-4 py-4 lg:px-6 lg:py-5'}>
        {isImmersiveWorkspace ? null : (
          <header className="rounded-lg border border-line bg-white p-5 shadow-panel">
            <div className="flex flex-col gap-4 xl:flex-row xl:items-center xl:justify-between">
              <div className="min-w-0">
                <p className="text-xs font-semibold text-brand">{workspaceEyebrow(context.space, context.projection)}</p>
                <h1 className="mt-1 text-2xl font-semibold tracking-normal">
                  {workspaceTitle(context.space, context.projection)}
                </h1>
              </div>
              <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
                <nav className="flex max-w-full flex-nowrap items-center gap-2 overflow-x-auto pb-1" aria-label="帐灵工作区导航">
                  {navItems.map((item) => (
                    <a
                      key={item.id}
                      href={item.href}
                      className={`shrink-0 rounded-md border px-3 py-2 text-sm font-medium transition focus:outline-none focus:ring-2 focus:ring-brand ${
                        item.space === context.space ? 'border-brand bg-blue-50 text-brand' : 'border-line bg-white text-slate-700 hover:border-brand hover:text-brand'
                      }`}
                    >
                      {item.label}
                    </a>
                  ))}
                </nav>
                {space === 'customer' ? (
                  <div className="flex min-w-0 items-center gap-2 rounded-md border border-line bg-canvas px-3 py-2 text-sm">
                    <span className="shrink-0 text-muted">当前企业</span>
                    <span className="max-w-52 truncate font-medium text-ink">{customerEnterpriseName}</span>
                  </div>
                ) : space === 'internal' && projection === 'org_admin' ? (
                  <div className="flex min-w-0 items-center gap-2 rounded-md border border-line bg-canvas px-3 py-2 text-sm">
                    <span className="shrink-0 text-muted">当前机构</span>
                    <span className="max-w-52 truncate font-medium text-ink">{tenant.shortName}</span>
                  </div>
                ) : space === 'internal' ? (
                  <div className="flex min-w-0 items-center gap-2 rounded-md border border-line bg-canvas px-3 py-2 text-sm">
                    <span className="shrink-0 text-muted">账套范围</span>
                    <span className="max-w-52 truncate font-medium text-ink">我负责的所有客户账套</span>
                  </div>
                ) : null}
              </div>
            </div>
          </header>
        )}

        <section className={isFullBleedWorkspace ? 'min-h-screen min-w-0' : 'min-w-0'}>
          {space === 'customer' ? (
            <CustomerWorkspace bootstrap={bootstrap} refresh={refresh} />
          ) : space === 'platform' ? (
            <PlatformProjection />
          ) : projection === 'org_admin' ? (
            <AdminProjection tenantId={tenant.id} />
          ) : (
            <OperatorServerWorkspace bootstrap={bootstrap} refreshBootstrap={refresh} />
          )}
        </section>
      </div>
    </main>
  );
}

function workspaceEyebrow(space: Space, projection: RoleProjection): string {
  if (space === 'customer') return '企业客户';
  if (space === 'platform') return '平台运营';
  if (projection === 'org_admin') return '机构管理员';
  return '财税人员';
}

function workspaceTitle(space: Space, projection: RoleProjection): string {
  if (space === 'customer') return '企业客户服务台';
  if (space === 'platform') return '平台运营后台';
  if (projection === 'org_admin') return '代理记账机构经营控制台';
  return '财税工作台';
}
