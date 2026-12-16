'use client';

import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { loadManagedAccounts, type ManagedAccount } from '@/lib/agency-api';
import { loadPlatformAuditHistory } from '@/lib/platform-api';
import type {
  PlatformAgentQuality,
  PlatformAuditItem,
  PlatformAuditHistory,
  PlatformBillingInput,
  PlatformBillingInvoice,
  PlatformPlan,
  PlatformPolicy,
  PlatformResource,
  PlatformTenant,
  PlatformTenantCreationInput,
  PlatformWorkspaceData
} from '@/lib/platform-api';
import { PlatformCreateTenantDialog } from './platform-create-tenant-dialog';
import { PlatformServiceTemplateCenter } from './platform-service-template-center';
import { PlatformKnowledgeCenter } from './platform-knowledge-center';
import { PlatformTenantConfigurationCenter } from './platform-tenant-configuration-center';
import { PlatformPlanManager } from './platform-plan-manager';
import { PlatformCreditCenter } from './platform-credit-center';
import { PlatformAnnouncementCenter } from './platform-announcement-center';
import { PlatformRolloutCenter } from './platform-rollout-center';
import { PlatformTaskStatePilot } from './platform-task-state-pilot';
import { PlatformExternalGovernanceCenter } from './platform-external-governance-center';
import { PlatformAlertCenter } from './platform-alert-center';
import { PlatformBillingTenantContext, UnavailableBusinessSection } from './platform-workspace-sections';
import {
  loadPlatformProfessionalQuality,
  type PlatformProfessionalQuality
} from '@/lib/professional-governance-api';
import { PasswordResetDialog } from '../accounts/password-reset-dialog';
import {
  loadCleanupJobs,
  loadDataExports,
  loadOrganizationLifecycle,
  retryLifecycleCleanup,
  runLifecycleCleanup,
  transitionOrganizationLifecycle,
  type CleanupJob,
  type DataExportRequest,
  type OrganizationLifecycle
} from '@/lib/lifecycle-api';
import { ManagementPageHeader } from '@/components/workspace/management-workbench-primitives';
import { WorkspaceActionList } from '@/components/workspace/workspace-operation-primitives';
import { platformQueueState } from './platform-overview-state';
import { PlatformSettingsChoice } from './platform-settings-choice';
import { platformAuditActionLabel, platformAuditActorLabel, platformAuditResourceLabel } from './platform-audit-presentation';
import { WorkspaceButton } from '@/components/workspace/workspace-shell-primitives';

export type PlatformWorkspaceId = 'overview' | 'tenants' | 'billing' | 'ai' | 'channels' | 'pilot' | 'imports' | 'tenant_config' | 'templates' | 'knowledge' | 'lifecycle' | 'health' | 'audit';

export function PlatformWorkspace({
  active,
  selectedTenantId,
  onSelectTenant,
  data,
  currentUserId,
  onWorkspaceChange,
  onInspect,
  onTenantCreate,
  onBillingUpsert,
  onPolicyRestore,
  actionBusy,
  protectedTenantId,
  currentOrganizationId,
  onReload
}: {
  active: PlatformWorkspaceId;
  selectedTenantId: string;
  onSelectTenant: (tenantId: string) => void;
  data: PlatformWorkspaceData;
  currentUserId: string;
  onWorkspaceChange: (workspace: PlatformWorkspaceId) => void;
  onInspect: (tenant: PlatformTenant) => void;
  onTenantCreate: (input: PlatformTenantCreationInput) => Promise<void>;
  onBillingUpsert: (input: PlatformBillingInput) => Promise<void>;
  onPolicyRestore: (policyKey: string) => Promise<void>;
  actionBusy: string;
  protectedTenantId: string;
  currentOrganizationId: string;
  onReload: () => Promise<void>;
}) {
  if (active === 'overview') return <OverviewWorkspace data={data} onWorkspaceChange={onWorkspaceChange} onReload={onReload} />;
  if (active === 'tenants') return <TenantWorkspace resource={data.tenants} plans={ready(data.plans)?.plans.filter((plan) => plan.status === 'active') || []} selectedTenantId={selectedTenantId} onSelectTenant={onSelectTenant} onOpenBilling={(tenantId) => { onSelectTenant(tenantId); onWorkspaceChange('billing'); }} onInspect={onInspect} onTenantCreate={onTenantCreate} actionBusy={actionBusy} onReload={onReload} />;
  if (active === 'billing') return <BillingWorkspace data={data} selectedTenantId={selectedTenantId} onSelectTenant={onSelectTenant} onBillingUpsert={onBillingUpsert} actionBusy={actionBusy} onReload={onReload} />;
  if (active === 'ai') return <ServiceQualityWorkspace resource={data.agentQuality} onReload={onReload} />;
  if (active === 'channels') return <RiskCenterWorkspace data={data} currentOrganizationId={currentOrganizationId} onReload={onReload} />;
  if (active === 'pilot') return <div data-governance-level="advanced"><WorkspaceFrame title="内部演练记录" summary={[['使用范围', '内部演练'], ['数据范围', '机构汇总'], ['外部服务', '不发起'], ['正式账务', '不写入']]}><div className="grid gap-4"><PlatformRolloutCenter resource={data.rollouts} tenants={ready(data.tenants)?.tenants || []} currentUserId={currentUserId} onReload={onReload} /><PlatformTaskStatePilot tenants={ready(data.tenants)?.tenants || []} protectedTenantId={protectedTenantId} /></div></WorkspaceFrame></div>;
  if (active === 'imports') return <WorkspaceFrame title="外部服务与政策" summary={[
    ['服务准入', ready(data.externalGovernance)?.admissions.filter((item) => item.status === 'active').length || 0],
    ['限定开放', ready(data.externalGovernance)?.pilots.filter((item) => item.status === 'published').length || 0],
    ['地区政策', ready(data.externalGovernance)?.policyPackages.filter((item) => item.status === 'published').length || 0],
    ['生产外部服务', '默认关闭']
  ]}><PlatformExternalGovernanceCenter resource={data.externalGovernance} readinessResource={data.readiness} costResource={data.modelCost} supplierResource={data.suppliers} tenants={ready(data.tenants)?.tenants || []} onReload={onReload} /></WorkspaceFrame>;
  if (active === 'tenant_config') return <WorkspaceFrame title="机构页面" summary={[['机构数量', ready(data.tenants)?.tenants.length || 0], ['展示内容', '逐家维护'], ['服务入口', ready(data.mappings)?.mappings.length || 0], ['客户账务', '不可查看']]}><PlatformTenantConfigurationCenter tenants={ready(data.tenants)?.tenants || []} mappings={ready(data.mappings)?.mappings || []} onReload={onReload} /></WorkspaceFrame>;
  if (active === 'templates') return <WorkspaceFrame title="服务标准" summary={[['标准服务', '16 项'], ['机构使用', '直接选择'], ['风险操作', '执行前确认'], ['补充方式', '新增或导入']]}><PlatformServiceTemplateCenter /></WorkspaceFrame>;
  if (active === 'knowledge') return <WorkspaceFrame title="财税知识" summary={[['使用范围', '平台通用'], ['更新方式', '每月检查'], ['发布要求', '核对后确认'], ['机构内容', '相互隔离']]}><PlatformKnowledgeCenter currentUserId={currentUserId} /></WorkspaceFrame>;
  if (active === 'lifecycle') return <PlatformLifecycleWorkspace tenants={ready(data.tenants)?.tenants || []} onReload={onReload} />;
  if (active === 'health') return <AnnouncementWorkspace resource={data.announcements} tenants={ready(data.tenants)?.tenants || []} currentUserId={currentUserId} onReload={onReload} />;
  return <PlatformSettingsWorkspace auditResource={data.audit} policyResource={data.policies} tenants={ready(data.tenants)?.tenants || []} actionBusy={actionBusy} onPolicyRestore={onPolicyRestore} onWorkspaceChange={onWorkspaceChange} onReload={onReload} />;
}

function OverviewWorkspace({ data, onWorkspaceChange, onReload }: {
  data: PlatformWorkspaceData; onWorkspaceChange: (workspace: PlatformWorkspaceId) => void; onReload: () => Promise<void>;
}) {
  const tenantsReady = data.tenants.status === 'ready';
  const pendingReady = data.operationsPending.status === 'ready';
  const tenantData = ready(data.tenants);
  const pendingData = ready(data.operationsPending);
  const tenants = tenantData?.tenants || [];
  const customers = tenants.reduce((sum, tenant) => sum + tenant.usage.customers, 0);
  const attention = tenants.filter((tenant) => tenantLifecycleState(tenant) !== 'active' || !tenant.plan).length;
  const pending = pendingData?.summary;
  const governancePending = (pending?.announcementsPendingReview || 0) + (pending?.rolloutsPendingReview || 0)
    + (pending?.suppliersNeedFollowUp || 0);
  const queue = platformQueueState(tenantsReady ? attention : undefined, pendingReady ? governancePending : undefined);
  return (
    <WorkspaceFrame
      title="今日经营"
      summary={[
        ['机构总数', tenantsReady ? `${tenants.length} 家` : '暂不可用'],
        ['企业客户', tenantsReady ? `${customers} 家` : '暂不可用'],
        ['待跟进机构', tenantsReady ? `${attention} 家` : '暂不可用'],
        ['运营待办', pendingReady ? `${governancePending} 项` : '暂不可用']
      ]}
    >
      {data.tenants.status === 'error' ? <ResourceError message={data.tenants.message} onRetry={onReload} /> : (
        <div className="management-platform-overview" data-role-journey="platform-operations">
          {queue.actions.length ? <WorkspaceActionList
            label="平台行动队列"
            title="需要处理的运营事项"
            items={queue.actions.map((item, index) => ({
              id: item.id, label: `${item.count} ${item.label}`, detail: '',
              meta: item.count, tone: 'warning', primary: index === 0,
              onClick: () => onWorkspaceChange(item.target)
            }))}
          /> : null}
          {queue.status !== 'pending' ? <div className="management-empty" role="status">{queue.status === 'empty' ? '当前没有待处理的运营事项' : '运营数据尚未完整加载'}</div> : null}
          <div className="flex flex-wrap gap-2" aria-label="平台常用入口">
            <button type="button" className="management-button-secondary" onClick={() => onWorkspaceChange('tenants')}>查看机构</button>
            <button type="button" className="management-button-secondary" onClick={() => onWorkspaceChange('tenant_config')}>机构服务配置</button>
          </div>
          <section className="management-workspace-section">
            <SectionHeader title="运行概况" />
            {data.operationsPending.status === 'error' ? <ResourceError message={data.operationsPending.message} onRetry={onReload} /> : (
              <div className="grid gap-3 p-4 sm:grid-cols-2 lg:grid-cols-3">
                <StatusRow label="运行中机构" value={`${tenants.filter((tenant) => tenantLifecycleState(tenant) === 'active').length} 家`} tone="success" />
                <StatusRow label="未绑定套餐" value={`${tenants.filter((tenant) => !tenant.plan).length} 家`} tone={tenants.some((tenant) => !tenant.plan) ? 'warning' : 'success'} />
                <StatusRow label="待审核公告" value={`${pending?.announcementsPendingReview || 0} 条`} tone={pending?.announcementsPendingReview ? 'warning' : 'success'} />
                <StatusRow label="待审核开放范围" value={`${pending?.rolloutsPendingReview || 0} 项`} tone={pending?.rolloutsPendingReview ? 'warning' : 'success'} />
                <StatusRow label="供应商待跟进" value={`${pending?.suppliersNeedFollowUp || 0} 项`} tone={pending?.suppliersNeedFollowUp ? 'warning' : 'success'} />
              </div>
            )}
          </section>
        </div>
      )}
    </WorkspaceFrame>
  );
}

