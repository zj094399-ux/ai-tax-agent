'use client';

import { useEffect, useState } from 'react';
import {
  createPlatformTenant,
  endPlatformInspection,
  loadPlatformInspection,
  startPlatformInspection,
  updatePlatformPolicies,
  upsertPlatformBillingInvoice,
  type PlatformBillingInput,
  type PlatformInspection,
  type PlatformInspectionTarget,
  type PlatformTenant,
  type PlatformTenantCreationInput,
  type PlatformWorkspaceData,
  type PlatformWorkspaceScope
} from '@/lib/platform-api';
import { AgencyApiError } from '@/lib/agency-api';
import { PlatformInspectionDialog } from './platform-inspection-dialog';
import { PlatformInspectionView } from './platform-inspection-view';
import { PlatformWorkspace, type PlatformWorkspaceId } from './platform-workspaces';
import { WorkspacePrimaryNavigation } from '@/components/workspace/workspace-shell-primitives';
import { platformPrimaryNavigation } from '@/components/workspace/workspace-navigation';
import { WorkspaceAccountSettings } from '@/components/workspace/workspace-account-settings';

const inspectionStorageKey = 'zhangling_platform_inspection_id';

export function PlatformWorkspaceShell({
  data,
  loading,
  loadError,
  currentUserId,
  currentUserName,
  currentOrganizationId,
  onReload,
  onLogout
}: {
  data: PlatformWorkspaceData;
  loading: boolean;
  loadError: string;
  currentUserId: string;
  currentUserName: string;
  currentOrganizationId: string;
  onReload: (scope?: PlatformWorkspaceScope) => Promise<void>;
  onLogout: () => Promise<void>;
}) {
  const [activeWorkspace, setActiveWorkspace] = useState<PlatformWorkspaceId>('overview');
  const [selectedPlatformTenantId, setSelectedPlatformTenantId] = useState('');
  const [inspectionRequest, setInspectionRequest] = useState<{ tenant?: PlatformTenant; target: PlatformInspectionTarget }>();
  const [inspection, setInspection] = useState<PlatformInspection>();
  const [inspectionBusy, setInspectionBusy] = useState(false);
  const [inspectionError, setInspectionError] = useState('');
  const [managementBusy, setManagementBusy] = useState('');
  const [managementError, setManagementError] = useState('');
  const [mobileNavigationOpen, setMobileNavigationOpen] = useState(false);

  useEffect(() => {
    const tenants = data.tenants.status === 'ready' ? data.tenants.data.tenants : [];
    if (!tenants.length) {
      setSelectedPlatformTenantId('');
      return;
    }
    if (!tenants.some((tenant) => (tenant.organizationId || tenant.id) === selectedPlatformTenantId)) {
      setSelectedPlatformTenantId(tenants[0].organizationId || tenants[0].id);
    }
  }, [data.tenants, selectedPlatformTenantId]);

  useEffect(() => {
    const inspectionId = window.sessionStorage.getItem(inspectionStorageKey);
    if (!inspectionId) return;
    let active = true;
    loadPlatformInspection(inspectionId)
      .then((result) => {
        if (active) setInspection(result.inspection);
      })
      .catch((error) => {
        window.sessionStorage.removeItem(inspectionStorageKey);
        if (!active) return;
        setInspection(undefined);
        if (error instanceof AgencyApiError && error.status === 401) {
          window.location.replace('/login');
        }
      });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (!inspection) return;
    let active = true;
    const expiresAt = new Date(inspection.expiresAt).getTime();
    const clearExpiredInspection = () => {
      window.sessionStorage.removeItem(inspectionStorageKey);
      setInspection(undefined);
      setActiveWorkspace('tenants');
    };
    const expiryDelay = Math.max(0, expiresAt - Date.now());
    const expiryTimer = window.setTimeout(clearExpiredInspection, expiryDelay);
    const validationTimer = window.setInterval(() => {
      loadPlatformInspection(inspection.id)
        .then((result) => {
          if (active) setInspection(result.inspection);
        })
        .catch((error) => {
          if (!active) return;
          clearExpiredInspection();
          if (error instanceof AgencyApiError && error.status === 401) {
            window.location.replace('/login');
          }
        });
    }, 30_000);
    return () => {
      active = false;
      window.clearTimeout(expiryTimer);
      window.clearInterval(validationTimer);
    };
  }, [inspection?.expiresAt, inspection?.id]);

  async function handleStartInspection(input: Parameters<typeof startPlatformInspection>[0]) {
    setInspectionBusy(true);
    setInspectionError('');
    try {
      const result = await startPlatformInspection(input);
      window.sessionStorage.setItem(inspectionStorageKey, result.inspection.id);
      setInspection(result.inspection);
      setInspectionRequest(undefined);
    } catch (error) {
      setInspectionError(error instanceof Error ? error.message : '无法进入机构');
    } finally {
      setInspectionBusy(false);
    }
  }

  async function handleEndInspection() {
    if (!inspection) return;
    setInspectionBusy(true);
    setInspectionError('');
    try {
      await endPlatformInspection(inspection.id);
      window.sessionStorage.removeItem(inspectionStorageKey);
      setInspection(undefined);
      setActiveWorkspace('tenants');
      await onReload(activeWorkspace);
    } catch (error) {
      if (error instanceof AgencyApiError && error.status === 401) {
        window.sessionStorage.removeItem(inspectionStorageKey);
        setInspection(undefined);
        window.location.replace('/login');
        return;
      }
      setInspectionError(error instanceof Error ? error.message : '无法退出巡检');
    } finally {
      setInspectionBusy(false);
    }
  }

  async function handleSwitchInspectionTarget(target: PlatformInspectionTarget) {
    if (!inspection || inspection.targetProjection === target) return;
    const tenants = data.tenants.status === 'ready' ? data.tenants.data.tenants : [];
    const tenant = tenants.find((item) => item.id === inspection.organization.id);
    const enterpriseId = target === 'customer'
      ? inspection.enterprise?.id || tenant?.enterprises.find((item) => item.status !== 'disabled')?.id
      : undefined;

    if (target === 'customer' && !enterpriseId) {
      setInspectionError('当前机构没有可预览的企业客户');
      return;
    }

    setInspectionBusy(true);
    setInspectionError('');
    try {
      const previousInspection = inspection;
      await endPlatformInspection(previousInspection.id);
      const result = await startPlatformInspection({
        organizationId: previousInspection.organization.id,
        enterpriseId,
        targetProjection: target,
        reason: previousInspection.reason
      });
      window.sessionStorage.setItem(inspectionStorageKey, result.inspection.id);
      setInspection(result.inspection);
    } catch (error) {
      window.sessionStorage.removeItem(inspectionStorageKey);
      setInspection(undefined);
      setActiveWorkspace('tenants');
      setInspectionError(error instanceof Error ? error.message : '巡检视图切换失败');
    } finally {
      setInspectionBusy(false);
    }
  }

  async function handleTenantCreate(input: PlatformTenantCreationInput) {
    setManagementBusy('tenant:create');
    setManagementError('');
    try {
      await createPlatformTenant(input);
      await onReload(activeWorkspace);
    } finally {
      setManagementBusy('');
    }
  }

  async function handleBillingUpsert(input: PlatformBillingInput) {
    await runManagementAction(
      `billing:${input.organizationId}:${input.invoiceId || 'new'}`,
      '账单更新失败',
      () => upsertPlatformBillingInvoice(input)
    );
  }

  async function handlePolicyRestore(policyKey: string) {
    const currentPolicies = data.policies.status === 'ready'
      ? data.policies.data.policies.globalPolicies
      : {};
    const globalPolicies = Object.fromEntries(
      Object.entries(currentPolicies).map(([key, policy]) => [
        key,
        { enabled: key === policyKey ? true : policy.enabled !== false }
      ])
    );
    await runManagementAction(
      `policy:${policyKey}`,
      '安全要求恢复失败',
      () => updatePlatformPolicies(globalPolicies)
    );
  }

  async function runManagementAction(key: string, fallbackMessage: string, action: () => Promise<unknown>) {
    setManagementBusy(key);
    setManagementError('');
    try {
      await action();
      await onReload(activeWorkspace);
    } catch (error) {
      setManagementError(error instanceof Error ? error.message : fallbackMessage);
      throw error;
    } finally {
      setManagementBusy('');
    }
  }

  function selectPlatformWorkspace(nextWorkspace: PlatformWorkspaceId) {
    setActiveWorkspace(nextWorkspace);
    setMobileNavigationOpen(false);
    window.scrollTo({ top: 0, left: 0, behavior: 'auto' });
    void onReload(nextWorkspace);
  }

  if (inspection) {
    return (
      <PlatformInspectionView
        inspection={inspection}
        ending={inspectionBusy}
        error={inspectionError}
        onExit={handleEndInspection}
        onSwitchTarget={handleSwitchInspectionTarget}
      />
    );
  }

  return (
    <section
      className="management-console"
      data-console="platform"
      data-progressive-workspace="platform"
      data-business-ready={loading ? 'false' : 'true'}
      aria-busy={loading}
    >
      <aside className="management-console-rail">
        <div className="management-console-brand">
          <span className="management-console-brand-mark" aria-hidden="true">帐</span>
          <div className="min-w-0 flex-1">
            <strong className="management-console-brand-name">帐灵</strong>
            <p>平台运营中心</p>
          </div>
          <button
            type="button"
            className="management-mobile-menu-trigger"
            aria-controls="platform-management-navigation"
            aria-expanded={mobileNavigationOpen}
            aria-label={mobileNavigationOpen ? '关闭平台运营导航' : '打开平台运营导航'}
            onClick={() => setMobileNavigationOpen((value) => !value)}
          >
            {mobileNavigationOpen ? '收起' : '菜单'}
          </button>
        </div>

        <nav
          id="platform-management-navigation"
          className="management-console-navigation"
          aria-label="平台运营功能导航"
          data-mobile-open={mobileNavigationOpen}
        >
          <WorkspacePrimaryNavigation
            ariaLabel="平台运营功能导航"
            items={platformPrimaryNavigation}
            activeTarget={activeWorkspace}
            onSelectTarget={selectPlatformWorkspace}
            countForTarget={(target) => platformWorkspaceCount(target, data)}
          />
        </nav>

      </aside>

      <div className="management-console-main">
        <div className="platform-account-settings-zone">
          <WorkspaceAccountSettings
            userName={currentUserName}
            roleLabel="平台管理员"
            busy={Boolean(managementBusy)}
            workspaceOptions={[]}
            onSwitchWorkspace={(href) => window.location.assign(href)}
            onSwitchAccount={onLogout}
          />
        </div>
        {managementError || loadError ? <div className="px-5 pt-4 lg:px-8"><div className="management-alert" data-tone="error" aria-live="assertive">{managementError || loadError}</div></div> : null}
        {loading ? <PlatformWorkspaceLoading active={activeWorkspace} /> : <PlatformWorkspace
          active={activeWorkspace}
          selectedTenantId={selectedPlatformTenantId}
          onSelectTenant={setSelectedPlatformTenantId}
          data={data}
          currentUserId={currentUserId}
          onWorkspaceChange={selectPlatformWorkspace}
          onInspect={(tenant) => {
            setInspectionError('');
            setInspectionRequest({ tenant, target: 'org_admin' });
          }}
          onTenantCreate={handleTenantCreate}
          onBillingUpsert={handleBillingUpsert}
          onPolicyRestore={handlePolicyRestore}
          actionBusy={managementBusy}
          protectedTenantId={currentOrganizationId}
          currentOrganizationId={currentOrganizationId}
          onReload={() => onReload(activeWorkspace)}
        />}
      </div>

      {inspectionRequest ? (
        <PlatformInspectionDialog
          key={`${inspectionRequest.tenant?.id || 'all'}:${inspectionRequest.target}`}
          tenant={inspectionRequest.tenant}
          tenants={data.tenants.status === 'ready' ? data.tenants.data.tenants : []}
          initialTarget={inspectionRequest.target}
          busy={inspectionBusy}
          serverError={inspectionError}
          onClose={() => {
            if (inspectionBusy) return;
            setInspectionRequest(undefined);
            setInspectionError('');
          }}
          onSubmit={handleStartInspection}
        />
      ) : null}
    </section>
  );
}

function PlatformWorkspaceLoading({ active }: { active: PlatformWorkspaceId }) {
  const titles: Record<PlatformWorkspaceId, string> = {
    overview: '今日经营',
    tenants: '机构',
    billing: '套餐与额度',
    ai: '服务质量',
    channels: '风险',
    pilot: '内部演练记录',
    imports: '外部服务与政策',
    tenant_config: '机构页面',
    templates: '服务标准',
    knowledge: '财税知识',
    lifecycle: '数据保存与清理',
    health: '通知',
    audit: '设置概览'
  };
  return (
    <main className="management-workspace management-progressive-loading">
      <header className="management-page-header"><div><p>平台运营中心</p><h1>{titles[active]}</h1></div></header>
      <section className="management-panel" aria-live="polite"><strong>工作台已打开</strong><p>正在准备当前页面数据…</p></section>
    </main>
  );
}

function platformWorkspaceCount(workspace: PlatformWorkspaceId, data: PlatformWorkspaceData): number | null {
  if (workspace === 'tenants') return data.tenants.status === 'ready' ? data.tenants.data.tenants.length : null;
  return null;
}