function TenantWorkspace({ resource, plans, selectedTenantId, onSelectTenant, onOpenBilling, onInspect, onTenantCreate, actionBusy, onReload }: { resource: PlatformWorkspaceData['tenants']; plans: PlatformPlan[]; selectedTenantId: string; onSelectTenant: (tenantId: string) => void; onOpenBilling: (tenantId: string) => void; onInspect: (tenant: PlatformTenant) => void; onTenantCreate: (input: PlatformTenantCreationInput) => Promise<void>; actionBusy: string; onReload: () => Promise<void> }) {
  const tenants = ready(resource)?.tenants || [];
  const runningCount = tenants.filter((tenant) => tenantLifecycleState(tenant) === 'active').length;
  const customerCount = tenants.reduce((sum, tenant) => sum + tenant.usage.customers, 0);
  const [createOpen, setCreateOpen] = useState(false);
  const [notice, setNotice] = useState('');
  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | NonNullable<PlatformTenant['lifecycleState']>>('all');
  const filteredTenants = useMemo(() => {
    const keyword = query.trim().toLocaleLowerCase('zh-CN');
    return tenants.filter((tenant) => {
      if (statusFilter !== 'all' && tenantLifecycleState(tenant) !== statusFilter) return false;
      return !keyword || tenant.name.toLocaleLowerCase('zh-CN').includes(keyword);
    });
  }, [query, statusFilter, tenants]);
  const selectedTenant = filteredTenants.find((tenant) => (tenant.organizationId || tenant.id) === selectedTenantId)
    || filteredTenants[0];

  function clearFilters() {
    setQuery('');
    setStatusFilter('all');
  }

  return (
    <>
      <WorkspaceFrame
        title="机构运营"
        headerAction={(
          <WorkspaceButton
            data-action="platform-create-tenant"
            variant="primary"
            onClick={() => {
              setNotice('');
              setCreateOpen(true);
            }}
          >
            新增机构
          </WorkspaceButton>
        )}
        summary={[
          ['全部机构', tenants.length],
          ['运行中', runningCount],
          ['首发开放', `${runningCount}/5 家`],
          ['服务客户', customerCount]
        ]}
      >
        {resource.status === 'error' ? <ResourceError message={resource.message} onRetry={onReload} /> : (
          <div className="grid min-w-0 gap-4">
            {notice ? <p className="management-alert" aria-live="polite">{notice}</p> : null}
            <section className="management-panel px-4 py-3">
              <p className="text-sm font-semibold text-ink">受限开放说明</p>
              <p className="mt-1 text-sm leading-6 text-muted">
                运行中的机构占用首发名额，当前最多开放 5 家；停用不会删除机构数据和操作记录。
              </p>
            </section>

            <section className="management-panel">
              <div className="flex flex-wrap items-end gap-3 border-b border-line px-4 py-3">
                <label className="min-w-[220px] flex-1 text-xs font-medium text-muted">
                  搜索机构
                  <input
                    type="search"
                    value={query}
                    placeholder="搜索机构名称"
                    onChange={(event) => setQuery(event.target.value)}
                    className="mt-1 block w-full rounded-md border border-line bg-white px-3 py-2 text-sm text-ink focus:border-brand focus:outline-none focus:ring-2 focus:ring-blue-100"
                  />
                </label>
                <CompactSelect
                  label="机构状态"
                  value={statusFilter}
                  onChange={(value) => setStatusFilter(value as 'all' | NonNullable<PlatformTenant['lifecycleState']>)}
                  options={[
                    ['all', '全部状态'],
                    ['active', '运行中'],
                    ['frozen', '已冻结'],
                    ['pending_deletion', '待删除'],
                    ['disabled', '已停用'],
                    ['deleted', '已删除']
                  ]}
                />
                {(query || statusFilter !== 'all') && filteredTenants.length ? (
                  <button type="button" onClick={clearFilters} className="management-button-secondary">
                    清除筛选
                  </button>
                ) : null}
              </div>

              {filteredTenants.length ? (
                <div className="grid min-w-0 lg:grid-cols-[300px_minmax(0,1fr)]">
                  <div className="management-data-grid border-b border-line lg:border-b-0 lg:border-r">
                    {filteredTenants.map((tenant) => (
                      <button
                        key={tenant.id}
                        type="button"
                        aria-pressed={selectedTenant?.id === tenant.id}
                        onClick={() => onSelectTenant(tenant.organizationId || tenant.id)}
                        className="management-customer-row"
                        data-active={selectedTenant?.id === tenant.id}
                      >
                        <span className="min-w-0">
                          <strong>{tenant.name}</strong>
                          <small>{tenant.plan?.name || '未绑定套餐'} · {tenant.usage.customers} 家客户</small>
                        </span>
                        <StatusBadge
                          value={platformOrganizationLifecycleLabel(tenantLifecycleState(tenant))}
                          tone={platformOrganizationLifecycleTone(tenantLifecycleState(tenant))}
                        />
                      </button>
                    ))}
                  </div>
                  {selectedTenant ? (
                    <TenantDetail
                      tenant={selectedTenant}
                      onOpenBilling={() => onOpenBilling(selectedTenant.organizationId || selectedTenant.id)}
                      onInspect={onInspect}
                      onReload={onReload}
                    />
                  ) : null}
                </div>
              ) : (
                <div className="px-4 py-12 text-center">
                  <p className="text-sm font-semibold text-ink">没有符合条件的机构</p>
                  <p className="mt-2 text-sm text-muted">请调整机构名称或状态筛选。</p>
                  <button type="button" onClick={clearFilters} className="management-button-secondary mt-4">
                    清除筛选
                  </button>
                </div>
              )}
            </section>
          </div>
        )}
      </WorkspaceFrame>

      {createOpen ? (
        <PlatformCreateTenantDialog
          plans={plans}
          busy={actionBusy === 'tenant:create'}
          onClose={() => setCreateOpen(false)}
          onSubmit={async (input) => {
            await onTenantCreate(input);
            setNotice('机构及管理员账号已创建。');
          }}
        />
      ) : null}

    </>
  );
}

function TenantDetail({
  tenant,
  onOpenBilling,
  onInspect,
  onReload
}: {
  tenant: PlatformTenant;
  onOpenBilling: () => void;
  onInspect: (tenant: PlatformTenant) => void;
  onReload: () => Promise<void>;
}) {
  const customerLimit = Math.min(tenant.plan?.customerLimit || 100, 100);
  const activeCustomers = tenant.enterprises.filter((enterprise) => enterprise.status !== 'disabled').length;
  const capabilities = serviceCapabilities(tenant);
  const [ownerAccounts, setOwnerAccounts] = useState<ManagedAccount[]>([]);
  const [ownerLoading, setOwnerLoading] = useState(true);
  const [ownerError, setOwnerError] = useState('');
  const [resetTarget, setResetTarget] = useState<ManagedAccount>();
  const [lifecycle, setLifecycle] = useState<OrganizationLifecycle>();
  const [exports, setExports] = useState<DataExportRequest[]>([]);
  const [lifecycleLoading, setLifecycleLoading] = useState(true);
  const [lifecycleError, setLifecycleError] = useState('');
  const [lifecycleBusy, setLifecycleBusy] = useState('');
  const [lifecycleAction, setLifecycleAction] = useState<'freeze' | 'restore' | 'request_deletion' | 'cancel_deletion'>();

  async function loadOwners() {
    setOwnerLoading(true);
    setOwnerError('');
    try {
      setOwnerAccounts(await loadManagedAccounts(tenant.id));
    } catch (cause) {
      setOwnerAccounts([]);
      setOwnerError(platformResourceErrorMessage(cause, '主管理员账号暂时无法加载'));
    } finally {
      setOwnerLoading(false);
    }
  }

  useEffect(() => {
    void loadOwners();
  }, [tenant.id]);

  async function loadLifecycle() {
    setLifecycleLoading(true);
    setLifecycleError('');
    try {
      const [nextLifecycle, nextExports] = await Promise.all([
        loadOrganizationLifecycle(tenant.id),
        loadDataExports(tenant.id)
      ]);
      setLifecycle(nextLifecycle);
      setExports(nextExports);
    } catch (cause) {
      setLifecycle(undefined);
      setExports([]);
      setLifecycleError(platformResourceErrorMessage(cause, '机构账号状态暂时不可用'));
    } finally {
      setLifecycleLoading(false);
    }
  }

  useEffect(() => {
    void loadLifecycle();
  }, [tenant.id]);

  async function confirmLifecycleAction(reason: string) {
    if (!lifecycle || !lifecycleAction) return;
    setLifecycleBusy(lifecycleAction);
    setLifecycleError('');
    try {
      await transitionOrganizationLifecycle({
        organizationId: tenant.id,
        action: lifecycleAction,
        reason,
        version: lifecycle.version
      });
      setLifecycleAction(undefined);
      await Promise.all([loadLifecycle(), onReload()]);
    } catch (cause) {
      setLifecycleError(cause instanceof Error ? cause.message : '机构状态修改失败');
    } finally {
      setLifecycleBusy('');
    }
  }

  return (
    <div className="min-w-0">
      <header data-tenant-detail-status={lifecycle?.state || tenantLifecycleState(tenant)} className="flex flex-wrap items-start justify-between gap-3 border-b border-line px-5 py-4">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="truncate text-lg font-semibold text-ink">{tenant.name}</h2>
            <StatusBadge
              value={platformOrganizationLifecycleLabel(lifecycle?.state || tenantLifecycleState(tenant))}
              tone={platformOrganizationLifecycleTone(lifecycle?.state || tenantLifecycleState(tenant))}
            />
          </div>
          <p className="mt-1 text-sm text-muted">{tenant.plan?.name || '尚未绑定套餐'}</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <button type="button" data-action="platform-open-tenant-billing" onClick={onOpenBilling} className="management-button-primary">套餐与额度</button>
          <button
            type="button"
            disabled={(lifecycle?.state || tenantLifecycleState(tenant)) !== 'active'}
            onClick={() => onInspect(tenant)}
            className="management-button-secondary"
          >
            只读查看机构
          </button>
        </div>
      </header>

      <div className="grid min-w-0 gap-5 p-5">
        <section>
          <h3 className="text-sm font-semibold text-ink">机构概况</h3>
          <div className="mt-3 grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
            <DetailFact label="机构状态" value={platformOrganizationLifecycleLabel(lifecycle?.state || tenantLifecycleState(tenant))} />
            <DetailFact label="首发开放状态" value={(lifecycle?.state || tenantLifecycleState(tenant)) === 'active' ? '已纳入受限开放' : '未开放'} />
            <DetailFact label="企业客户" value={`${tenant.usage.customers} 家`} />
            <DetailFact label="财税成员" value={`${tenant.usage.accountants} 名`} />
          </div>
        </section>

        <section className="border-t border-line pt-5">
          <div>
            <h3 className="text-sm font-semibold text-ink">机构主管理员</h3>
            <p className="mt-1 text-xs leading-5 text-muted">平台只能管理该机构的主管理员，不能重置普通成员或企业客户密码。</p>
          </div>
          {ownerLoading ? (
            <div className="mt-3 rounded-md border border-line bg-canvas px-4 py-5 text-sm text-muted">正在加载主管理员…</div>
          ) : ownerError ? (
            <div className="mt-3 grid gap-3 rounded-md border border-line p-4">
              <div className="management-alert" data-tone="danger">{ownerError}</div>
              <button type="button" onClick={() => void loadOwners()} className="management-button-secondary justify-self-start">重新加载</button>
            </div>
          ) : ownerAccounts.length ? (
            <div className="mt-3 divide-y divide-line overflow-hidden rounded-md border border-line">
              {ownerAccounts.map((account) => (
                <div key={account.id} className="grid gap-2 bg-white px-4 py-3 text-sm sm:grid-cols-[minmax(140px,1fr)_minmax(130px,1fr)_90px_100px] sm:items-center sm:gap-3">
                  <strong className="truncate text-ink">{account.name}</strong>
                  <span className="truncate text-muted">{account.username}</span>
                  <span className="text-muted">{account.status === 'active' ? '正常' : '已停用'}</span>
                  <button type="button" onClick={() => setResetTarget(account)} className="management-button-secondary">
                    重置密码
                  </button>
                </div>
              ))}
            </div>
          ) : (
            <div className="mt-3 rounded-md border border-line bg-canvas px-4 py-5 text-sm text-muted">
              未找到可管理的机构主管理员，请检查账号角色。
            </div>
          )}
        </section>

        <section className="border-t border-line pt-5">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h3 className="text-sm font-semibold text-ink">机构账号状态</h3>
              <p className="mt-1 text-xs leading-5 text-muted">冻结后停止新增和业务写入，仅保留机构主管理员恢复、导出和查看留痕。</p>
            </div>
          </div>
          {lifecycleLoading ? (
            <div className="mt-3 rounded-md border border-line bg-canvas px-4 py-5 text-sm text-muted">正在加载机构账号状态…</div>
          ) : lifecycle ? (
            <div className="mt-3 grid gap-3">
              <div className="grid gap-3 rounded-md border border-line bg-canvas p-3 sm:grid-cols-2 xl:grid-cols-4">
                <DetailFact label="当前状态" value={platformOrganizationLifecycleLabel(lifecycle.state)} />
                <DetailFact label="企业客户" value={`${lifecycle.impact.customers} 家`} />
                <DetailFact label="机构成员" value={`${lifecycle.impact.members} 名`} />
                <DetailFact label="未结任务" value={`${lifecycle.impact.openTasks} 项`} />
              </div>
              {lifecycle.deleteAfter ? (
                <div className="management-alert" data-tone="danger">
                  7 天恢复窗口截至 {formatPlatformDateTime(lifecycle.deleteAfter)}。到期后仅清理可清理身份和临时数据，正式账务、审批与操作记录继续保留。
                </div>
              ) : null}
              <div className="flex flex-wrap gap-2">
                {lifecycle.state === 'active' || lifecycle.state === 'disabled' ? (
                  <button
                    type="button"
                    disabled={lifecycle.protected}
                    title={lifecycle.protected ? '平台超级管理员所属机构受保护' : undefined}
                    onClick={() => setLifecycleAction('freeze')}
                    className="management-button-danger"
                  >
                    冻结机构
                  </button>
                ) : null}
                {lifecycle.state === 'frozen' ? (
                  <>
                    <button type="button" onClick={() => setLifecycleAction('restore')} className="management-button-primary">恢复机构</button>
                    <button type="button" onClick={() => setLifecycleAction('request_deletion')} className="management-button-danger">申请删除机构</button>
                  </>
                ) : null}
                {lifecycle.state === 'pending_deletion' ? (
                  <button type="button" onClick={() => setLifecycleAction('cancel_deletion')} className="management-button-primary">撤销删除并恢复</button>
                ) : null}
              </div>
              <div className="rounded-md border border-line bg-white px-3 py-3">
                <p className="text-sm font-semibold text-ink">机构导出状态</p>
                <p className="mt-1 text-xs leading-5 text-muted">
                  {exports.length ? `${exports.length} 条申请，${exports.filter((item) => item.status === 'ready').length} 条可下载。` : '暂无导出申请。'}
                  平台仅查看状态、范围级别和文件大小，不能预览或下载机构内容。
                </p>
              </div>
            </div>
          ) : (
            <div className="mt-3 grid gap-3 rounded-md border border-red-200 bg-red-50 p-4">
              <div>
                <p className="text-sm font-semibold text-red-800">机构账号状态暂时不可用</p>
                <p className="mt-1 text-sm leading-6 text-red-700">{lifecycleError || '暂时无法取得机构状态，请稍后重试。'}</p>
              </div>
              <WorkspaceButton onClick={() => void loadLifecycle()} className="justify-self-start">重新加载</WorkspaceButton>
            </div>
          )}
        </section>

        <section className="border-t border-line pt-5">
          <div className="flex flex-wrap items-end justify-between gap-2">
            <h3 className="text-sm font-semibold text-ink">服务额度</h3>
            <p className="text-xs text-muted">首发阶段每家最多 100 家企业客户、5 名财税人员</p>
          </div>
          <div className="mt-3 grid gap-3 sm:grid-cols-2">
            <UsageMeter label="企业客户额度" current={tenant.usage.customers} limit={customerLimit} unit="家" />
            <UsageMeter label="财税人员额度" current={tenant.usage.accountants} limit={5} unit="名" />
          </div>
        </section>

        <section className="border-t border-line pt-5">
          <div className="flex flex-wrap items-end justify-between gap-2">
            <h3 className="text-sm font-semibold text-ink">服务能力</h3>
            <p className="text-xs text-muted">服务状态不代表自动执行，风险动作会在执行前等待确认</p>
          </div>
          <div className="mt-3 grid gap-3 sm:grid-cols-2">
            {capabilities.map((capability) => (
              <div key={capability.name} className="flex items-center justify-between gap-3 rounded-md border border-line bg-canvas px-3 py-3">
                <div className="min-w-0">
                  <p className="text-sm font-semibold text-ink">{capability.name}</p>
                  <p className="mt-1 truncate text-xs text-muted">{capability.description}</p>
                </div>
                <StatusBadge value={capability.status} tone={capability.tone} />
              </div>
            ))}
          </div>
        </section>

        <section className="border-t border-line pt-5">
          <h3 className="text-sm font-semibold text-ink">企业客户概览</h3>
          <div className="mt-3 flex flex-wrap gap-x-8 gap-y-3 rounded-md border border-line bg-canvas px-4 py-3">
            <DetailFact label="全部客户" value={`${tenant.usage.customers} 家`} />
            <DetailFact label="服务中" value={`${activeCustomers} 家`} />
            <DetailFact label="已停用" value={`${Math.max(0, tenant.usage.customers - activeCustomers)} 家`} />
          </div>
          <p className="mt-2 text-xs leading-5 text-muted">
            当前仅展示聚合数量；如需排查机构界面，必须填写访问原因并进入只读巡检。
          </p>
        </section>
      </div>

      {resetTarget ? (
        <PasswordResetDialog
          account={resetTarget}
          organizationId={tenant.id}
          onClose={() => setResetTarget(undefined)}
          onReset={({ account }) => {
            setOwnerAccounts((current) => current.map((item) => item.id === account.id ? account : item));
          }}
        />
      ) : null}
      {lifecycle && lifecycleAction ? (
        <OrganizationLifecycleDialog
          organizationName={tenant.name}
          lifecycle={lifecycle}
          action={lifecycleAction}
          busy={Boolean(lifecycleBusy)}
          onClose={() => setLifecycleAction(undefined)}
          onConfirm={confirmLifecycleAction}
        />
      ) : null}
    </div>
  );
}

function PlatformLifecycleWorkspace({
  tenants,
  onReload
}: {
  tenants: PlatformTenant[];
  onReload: () => Promise<void>;
}) {
  const [organizationId, setOrganizationId] = useState(tenants[0]?.id || '');
  const [lifecycle, setLifecycle] = useState<OrganizationLifecycle>();
  const [exports, setExports] = useState<DataExportRequest[]>([]);
  const [jobs, setJobs] = useState<CleanupJob[]>([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [cleanupConfirm, setCleanupConfirm] = useState(false);

  useEffect(() => {
    if (!tenants.some((tenant) => tenant.id === organizationId)) {
      setOrganizationId(tenants[0]?.id || '');
    }
  }, [organizationId, tenants]);

  const load = async () => {
    if (!organizationId) return;
    setLoading(true);
    setError('');
    try {
      const [nextLifecycle, nextExports, nextJobs] = await Promise.all([
        loadOrganizationLifecycle(organizationId),
        loadDataExports(organizationId),
        loadCleanupJobs(organizationId)
      ]);
      setLifecycle(nextLifecycle);
      setExports(nextExports);
      setJobs(nextJobs);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '数据保存与清理状态加载失败');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, [organizationId]);

  async function runCleanup() {
    setBusy('run');
    setError('');
    setNotice('');
    try {
      const result = await runLifecycleCleanup(50);
      setNotice(`本次扫描 ${result.summary.processed} 项，完成 ${result.summary.completed} 项，失败 ${result.summary.failed} 项。`);
      setCleanupConfirm(false);
      await Promise.all([load(), onReload()]);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '到期清理执行失败');
    } finally {
      setBusy('');
    }
  }

  async function retry(job: CleanupJob) {
    setBusy(`retry:${job.id}`);
    setError('');
    setNotice('');
    try {
      await retryLifecycleCleanup(job.organizationId, job.id);
      setNotice('失败任务已重新进入清理队列。');
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '清理任务重试失败');
    } finally {
      setBusy('');
    }
  }

  return (
    <WorkspaceFrame
      title="数据保存与清理"
      summary={[
        ['机构状态', lifecycle ? platformOrganizationLifecycleLabel(lifecycle.state) : '待选择'],
        ['导出申请', exports.length],
        ['清理任务', jobs.length],
        ['失败任务', jobs.filter((job) => job.status === 'failed').length]
      ]}
      headerAction={(
        <button type="button" onClick={() => setCleanupConfirm(true)} className="management-button-danger">
          扫描到期数据
        </button>
      )}
    >
      <div className="grid min-w-0 gap-4">
        {error ? <div className="management-alert" data-tone="danger">{error}</div> : null}
        {notice ? <div className="management-alert" data-tone="success">{notice}</div> : null}
        <section className="management-panel px-4 py-3">
          <div className="flex flex-wrap items-end gap-3">
            <label className="min-w-[260px] flex-1 text-xs font-medium text-muted">
              查看机构
              <select value={organizationId} onChange={(event) => setOrganizationId(event.target.value)} className="mt-1 block h-10 w-full rounded-md border border-line bg-white px-3 text-sm text-ink">
                {tenants.map((tenant) => <option key={tenant.id} value={tenant.id}>{tenant.name}</option>)}
              </select>
            </label>
            <button type="button" disabled={loading || !organizationId} onClick={() => void load()} className="management-button-secondary">刷新记录</button>
          </div>
          <p className="mt-3 text-sm leading-6 text-muted">
            这里只管理冻结、恢复窗口、清理状态和证据摘要。平台运营不能预览机构导出内容，也不能通过清理任务修改客户正式账务事实。
          </p>
        </section>

        <div className="grid gap-4 lg:grid-cols-2">
          <section className="management-panel">
            <SectionHeader title="机构状态" />
            {lifecycle ? (
              <div className="grid gap-3 p-4">
                <StatusRow label="当前状态" value={platformOrganizationLifecycleLabel(lifecycle.state)} tone={lifecycle.state === 'active' ? 'success' : 'warning'} />
                <StatusRow label="企业客户" value={`${lifecycle.impact.customers} 家`} tone="muted" />
                <StatusRow label="机构成员" value={`${lifecycle.impact.members} 名`} tone="muted" />
                <StatusRow label="未结任务" value={`${lifecycle.impact.openTasks} 项`} tone={lifecycle.impact.openTasks ? 'warning' : 'success'} />
              </div>
            ) : <ResourceLoading text="正在加载机构状态…" />}
          </section>
          <section className="management-panel">
            <SectionHeader title="导出申请" />
            {exports.length ? (
              <div className="management-data-grid">
                {exports.slice(0, 8).map((item) => (
                  <div key={item.id} className="grid grid-cols-[1fr_auto] gap-3 border-t border-line px-4 py-3 text-sm">
                    <span className="min-w-0">
                      <strong className="block truncate text-ink">{platformExportStatusLabel(item.status)}</strong>
                      <small className="text-muted">{item.sensitivity === 'high' ? '敏感范围' : '标准范围'} · {item.byteSize || 0} 字节</small>
                    </span>
                    <span className="text-xs text-muted">{item.approvalRequired ? '需独立审批' : '无需审批'}</span>
                  </div>
                ))}
              </div>
            ) : <ResourceLoading text="暂无导出申请" />}
          </section>
        </div>

        <section className="management-panel">
          <SectionHeader title="清理任务与证据" />
          {jobs.length ? (
            <div className="management-data-grid">
              <div className="hidden grid-cols-[140px_100px_100px_minmax(180px,1fr)_100px] gap-3 bg-canvas px-4 py-3 text-xs font-medium text-muted md:grid">
                <span>对象</span><span>状态</span><span>项目</span><span>证据摘要</span><span>操作</span>
              </div>
              {jobs.map((job) => (
                <div key={job.id} className="grid gap-2 border-t border-line px-4 py-3 text-sm md:grid-cols-[140px_100px_100px_minmax(180px,1fr)_100px] md:items-center">
                  <span>{platformCleanupTargetLabel(job.targetType)}</span>
                  <StatusBadge value={platformCleanupStatusLabel(job.status)} tone={job.status === 'failed' ? 'warning' : job.status === 'completed' ? 'success' : 'muted'} />
                  <span className="text-muted">{job.itemCompleted}/{job.itemTotal}</span>
                  <code className="truncate text-xs text-muted">{job.evidenceDigest || '尚未生成'}</code>
                  {job.status === 'failed' ? (
                    <button type="button" disabled={Boolean(busy)} onClick={() => void retry(job)} className="management-button-secondary">
                      {busy === `retry:${job.id}` ? '重试中…' : '重试'}
                    </button>
                  ) : <span className="text-xs text-muted">只读</span>}
                </div>
              ))}
            </div>
          ) : <ResourceLoading text="暂无清理任务" />}
        </section>
      </div>

      {cleanupConfirm ? (
        <dialog open aria-labelledby="cleanup-run-title" className="fixed inset-0 z-50 m-0 flex h-screen w-screen max-w-none items-center justify-center border-0 bg-slate-950/30 p-4">
          <section className="w-full max-w-lg overflow-hidden rounded-lg border border-line bg-white shadow-xl">
            <header className="border-b border-line px-5 py-4">
              <p className="text-xs font-semibold text-muted">高风险平台操作</p>
              <h2 id="cleanup-run-title" className="mt-1 text-lg font-semibold text-ink">扫描并处理全部到期数据</h2>
            </header>
            <div className="grid gap-3 px-5 py-4 text-sm leading-6 text-muted">
              <p>系统只处理已经超过 7 天恢复窗口的账号或机构，以及已经过期的导出文件。</p>
              <p>账号身份会匿名化；正式账务、审批、操作记录和历史责任链不会删除。系统会避免重复处理相同到期数据，失败项目可以单独重试。</p>
            </div>
            <footer className="flex justify-end gap-2 border-t border-line bg-canvas px-5 py-4">
              <button type="button" disabled={busy === 'run'} onClick={() => setCleanupConfirm(false)} className="management-button-secondary">取消</button>
              <button type="button" disabled={busy === 'run'} onClick={() => void runCleanup()} className="management-button-danger">
                {busy === 'run' ? '正在扫描…' : '确认扫描到期数据'}
              </button>
            </footer>
          </section>
        </dialog>
      ) : null}
    </WorkspaceFrame>
  );
}

function OrganizationLifecycleDialog({
  organizationName,
  lifecycle,
  action,
  busy,
  onClose,
  onConfirm
}: {
  organizationName: string;
  lifecycle: OrganizationLifecycle;
  action: 'freeze' | 'restore' | 'request_deletion' | 'cancel_deletion';
  busy: boolean;
  onClose: () => void;
  onConfirm: (reason: string) => Promise<void>;
}) {
  const [reason, setReason] = useState('');
  const highRisk = action === 'freeze' || action === 'request_deletion';
  return (
    <dialog open aria-labelledby="organization-lifecycle-title" className="fixed inset-0 z-50 m-0 flex h-screen w-screen max-w-none items-center justify-center border-0 bg-slate-950/30 p-4">
      <section className="w-full max-w-lg overflow-hidden rounded-lg border border-line bg-white shadow-xl">
        <header className="border-b border-line px-5 py-4">
          <p className="text-xs font-semibold text-muted">机构账号状态</p>
          <h2 id="organization-lifecycle-title" className="mt-1 text-lg font-semibold text-ink">
            {platformOrganizationActionLabel(action)}“{organizationName}”
          </h2>
        </header>
        <div className="grid gap-4 px-5 py-4">
          <div className="rounded-md border border-line bg-canvas px-3 py-3 text-sm leading-6 text-muted">
            影响范围：{lifecycle.impact.customers} 家企业、{lifecycle.impact.members} 名成员、{lifecycle.impact.openTasks} 项未结任务。
            {highRisk ? '本操作会撤销机构成员会话；冻结后普通成员无法登录，并停止新增和业务写入。' : '恢复后机构按原有权限继续使用。'}
          </div>
          <label className="text-sm font-medium text-ink">
            操作原因
            <textarea autoFocus value={reason} onChange={(event) => setReason(event.target.value)} rows={3} className="mt-2 w-full rounded-md border border-line px-3 py-2" placeholder="请填写真实原因" />
          </label>
        </div>
        <footer className="flex justify-end gap-2 border-t border-line bg-canvas px-5 py-4">
          <button type="button" disabled={busy} onClick={onClose} className="management-button-secondary">取消</button>
          <button type="button" disabled={busy || !reason.trim()} onClick={() => void onConfirm(reason.trim())} className={highRisk ? 'management-button-danger' : 'management-button-primary'}>
            {busy ? '正在提交…' : platformOrganizationActionConfirmLabel(action)}
          </button>
        </footer>
      </section>
    </dialog>
  );
}

function DetailFact({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0">
      <p className="text-xs text-muted">{label}</p>
      <strong className="mt-1 block truncate text-sm font-semibold text-ink">{value}</strong>
    </div>
  );
}

function UsageMeter({ label, current, limit, unit }: { label: string; current: number; limit: number; unit: string }) {
  const ratio = limit ? Math.min(100, Math.round((current / limit) * 100)) : 0;
  return (
    <div className="rounded-md border border-line bg-white px-4 py-3">
      <div className="flex items-center justify-between gap-3">
        <span className="text-sm font-medium text-muted">{label}</span>
        <strong className="text-sm font-semibold text-ink">{current}/{limit} {unit}</strong>
      </div>
      <div className="mt-3 h-1.5 overflow-hidden rounded-full bg-slate-100" aria-label={`${label}已使用 ${ratio}%`}>
        <div className="h-full rounded-full bg-blue-400" style={{ width: `${ratio}%` }} />
      </div>
    </div>
  );
}

function serviceCapabilities(tenant: PlatformTenant): Array<{
  name: string;
  description: string;
  status: string;
  tone: 'success' | 'warning' | 'danger' | 'muted';
}> {
  const enabledIds = new Set(tenant.plan?.enabledAgentIds || []);
  const definitions = [
    { id: 'customer-agent', name: '客户服务', description: '咨询、资料指引和人工转接', availableStatus: '可人工办理', tone: 'success' as const },
    { id: 'invoice-agent', name: '开票办理', description: '资料核对和草稿辅助', availableStatus: '仅人工办理', tone: 'warning' as const },
    { id: 'bookkeeping-agent', name: '做账办理', description: '资料整理和凭证草稿', availableStatus: '可人工办理', tone: 'success' as const },
    { id: 'tax-supervisor-agent', name: '审核辅助', description: '依据整理和风险提示', availableStatus: '可人工办理', tone: 'success' as const }
  ];
  return definitions.map((definition) => {
    if (tenantLifecycleState(tenant) !== 'active') {
      return { ...definition, status: '暂不可用', tone: 'danger' as const };
    }
    if (!tenant.plan || !enabledIds.has(definition.id)) {
      return { ...definition, status: '暂未开放', tone: 'muted' as const };
    }
    return { ...definition, status: definition.availableStatus };
  });
}

type BillingSection = 'overview' | 'adjustment' | 'ledger' | 'invoices';

function BillingWorkspace({
  data,
  selectedTenantId,
  onSelectTenant,
  onBillingUpsert,
  actionBusy,
  onReload
}: {
  data: PlatformWorkspaceData;
  selectedTenantId: string;
  onSelectTenant: (tenantId: string) => void;
  onBillingUpsert: (input: PlatformBillingInput) => Promise<void>;
  actionBusy: string;
  onReload: () => Promise<void>;
}) {
  const plans = ready(data.plans)?.plans || [];
  const tenants = ready(data.tenants)?.tenants || [];
  const billing = ready(data.billing);
  const [invoiceDialogOpen, setInvoiceDialogOpen] = useState(false);
  const [invoicePreset, setInvoicePreset] = useState<PlatformBillingInvoice>();
  const [paymentInvoice, setPaymentInvoice] = useState<PlatformBillingInvoice>();
  const [notice, setNotice] = useState('');
  const [billingSection, setBillingSection] = useState<BillingSection>('overview');
  const invoices = billing?.invoices || [];
  const persistedInvoices = invoices.filter((invoice) => Boolean(invoice.createdAt));
  const billedCents = persistedInvoices
    .filter((invoice) => invoice.status !== 'void')
    .reduce((sum, invoice) => sum + invoice.amountCents, 0);
  const paidCents = persistedInvoices
    .filter((invoice) => invoice.status === 'paid')
    .reduce((sum, invoice) => sum + invoice.amountCents, 0);
  const activePlans = plans.filter((plan) => plan.status === 'active');

  async function registerInvoice(input: PlatformBillingInput) {
    await onBillingUpsert(input);
    setInvoiceDialogOpen(false);
    setInvoicePreset(undefined);
    setNotice('账单已登记');
  }

  async function registerPayment() {
    if (!paymentInvoice) return;
    await onBillingUpsert({
      invoiceId: paymentInvoice.id,
      organizationId: paymentInvoice.organizationId,
      periodMonth: paymentInvoice.periodMonth,
      amountCents: paymentInvoice.amountCents,
      status: 'paid'
    });
    setPaymentInvoice(undefined);
    setNotice('收款已登记');
  }

  if (data.plans.status === 'error' && data.billing.status === 'error') return <ResourceError message="套餐与账单加载失败" onRetry={onReload} />;
  return (
    <WorkspaceFrame title="套餐与额度" summary={[
      ['启用套餐', activePlans.length],
      ['已登记账单', persistedInvoices.length ? money(billedCents) : '暂无可核对数据'],
      ['已记录收款', persistedInvoices.length ? money(paidCents) : '暂无可核对数据'],
      ['续费提醒', billing?.renewalWarnings.length || 0]
    ]}>
      <div className="grid gap-4">
        {notice ? <div className="management-alert" data-tone="success" aria-live="polite">{notice}</div> : null}
        <PlatformBillingTenantContext tenants={tenants} selectedTenantId={selectedTenantId} onSelectTenant={onSelectTenant} />
        <nav className="management-panel flex flex-wrap gap-2 p-3" aria-label="套餐与额度分类">
          {([
            ['overview', '概览'],
            ['adjustment', '额度调整'],
            ['ledger', '流水'],
            ['invoices', '账单']
          ] as const).map(([id, label]) => (
            <button key={id} type="button" className={billingSection === id ? 'management-button-primary' : 'management-button-secondary'} aria-current={billingSection === id ? 'page' : undefined} onClick={() => setBillingSection(id)}>{label}</button>
          ))}
        </nav>
        {billingSection === 'overview' ? <PlatformPlanManager plans={plans} tenants={tenants} selectedTenantId={selectedTenantId} onReload={onReload} /> : null}
        {billingSection !== 'invoices' ? <PlatformCreditCenter tenants={tenants} plans={plans} organizationId={selectedTenantId} view={billingSection} onReload={onReload} /> : null}

        {billingSection === 'invoices' ? <section className="management-panel">
          <SectionHeader
            title="本期账单"
            action="登记账单"
            onAction={() => {
              setInvoicePreset(undefined);
              setInvoiceDialogOpen(true);
            }}
          />
          <div className="management-data-grid">
            <div className="grid grid-cols-[minmax(150px,1.4fr)_100px_110px_90px_120px] gap-3 bg-canvas px-4 py-3 text-xs font-medium text-muted">
              {['机构', '月份', '金额', '状态', '操作'].map((label) => <span key={label}>{label}</span>)}
            </div>
            {invoices.map((invoice) => {
              const isPersisted = Boolean(invoice.createdAt);
              return (
                <div key={invoice.id} className="grid grid-cols-[minmax(150px,1.4fr)_100px_110px_90px_120px] items-center gap-3 border-t border-line px-4 py-3 text-sm">
                  <div className="min-w-0"><p className="truncate font-semibold text-ink">{invoice.organizationName}</p><p className="mt-1 truncate text-xs text-muted">{invoice.planName || '未绑定套餐'}</p></div>
                  <span className="text-muted">{invoice.periodMonth}</span>
                  <span className="text-muted">{money(invoice.amountCents)}</span>
                  <StatusBadge
                    value={isPersisted ? invoiceStatusLabel(invoice.status) : '待登记'}
                    tone={!isPersisted ? 'warning' : invoice.status === 'paid' || invoice.status === 'free' ? 'success' : invoice.status === 'void' ? 'muted' : 'warning'}
                  />
                  {!isPersisted ? (
                    <button type="button" onClick={() => { setInvoicePreset(invoice); setInvoiceDialogOpen(true); }} className="management-button-secondary">登记账单</button>
                  ) : invoice.status === 'pending' || invoice.status === 'overdue' ? (
                    <button type="button" onClick={() => setPaymentInvoice(invoice)} className="management-button-secondary">登记收款</button>
                  ) : (
                    <span className="text-xs text-muted">{invoice.status === 'paid' ? '已收款' : '无需操作'}</span>
                  )}
                </div>
              );
            })}
            {!invoices.length ? <EmptyState text="本期暂无账单项目" /> : null}
          </div>
        </section> : null}

        {billingSection === 'invoices' ? <div className="grid gap-4 lg:grid-cols-2">
          <section className="management-panel">
            <SectionHeader title="收入核对" />
            {persistedInvoices.length ? (
              <div className="grid gap-3 p-4">
                <StatusRow label="已登记账单" value={money(billedCents)} tone="success" />
                <StatusRow label="已记录收款" value={money(paidCents)} tone="success" />
                <StatusRow label="待收金额" value={money(Math.max(0, billedCents - paidCents))} tone={billedCents > paidCents ? 'warning' : 'success'} />
                <p className="border-t border-line pt-3 text-xs leading-5 text-muted">以上为平台运营核对记录，非财务确认收入。</p>
              </div>
            ) : <EmptyState text="暂无可核对数据" />}
          </section>

          <section className="management-panel">
            <SectionHeader title="续费提醒" />
            {billing?.renewalWarnings.length ? (
              <div className="divide-y divide-line">
                {billing.renewalWarnings.slice(0, 6).map((warning) => (
                  <div key={`${warning.organizationId}:${warning.renewalAt}`} className="flex items-center justify-between gap-3 px-4 py-3">
                    <p className="truncate text-sm font-medium text-ink">{warning.organizationName}</p>
                    <span className="shrink-0 text-sm text-muted">{dateOnly(warning.renewalAt)} 到期</span>
                  </div>
                ))}
              </div>
            ) : <EmptyState text="暂无续费提醒" />}
          </section>
        </div> : null}

      </div>

      {invoiceDialogOpen ? (
        <BillingInvoiceDialog
          tenants={tenants}
          plans={plans}
          periodMonth={billing?.periodMonth || ''}
          preset={invoicePreset}
          busy={actionBusy.startsWith('billing:')}
          onClose={() => { setInvoiceDialogOpen(false); setInvoicePreset(undefined); }}
          onSubmit={registerInvoice}
        />
      ) : null}

      {paymentInvoice ? (
        <BillingConfirmationDialog
          title="确认登记收款"
          description={`登记“${paymentInvoice.organizationName}”${paymentInvoice.periodMonth}账单已收款，金额为 ${money(paymentInvoice.amountCents)}。该记录只用于平台运营核对。`}
          confirmLabel="确认登记收款"
          busy={actionBusy === `billing:${paymentInvoice.organizationId}:${paymentInvoice.id}`}
          onClose={() => setPaymentInvoice(undefined)}
          onConfirm={registerPayment}
        />
      ) : null}
    </WorkspaceFrame>
  );
}

function BillingInvoiceDialog({
  tenants,
  plans,
  periodMonth,
  preset,
  busy,
  onClose,
  onSubmit
}: {
  tenants: PlatformTenant[];
  plans: PlatformPlan[];
  periodMonth: string;
  preset?: PlatformBillingInvoice;
  busy: boolean;
  onClose: () => void;
  onSubmit: (input: PlatformBillingInput) => Promise<void>;
}) {
  const [organizationId, setOrganizationId] = useState(preset?.organizationId || '');
  const [month, setMonth] = useState(preset?.periodMonth || periodMonth);
  const [amount, setAmount] = useState(preset ? String(preset.amountCents / 100) : '');
  const [confirming, setConfirming] = useState(false);
  const amountCents = Math.round(Number(amount) * 100);
  const selectedTenant = tenants.find((tenant) => tenant.id === organizationId);
  const selectedPlan = plans.find((plan) => plan.id === selectedTenant?.plan?.id);
  const valid = Boolean(organizationId && /^\d{4}-\d{2}$/.test(month) && Number.isFinite(amountCents) && amountCents >= 0);

  async function submit() {
    if (!valid) return;
    await onSubmit({
      organizationId,
      periodMonth: month,
      amountCents,
      status: amountCents === 0 ? 'free' : 'pending'
    });
  }

  return (
    <dialog open aria-labelledby="billing-invoice-title" className="fixed inset-0 z-50 m-0 flex h-screen w-screen max-w-none items-center justify-center border-0 bg-slate-950/30 p-4">
      <section className="w-full max-w-lg overflow-hidden rounded-lg border border-line bg-white shadow-xl">
        <header className="border-b border-line px-5 py-4">
          <p className="text-xs font-semibold text-muted">平台账单记录</p>
          <h2 id="billing-invoice-title" className="mt-1 text-lg font-semibold text-ink">{confirming ? '确认登记账单' : '登记账单'}</h2>
        </header>
        {confirming ? (
          <div className="grid gap-3 px-5 py-4 text-sm">
            <DetailFact label="账单机构" value={selectedTenant?.name || '未选择'} />
            <DetailFact label="账单月份" value={month} />
            <DetailFact label="账单金额" value={money(amountCents)} />
            <p className="rounded-md bg-blue-50 px-3 py-2 text-sm leading-6 text-blue-900">登记后进入平台运营核对，不代表财务已确认收入，也不会写入客户正式账务。</p>
          </div>
        ) : (
          <div className="grid gap-4 px-5 py-4">
            <CompactSelect
              label="账单机构"
              value={organizationId}
              onChange={(value) => {
                setOrganizationId(value);
                const tenant = tenants.find((item) => item.id === value);
                if (tenant?.plan?.monthlyPriceCents !== undefined) setAmount(String(tenant.plan.monthlyPriceCents / 100));
              }}
              options={tenants.map((tenant) => [tenant.id, tenant.name])}
              placeholder="请选择机构"
            />
            <label className="text-xs font-medium text-muted">
              账单月份
              <input type="month" value={month} onChange={(event) => setMonth(event.target.value)} className="mt-1 block w-full rounded-md border border-line bg-white px-3 py-2 text-sm text-ink focus:border-brand focus:outline-none focus:ring-2 focus:ring-blue-100" />
            </label>
            <label className="text-xs font-medium text-muted">
              账单金额
              <input type="number" min="0" step="0.01" value={amount} onChange={(event) => setAmount(event.target.value)} className="mt-1 block w-full rounded-md border border-line bg-white px-3 py-2 text-sm text-ink focus:border-brand focus:outline-none focus:ring-2 focus:ring-blue-100" />
            </label>
            {selectedPlan ? <p className="text-xs text-muted">当前套餐：{selectedPlan.name}，月费 {money(selectedPlan.monthlyPriceCents)}</p> : null}
          </div>
        )}
        <footer className="flex justify-end gap-2 border-t border-line bg-canvas px-5 py-4">
          <button type="button" disabled={busy} onClick={() => confirming ? setConfirming(false) : onClose()} className="management-button-secondary">{confirming ? '返回修改' : '取消'}</button>
          {confirming ? (
            <button type="button" disabled={busy || !valid} onClick={() => void submit()} className="management-button-primary">{busy ? '登记中…' : '确认登记账单'}</button>
          ) : (
            <button type="button" disabled={!valid} onClick={() => setConfirming(true)} className="management-button-primary">继续登记</button>
          )}
        </footer>
      </section>
    </dialog>
  );
}

function BillingConfirmationDialog({
  title,
  description,
  confirmLabel,
  busy,
  onClose,
  onConfirm
}: {
  title: string;
  description: string;
  confirmLabel: string;
  busy: boolean;
  onClose: () => void;
  onConfirm: () => Promise<void>;
}) {
  return (
    <dialog open aria-labelledby="billing-confirmation-title" className="fixed inset-0 z-50 m-0 flex h-screen w-screen max-w-none items-center justify-center border-0 bg-slate-950/30 p-4">
      <section className="w-full max-w-lg overflow-hidden rounded-lg border border-line bg-white shadow-xl">
        <header className="border-b border-line px-5 py-4">
          <p className="text-xs font-semibold text-muted">影响确认</p>
          <h2 id="billing-confirmation-title" className="mt-1 text-lg font-semibold text-ink">{title}</h2>
        </header>
        <p className="px-5 py-4 text-sm leading-6 text-muted">{description}</p>
        <footer className="flex justify-end gap-2 border-t border-line bg-canvas px-5 py-4">
          <button type="button" disabled={busy} onClick={onClose} className="management-button-secondary">取消</button>
          <button type="button" disabled={busy} onClick={() => void onConfirm()} className="management-button-primary">{busy ? '提交中…' : confirmLabel}</button>
        </footer>
      </section>
    </dialog>
  );
}

function ServiceQualityWorkspace({
  resource,
  onReload
}: {
  resource: PlatformWorkspaceData['agentQuality'];
  onReload: () => Promise<void>;
}) {
  const [professional, setProfessional] = useState<PlatformProfessionalQuality | null>(null);
  const [professionalError, setProfessionalError] = useState('');
  const [professionalLoading, setProfessionalLoading] = useState(true);
  useEffect(() => {
    let active = true;
    setProfessionalLoading(true);
    loadPlatformProfessionalQuality()
      .then((result) => { if (active) { setProfessional(result); setProfessionalError(''); } })
      .catch((cause) => { if (active) setProfessionalError(cause instanceof Error ? cause.message : '专业质量数据加载失败'); })
      .finally(() => { if (active) setProfessionalLoading(false); });
    return () => { active = false; };
  }, []);
  const quality = ready(resource);
  const totalRuns = quality?.totalRuns || 0;
  const failed = quality?.agents.reduce((sum, item) => sum + item.failed, 0) || 0;
  const handoff = quality?.agents.reduce((sum, item) => sum + item.handoff, 0) || 0;
  const completed = Math.max(0, totalRuns - failed);
  return (
    <WorkspaceFrame title="服务质量" summary={[
      ['办理记录', totalRuns],
      ['办理完成率', totalRuns ? `${Math.round((completed / totalRuns) * 100)}%` : '暂无办理记录'],
      ['转人工', handoff],
      ['办理失败', failed]
    ]}>
      {resource.status === 'error' ? <ResourceError message={resource.message} onRetry={onReload} /> : (
        <div className="grid gap-4">
          <section className="management-panel px-4 py-3">
            <p className="text-sm font-semibold text-ink">统计口径</p>
            <p className="mt-1 text-sm leading-6 text-muted">
              当前仅统计后端已有的服务处理记录。办理完成率按非失败记录计算，转人工单独列示；该指标不代表任务时效或客户满意度。
            </p>
          </section>

          <section className="management-panel">
            <SectionHeader title="服务处理记录" />
            <div className="management-data-grid">
              <div className="grid grid-cols-[minmax(150px,1.4fr)_90px_90px_90px_100px] gap-3 bg-canvas px-4 py-3 text-xs font-medium text-muted">
                {['办理类型', '办理记录', '转人工', '办理失败', '完成率'].map((label) => <span key={label}>{label}</span>)}
              </div>
              {quality?.agents.filter((item) => item.totalRuns > 0).map((item) => (
                <ServiceQualityRow key={item.agentId} item={item} />
              ))}
              {!quality?.agents.some((item) => item.totalRuns > 0) ? <EmptyState text="暂无服务处理记录" /> : null}
            </div>
          </section>

          <section className="management-panel" data-testid="platform-professional-quality">
            <SectionHeader title="专业知识与制度质量" />
            {professionalLoading ? <EmptyState text="正在读取脱敏聚合数据…" /> : professionalError ? (
              <ResourceError message={professionalError} onRetry={onReload} />
            ) : (
              <div className="grid gap-3 p-4 sm:grid-cols-2 xl:grid-cols-4">
                {professional?.dataAvailable ? <>
                <StatusRow label="已纳入机构" value={`${professional.organizationsWithData} / ${professional.organizationCount} 家`} tone="success" />
                <StatusRow label="当前有效知识" value={`${professional.knowledge.current} 条`} tone="success" />
                <StatusRow label="待发布或未生效" value={`${professional.knowledge.unpublished} 条`} tone={professional.knowledge.unpublished ? 'warning' : 'success'} />
                <StatusRow label="已过期" value={`${professional.knowledge.expired} 条`} tone={professional.knowledge.expired ? 'warning' : 'success'} />
                </> : <div className="sm:col-span-2 xl:col-span-4"><EmptyState text={professional?.message || '暂无可统计的专业质量数据'} /></div>}
                <div className="sm:col-span-2 xl:col-span-4 rounded-md border border-line bg-canvas px-3 py-2 text-sm leading-6 text-muted">
                  本页只展示跨机构聚合结果，不提供客户正式账务、完整税号、银行账号或聊天原文下钻。
                </div>
              </div>
            )}
          </section>

          <div className="grid gap-4 lg:grid-cols-2">
            <UnavailableBusinessSection
              title="任务时效"
              description="客户服务时效数据暂未接入。在可核对数据准备完成前，不使用系统运行时间代替客户服务时效。"
            />
            <UnavailableBusinessSection
              title="客户反馈"
              description="满意度数据源未接入。接入前不展示模拟评分或推测满意度。"
            />
          </div>
        </div>
      )}
    </WorkspaceFrame>
  );
}

function ServiceQualityRow({ item }: { item: PlatformAgentQuality }) {
  const completed = Math.max(0, item.totalRuns - item.failed);
  return (
    <div className="grid grid-cols-[minmax(150px,1.4fr)_90px_90px_90px_100px] items-center gap-3 border-t border-line px-4 py-3 text-sm">
      <span className="font-semibold text-ink">{serviceTypeLabel(item.agentType)}</span>
      <span className="text-muted">{item.totalRuns}</span>
      <span className="text-muted">{item.handoff}</span>
      <span className={item.failed ? 'font-medium text-red-700' : 'text-muted'}>{item.failed}</span>
      <StatusBadge
        value={item.totalRuns ? `${Math.round((completed / item.totalRuns) * 100)}%` : '暂无'}
        tone={item.failed ? 'warning' : 'success'}
      />
    </div>
  );
}

function RiskCenterWorkspace({
  data,
  currentOrganizationId,
  onReload
}: {
  data: PlatformWorkspaceData;
  currentOrganizationId: string;
  onReload: () => Promise<void>;
}) {
  const alerts = ready(data.operationalAlerts)?.alerts || [];
  const tenants = ready(data.tenants)?.tenants || [];
  return (
    <WorkspaceFrame title="风险中心" summary={[
      ['待认领', alerts.filter((item) => item.status === 'open').length],
      ['处理中', alerts.filter((item) => item.status === 'acknowledged').length],
      ['重大告警', alerts.filter((item) => item.severity === 'critical' && item.status !== 'closed').length],
      ['已关闭', alerts.filter((item) => item.status === 'closed').length]
    ]}>
      <PlatformAlertCenter
        resource={data.operationalAlerts}
        readinessResource={data.readiness}
        tenants={tenants}
        currentOrganizationId={currentOrganizationId}
        onReload={onReload}
      />
    </WorkspaceFrame>
  );
}

function AnnouncementWorkspace({ resource, tenants, currentUserId, onReload }: { resource: PlatformWorkspaceData['announcements']; tenants: PlatformTenant[]; currentUserId: string; onReload: () => Promise<void> }) {
  const announcements = ready(resource)?.announcements || [];
  return (
    <WorkspaceFrame title="通知" summary={[
      ['草稿', announcements.filter((item) => item.status === 'draft').length],
      ['待审核', announcements.filter((item) => item.status === 'pending_review').length],
      ['已发布', announcements.filter((item) => item.status === 'published').length],
      ['已撤回', announcements.filter((item) => item.status === 'withdrawn').length]
    ]}>
      <PlatformAnnouncementCenter resource={resource} tenants={tenants} currentUserId={currentUserId} onReload={onReload} />
    </WorkspaceFrame>
  );
}

const platformPolicyPresentation: Record<string, { title: string; description: string; permanentlyLocked?: boolean }> = {
  highRiskHumanHandoff: {
    title: '风险操作必须人工确认',
    description: '开票、申报、缴税和异常处理，必须由机构人员确认后执行。',
    permanentlyLocked: true
  },
  manualApprovalRequired: {
    title: '正式提交必须经过审批',
    description: '会影响客户结果或账务的提交，必须由有权限的人员审批。',
    permanentlyLocked: true
  },
  groundedAnswerRequired: {
    title: '业务结果必须说明依据',
    description: '建议需要说明依据、缺少的资料，以及还需要谁来确认。'
  },
  sandboxExecution: {
    title: '未验证的外部服务不能使用',
    description: '外部服务通过正式验收前，只能暂停使用或交给人工处理。',
    permanentlyLocked: true
  }
};

function PlatformSettingsWorkspace({
  auditResource,
  policyResource,
  tenants,
  actionBusy,
  onPolicyRestore,
  onWorkspaceChange,
  onReload
}: {
  auditResource: PlatformWorkspaceData['audit'];
  policyResource: PlatformWorkspaceData['policies'];
  tenants: PlatformTenant[];
  actionBusy: string;
  onPolicyRestore: (policyKey: string) => Promise<void>;
  onWorkspaceChange: (workspace: PlatformWorkspaceId) => void;
  onReload: () => Promise<void>;
}) {
  const initialAudit = ready(auditResource);
  const auditRefreshKey = initialAudit?.items[0]?.id || '';
  const [settingsView, setSettingsView] = useState<'home' | 'safety' | 'history'>('home');
  const [auditHistory, setAuditHistory] = useState<PlatformAuditHistory>();
  const [auditHistoryStatus, setAuditHistoryStatus] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const [auditHistoryError, setAuditHistoryError] = useState('');
  const [auditReloadToken, setAuditReloadToken] = useState(0);
  const policies = ready(policyResource)?.policies.globalPolicies || {};
  const [organizationId, setOrganizationId] = useState('all');
  const [dateFrom, setDateFrom] = useState('');
  const [recordScope, setRecordScope] = useState<'important' | 'all' | 'changes' | 'inspection'>('important');
  const [auditPage, setAuditPage] = useState(1);
  const [restoreTarget, setRestoreTarget] = useState<PlatformPolicy>();
  useEffect(() => {
    if (settingsView !== 'history') return;
    let active = true;
    setAuditHistoryStatus('loading');
    setAuditHistoryError('');
    loadPlatformAuditHistory()
      .then((result) => {
        if (!active) return;
        setAuditHistory(result);
        setAuditHistoryStatus('ready');
      })
      .catch((error) => {
        if (!active) return;
        setAuditHistoryError(error instanceof Error ? error.message : '完整操作记录加载失败');
        setAuditHistoryStatus('error');
      });
    return () => {
      active = false;
    };
  }, [auditRefreshKey, auditReloadToken, settingsView]);
  const items = auditHistory?.items || initialAudit?.items || [];
  const organizationIds = useMemo(
    () => [...new Set(items.map((item) => item.organizationId).filter(Boolean))],
    [items]
  );
  const organizationNames = useMemo(
    () => new Map(tenants.map((tenant) => [tenant.id, tenant.name])),
    [tenants]
  );
  const filteredItems = useMemo(() => items.filter((item) => {
    if (recordScope === 'important' && item.actionType === '查询') return false;
    if (recordScope === 'changes' && item.actionType !== '配置变更') return false;
    if (recordScope === 'inspection' && !item.action.startsWith('platform:inspection')) return false;
    if (organizationId !== 'all' && item.organizationId !== organizationId) return false;
    if (dateFrom && String(item.createdAt || '').slice(0, 10) < dateFrom) return false;
    return true;
  }), [dateFrom, items, organizationId, recordScope]);
  const auditPageSize = 8; const auditPageCount = Math.max(1, Math.ceil(filteredItems.length / auditPageSize));
  const currentAuditPage = Math.min(auditPage, auditPageCount);
  const visibleItems = filteredItems.slice((currentAuditPage - 1) * auditPageSize, currentAuditPage * auditPageSize);
  const visiblePolicies = Object.entries(platformPolicyPresentation)
    .map(([key, presentation]) => ({ policy: policies[key], presentation }))
    .filter((item): item is { policy: PlatformPolicy; presentation: typeof item.presentation } => Boolean(item.policy));
  return (
    <WorkspaceFrame title="设置概览" headerAction={(
      <details className="t84-advanced-audit">
        <summary>更多管理</summary>
        <div className="mt-2 grid gap-2">
          <button type="button" className="management-button-secondary" onClick={() => setSettingsView('safety')}>系统安全保护</button>
          <button type="button" className="management-button-secondary" onClick={() => setSettingsView('history')}>操作记录</button>
          <button type="button" className="management-button-secondary" onClick={() => onWorkspaceChange('imports')}>外部服务状态</button>
          <button type="button" className="management-button-secondary" onClick={() => onWorkspaceChange('lifecycle')}>数据保留与清理</button>
          <button type="button" data-action="platform-open-advanced-governance" className="management-button-secondary" onClick={() => onWorkspaceChange('pilot')}>内部测试记录</button>
        </div>
      </details>
    )} summary={[
      ['需要处理', filteredItems.filter((item) => item.result !== 'success').length],
      ['最近变更', items.filter((item) => item.actionType !== '查询').length],
      ['机构检查', filteredItems.filter((item) => item.action.startsWith('platform:inspection')).length],
      ['固定规则', visiblePolicies.length]
    ]}>
      <div className="grid gap-4">
        {settingsView === 'home' ? <section className="management-panel" data-platform-settings-view="home">
          <div className="management-section-header settings-guide-heading"><div><h2>完成平台基础设置</h2><p>按顺序维护最常用的四项内容，其他管理功能按需打开。</p></div></div>
          <ol className="settings-task-list">
            <li><span className="settings-task-number">1</span><PlatformSettingsChoice title="机构页面" detail="维护机构名称、颜色和客户欢迎语" action="设置机构页面" onClick={() => onWorkspaceChange('tenant_config')} /></li>
            <li><span className="settings-task-number">2</span><PlatformSettingsChoice title="服务标准" detail="维护机构可直接选用的服务流程" action="管理服务标准" onClick={() => onWorkspaceChange('templates')} /></li>
            <li><span className="settings-task-number">3</span><PlatformSettingsChoice title="财税知识" detail="核对本月平台知识更新" action="查看本月内容" onClick={() => onWorkspaceChange('knowledge')} /></li>
            <li><span className="settings-task-number">4</span><PlatformSettingsChoice title="通知" detail="向指定机构发布平台通知" action="发布通知" onClick={() => onWorkspaceChange('health')} /></li>
          </ol>
        </section> : null}
        {settingsView === 'safety' ? <section className="management-panel" data-platform-settings-view="safety">
          <div className="management-section-header"><div><h2>系统安全保护</h2><p>这些保护会自动生效，只有出现异常时才需要处理。</p></div><button type="button" className="management-button-secondary" onClick={() => setSettingsView('home')}>返回基础设置</button></div>
          {policyResource.status === 'error' ? <ResourceError message={policyResource.message} onRetry={onReload} /> : <>
            <div className="grid gap-3 p-4 lg:grid-cols-2">
              {visiblePolicies.map(({ policy, presentation }) => {
                const locked = policy.locked || presentation.permanentlyLocked;
                const busy = actionBusy === `policy:${policy.key}`;
                return (
                  <div key={policy.key} className="rounded-lg border border-line bg-white p-4">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="min-w-0">
                        <p className="font-semibold text-ink">{presentation.title}</p>
                        <p className="mt-1 text-sm leading-6 text-muted">{presentation.description}</p>
                      </div>
                      <StatusBadge
                        value={policy.enabled ? '已生效' : '需要恢复'}
                        tone={policy.enabled ? 'success' : 'danger'}
                      />
                    </div>
                    <div className="mt-3 flex items-center justify-between gap-3 border-t border-line pt-3">
                      <p className="text-xs text-muted">
                        {locked ? '系统固定执行' : policy.enabled ? '当前正常执行' : '需要恢复'}
                      </p>
                      {!policy.enabled ? (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => setRestoreTarget(policy)}
                          className="management-button-primary"
                        >
                          {busy ? '恢复中…' : '恢复安全要求'}
                        </button>
                      ) : null}
                    </div>
                  </div>
                );
              })}
              {!visiblePolicies.length ? <EmptyState text="当前没有可显示的规则" /> : null}
            </div>
            <p className="border-t border-line px-4 py-3 text-sm leading-6 text-muted">
              这些规则用于阻止无人确认的风险操作。如果规则异常，页面会显示“需要恢复”。
            </p>
          </>}
        </section> : null}

        {settingsView === 'history' ? <section className="management-panel management-data-grid" data-platform-settings-view="history">
          <div className="management-section-header"><div><h2>操作记录</h2><p>只有排查问题或核对改动时才需要查看。</p></div><button type="button" className="management-button-secondary" onClick={() => setSettingsView('home')}>返回基础设置</button></div>
          {auditResource.status === 'error' ? <ResourceError message={auditResource.message} onRetry={onReload} /> : <>
            <div className="flex flex-wrap items-end gap-3 border-b border-line px-4 py-3">
              <label className="text-xs font-medium text-muted">
                查看
                <select value={recordScope} onChange={(event) => { setRecordScope(event.target.value as typeof recordScope); setAuditPage(1); }} className="mt-1 block min-w-36 rounded-md border border-line bg-white px-3 py-2 text-sm text-ink focus:border-brand focus:outline-none focus:ring-2 focus:ring-blue-100">
                  <option value="important">重要操作</option>
                  <option value="all">所有操作</option>
                  <option value="changes">设置变更</option>
                  <option value="inspection">机构检查</option>
                </select>
              </label>
              <label className="text-xs font-medium text-muted">
                机构
                <select value={organizationId} onChange={(event) => { setOrganizationId(event.target.value); setAuditPage(1); }} className="mt-1 block min-w-44 rounded-md border border-line bg-white px-3 py-2 text-sm text-ink focus:border-brand focus:outline-none focus:ring-2 focus:ring-blue-100">
                  <option value="all">全部机构</option>
                  {organizationIds.map((id) => (
                    <option key={id} value={id}>
                      {organizationNames.get(id) || '已授权机构'}
                    </option>
                  ))}
                </select>
              </label>
              <label className="text-xs font-medium text-muted">
                从哪天开始
                <input type="date" value={dateFrom} onChange={(event) => { setDateFrom(event.target.value); setAuditPage(1); }} className="mt-1 block rounded-md border border-line bg-white px-3 py-2 text-sm text-ink focus:border-brand focus:outline-none focus:ring-2 focus:ring-blue-100" />
              </label>
            </div>
            {auditHistoryStatus === 'loading' ? (
              <p className="border-b border-line px-4 py-3 text-sm text-muted" aria-live="polite">正在加载更多操作记录…</p>
            ) : null}
            {auditHistoryStatus === 'error' ? (
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700" aria-live="assertive">
                <span>{auditHistoryError}，当前仍可查看最近 {items.length} 条。</span>
                <button type="button" onClick={() => setAuditReloadToken((value) => value + 1)} className="management-button-secondary">重新加载</button>
              </div>
            ) : null}
            {auditHistory?.truncated ? (
              <p className="border-b border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
                记录较多，当前显示最近 {auditHistory.loaded} 条；更早记录请缩小机构或日期范围。
              </p>
            ) : null}
            <div className="grid grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)_minmax(0,1fr)_64px_112px] gap-2 bg-canvas px-4 py-3 text-xs font-medium text-muted">
              {['发生了什么', '谁操作', '影响范围', '状态', '时间'].map((label) => <span key={label}>{label}</span>)}
            </div>
            {visibleItems.map((item) => <AuditRow key={item.id} item={item} organizationNames={organizationNames} />)}
            {!filteredItems.length ? <EmptyState text="当前条件下没有操作记录" /> : null}
            <footer className="flex flex-wrap items-center justify-between gap-3 border-t border-line px-4 py-3">
              <p className="text-sm text-muted">每页 8 条 · 共 {filteredItems.length} 条</p>
              <div className="flex items-center gap-2">
                <button type="button" disabled={currentAuditPage <= 1} onClick={() => setAuditPage((page) => Math.max(1, page - 1))} className="management-button-secondary">上一页</button>
                <span className="min-w-16 text-center text-sm font-semibold text-ink">{currentAuditPage} / {auditPageCount}</span>
                <button type="button" disabled={currentAuditPage >= auditPageCount} onClick={() => setAuditPage((page) => Math.min(auditPageCount, page + 1))} className="management-button-secondary">下一页</button>
              </div>
            </footer>
          </>}
        </section> : null}
      </div>
      {restoreTarget ? (
        <PolicyRestoreDialog
          policy={restoreTarget}
          busy={actionBusy === `policy:${restoreTarget.key}`}
          onClose={() => setRestoreTarget(undefined)}
          onConfirm={async () => {
            await onPolicyRestore(restoreTarget.key);
            setRestoreTarget(undefined);
          }}
        />
      ) : null}
    </WorkspaceFrame>
  );
}

function PolicyRestoreDialog({
  policy,
  busy,
  onClose,
  onConfirm
}: {
  policy: PlatformPolicy;
  busy: boolean;
  onClose: () => void;
  onConfirm: () => Promise<void>;
}) {
  const presentation = platformPolicyPresentation[policy.key];
  return (
    <dialog open aria-labelledby="policy-restore-title" className="fixed inset-0 z-50 m-0 flex h-screen w-screen max-w-none items-center justify-center border-0 bg-slate-950/30 p-4">
      <section className="w-full max-w-lg overflow-hidden rounded-lg border border-line bg-white shadow-xl">
        <header className="border-b border-line px-5 py-4">
          <p className="text-xs font-semibold text-muted">安全影响确认</p>
          <h2 id="policy-restore-title" className="mt-1 text-lg font-semibold text-ink">恢复“{presentation?.title || '平台安全要求'}”</h2>
        </header>
        <div className="px-5 py-4 text-sm leading-6 text-muted">
          <p>恢复后，该要求将立即按服务端规则生效，并记录本次平台配置变更。</p>
          <p className="mt-2">此操作只会提高安全约束，不会启用外部付费服务，也不会修改客户正式账务。</p>
        </div>
        <footer className="flex justify-end gap-2 border-t border-line bg-canvas px-5 py-4">
          <button type="button" disabled={busy} onClick={onClose} className="management-button-secondary">取消</button>
          <button type="button" disabled={busy} onClick={() => void onConfirm()} className="management-button-primary">{busy ? '恢复中…' : '确认恢复安全要求'}</button>
        </footer>
      </section>
    </dialog>
  );
}

function WorkspaceFrame({ title, summary, headerAction, hero, children }: { title: string; summary: Array<[string, string | number]>; headerAction?: ReactNode; hero?: ReactNode; children: ReactNode }) {
  return (
    <div className="management-platform-workspace" data-page-kind={title === '今日经营' || hero ? 'overview' : 'detail'} data-settings-page={title === '设置概览' ? 'true' : undefined}>
      <ManagementPageHeader title={title} action={headerAction} />
      <div className="management-console-content">
        {hero}
        <div className="management-workspace-metrics management-metric-band" aria-label={`${title}概览指标`}>
          {summary.map(([label, value]) => <div key={label}><p>{label}</p><strong>{value}</strong></div>)}
        </div>
        <div className="management-detail-body mt-4 min-w-0">{children}</div>
      </div>
    </div>
  );
}

function AuditRow({ item, organizationNames }: { item: PlatformAuditItem; organizationNames: Map<string, string> }) {
  return (
    <div className="grid grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)_minmax(0,1fr)_64px_112px] items-center gap-2 border-t border-line px-4 py-3 text-sm">
      <div className="min-w-0"><p className="truncate font-medium text-ink">{platformAuditActionLabel(item.action)}</p><p className="mt-1 truncate text-xs text-muted">{platformAuditResourceLabel(item.resourceType)}</p></div>
      <span className="truncate text-muted">{platformAuditActorLabel(item.actorUserId)}</span>
      <span className="truncate text-muted">{organizationNames.get(item.organizationId) || (item.organizationId ? '已授权机构' : '平台')}</span>
      <StatusBadge value={item.result === 'success' ? '成功' : '失败'} tone={item.result === 'success' ? 'success' : 'danger'} />
      <span className="truncate text-muted">{date(item.createdAt)}</span>
    </div>
  );
}
function SectionHeader({ title, action, onAction }: { title: string; action?: string; onAction?: () => void }) {
  return <div className="flex items-center justify-between gap-3 border-b border-line px-4 py-3"><h2 className="text-base font-semibold text-ink">{title}</h2>{action && onAction ? <button type="button" onClick={onAction} className="management-section-action">{action}</button> : null}</div>;
}
function StatusRow({ label, value, tone }: { label: string; value: string; tone: 'success' | 'warning' | 'danger' | 'muted' }) {
  return <div className="flex items-center justify-between gap-3"><span className="text-sm text-muted">{label}</span><StatusBadge value={value} tone={tone} /></div>;
}
function StatusBadge({ value, tone }: { value: string; tone: 'success' | 'warning' | 'danger' | 'muted' }) {
  return <span className="management-status" data-tone={tone === 'success' ? 'default' : tone}>{value}</span>;
}
function ResourceError({ message, onRetry }: { message: string; onRetry: () => void }) {
  return <section className="flex h-full min-h-64 flex-col items-center justify-center rounded-lg border border-red-200 bg-white p-6 text-center"><h2 className="text-base font-semibold text-ink">数据加载失败</h2><p className="mt-2 text-sm text-red-700">{platformResourceErrorMessage(new Error(message), '当前数据暂时无法加载')}</p><button type="button" onClick={onRetry} className="management-button-secondary mt-4">重新加载</button></section>;
}
function EmptyState({ text }: { text: string }) {
  return <p className="px-4 py-10 text-center text-sm text-muted">{text}</p>;
}

function ResourceLoading({ text }: { text: string }) {
  return <p className="px-4 py-10 text-center text-sm text-muted">{text}</p>;
}

function platformResourceErrorMessage(cause: unknown, fallback: string) {
  const message = cause instanceof Error ? cause.message : '';
  if (message.includes('API_NOT_FOUND')) {
    return '暂未开放。';
  }
  if (message.includes('UNAUTHORIZED') || message.includes('FORBIDDEN')) {
    return `${fallback}，当前账号没有访问权限。`;
  }
  return message || `${fallback}，请稍后重试。`;
}

function tenantLifecycleState(tenant: PlatformTenant): OrganizationLifecycle['state'] {
  if (tenant.lifecycleState) return tenant.lifecycleState;
  return tenant.status === 'active' ? 'active' : 'disabled';
}

function platformOrganizationLifecycleTone(
  state: OrganizationLifecycle['state']
): 'success' | 'warning' | 'danger' | 'muted' {
  if (state === 'active') return 'success';
  if (state === 'frozen' || state === 'pending_deletion') return 'warning';
  if (state === 'deleted') return 'danger';
  return 'muted';
}

function platformOrganizationLifecycleLabel(state: OrganizationLifecycle['state']) {
  return {
    active: '正常服务',
    disabled: '已停用',
    frozen: '已冻结',
    pending_deletion: '待删除',
    deleted: '已删除'
  }[state];
}

function platformOrganizationActionLabel(action: 'freeze' | 'restore' | 'request_deletion' | 'cancel_deletion') {
  return {
    freeze: '冻结',
    restore: '恢复',
    request_deletion: '申请删除',
    cancel_deletion: '撤销删除并恢复'
  }[action];
}

function platformOrganizationActionConfirmLabel(action: 'freeze' | 'restore' | 'request_deletion' | 'cancel_deletion') {
  return {
    freeze: '确认冻结机构',
    restore: '确认恢复机构',
    request_deletion: '确认进入 7 天恢复窗口',
    cancel_deletion: '确认撤销删除'
  }[action];
}

function platformExportStatusLabel(status: DataExportRequest['status']) {
  return {
    pending_approval: '待独立审批',
    generating: '正在生成',
    ready: '可由机构下载',
    failed: '生成失败',
    expired: '已过期',
    cancelled: '已取消'
  }[status];
}

function platformCleanupTargetLabel(type: CleanupJob['targetType']) {
  return {
    account: '账号身份',
    organization: '机构数据',
    export_artifact: '导出文件'
  }[type];
}

function platformCleanupStatusLabel(status: CleanupJob['status']) {
  return {
    pending: '等待执行',
    running: '正在执行',
    completed: '已完成',
    failed: '失败'
  }[status];
}

function formatPlatformDateTime(value: string) {
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? value : parsed.toLocaleString('zh-CN', { hour12: false });
}

function CompactSelect({ label, value, onChange, options, placeholder }: { label: string; value: string; onChange: (value: string) => void; options: string[][]; placeholder?: string }) {
  return <label className="min-w-0 text-xs font-medium text-muted">{label}<select value={value} onChange={(event) => onChange(event.target.value)} className="mt-1 block w-full min-w-32 rounded-md border border-line bg-white px-2.5 py-2 text-sm text-ink focus:border-brand focus:outline-none focus:ring-2 focus:ring-blue-100">{placeholder ? <option value="">{placeholder}</option> : null}{options.map(([optionValue, optionLabel]) => <option key={optionValue} value={optionValue}>{optionLabel}</option>)}</select></label>;
}

function ready<T>(resource: PlatformResource<T>): T | undefined {
  return resource.status === 'ready' ? resource.data : undefined;
}

function number(value: unknown) {
  const parsed = Number(value || 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

function money(value: unknown) {
  return `¥${(number(value) / 100).toLocaleString('zh-CN', { maximumFractionDigits: 2 })}`;
}

function invoiceStatusLabel(status: PlatformBillingInvoice['status']) {
  const labels: Record<PlatformBillingInvoice['status'], string> = {
    pending: '待收款',
    paid: '已收款',
    overdue: '已逾期',
    void: '已作废',
    free: '无需收款'
  };
  return labels[status];
}

function serviceTypeLabel(type: string) {
  const labels: Record<string, string> = {
    customer: '客户服务',
    invoice: '开票办理',
    bookkeeping: '做账办理',
    tax: '申报办理',
    risk: '风险核查',
    finance_management: '收款管理',
    customer_maintenance: '客户维护',
    review_assistant: '审核辅助'
  };
  return labels[type] || '其他办理';
}

function dateOnly(value: unknown) {
  if (typeof value !== 'string' || !value) return '暂无';
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime())
    ? value.slice(0, 10)
    : parsed.toLocaleDateString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit' });
}

function date(value: unknown) {
  if (typeof value !== 'string' || !value) return '暂无';
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? value : parsed.toLocaleString('zh-CN', { hour12: false });
}
