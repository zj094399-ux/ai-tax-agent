'use client';

import { useCallback, useEffect, useState, type ReactNode } from 'react';
import {
  createAgencyCustomer,
  createAgencyMember,
  createAgencyWecomConnection,
  listAgencyWecomConnections,
  testAgencyWecomConnection,
  upsertAgencyWecomRoute,
  deleteGovernedMemory,
  loadAgencyRuntimeInfo,
  loadOrganizationMemories,
  loadUnifiedApprovals,
  loadManagedAccounts,
  logoutCurrentSession,
  updateAgencyAgent,
  updateGovernedMemory,
  type AgencyBootstrap,
  type AccountCredentialDelivery,
  type AgencyWecomCallbackDelivery,
  type AgencyWecomConnection,
  type GovernedMemoryAccount,
  type ManagedAccount
} from '@/lib/agency-api';
import {
  actOnEnterpriseServiceException,
  loadOrganizationOperations,
  transitionEnterpriseCustomerLifecycle,
  updateEnterpriseAssignment,
  updateEnterpriseBillingFacts,
  updateEnterpriseServiceProfile,
  type CustomerLifecycle,
  type CustomerLifecycleStage,
  type HandoverItem,
  type MaterialItem,
  type OperationCustomer,
  type OrganizationOperationsSnapshot,
  type ServiceException
} from '@/lib/org-operations-api';
import {
  loadAgentCapabilityCatalog,
  type BusinessCapability
} from '@/lib/agent-capability-api';
import {
  actOnResponsibilityTransfer,
  createResponsibilityTransfer,
  downloadDataExport,
  loadCleanupJobs,
  loadDataExports,
  loadLifecycleAccounts,
  loadOrganizationLifecycle,
  loadResponsibilityTransfers,
  requestDataExport,
  reviewDataExport,
  transitionLifecycleAccount,
  type AccountLifecycleState,
  type CleanupJob,
  type DataExportRequest,
  type LifecycleAccount,
  type OrganizationLifecycle,
  type ResponsibilityTransfer
} from '@/lib/lifecycle-api';
import { getPasswordPolicyError } from '@/policies/password-policy';
import { isBackendEnterpriseCustomer } from '@/policies/agency-access-policy';
import { AgencyKnowledgeAndRulesWorkspace } from './agency-knowledge-and-rules-workspace';
import { AgencyProfessionalGovernanceCenter } from './agency-professional-governance-center';
import { AgencyOverviewWorkspace } from './agency-overview-workspace';
import { AgencyCustomerCreateWizard } from './agency-customer-create-wizard';
import { CustomerBatchImportWorkspace } from './customer-batch-import-workspace';
import { PasswordResetDialog } from '../accounts/password-reset-dialog';
import { OrganizationCreditCenter } from './organization-credit-center';
import { WorkspaceButton, WorkspacePrimaryNavigation } from '@/components/workspace/workspace-shell-primitives';
import {
  agencyPrimaryNavigation,
  workspaceTargetLabel,
  type AgencyNavigationTarget
} from '@/components/workspace/workspace-navigation';
import { AgencySettingsHome } from './agency-settings-home';
import { capabilityActionHint, capabilityAvailabilityLabel, capabilityReadinessLabel } from './agency-settings-presentation';
import { WorkspaceAccountSettings } from '@/components/workspace/workspace-account-settings';

type Workspace = AgencyNavigationTarget;

const emptySnapshot: OrganizationOperationsSnapshot = {
  organizationId: '',
  generatedAt: '',
  customers: [],
  team: [],
  approvals: [],
  agentMetrics: {
    totals: { totalRuns: 0, humanReviewed: 0, actualCostCents: 0, adopted: 0, modified: 0, rejected: 0, handoff: 0, failed: 0 },
    rates: { adoptionRateBasisPoints: 0, modificationRateBasisPoints: 0, rejectionRateBasisPoints: 0, handoffRateBasisPoints: 0 },
    averages: { averageDurationMs: 0 },
    byAgentType: {}
  },
  metrics: {
    serviceCustomerCount: 0,
    pendingTaskCount: 0,
    riskCustomerCount: 0,
    overdueCustomerCount: 0,
    unassignedCustomerCount: 0,
    pendingApprovalCount: 0,
    trace: { customerIds: [], riskCustomerIds: [], overdueCustomerIds: [], unassignedCustomerIds: [], approvalIds: [] }
  }
};

export function AgencyServerWorkspace({
  bootstrap,
  refreshBootstrap
}: {
  bootstrap: AgencyBootstrap;
  refreshBootstrap: () => Promise<AgencyBootstrap>;
}) {
  const [currentBootstrap, setCurrentBootstrap] = useState(bootstrap);
  const [snapshot, setSnapshot] = useState(emptySnapshot);
  const [businessCapabilities, setBusinessCapabilities] = useState<BusinessCapability[]>([]);
  const [capabilityError, setCapabilityError] = useState('');
  const [workspace, setWorkspace] = useState<Workspace>('overview');
  const [selectedEnterpriseId, setSelectedEnterpriseId] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [mobileNavigationOpen, setMobileNavigationOpen] = useState(false);

  useEffect(() => setCurrentBootstrap(bootstrap), [bootstrap]);

  const reload = useCallback(async (keepNotice = false) => {
    setLoading(true);
    if (!keepNotice) setNotice('');
    try {
      const [nextBootstrap, nextSnapshot, capabilityResult] = await Promise.all([
        refreshBootstrap(),
        loadOrganizationOperations(),
        loadAgentCapabilityCatalog().then(
          (value) => ({ ok: true as const, value }),
          (cause) => ({ ok: false as const, cause })
        )
      ]);
      setCurrentBootstrap(nextBootstrap);
      setSnapshot(nextSnapshot);
      if (capabilityResult.ok) {
        setBusinessCapabilities(capabilityResult.value.businessCapabilities);
        setCapabilityError('');
      } else {
        setBusinessCapabilities([]);
        setCapabilityError(messageOf(capabilityResult.cause));
      }
      setError('');
      setSelectedEnterpriseId((current) => current && nextSnapshot.customers.some((item) => item.enterpriseId === current)
        ? current
        : nextSnapshot.customers[0]?.enterpriseId || '');
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setLoading(false);
    }
  }, [refreshBootstrap]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const selectedCustomer = snapshot.customers.find((item) => item.enterpriseId === selectedEnterpriseId) || null;

  async function run<T>(action: () => Promise<T>, message: string): Promise<T | undefined> {
    if (busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const result = await action();
      await reload(true);
      setNotice(message);
      return result;
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setBusy(false);
    }
  }

  async function logout() {
    if (busy) return;
    setBusy(true);
    try {
      await logoutCurrentSession();
    } finally {
      window.location.replace('/login');
    }
  }

  function selectWorkspace(nextWorkspace: Workspace) {
    setWorkspace(nextWorkspace);
    setMobileNavigationOpen(false);
    window.scrollTo({ top: 0, left: 0, behavior: 'auto' });
  }

  return (
    <section className="management-console" data-console="agency" data-guidance-space="agency" data-progressive-workspace="agency" data-business-ready={loading ? 'false' : 'true'} aria-busy={loading}>
      <aside className="management-console-rail">
        <div className="management-console-brand">
          <span className="management-console-brand-mark" aria-hidden="true">帐</span>
          <div className="min-w-0 flex-1">
            <strong className="management-console-brand-name" title={currentBootstrap.organization.name}>{currentBootstrap.organization.name}</strong>
            <p>机构管理后台</p>
          </div>
          <button
            type="button"
            className="management-mobile-menu-trigger"
            aria-controls="agency-management-navigation"
            aria-expanded={mobileNavigationOpen}
            aria-label={mobileNavigationOpen ? '关闭机构管理导航' : '打开机构管理导航'}
            onClick={() => setMobileNavigationOpen((value) => !value)}
          >
            {mobileNavigationOpen ? '收起' : '菜单'}
          </button>
        </div>
        <nav
          id="agency-management-navigation"
          className="management-console-navigation"
          aria-label="机构管理工作区"
          data-mobile-open={mobileNavigationOpen}
        >
          <WorkspacePrimaryNavigation
            ariaLabel="机构管理工作区"
            items={agencyPrimaryNavigation}
            activeTarget={workspace}
            onSelectTarget={selectWorkspace}
            countForTarget={(target) => workspaceCount(target, snapshot)}
          />
        </nav>

      </aside>

      <div className="management-console-main" data-active-workspace={workspace}>
        <header className="management-console-header">
          <div className="management-header-copy">
            <p>机构经营工作台</p>
            <h1>{workspaceTargetLabel(workspace)}</h1>
          </div>
          <div className="management-console-header-actions">
            <WorkspaceAccountSettings
              userName={currentBootstrap.currentUser.name || currentBootstrap.currentUser.username}
              roleLabel="机构管理员"
              busy={loading || busy}
              workspaceOptions={[{ id: 'workbench', label: '财税工作台', href: '/app/internal' }]}
              onSwitchWorkspace={(href) => window.location.assign(href)}
              onSwitchAccount={logout}
            />
          </div>
        </header>
        <div
          className="management-console-content"
          data-page-kind={workspace === 'overview' ? 'overview' : 'detail'}
          data-active-workspace={workspace}
        >
          {error ? <Alert tone="error" text={error} onRetry={() => void reload()} /> : null}
          {notice ? <Alert tone="success" text={notice} /> : null}
          {loading && !snapshot.organizationId ? <Empty text="正在加载经营数据" /> : (
            <WorkspaceContent
              workspace={workspace}
              snapshot={snapshot}
              bootstrap={currentBootstrap}
              businessCapabilities={businessCapabilities}
              capabilityError={capabilityError}
              selectedCustomer={selectedCustomer}
              onSelectCustomer={setSelectedEnterpriseId}
              onWorkspaceChange={selectWorkspace}
              busy={busy || loading}
              run={run}
            />
          )}
        </div>
      </div>
    </section>
  );
}

function WorkspaceContent(props: {
  workspace: Workspace;
  snapshot: OrganizationOperationsSnapshot;
  bootstrap: AgencyBootstrap;
  businessCapabilities: BusinessCapability[];
  capabilityError: string;
  selectedCustomer: OperationCustomer | null;
  onSelectCustomer: (id: string) => void;
  onWorkspaceChange: (workspace: Workspace) => void;
  busy: boolean;
  run: <T>(action: () => Promise<T>, message: string) => Promise<T | undefined>;
}) {
  if (props.workspace === 'overview') return <AgencyOverviewWorkspace snapshot={props.snapshot} onNavigate={props.onWorkspaceChange} onOpen={(id) => { props.onSelectCustomer(id); props.onWorkspaceChange('customers'); }} />;
  if (props.workspace === 'team') return <TeamWorkspace {...props} />;
  if (props.workspace === 'data') return <AgencyDataAndBillingWorkspace {...props} />;
  if (props.workspace === 'risk') return <RiskWorkspace snapshot={props.snapshot} onSelect={(id) => { props.onSelectCustomer(id); props.onWorkspaceChange('customers'); }} />;
  if (props.workspace === 'approvals') return <ApprovalWorkspace onOpen={(destination) => {
    if (destination.enterpriseId) props.onSelectCustomer(destination.enterpriseId);
    props.onWorkspaceChange(destination.workspace);
  }} />;
  if (props.workspace === 'billing') return <BillingWorkspace {...props} />;
  if (props.workspace === 'settings_home') return <AgencySettingsHome enabledServices={props.businessCapabilities.filter((item) => item.aiEnabled).length} onNavigate={props.onWorkspaceChange} />;
  if (props.workspace === 'ai') return <AiWorkspace {...props} />;
  if (props.workspace === 'rules') return <AgencyKnowledgeAndRulesWorkspace enterprises={props.bootstrap.enterprises} />;
  if (props.workspace === 'knowledge') return <AgencyProfessionalGovernanceCenter enterprises={props.bootstrap.enterprises.map((item) => ({ id: item.id, name: item.name }))} />;
  if (props.workspace === 'memory') return <MemoryGovernanceWorkspace />;
  if (props.workspace === 'wecom') return <AgencyWecomWorkspace {...props} />;
  return <CustomerWorkspace {...props} />;
}

function AgencyDataAndBillingWorkspace(props: Parameters<typeof WorkspaceContent>[0]) {
  const [section, setSection] = useState<'data' | 'billing'>('data');
  return (
    <div className="management-workspace agency-combined-settings">
      <div className="workspace-segmented-control" role="group" aria-label="数据与收费">
        <button type="button" data-active={section === 'data'} onClick={() => setSection('data')}>数据与账号</button>
        <button type="button" data-active={section === 'billing'} onClick={() => setSection('billing')}>收费与额度</button>
      </div>
      {section === 'data' ? <OrganizationDataWorkspace {...props} /> : <BillingWorkspace {...props} />}
    </div>
  );
}
function CustomerWorkspace(props: Parameters<typeof WorkspaceContent>[0]) {
  const [showCreate, setShowCreate] = useState(false);
  const [showImport, setShowImport] = useState(false);
  const [managedAccounts, setManagedAccounts] = useState<ManagedAccount[]>([]);
  const [lifecycleAccounts, setLifecycleAccounts] = useState<LifecycleAccount[]>([]);
  const [resetTarget, setResetTarget] = useState<ManagedAccount>();
  const [lifecycleTarget, setLifecycleTarget] = useState<{ account: LifecycleAccount; action: 'disable' | 'restore' | 'request_deletion' | 'cancel_deletion' }>();
  const [accountBusy, setAccountBusy] = useState(false);
  const [accountError, setAccountError] = useState('');
  const loadCustomerAccounts = useCallback(async () => {
    try {
      const [managed, lifecycle] = await Promise.all([loadManagedAccounts(), loadLifecycleAccounts()]);
      setManagedAccounts(managed);
      setLifecycleAccounts(lifecycle);
      setAccountError('');
    } catch (cause) {
      const message = messageOf(cause);
      setAccountError(message === '当前功能暂未开放。'
        ? '客户账号管理暂未开放，客户资料与服务状态不受影响。'
        : message);
    }
  }, []);
  useEffect(() => { void loadCustomerAccounts(); }, [loadCustomerAccounts]);
  if (showImport) {
    return (
      <CustomerBatchImportWorkspace
        team={props.snapshot.team}
        onClose={() => setShowImport(false)}
        onImported={() => props.run(async () => undefined, '客户已批量导入。')}
      />
    );
  }
  return (
    <div className="management-split-workspace">
      <section className="management-panel min-w-0">
        <div className="management-section-header">
          <h3>客户列表</h3>
          <div className="flex flex-wrap items-center gap-2">
            <WorkspaceButton data-action="agency-import-customers" variant="secondary" onClick={() => { setShowCreate(false); setShowImport(true); }}>批量导入</WorkspaceButton>
            <WorkspaceButton data-action="agency-create-customer" variant="primary" onClick={() => setShowCreate((value) => !value)}>{showCreate ? '收起新增' : '新增客户'}</WorkspaceButton>
          </div>
        </div>
        {showCreate ? <AgencyCustomerCreateWizard
          currentUserId={props.bootstrap.currentUser.id}
          team={props.snapshot.team}
          busy={props.busy}
          onCreate={(input) => props.run(() => createAgencyCustomer(input), '客户已新增并分配负责人。')}
          onDone={() => setShowCreate(false)}
        /> : null}
        {accountError ? <div className="management-alert m-3" data-tone="danger">{accountError}</div> : null}
        <CustomerRows
          customers={props.snapshot.customers}
          selectedId={props.selectedCustomer?.enterpriseId}
          onSelect={props.onSelectCustomer}
          renderActions={(customer) => {
            const account = lifecycleAccounts.find((item) => item.enterpriseId === customer.enterpriseId);
            const managed = managedAccounts.find((item) => item.enterpriseId === customer.enterpriseId);
            if (!account) return null;
            return <details className="management-row-action-menu" data-customer-account-actions>
              <summary>账号操作</summary>
              <div className="flex flex-wrap justify-end gap-2" aria-label="客户账号操作">
                {managed ? <WorkspaceButton size="compact" variant="secondary" onClick={() => setResetTarget(managed)}>重置密码</WorkspaceButton> : null}
                {account.lifecycle.state === 'active' ? <WorkspaceButton size="compact" variant="secondary" onClick={() => setLifecycleTarget({ account, action: 'disable' })}>停用账号</WorkspaceButton> : null}
                {account.lifecycle.state === 'disabled' ? <WorkspaceButton size="compact" variant="secondary" onClick={() => setLifecycleTarget({ account, action: 'restore' })}>恢复账号</WorkspaceButton> : null}
                {account.lifecycle.state === 'pending_deletion' ? <WorkspaceButton size="compact" variant="primary" onClick={() => setLifecycleTarget({ account, action: 'cancel_deletion' })}>恢复客户</WorkspaceButton> : account.lifecycle.state !== 'anonymized' ? <WorkspaceButton size="compact" variant="danger" onClick={() => setLifecycleTarget({ account, action: 'request_deletion' })}>删除客户</WorkspaceButton> : null}
              </div>
            </details>;
          }}
        />
      </section>
      <section className="management-panel min-w-0 p-5">
        {props.selectedCustomer ? <CustomerOperationPanel {...props} customer={props.selectedCustomer} /> : <Empty text="选择客户进行管理" />}
      </section>
      {resetTarget ? <PasswordResetDialog account={resetTarget} onClose={() => setResetTarget(undefined)} onReset={() => void loadCustomerAccounts()} /> : null}
      {lifecycleTarget ? <AccountLifecycleDialog target={lifecycleTarget} busy={accountBusy} onClose={() => setLifecycleTarget(undefined)} onConfirm={async (reason) => {
        setAccountBusy(true);
        try {
          await transitionLifecycleAccount({ userId: lifecycleTarget.account.id, action: lifecycleTarget.action, reason, version: lifecycleTarget.account.lifecycle.version });
          setLifecycleTarget(undefined);
          await loadCustomerAccounts();
        } catch (cause) {
          setAccountError(messageOf(cause));
        } finally {
          setAccountBusy(false);
        }
      }} /> : null}
    </div>
  );
}

function CustomerOperationPanel(props: Parameters<typeof WorkspaceContent>[0] & { customer: OperationCustomer }) {
  const [tab, setTab] = useState<'overview' | 'materials' | 'progress' | 'billing'>('overview');
  const lifecycle = props.customer.customerLifecycle;
  return (
    <div>
      <div className="flex items-start justify-between gap-3">
        <h3 className="text-lg font-semibold text-ink">{props.customer.name}</h3>
        <span className="management-status">{customerLifecycleLabel(lifecycle?.stage)}</span>
      </div>
      <dl className="mt-4 grid grid-cols-2 gap-3 border-y border-line py-4 text-sm">
        <Fact label="负责人" value={props.customer.responsibleUserName || '未分配'} />
        <Fact label="服务期间" value={props.customer.servicePeriod?.period || '未设置'} />
        <Fact label="本期计划" value={servicePlanLabel(props.customer.planStatus)} />
        <Fact label="资料待核对" value={String(props.customer.materialChecklist.filter((item) => !['archived', 'not_required'].includes(item.status)).length)} />
      </dl>
      <div className="mt-4 flex flex-wrap border-b border-line">
        <Tab active={tab === 'overview'} onClick={() => setTab('overview')}>服务概况</Tab><Tab active={tab === 'materials'} onClick={() => setTab('materials')}>资料与交接</Tab>
        <Tab active={tab === 'progress'} onClick={() => setTab('progress')}>进度</Tab><Tab active={tab === 'billing'} onClick={() => setTab('billing')}>合同与收费</Tab>
      </div>
      {tab === 'overview' ? <div className="space-y-5 pt-4">
        <section data-customer-context className="border-b border-line pb-4"><h4 className="text-sm font-semibold text-ink">账号与连接</h4><div className="mt-2 grid gap-2 text-sm sm:grid-cols-2">
          <Fact label="客户账号" value={props.bootstrap.users.some((user) => user.enterpriseId === props.customer.enterpriseId && isBackendEnterpriseCustomer(user)) ? '已创建，可在客户列表重置密码' : '尚未创建'} /><Fact label="企业微信" value="由机构设置内绑定，客户无需操作" />
        </div></section>
        <section><h4 className="text-sm font-semibold text-ink">服务人员</h4><AssignmentForm {...props} customer={props.customer} /></section>
      </div> : null}
      {tab === 'materials' ? <div className="space-y-6"><CustomerLifecycleForm {...props} customer={props.customer} /><ServiceProfileForm {...props} customer={props.customer} section="materials" /></div> : null}
      {tab === 'progress' ? <div className="space-y-6"><ServiceProfileForm {...props} customer={props.customer} section="progress" /><ServiceExceptionPanel {...props} customer={props.customer} /></div> : null}
      {tab === 'billing' ? <div className="pt-4"><BillingPanel {...props} customer={props.customer} /></div> : null}
    </div>
  );
}

function CustomerLifecycleForm(props: Parameters<typeof WorkspaceContent>[0] & { customer: OperationCustomer }) {
  const lifecycle = props.customer.customerLifecycle || emptyCustomerLifecycle();
  const [riskLevel, setRiskLevel] = useState(lifecycle.riskLevel);
  const [riskReason, setRiskReason] = useState(lifecycle.riskReason);
  const [confirmations, setConfirmations] = useState(lifecycle.confirmations);
  const [handoverChecklist, setHandoverChecklist] = useState<HandoverItem[]>(lifecycle.handoverChecklist);
  const [reason, setReason] = useState('');
  useEffect(() => {
    const current = props.customer.customerLifecycle || emptyCustomerLifecycle();
    setRiskLevel(current.riskLevel);
    setRiskReason(current.riskReason);
    setConfirmations(current.confirmations);
    setHandoverChecklist(current.handoverChecklist);
    setReason('');
  }, [props.customer.enterpriseId, props.customer.operationVersion]);
  const actions = lifecycleActions(lifecycle.stage);
  const ready = Boolean(props.customer.responsibleUserId)
    && Object.values(confirmations).every(Boolean)
    && handoverChecklist.every((item) => !item.required || ['verified', 'not_required'].includes(item.status));
  const transition = (action: ReturnType<typeof lifecycleActions>[number]) => {
    if (action.danger && !window.confirm(`${action.label}后将影响该客户后续服务，确认继续？`)) return;
    void props.run(() => transitionEnterpriseCustomerLifecycle({
      enterpriseId: props.customer.enterpriseId,
      version: props.customer.operationVersion,
      nextStage: action.nextStage,
      reason,
      riskLevel,
      riskReason,
      ...confirmations,
      handoverChecklist
    }), `${action.label}已记录。`);
  };
  return (
    <div className="space-y-4 pt-4">
      <div className="grid gap-3 sm:grid-cols-2">
        <Fact label="当前阶段" value={customerLifecycleLabel(lifecycle.stage)} />
        <Fact label="交接记录" value={`${lifecycle.history.length} 条`} />
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="承接风险"><select value={riskLevel} onChange={(event) => setRiskLevel(event.target.value as CustomerLifecycle['riskLevel'])}><option value="low">低风险</option><option value="medium">中风险</option><option value="high">高风险</option></select></Field>
        <Field label="风险说明"><input value={riskReason} onChange={(event) => setRiskReason(event.target.value)} placeholder="无风险可留空" /></Field>
      </div>
      <div>
        <p className="text-sm font-medium text-slate-700">服务启动确认</p>
        <div className="mt-2 grid gap-2 sm:grid-cols-2">
          {([
            ['contractConfirmed', '合同已确认'],
            ['feeConfirmed', '收费已确认'],
            ['taxProfileConfirmed', '税务信息已确认'],
            ['authorizationConfirmed', '业务授权已确认'],
            ['responsibleUserConfirmed', '服务责任人已确认']
          ] as const).map(([key, label]) => (
            <label key={key} className="flex min-h-10 items-center gap-2 rounded-md border border-line px-3 text-sm">
              <input data-confirmation={key} type="checkbox" checked={confirmations[key]} onChange={(event) => setConfirmations({ ...confirmations, [key]: event.target.checked })} />
              {label}
            </label>
          ))}
        </div>
      </div>
      <div>
        <div className="flex items-center justify-between gap-3">
          <p className="text-sm font-medium text-slate-700">交接清单</p>
          {!handoverChecklist.length ? <button type="button" className="management-button-secondary" onClick={() => setHandoverChecklist(standardHandoverChecklist())}>使用标准清单</button> : null}
        </div>
        <div className="mt-2 divide-y divide-line border-y border-line">
          {handoverChecklist.map((item, index) => (
            <div key={item.code} className="grid gap-2 py-2 sm:grid-cols-[minmax(0,1fr)_150px_auto] sm:items-center">
              <span className="truncate text-sm">{item.label}{item.required ? '（必需）' : ''}</span>
              <select data-handover-status={item.code} value={item.status} onChange={(event) => setHandoverChecklist(handoverChecklist.map((row, rowIndex) => rowIndex === index ? { ...row, status: event.target.value as HandoverItem['status'] } : row))}>
                <option value="pending">待交接</option>
                <option value="received">已收到</option>
                <option value="verified">已核验</option>
                <option value="rejected">退回补充</option>
                <option value="not_required">不适用</option>
              </select>
              <button type="button" className="management-button-danger min-h-8 px-2" onClick={() => setHandoverChecklist(handoverChecklist.filter((_, rowIndex) => rowIndex !== index))}>删除</button>
            </div>
          ))}
          {!handoverChecklist.length ? <p className="py-4 text-sm text-muted">尚未建立交接清单</p> : null}
        </div>
      </div>
      <Field label="本次操作说明"><textarea data-field="lifecycle-reason" rows={2} value={reason} onChange={(event) => setReason(event.target.value)} placeholder="说明承接、交接或服务状态变更原因" /></Field>
      <div className="flex flex-wrap gap-2">
        {actions.map((action, index) => (
          <WorkspaceButton
            key={action.nextStage}
            variant={action.danger ? 'danger' : index === 0 ? 'primary' : 'secondary'}
            disabled={props.busy || !reason.trim() || (action.nextStage === 'service_ready' && !ready)}
            onClick={() => transition(action)}
          >
            {action.label}
          </WorkspaceButton>
        ))}
        {!actions.length ? <span className="text-sm text-muted">该客户服务阶段已归档</span> : null}
      </div>
      {actions.some((action) => action.nextStage === 'service_ready') && !ready ? <p className="text-sm text-amber-700">确认负责人、五项服务条件，并将必需交接项核验完成后才能进入服务就绪。</p> : null}
    </div>
  );
}

function ServiceExceptionPanel(props: Parameters<typeof WorkspaceContent>[0] & { customer: OperationCustomer }) {
  const [showCreate, setShowCreate] = useState(false);
  const [title, setTitle] = useState('');
  const [severity, setSeverity] = useState<ServiceException['severity']>('medium');
  const [sourceId, setSourceId] = useState(props.customer.materialChecklist[0]?.code || props.customer.enterpriseId);
  const [evidenceRef, setEvidenceRef] = useState('');
  const [createReason, setCreateReason] = useState('');
  const [responsibleUserId, setResponsibleUserId] = useState(props.customer.responsibleUserId || '');
  const [actionReason, setActionReason] = useState('');
  const [actionEvidenceRef, setActionEvidenceRef] = useState('');
  useEffect(() => {
    setShowCreate(false);
    setResponsibleUserId(props.customer.responsibleUserId || '');
    setActionReason('');
    setActionEvidenceRef('');
  }, [props.customer.enterpriseId, props.customer.operationVersion]);
  const act = (exception: ServiceException, action: Parameters<typeof actOnEnterpriseServiceException>[0]['action'], extra: Record<string, unknown> = {}) => {
    const dangerous = ['close', 'reopen'].includes(action);
    if (dangerous && !window.confirm(action === 'close' ? '确认关闭该异常？关闭记录将保留并可追溯。' : '确认重新打开该异常？')) return;
    void props.run(() => actOnEnterpriseServiceException({
      enterpriseId: props.customer.enterpriseId,
      version: props.customer.operationVersion,
      action,
      exceptionId: exception.id,
      reason: actionReason,
      evidenceRefs: actionEvidenceRef.trim() ? [actionEvidenceRef.trim()] : [],
      ...extra
    }), `${serviceExceptionActionLabel(action)}已记录。`);
  };
  return (
    <div className="space-y-4 pt-4">
      <div className="flex items-center justify-between gap-3">
        <p className="text-sm text-muted">未关闭 {props.customer.serviceExceptions.filter((item) => item.status !== 'closed').length} 项</p>
        <button type="button" className="management-button-secondary" onClick={() => setShowCreate((value) => !value)}>{showCreate ? '取消新增' : '登记异常'}</button>
      </div>
      {showCreate ? (
        <div className="space-y-3 rounded-md border border-line bg-slate-50 p-3">
          <Field label="异常事项"><input value={title} onChange={(event) => setTitle(event.target.value)} /></Field>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="风险程度"><select value={severity} onChange={(event) => setSeverity(event.target.value as ServiceException['severity'])}><option value="low">低</option><option value="medium">中</option><option value="high">高</option><option value="critical">重大</option></select></Field>
            <Field label="问题来源"><select value={sourceId} onChange={(event) => setSourceId(event.target.value)}><option value={props.customer.enterpriseId}>客户事项</option>{props.customer.materialChecklist.map((item) => <option key={item.code} value={item.code}>{item.label}</option>)}</select></Field>
          </div>
          <Field label="证据编号"><input value={evidenceRef} onChange={(event) => setEvidenceRef(event.target.value)} placeholder="填写附件、任务或回执编号" /></Field>
          <Field label="发现说明"><textarea rows={2} value={createReason} onChange={(event) => setCreateReason(event.target.value)} /></Field>
          <ActionButton disabled={props.busy || !title.trim() || !evidenceRef.trim() || !createReason.trim()} onClick={() => props.run(() => actOnEnterpriseServiceException({
            enterpriseId: props.customer.enterpriseId,
            version: props.customer.operationVersion,
            action: 'create',
            sourceType: sourceId === props.customer.enterpriseId ? 'customer' : 'material',
            sourceId,
            title,
            severity,
            evidenceRefs: [evidenceRef],
            reason: createReason
          }), '异常已登记并等待分配。')}>登记异常</ActionButton>
        </div>
      ) : null}
      {props.customer.serviceExceptions.length ? (
        <>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="分配负责人"><select value={responsibleUserId} onChange={(event) => setResponsibleUserId(event.target.value)}><option value="">请选择</option>{props.snapshot.team.map((member) => <option key={member.userId} value={member.userId}>{member.name}</option>)}</select></Field>
            <Field label="操作说明"><input value={actionReason} onChange={(event) => setActionReason(event.target.value)} placeholder="说明分配、处理或复查结论" /></Field>
            <Field label="操作证据编号"><input value={actionEvidenceRef} onChange={(event) => setActionEvidenceRef(event.target.value)} placeholder="提交处理结果或重开时必填" /></Field>
          </div>
          <div className="divide-y divide-line border-y border-line">
            {props.customer.serviceExceptions.map((exception) => (
              <div key={exception.id} className="space-y-3 py-3">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0"><strong className="block truncate text-sm">{exception.title}</strong><p className="mt-1 text-sm text-muted">{serviceExceptionSeverityLabel(exception.severity)} · {exception.evidenceRefs.length} 项证据 · {exception.history.length} 条记录</p></div>
                  <span className="management-status" data-tone={exception.severity === 'critical' || exception.severity === 'high' ? 'danger' : exception.status === 'closed' ? 'muted' : 'warning'}>{serviceExceptionStatusLabel(exception.status)}</span>
                </div>
                <div className="flex flex-wrap gap-2">
                  {exception.status === 'open' ? <button type="button" className="management-button-secondary" disabled={props.busy || !responsibleUserId || !actionReason.trim()} onClick={() => act(exception, 'assign', { responsibleUserId })}>分配负责人</button> : null}
                  {['assigned', 'waiting_customer', 'waiting_manual'].includes(exception.status) ? <button type="button" className="management-button-secondary" disabled={props.busy || !actionReason.trim() || !actionEvidenceRef.trim()} onClick={() => act(exception, 'resolve')}>提交处理结果</button> : null}
                  {exception.status === 'assigned' ? <button type="button" className="management-button-secondary" disabled={props.busy || !actionReason.trim()} onClick={() => act(exception, 'wait', { waitingFor: 'waiting_customer' })}>等待客户</button> : null}
                  {exception.status === 'assigned' ? <button type="button" className="management-button-secondary" disabled={props.busy || !actionReason.trim()} onClick={() => act(exception, 'wait', { waitingFor: 'waiting_manual' })}>等待人工处理</button> : null}
                  {exception.status === 'resolved' ? <button type="button" className="management-button-primary" disabled={props.busy || !actionReason.trim()} onClick={() => act(exception, 'review')}>确认处理结果</button> : null}
                  {exception.status === 'resolved' && !exception.reviewRequired ? <button type="button" className="management-button-danger" disabled={props.busy || !actionReason.trim()} onClick={() => act(exception, 'close')}>关闭异常</button> : null}
                  {exception.status === 'reviewed' ? <button type="button" className="management-button-danger" disabled={props.busy || !actionReason.trim()} onClick={() => act(exception, 'close')}>关闭异常</button> : null}
                  {['resolved', 'reviewed', 'closed'].includes(exception.status) ? <button type="button" className="management-button-secondary" disabled={props.busy || !actionReason.trim() || !actionEvidenceRef.trim()} onClick={() => act(exception, 'reopen')}>重新打开</button> : null}
                </div>
              </div>
            ))}
          </div>
        </>
      ) : <Empty text="当前没有异常事项" />}
    </div>
  );
}

function AssignmentForm(props: Parameters<typeof WorkspaceContent>[0] & { customer: OperationCustomer }) {
  const available = props.snapshot.team;
  const [responsibleUserId, setResponsibleUserId] = useState(props.customer.responsibleUserId || '');
  const [collaboratorUserIds, setCollaborators] = useState(props.customer.collaboratorUserIds);
  const [reason, setReason] = useState('');
  useEffect(() => {
    setResponsibleUserId(props.customer.responsibleUserId || '');
    setCollaborators(props.customer.collaboratorUserIds);
    setReason('');
  }, [props.customer.enterpriseId, props.customer.operationVersion]);
  return (
    <div className="space-y-4 pt-4">
      <Field label="负责人"><select data-field="responsible-user" value={responsibleUserId} onChange={(event) => setResponsibleUserId(event.target.value)}><option value="">请选择</option>{available.map((member) => <option key={member.userId} value={member.userId}>{member.name}</option>)}</select></Field>
      <div><p className="text-xs font-medium text-slate-600">协作人员</p><div className="mt-2 grid grid-cols-2 gap-2">{available.filter((member) => member.userId !== responsibleUserId).map((member) => <label key={member.userId} className="flex items-center gap-2 text-sm"><input type="checkbox" checked={collaboratorUserIds.includes(member.userId)} onChange={(event) => setCollaborators(event.target.checked ? [...collaboratorUserIds, member.userId] : collaboratorUserIds.filter((id) => id !== member.userId))} />{member.name}</label>)}</div></div>
      <Field label="调整原因"><textarea data-field="assignment-reason" rows={3} value={reason} onChange={(event) => setReason(event.target.value)} /></Field>
      <ActionButton disabled={props.busy || !responsibleUserId || !reason.trim()} onClick={() => props.run(() => updateEnterpriseAssignment({
        enterpriseId: props.customer.enterpriseId,
        responsibleUserId,
        collaboratorUserIds,
        effectiveAt: new Date().toISOString(),
        reason,
        version: props.customer.operationVersion
      }), '负责人已更新并立即生效。')}>保存分配</ActionButton>
    </div>
  );
}

function ServiceProfileForm(props: Parameters<typeof WorkspaceContent>[0] & { customer: OperationCustomer; section: 'materials' | 'progress' }) {
  const current = props.customer.servicePeriod;
  const [period, setPeriod] = useState(current?.period || new Date().toISOString().slice(0, 7));
  const [startAt, setStartAt] = useState(current?.startAt || '');
  const [endAt, setEndAt] = useState(current?.endAt || '');
  const [serviceCadence, setServiceCadence] = useState(props.customer.serviceCadence);
  const [planStatus, setPlanStatus] = useState(props.customer.planStatus);
  const [filingRequired, setFilingRequired] = useState(props.customer.filingRequired);
  const [materialChecklist, setMaterials] = useState<MaterialItem[]>(props.customer.materialChecklist);
  const [newMaterial, setNewMaterial] = useState('');
  useEffect(() => {
    setPeriod(props.customer.servicePeriod?.period || new Date().toISOString().slice(0, 7));
    setStartAt(props.customer.servicePeriod?.startAt || '');
    setEndAt(props.customer.servicePeriod?.endAt || '');
    setServiceCadence(props.customer.serviceCadence);
    setPlanStatus(props.customer.planStatus);
    setFilingRequired(props.customer.filingRequired);
    setMaterials(props.customer.materialChecklist);
  }, [props.customer.enterpriseId, props.customer.operationVersion]);
  return (
    <div className="space-y-4 pt-4">
      {props.section === 'progress' ? <>
        <div className="grid gap-3 sm:grid-cols-3"><Field label="服务期间"><input type="month" value={period} onChange={(event) => setPeriod(event.target.value)} /></Field><Field label="开始"><input type="date" value={startAt} onChange={(event) => setStartAt(event.target.value)} /></Field><Field label="结束"><input type="date" value={endAt} onChange={(event) => setEndAt(event.target.value)} /></Field></div>
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="服务频率"><select value={serviceCadence} onChange={(event) => setServiceCadence(event.target.value as OperationCustomer['serviceCadence'])}><option value="monthly">月度</option><option value="quarterly">季度</option><option value="annual">年度</option><option value="ad_hoc">临时服务</option></select></Field>
          <Field label="计划状态"><select value={planStatus} onChange={(event) => setPlanStatus(event.target.value as OperationCustomer['planStatus'])}><option value="draft">计划草稿</option><option value="collecting_materials">收集资料</option><option value="ready">可以处理</option><option value="processing">处理中</option><option value="completed">已完成</option><option value="archived">已归档</option></select></Field>
          <label className="flex min-h-10 items-center gap-2 self-end rounded-md border border-line px-3 text-sm"><input type="checkbox" checked={filingRequired} onChange={(event) => setFilingRequired(event.target.checked)} />本期需要申报</label>
        </div>
      </> : <>
        <div><p className="text-sm font-medium text-slate-700">本期资料清单</p><div className="mt-2 divide-y divide-line border-y border-line">{materialChecklist.map((item, index) => <div key={item.code} className="flex items-center gap-3 py-2"><span className="min-w-0 flex-1 truncate text-sm">{item.label}</span><select value={item.status} onChange={(event) => setMaterials(materialChecklist.map((row, rowIndex) => rowIndex === index ? { ...row, status: event.target.value as MaterialItem['status'] } : row))}><option value="missing">缺失</option><option value="received">已收到</option><option value="pending_verification">待核验</option><option value="rejected">退回补充</option><option value="archived">已归档</option><option value="not_required">不适用</option></select><button type="button" className="management-button-danger min-h-8 px-2" onClick={() => setMaterials(materialChecklist.filter((_, rowIndex) => rowIndex !== index))}>删除</button></div>)}</div></div>
        <div className="flex gap-2"><input className="min-w-0 flex-1 rounded-md border border-line px-3 py-2 text-sm" value={newMaterial} onChange={(event) => setNewMaterial(event.target.value)} placeholder="资料名称" /><button type="button" className="rounded-md border border-line px-3 text-sm" onClick={() => { if (!newMaterial.trim()) return; setMaterials([...materialChecklist, { code: `material_${Date.now()}`, label: newMaterial.trim(), status: 'missing' }]); setNewMaterial(''); }}>添加</button></div>
      </>}
      <ActionButton disabled={props.busy || !period || !startAt || !endAt} onClick={() => props.run(() => updateEnterpriseServiceProfile({ enterpriseId: props.customer.enterpriseId, version: props.customer.operationVersion, servicePeriod: { period, startAt, endAt }, dueAt: null, serviceCadence, planStatus, filingRequired, materialChecklist }), props.section === 'materials' ? '资料清单已保存。' : '服务进度已保存。')}>{props.section === 'materials' ? '保存资料清单' : '保存服务进度'}</ActionButton>
    </div>
  );
}

function TeamWorkspace(props: Parameters<typeof WorkspaceContent>[0]) {
  const [showCreate, setShowCreate] = useState(false);
  const [accounts, setAccounts] = useState<ManagedAccount[]>([]);
  const [lifecycleAccounts, setLifecycleAccounts] = useState<LifecycleAccount[]>([]);
  const [transfers, setTransfers] = useState<ResponsibilityTransfer[]>([]);
  const [accountsLoading, setAccountsLoading] = useState(true);
  const [accountsError, setAccountsError] = useState('');
  const [resetTarget, setResetTarget] = useState<ManagedAccount>();
  const [lifecycleTarget, setLifecycleTarget] = useState<{
    account: LifecycleAccount;
    action: 'disable' | 'restore' | 'request_deletion' | 'cancel_deletion';
  }>();
  const [transferOpen, setTransferOpen] = useState(false);
  const [lifecycleBusy, setLifecycleBusy] = useState('');

  const loadAccounts = useCallback(async () => {
    setAccountsLoading(true);
    setAccountsError('');
    try {
      const [managed, lifecycle, transferRows] = await Promise.all([
        loadManagedAccounts(),
        loadLifecycleAccounts(),
        loadResponsibilityTransfers()
      ]);
      setAccounts(managed);
      setLifecycleAccounts(lifecycle);
      setTransfers(transferRows);
    } catch (cause) {
      setAccounts([]);
      setLifecycleAccounts([]);
      setTransfers([]);
      setAccountsError(messageOf(cause));
    } finally {
      setAccountsLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAccounts();
  }, [loadAccounts]);

  return (
    <div className="management-workspace">
      <section className="management-panel">
        <div className="management-section-header">
          <div><h3>团队负荷</h3><p>按客户、待办和风险查看当前分配</p></div>
          <button type="button" className="management-button-secondary" onClick={() => setShowCreate(!showCreate)}>
            {showCreate ? '收起新增' : '新增成员'}
          </button>
        </div>
        {showCreate ? <div className="management-inline-form"><CreateMemberForm {...props} onDone={() => setShowCreate(false)} /></div> : null}
        <div className="management-data-grid">
          {props.snapshot.team.map((member) => (
            <div key={member.userId} className="grid grid-cols-2 gap-3 px-4 py-3 text-sm md:grid-cols-[minmax(120px,1fr)_100px_80px_80px_80px_80px_minmax(260px,auto)]">
              <strong>{member.name}</strong>
              <span>{member.positionLabel || '成员'}</span>
              <span>客户 {member.assignedCustomerCount}</span>
              <span>待办 {member.openTaskCount}</span>
              <span>逾期 {member.overdueTaskCount}</span>
              <span>风险 {member.riskCount}</span>
              {(() => {
                const account = lifecycleAccounts.find((item) => item.id === member.userId);
                const managed = accounts.find((item) => item.id === member.userId);
                if (!account) return <span className="text-muted">{accountsLoading ? '账号信息读取中…' : '账号信息暂不可用'}</span>;
                const responsibilityTotal = account.responsibilities.customers + account.responsibilities.tickets + account.responsibilities.businessCases + account.responsibilities.pendingApprovals;
                return <div className="flex flex-wrap justify-end gap-2" aria-label="人员账号操作">
                  {managed ? <button type="button" className="management-button-secondary" onClick={() => setResetTarget(managed)}>重置密码</button> : null}
                  <button type="button" className="management-button-secondary" onClick={() => setTransferOpen(true)}>转移责任</button>
                  {account.lifecycle.state === 'active' ? <button type="button" className="management-button-secondary" onClick={() => setLifecycleTarget({ account, action: 'disable' })}>停用账号</button> : null}
                  {account.lifecycle.state === 'disabled' ? <button type="button" className="management-button-secondary" onClick={() => setLifecycleTarget({ account, action: 'restore' })}>恢复账号</button> : null}
                  {account.lifecycle.state === 'pending_deletion' ? <button type="button" className="management-button-primary" onClick={() => setLifecycleTarget({ account, action: 'cancel_deletion' })}>撤销删除</button> : account.lifecycle.state !== 'anonymized' ? <button type="button" className="management-button-danger" onClick={() => responsibilityTotal > 0 ? setTransferOpen(true) : setLifecycleTarget({ account, action: 'request_deletion' })}>删除人员</button> : null}
                </div>;
              })()}
            </div>
          ))}
          {!props.snapshot.team.length ? <Empty text="暂无团队成员" /> : null}
        </div>
      </section>

      <section className="management-panel">
        <div className="management-section-header">
          <div>
            <h3>账号与责任</h3>
            <p>关停账号前先转移当前客户和待办，历史经办记录不会被改写</p>
          </div>
          <div className="flex flex-wrap gap-2">
            <button type="button" onClick={() => setTransferOpen(true)} className="management-button-primary">
              转移责任
            </button>
            <button type="button" disabled={accountsLoading} onClick={() => void loadAccounts()} className="management-button-secondary">
              重新加载
            </button>
          </div>
        </div>
        {accountsLoading ? (
          <Empty text="正在加载可管理账号…" />
        ) : accountsError ? (
          <div className="grid gap-3 px-4 py-5">
            <div className="management-alert" data-tone="danger">{accountsError}</div>
            <button type="button" onClick={() => void loadAccounts()} className="management-button-secondary justify-self-start">重新加载</button>
          </div>
        ) : lifecycleAccounts.length ? (
          <div className="management-data-grid">
            <div className="hidden grid-cols-[minmax(130px,1.1fr)_minmax(120px,1fr)_100px_minmax(170px,1.2fr)_minmax(240px,auto)] gap-3 bg-canvas px-4 py-3 text-xs font-medium text-muted lg:grid">
              <span>成员</span><span>登录账号</span><span>状态</span><span>当前责任</span><span>操作</span>
            </div>
            {lifecycleAccounts.map((account) => {
              const managedAccount = accounts.find((item) => item.id === account.id);
              const responsibilityTotal = account.responsibilities.customers
                + account.responsibilities.tickets
                + account.responsibilities.businessCases
                + account.responsibilities.pendingApprovals;
              return (
              <div key={account.id} className="grid gap-2 border-t border-line px-4 py-3 text-sm lg:grid-cols-[minmax(130px,1.1fr)_minmax(120px,1fr)_100px_minmax(170px,1.2fr)_minmax(240px,auto)] lg:items-center lg:gap-3">
                <span className="min-w-0">
                  <strong className="block truncate text-ink">{account.name}</strong>
                  <small className="text-muted">{managedAccount ? managedAccountRoleLabel(managedAccount) : account.roleLabel || '成员'}</small>
                </span>
                <span className="truncate text-muted">{account.username}</span>
                <LifecycleStateBadge state={account.lifecycle.state} />
                <span className="text-muted">
                  客户 {account.responsibilities.customers} · 待办 {account.responsibilities.tickets + account.responsibilities.businessCases}
                  {account.responsibilities.pendingApprovals ? ` · 审批 ${account.responsibilities.pendingApprovals}` : ''}
                </span>
                <div className="flex flex-wrap justify-start gap-2 lg:justify-end">
                  {managedAccount ? (
                    <button type="button" onClick={() => setResetTarget(managedAccount)} className="management-button-secondary">
                      重置密码
                    </button>
                  ) : null}
                  {account.lifecycle.state === 'active' ? (
                    <button type="button" onClick={() => setLifecycleTarget({ account, action: 'disable' })} className="management-button-secondary">
                      关停账号
                    </button>
                  ) : account.lifecycle.state === 'disabled' ? (
                    <button type="button" onClick={() => setLifecycleTarget({ account, action: 'restore' })} className="management-button-secondary">
                      恢复账号
                    </button>
                  ) : null}
                  {account.lifecycle.state === 'pending_deletion' ? (
                    <button type="button" onClick={() => setLifecycleTarget({ account, action: 'cancel_deletion' })} className="management-button-primary">
                      撤销删除
                    </button>
                  ) : account.lifecycle.state !== 'anonymized' ? (
                    <button
                      type="button"
                      disabled={responsibilityTotal > 0}
                      title={responsibilityTotal > 0 ? '请先转移当前责任' : undefined}
                      onClick={() => setLifecycleTarget({ account, action: 'request_deletion' })}
                      className="management-button-danger"
                    >
                      申请删除
                    </button>
                  ) : null}
                </div>
              </div>
              );
            })}
          </div>
        ) : (
          <Empty text="当前没有可管理账号" />
        )}
      </section>

      <section className="management-panel">
        <div className="management-section-header">
          <div><h3>责任转移记录</h3><p>高风险转移需接收人确认，并在生效前再次确认</p></div>
        </div>
        {transfers.length ? (
          <div className="management-data-grid">
            {transfers.map((transfer) => (
              <div key={transfer.id} className="grid gap-3 border-t border-line px-4 py-3 text-sm lg:grid-cols-[minmax(200px,1fr)_120px_150px_minmax(180px,auto)] lg:items-center">
                <span className="min-w-0">
                  <strong className="block truncate text-ink">{transfer.sourceName || transfer.sourceUserId} → {transfer.targetName || transfer.targetUserId}</strong>
                  <small className="text-muted">客户 {transfer.customerCount} · 待办 {transfer.openItemCount} · {transfer.reason}</small>
                </span>
                <StatusBadge
                  value={transfer.riskLevel === 'high' ? '高风险' : '普通'}
                  tone={transfer.riskLevel === 'high' ? 'warning' : 'muted'}
                />
                <span className="text-muted">{transferStatusLabel(transfer.status)}</span>
                <div className="flex flex-wrap justify-start gap-2 lg:justify-end">
                  {transfer.status === 'pending_receiver' && transfer.targetUserId === props.bootstrap.currentUser.id ? (
                    <button
                      type="button"
                      disabled={Boolean(lifecycleBusy)}
                      className="management-button-primary"
                      onClick={() => void actOnTransfer(transfer, 'receiver_confirm')}
                    >
                      确认接收
                    </button>
                  ) : null}
                  {transfer.status === 'pending_review' ? (
                    <>
                      <button
                        type="button"
                        disabled={Boolean(lifecycleBusy)}
                        className="management-button-primary"
                        onClick={() => void actOnTransfer(transfer, 'review', true)}
                      >
                        审核通过
                      </button>
                      <button
                        type="button"
                        disabled={Boolean(lifecycleBusy)}
                        className="management-button-danger"
                        onClick={() => void actOnTransfer(transfer, 'review', false)}
                      >
                        驳回
                      </button>
                    </>
                  ) : null}
                  {transfer.status === 'partially_failed' ? (
                    <button
                      type="button"
                      disabled={Boolean(lifecycleBusy)}
                      className="management-button-secondary"
                      onClick={() => void actOnTransfer(transfer, 'retry')}
                    >
                      重试失败项
                    </button>
                  ) : null}
                </div>
              </div>
            ))}
          </div>
        ) : <Empty text="暂无责任转移记录" />}
      </section>

      {resetTarget ? (
        <PasswordResetDialog
          account={resetTarget}
          onClose={() => setResetTarget(undefined)}
          onReset={({ account }) => {
            setAccounts((current) => current.map((item) => item.id === account.id ? account : item));
          }}
        />
      ) : null}
      {lifecycleTarget ? (
        <AccountLifecycleDialog
          target={lifecycleTarget}
          busy={lifecycleBusy === `account:${lifecycleTarget.account.id}`}
          onClose={() => setLifecycleTarget(undefined)}
          onConfirm={async (reason) => {
            const key = `account:${lifecycleTarget.account.id}`;
            setLifecycleBusy(key);
            setAccountsError('');
            try {
              await transitionLifecycleAccount({
                userId: lifecycleTarget.account.id,
                action: lifecycleTarget.action,
                reason,
                version: lifecycleTarget.account.lifecycle.version
              });
              setLifecycleTarget(undefined);
              await loadAccounts();
            } catch (cause) {
              setAccountsError(messageOf(cause));
            } finally {
              setLifecycleBusy('');
            }
          }}
        />
      ) : null}
      {transferOpen ? (
        <ResponsibilityTransferDialog
          accounts={lifecycleAccounts}
          busy={lifecycleBusy === 'transfer:create'}
          onClose={() => setTransferOpen(false)}
          onConfirm={async (input) => {
            setLifecycleBusy('transfer:create');
            setAccountsError('');
            try {
              await createResponsibilityTransfer({
                ...input,
                idempotencyKey: globalThis.crypto?.randomUUID?.() || `transfer-${Date.now()}`
              });
              setTransferOpen(false);
              await loadAccounts();
            } catch (cause) {
              setAccountsError(messageOf(cause));
            } finally {
              setLifecycleBusy('');
            }
          }}
        />
      ) : null}
    </div>
  );

  async function actOnTransfer(
    transfer: ResponsibilityTransfer,
    action: 'receiver_confirm' | 'review' | 'retry',
    approved?: boolean
  ) {
    const key = `transfer:${transfer.id}:${action}`;
    setLifecycleBusy(key);
    setAccountsError('');
    try {
      await actOnResponsibilityTransfer({
        batchId: transfer.id,
        action,
        approved,
        comment: action === 'review' ? (approved ? '已核对接收人权限、负荷和未结事项' : '本次责任转移不予通过') : '',
        version: transfer.version
      });
      await loadAccounts();
    } catch (cause) {
      setAccountsError(messageOf(cause));
    } finally {
      setLifecycleBusy('');
    }
  }
}

function OrganizationDataWorkspace(props: Parameters<typeof WorkspaceContent>[0]) {
  const [lifecycle, setLifecycle] = useState<OrganizationLifecycle>();
  const [exports, setExports] = useState<DataExportRequest[]>([]);
  const [cleanupJobs, setCleanupJobs] = useState<CleanupJob[]>([]);
  const [purpose, setPurpose] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const [nextLifecycle, nextExports, nextJobs] = await Promise.all([
        loadOrganizationLifecycle(),
        loadDataExports(),
        loadCleanupJobs()
      ]);
      setLifecycle(nextLifecycle);
      setExports(nextExports);
      setCleanupJobs(nextJobs);
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function run(key: string, action: () => Promise<unknown>, success: string) {
    setBusy(key);
    setError('');
    setNotice('');
    try {
      await action();
      setNotice(success);
      await load();
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setBusy('');
    }
  }

  if (loading && !lifecycle) return <Empty text="正在加载机构数据状态…" />;
  if (error === '当前功能暂未开放。' && !lifecycle) return <SettingsUnavailable title="数据与账号暂未开放" detail="当前不需要配置，不影响客户服务和财税工作。" />;

  return (
    <div className="management-workspace">
      {error ? <Alert tone="error" text={error} onRetry={() => void load()} /> : null}
      {notice ? <Alert tone="success" text={notice} /> : null}
      <section className="management-panel">
        <div className="management-section-header">
          <div>
            <h3>机构数据状态</h3>
            <p>查看机构账号、客户和未完成事项的当前状态。</p>
          </div>
        </div>
        {lifecycle ? (
          <div className="grid gap-3 p-4 sm:grid-cols-2 xl:grid-cols-4">
            <Fact label="机构状态" value={organizationLifecycleLabel(lifecycle.state)} />
            <Fact label="企业客户" value={`${lifecycle.impact.customers} 家`} />
            <Fact label="机构成员" value={`${lifecycle.impact.members} 名`} />
            <Fact label="未结任务" value={`${lifecycle.impact.openTasks} 项`} />
            {lifecycle.deleteAfter ? (
              <div className="sm:col-span-2 xl:col-span-4">
                <div className="management-alert" data-tone="danger">
                  数据恢复窗口截至 {formatLifecycleDate(lifecycle.deleteAfter)}。到期后账号身份信息将匿名化；正式账务事实、审批与操作记录按保留规则封存。
                </div>
              </div>
            ) : null}
          </div>
        ) : <Empty text="机构状态暂不可用" />}
      </section>

      <section className="management-panel">
        <div className="management-section-header">
          <div>
            <h3>数据导出</h3>
            <p>平台只能看到导出状态，不能预览或下载机构内容</p>
          </div>
        </div>
        <div className="grid gap-3 border-b border-line p-4 lg:grid-cols-[minmax(260px,1fr)_auto]">
          <label className="text-sm font-medium text-ink">
            导出用途
            <select
              value={purpose}
              onChange={(event) => setPurpose(event.target.value)}
              className="mt-2 h-10 w-full rounded-md border border-line px-3 text-sm"
            >
              <option value="">请选择用途</option>
              <option value="机构内部留档">机构内部留档</option>
              <option value="迁移到其他系统">迁移到其他系统</option>
              <option value="停止使用前备份">停止使用前备份</option>
              <option value="审计或监管检查">审计或监管检查</option>
            </select>
          </label>
          <button
            type="button"
            disabled={Boolean(busy) || !purpose.trim()}
            onClick={() => void run(
              'export:create',
              () => requestDataExport({
                purpose: purpose.trim(),
                scope: ['accounts', 'enterprises', 'account_lifecycle']
              }).then(() => setPurpose('')),
              '导出申请已创建。'
            )}
            className="management-button-primary self-end"
          >
            {busy === 'export:create' ? '正在生成…' : '导出账号与客户清单'}
          </button>
        </div>
        {exports.length ? (
          <div className="management-data-grid">
            {exports.map((item) => (
              <div key={item.id} className="grid gap-3 border-t border-line px-4 py-3 text-sm lg:grid-cols-[minmax(220px,1fr)_120px_150px_minmax(180px,auto)] lg:items-center">
                <span className="min-w-0">
                  <strong className="block truncate text-ink">{item.purpose || '数据导出'}</strong>
                  <small className="text-muted">{item.scope?.map(exportScopeLabel).join('、') || '范围由申请人指定'}</small>
                </span>
                <StatusBadge value={exportStatusLabel(item.status)} tone={item.status === 'failed' ? 'warning' : item.status === 'ready' ? 'success' : 'muted'} />
                <span className="text-muted">{item.byteSize ? `${Math.ceil(item.byteSize / 1024)} KB` : item.approvalRequired ? '需再次确认' : '等待生成'}</span>
                <div className="flex flex-wrap justify-start gap-2 lg:justify-end">
                  {item.status === 'pending_approval' ? (
                    <>
                      <button
                        type="button"
                        disabled={Boolean(busy)}
                        onClick={() => void run(
                          `export:approve:${item.id}`,
                          () => reviewDataExport({ requestId: item.id, approved: true, comment: '用途和导出范围已核对' }),
                          '导出申请已批准。'
                        )}
                        className="management-button-primary"
                      >
                        批准
                      </button>
                      <button
                        type="button"
                        disabled={Boolean(busy)}
                        onClick={() => void run(
                          `export:reject:${item.id}`,
                          () => reviewDataExport({ requestId: item.id, approved: false, comment: '导出用途或范围不符合要求' }),
                          '导出申请已驳回。'
                        )}
                        className="management-button-danger"
                      >
                        驳回
                      </button>
                    </>
                  ) : null}
                  {item.status === 'ready' ? (
                    <button
                      type="button"
                      disabled={Boolean(busy)}
                      onClick={() => void run(
                        `export:download:${item.id}`,
                        () => downloadDataExport(item.id),
                        '导出文件已下载并完成完整性校验。'
                      )}
                      className="management-button-secondary"
                    >
                      下载
                    </button>
                  ) : null}
                </div>
              </div>
            ))}
          </div>
        ) : <Empty text="暂无导出记录" />}
      </section>

      <section className="management-panel">
        <div className="management-section-header">
          <div><h3>数据清理记录</h3><p>仅展示当前机构的状态和证据摘要，不展示敏感内容</p></div>
        </div>
        {cleanupJobs.length ? (
          <div className="management-data-grid">
            {cleanupJobs.map((job) => (
              <div key={job.id} className="grid gap-2 border-t border-line px-4 py-3 text-sm md:grid-cols-4">
                <span>{cleanupTargetLabel(job.targetType)}</span>
                <span className="text-muted">{cleanupStatusLabel(job.status)}</span>
                <span className="text-muted">{job.itemCompleted}/{job.itemTotal} 项</span>
                <code className="truncate text-xs text-muted">{job.evidenceDigest || '等待生成证据摘要'}</code>
              </div>
            ))}
          </div>
        ) : <Empty text="暂无数据清理记录" />}
      </section>
    </div>
  );
}

function AccountLifecycleDialog({
  target,
  busy,
  onClose,
  onConfirm
}: {
  target: {
    account: LifecycleAccount;
    action: 'disable' | 'restore' | 'request_deletion' | 'cancel_deletion';
  };
  busy: boolean;
  onClose: () => void;
  onConfirm: (reason: string) => Promise<void>;
}) {
  const [reason, setReason] = useState('');
  const deleting = target.action === 'request_deletion';
  return (
    <dialog open aria-labelledby="account-lifecycle-title" className="fixed inset-0 z-50 m-0 flex h-screen w-screen max-w-none items-center justify-center border-0 bg-slate-950/30 p-4">
      <section className="w-full max-w-lg overflow-hidden rounded-lg border border-line bg-white shadow-xl">
        <header className="border-b border-line px-5 py-4">
          <p className="text-xs font-semibold text-muted">账号状态</p>
          <h2 id="account-lifecycle-title" className="mt-1 text-lg font-semibold text-ink">
            {accountActionLabel(target.action)}“{target.account.name}”
          </h2>
        </header>
        <div className="grid gap-4 px-5 py-4">
          <div className="rounded-md border border-line bg-canvas px-3 py-3 text-sm leading-6 text-muted">
            {deleting
              ? '账号将立即停止登录，并进入 7 天恢复窗口。到期后只匿名化身份信息，历史经办、审批、正式账务和操作记录不会被删除或改写。'
              : target.action === 'disable'
                ? '账号将立即停止登录，当前会话会被撤销；业务数据和历史责任记录不变。'
                : '本操作会记录操作人、原因和状态变化，并保留完整操作记录。'}
          </div>
          <label className="text-sm font-medium text-ink">
            操作原因
            <textarea
              autoFocus
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              rows={3}
              className="mt-2 w-full rounded-md border border-line px-3 py-2 text-sm"
              placeholder="请填写真实原因"
            />
          </label>
        </div>
        <footer className="flex justify-end gap-2 border-t border-line bg-canvas px-5 py-4">
          <button type="button" disabled={busy} onClick={onClose} className="management-button-secondary">取消</button>
          <button
            type="button"
            disabled={busy || !reason.trim()}
            onClick={() => void onConfirm(reason.trim())}
            className={deleting ? 'management-button-danger' : 'management-button-primary'}
          >
            {busy ? '正在提交…' : accountActionConfirmLabel(target.action)}
          </button>
        </footer>
      </section>
    </dialog>
  );
}

function ResponsibilityTransferDialog({
  accounts,
  busy,
  onClose,
  onConfirm
}: {
  accounts: LifecycleAccount[];
  busy: boolean;
  onClose: () => void;
  onConfirm: (input: { sourceUserId: string; targetUserId: string; reason: string }) => Promise<void>;
}) {
  const [sourceUserId, setSourceUserId] = useState('');
  const [targetUserId, setTargetUserId] = useState('');
  const [reason, setReason] = useState('');
  const source = accounts.find((item) => item.id === sourceUserId);
  const eligibleTargets = accounts.filter((item) => (
    item.id !== sourceUserId
    && item.lifecycle.state === 'active'
    && item.roles.some((role) => ['finance_operator', 'organization_admin', 'organization_owner'].includes(role))
  ));
  return (
    <dialog open aria-labelledby="responsibility-transfer-title" className="fixed inset-0 z-50 m-0 flex h-screen w-screen max-w-none items-center justify-center border-0 bg-slate-950/30 p-4">
      <section className="w-full max-w-xl overflow-hidden rounded-lg border border-line bg-white shadow-xl">
        <header className="border-b border-line px-5 py-4">
          <p className="text-xs font-semibold text-muted">成员离岗与责任调整</p>
          <h2 id="responsibility-transfer-title" className="mt-1 text-lg font-semibold text-ink">转移当前责任</h2>
        </header>
        <div className="grid gap-4 px-5 py-4">
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="text-sm font-medium text-ink">
              原负责人
              <select value={sourceUserId} onChange={(event) => { setSourceUserId(event.target.value); setTargetUserId(''); }} className="mt-2 h-10 w-full rounded-md border border-line px-3">
                <option value="">请选择</option>
                {accounts.filter((item) => item.responsibilities.customers + item.responsibilities.tickets + item.responsibilities.businessCases + item.responsibilities.pendingApprovals > 0)
                  .map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
              </select>
            </label>
            <label className="text-sm font-medium text-ink">
              新负责人
              <select value={targetUserId} onChange={(event) => setTargetUserId(event.target.value)} className="mt-2 h-10 w-full rounded-md border border-line px-3">
                <option value="">请选择</option>
                {eligibleTargets.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
              </select>
            </label>
          </div>
          {source ? (
            <div className="rounded-md border border-line bg-canvas px-3 py-3 text-sm text-muted">
              将检查并转移：客户 {source.responsibilities.customers}、工单 {source.responsibilities.tickets}、未结业务 {source.responsibilities.businessCases}。
              审批历史不会改写。达到阈值或包含审核/执行事项时，将自动升级为高风险审批。
            </div>
          ) : null}
          <label className="text-sm font-medium text-ink">
            转移原因
            <textarea value={reason} onChange={(event) => setReason(event.target.value)} rows={3} className="mt-2 w-full rounded-md border border-line px-3 py-2" placeholder="例如：原会计离职，转交本期未结客户" />
          </label>
        </div>
        <footer className="flex justify-end gap-2 border-t border-line bg-canvas px-5 py-4">
          <button type="button" disabled={busy} onClick={onClose} className="management-button-secondary">取消</button>
          <button
            type="button"
            disabled={busy || !sourceUserId || !targetUserId || !reason.trim()}
            onClick={() => void onConfirm({ sourceUserId, targetUserId, reason: reason.trim() })}
            className="management-button-primary"
          >
            {busy ? '正在检查…' : '检查风险并提交'}
          </button>
        </footer>
      </section>
    </dialog>
  );
}

function RiskWorkspace({ snapshot, onSelect }: { snapshot: OrganizationOperationsSnapshot; onSelect: (id: string) => void }) {
  const rows = snapshot.customers.filter((item) => item.riskCount > 0 || item.overdueTaskCount > 0 || item.blockedBy.length > 0);
  const exceptions = snapshot.customers.flatMap((customer) => customer.serviceExceptions
    .filter((item) => item.status !== 'closed')
    .map((item) => ({ customer, exception: item })));
  return (
    <div className="management-workspace">
      <section className="management-panel">
        <div className="management-section-header"><div><h3>异常事项</h3><p>集中处理需要分配、补充证据或确认结果的业务异常</p></div></div>
        {exceptions.length ? <div className="management-data-grid">{exceptions.map(({ customer, exception }) => <button key={exception.id} type="button" className="management-customer-row" onClick={() => onSelect(customer.enterpriseId)}><span className="min-w-0"><strong>{exception.title}</strong><small>{customer.name} · {serviceExceptionStatusLabel(exception.status)}</small></span><span>{serviceExceptionSeverityLabel(exception.severity)}</span></button>)}</div> : <Empty text="当前没有未关闭异常" />}
      </section>
      {rows.length ? <section className="management-panel"><div className="management-section-header"><div><h3>风险客户</h3><p>存在任务风险、阻塞或资料缺失的客户</p></div></div><CustomerRows customers={rows} onSelect={onSelect} /></section> : null}
    </div>
  );
}

function ApprovalWorkspace({ onOpen }: { onOpen: (destination: { workspace: 'customers' | 'data'; enterpriseId: string }) => void }) {
  const [items, setItems] = useState<Awaited<ReturnType<typeof loadUnifiedApprovals>>['items']>([]);
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [error, setError] = useState('');
  const load = useCallback(async () => {
    setState('loading');
    try {
      const result = await loadUnifiedApprovals({ page: 1, pageSize: 50 });
      setItems(result.items || []);
      setState('ready');
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '审批事项加载失败');
      setState('error');
    }
  }, []);
  useEffect(() => { void load(); }, [load]);
  if (state === 'loading') return <Empty text="正在加载审批事项" />;
  if (state === 'error') return <Alert tone="error" text={error} onRetry={() => void load()} />;
  return (
    <section className="management-panel" data-testid="unified-approval-queue">
      <div className="management-section-header">
        <div><h3>统一审批入口</h3><p>这里只汇总待办；核对证据和审批仍在对应业务详情中完成</p></div>
      </div>
      {items.length ? <div className="management-data-grid divide-y divide-line">{items.map((item) => (
        <button
          key={`${item.sourceType}:${item.id}`}
          type="button"
          className="grid w-full gap-2 px-4 py-4 text-left text-sm hover:bg-surface md:grid-cols-[minmax(0,1.4fr)_160px_160px_auto] md:items-center"
          onClick={() => onOpen(item.destination)}
        >
          <span><strong className="block text-ink">{item.title}</strong><span className="mt-1 block text-muted">{item.sourceType === 'accounting_execution' ? '正式账务办理' : '业务办理'} · 进入详情核对</span></span>
          <span className="management-status" data-tone={item.status.includes('reject') ? 'danger' : item.status.includes('pending') ? 'warning' : undefined}>{approvalStatusLabel(item.status)}</span>
          <span className="truncate text-muted">{item.enterpriseId}</span>
          <span className="text-blue-600">查看业务详情</span>
        </button>
      ))}</div> : <Empty text="当前没有审批事项" />}
    </section>
  );
}

function MemoryGovernanceWorkspace() {
  const [rows, setRows] = useState<GovernedMemoryAccount[]>([]);
  const [selected, setSelected] = useState<GovernedMemoryAccount | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'unavailable' | 'error'>('loading');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState('');
  const load = useCallback(async () => {
    setState('loading');
    setError('');
    try {
      const runtime = await loadAgencyRuntimeInfo();
      if (runtime.storage.toLowerCase().startsWith('postgres')) {
        setRows([]);
        setSelected(null);
        setState('unavailable');
        return;
      }
      const result = await loadOrganizationMemories({ page: 1, pageSize: 50, query });
      setRows(result.items);
      setSelected((current) => result.items.find((item) => item.userId === current?.userId) || result.items[0] || null);
      setState('ready');
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '客户沟通偏好加载失败');
      setState('error');
    }
  }, [query]);
  useEffect(() => { void load(); }, [load]);
  async function save(key: 'city' | 'taxpayerType' | 'industry', value: string) {
    if (!selected || !value.trim()) return;
    setBusy(true); setError(''); setNotice('');
    try {
      await updateGovernedMemory({ userId: selected.userId, enterpriseId: selected.enterpriseId, key, value: value.trim(), version: selected.memory.version });
      setNotice('客户沟通偏好已更新，并已记录本次修改。');
      await load();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '客户沟通偏好更新失败');
    } finally { setBusy(false); }
  }
  async function remove(key: 'city' | 'taxpayerType' | 'industry') {
    if (!selected || !window.confirm(`确认删除“${memoryKeyLabel(key)}”？只会删除该项沟通偏好，不会删除正式账务、审批记录或历史责任链。`)) return;
    setBusy(true); setError(''); setNotice('');
    try {
      await deleteGovernedMemory({ userId: selected.userId, enterpriseId: selected.enterpriseId, key, version: selected.memory.version, confirmationText: '确认删除记忆' });
      setNotice('客户沟通偏好已删除，正式账务与历史责任链未受影响。');
      await load();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '客户沟通偏好删除失败');
    } finally { setBusy(false); }
  }
  return (
    <div className="management-workspace" data-testid="memory-governance-center">
      {notice ? <Alert tone="success" text={notice} /> : null}
      {error ? <Alert tone="error" text={error} onRetry={() => void load()} /> : null}
      <section className="management-panel">
        <div className="management-section-header"><div><h3>客户沟通偏好</h3><p>仅管理客户沟通中的稳定偏好；敏感内容会脱敏，正式账务和历史记录不在此处修改</p></div></div>
        {state === 'loading' ? <Empty text="正在核对功能状态" /> : state === 'unavailable' ? (
          <div className="px-6 py-12 text-center">
            <strong className="text-base font-semibold text-ink">客户沟通偏好暂未开放</strong>
            <p className="mt-2 text-sm text-muted">当前不会读取或修改客户沟通偏好。</p>
          </div>
        ) : (
          <>
            <div className="border-b border-line p-4"><input className="management-input w-full" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索企业客户" /></div>
            {state === 'error' ? null : (
              <div className="management-split-workspace">
                <div className="min-w-0 divide-y divide-line">{rows.map((row) => (
                  <button key={row.userId} type="button" data-visual-role="row" className={`block w-full px-4 py-3 text-left hover:bg-surface ${selected?.userId === row.userId ? 'bg-sky-50' : ''}`} onClick={() => setSelected(row)}>
                    <strong className="block text-sm text-ink">{row.enterpriseName}</strong>
                    <span className="mt-1 block text-sm text-muted">{row.displayName} · {Object.keys(row.memory.profile).length} 项偏好</span>
                  </button>
                ))}{!rows.length ? <Empty text="暂无可维护的客户沟通偏好" /> : null}</div>
                <div className="min-w-0 p-4">{selected ? <MemoryEditor account={selected} busy={busy} onSave={save} onDelete={remove} /> : <Empty text="选择企业客户查看沟通偏好" />}</div>
              </div>
            )}
          </>
        )}
      </section>
    </div>
  );
}

function MemoryEditor({ account, busy, onSave, onDelete }: {
  account: GovernedMemoryAccount;
  busy: boolean;
  onSave: (key: 'city' | 'taxpayerType' | 'industry', value: string) => Promise<void>;
  onDelete: (key: 'city' | 'taxpayerType' | 'industry') => Promise<void>;
}) {
  const [values, setValues] = useState(account.memory.profile);
  useEffect(() => setValues(account.memory.profile), [account]);
  return <div><h3 className="text-lg font-semibold">{account.enterpriseName}</h3><p className="mt-1 text-sm text-muted">最近更新：{account.memory.updatedAt ? formatDate(account.memory.updatedAt) : '尚未维护'}</p><div className="mt-5 grid gap-4">{(['city', 'taxpayerType', 'industry'] as const).map((key) => <div key={key} className="grid gap-2"><label className="text-sm font-medium">{memoryKeyLabel(key)}</label><div className="flex gap-2"><select className="management-input min-w-0 flex-1" value={values[key] || ''} onChange={(event) => setValues((current) => ({ ...current, [key]: event.target.value }))}><option value="">请选择</option>{memoryValueOptions(key, values[key]).map((option) => <option key={option} value={option}>{option}</option>)}</select><button type="button" className="management-button-primary" disabled={busy || !values[key]?.trim()} onClick={() => void onSave(key, values[key] || '')}>保存</button>{account.memory.profile[key] ? <button type="button" className="management-button-secondary text-danger" disabled={busy} onClick={() => void onDelete(key)}>删除</button> : null}</div></div>)}</div><p className="mt-5 border-t border-line pt-4 text-xs leading-5 text-muted">删除只影响该项沟通偏好；客户正式账务、审批记录、办理回执和历史责任人不会被删除。</p></div>;
}

function memoryKeyLabel(key: 'city' | 'taxpayerType' | 'industry') {
  return { city: '所在地区', taxpayerType: '纳税人类型', industry: '所属行业' }[key];
}

function memoryValueOptions(key: 'city' | 'taxpayerType' | 'industry', current?: string) {
  const options = {
    city: ['杭州市', '浙江省内其他地区', '中国大陆其他地区'],
    taxpayerType: ['小规模纳税人', '一般纳税人', '非企业纳税主体'],
    industry: ['商贸零售', '现代服务', '生产制造', '建筑工程', '餐饮住宿', '其他行业']
  }[key];
  return current && !options.includes(current) ? [current, ...options] : options;
}

function approvalStatusLabel(status: string) {
  return ({ draft: '草稿', pending: '待审核', pending_review: '待审核', approved: '已通过', rejected: '已驳回', executing: '办理中', succeeded: '已完成', failed: '办理失败' } as Record<string, string>)[status] || status;
}

function BillingWorkspace(props: Parameters<typeof WorkspaceContent>[0]) {
  return (
    <div className="management-workspace">
      <OrganizationCreditCenter users={props.bootstrap.users} />
      <div className="management-split-workspace">
        <section className="management-panel min-w-0">
          <div className="management-section-header"><h3>客户应收</h3></div>
          <CustomerRows customers={props.snapshot.customers} selectedId={props.selectedCustomer?.enterpriseId} onSelect={props.onSelectCustomer} />
        </section>
        <section className="management-panel min-w-0 p-5">
          {props.selectedCustomer ? <BillingPanel key={props.selectedCustomer.enterpriseId} {...props} customer={props.selectedCustomer} /> : <Empty text="选择客户管理收费" />}
        </section>
      </div>
    </div>
  );
}

function BillingPanel(props: Parameters<typeof WorkspaceContent>[0] & { customer: OperationCustomer }) {
  const contract = props.customer.serviceContract;
  const receivable = props.customer.receivable;
  const [amount, setAmount] = useState(contract ? centsInput(contract.amountCents) : '');
  const [receivableAmount, setReceivableAmount] = useState(receivable ? centsInput(receivable.amountCents) : '');
  const [paymentAmount, setPaymentAmount] = useState('');
  const [dueAt, setDueAt] = useState(receivable?.dueAt || '');
  const period = props.customer.servicePeriod?.period || new Date().toISOString().slice(0, 7);
  return <div className="min-w-0"><h3 className="text-lg font-semibold">{props.customer.name}</h3><div className="mt-4 grid grid-cols-2 gap-3"><Fact label="合同金额" value={contract ? money(contract.amountCents) : '未设置'} /><Fact label="应收" value={receivable ? money(receivable.amountCents) : '未设置'} /><Fact label="已收" value={receivable ? money(receivable.paidCents) : '未设置'} /><Fact label="状态" value={receivable?.status || '未设置'} /></div><div className="mt-5 space-y-3"><Field label="年度合同金额"><input inputMode="decimal" value={amount} onChange={(event) => setAmount(event.target.value)} /></Field><Field label="本期应收"><input inputMode="decimal" value={receivableAmount} onChange={(event) => setReceivableAmount(event.target.value)} /></Field><Field label="应收到期日"><input type="date" value={dueAt} onChange={(event) => setDueAt(event.target.value)} /></Field><ActionButton disabled={props.busy || !amount || !receivableAmount || !dueAt} onClick={() => props.run(() => updateEnterpriseBillingFacts({ enterpriseId: props.customer.enterpriseId, version: props.customer.operationVersion, serviceContract: { contractId: contract?.contractId || `contract_${props.customer.enterpriseId}`, startAt: `${period.slice(0, 4)}-01-01`, endAt: `${period.slice(0, 4)}-12-31`, billingCycle: 'monthly', amountCents: inputCents(amount), status: 'active', renewalDueAt: `${period.slice(0, 4)}-12-15` }, receivable: { receivableId: receivable?.receivableId || `receivable_${props.customer.enterpriseId}_${period}`, period, amountCents: inputCents(receivableAmount), dueAt, status: receivable?.status || 'pending' } }), '合同与应收已保存。')}>保存合同与应收</ActionButton>{receivable ? <><Field label="登记收款"><input inputMode="decimal" value={paymentAmount} onChange={(event) => setPaymentAmount(event.target.value)} /></Field><ActionButton disabled={props.busy || !paymentAmount} onClick={() => props.run(() => updateEnterpriseBillingFacts({ enterpriseId: props.customer.enterpriseId, version: props.customer.operationVersion, payment: { paymentId: `payment_${cryptoId()}`, receivableId: receivable.receivableId, amountCents: inputCents(paymentAmount), paidAt: new Date().toISOString(), method: 'bank_transfer' } }), '收款已登记。')}>登记收款</ActionButton></> : null}</div><div className="mt-5"><h4 className="text-sm font-semibold">收款记录</h4><div className="mt-2 divide-y divide-line">{props.customer.payments.map((payment) => <div key={payment.paymentId} className="flex justify-between py-2 text-sm"><span>{formatDate(payment.paidAt)}</span><span>{money(payment.amountCents)}</span></div>)}{!props.customer.payments.length ? <p className="py-4 text-sm text-muted">暂无收款记录</p> : null}</div></div></div>;
}

function AiWorkspace(props: Parameters<typeof WorkspaceContent>[0]) {
  const agentById = new Map(props.bootstrap.fixedAgents.map((agent) => [agent.id, agent]));
  const toggle = (capability: BusinessCapability) => {
    const agent = capability.linkedAgentIds.map((agentId) => agentById.get(agentId)).find(Boolean);
    if (!agent) return;
    const action = capability.aiEnabled ? '关闭' : '启用';
    const impact = capability.aiEnabled
      ? '关闭后新的事项不会再使用智能建议，进行中的事项仍需人工核对。'
      : '启用后只生成建议、草稿或风险提示，正式结果仍由人工负责。';
    if (!window.confirm(`确认${action}“${capability.name}”？${impact}`)) return;
    void props.run(
      () => updateAgencyAgent(agent.id, !capability.aiEnabled, 'manual_review'),
      capability.aiEnabled ? '智能建议已关闭。' : '智能建议已启用。'
    );
  };
  return (
    <div className="management-workspace">
      <section className="management-panel">
        <div className="management-section-header">
          <div><h3>选择 AI 协助范围</h3><p>AI 只负责准备资料和建议；开票、申报、纳税等正式操作仍会先请您确认。</p></div>
        </div>
        {props.capabilityError ? <div className="border-b border-line px-4 py-3 text-sm text-amber-800">业务服务目录暂时不可用：{props.capabilityError}</div> : null}
        <div className="management-data-grid">
          {props.businessCapabilities.map((capability) => {
            const linkedAgents = capability.linkedAgentIds
              .map((agentId) => agentById.get(agentId))
              .filter((agent): agent is AgencyBootstrap['fixedAgents'][number] => Boolean(agent));
            const isManualOnly = linkedAgents.length === 0;
            const disabled = props.busy
              || (!capability.allowedByPlan && !capability.aiEnabled)
              || (!capability.hasResponsibleHuman && !capability.aiEnabled);
            return (
              <div
                key={capability.id}
                className="grid gap-3 border-t border-line px-4 py-4 text-sm md:grid-cols-[minmax(220px,1.1fr)_minmax(260px,1.5fr)_auto] md:items-center"
              >
                <span className="min-w-0">
                  <strong className="block text-ink">{capability.name}</strong>
                  <small className="mt-1 block text-muted">{capabilityAvailabilityLabel(capability.availability)}</small>
                </span>
                <span className="text-muted">{capabilityReadinessLabel(capability)}</span>
                {isManualOnly ? (
                  <span className="text-sm text-muted">暂不支持 AI 协助</span>
                ) : (
                  <button
                    type="button"
                    className="management-button-secondary"
                    disabled={disabled}
                    title={capabilityActionHint(capability)}
                    onClick={() => toggle(capability)}
                  >
                    {capability.aiEnabled ? '改为人工办理' : '使用 AI 协助'}
                  </button>
                )}
              </div>
            );
          })}
          {!props.businessCapabilities.length ? <Empty text="暂无可用业务服务" /> : null}
        </div>
      </section>
    </div>
  );
}

function CreateMemberForm(props: Parameters<typeof WorkspaceContent>[0] & { onDone: () => void }) {
  const [username, setUsername] = useState(''); const [name, setName] = useState(''); const [password, setPassword] = useState('');
  const [customPassword, setCustomPassword] = useState(false);
  const [credential, setCredential] = useState<AccountCredentialDelivery>();
  const passwordError = password ? getPasswordPolicyError(password) : '';
  async function submit() {
    const result = await props.run(() => createAgencyMember({
      username,
      name,
      initialPassword: customPassword ? password : undefined,
      position: 'accounting',
      positionLabel: '会计'
    }), '成员已新增，可直接登录。');
    const delivery = result?.credentialDelivery || (result?.initialPassword ? {
      username,
      initialPassword: result.initialPassword,
      subjectName: name,
      displayOnce: true as const
    } : undefined);
    if (delivery) setCredential(delivery);
  }
  return <>
    <div className="grid gap-3 rounded-md border border-line p-3 sm:grid-cols-4">
      <Field label="账号"><input value={username} onChange={(event) => setUsername(event.target.value)} /></Field>
      <Field label="姓名"><input value={name} onChange={(event) => setName(event.target.value)} /></Field>
      <div>
        <label className="flex h-10 items-center gap-2 text-sm text-ink"><input type="checkbox" checked={!customPassword} onChange={(event) => { setCustomPassword(!event.target.checked); setPassword(''); }} />系统生成密码</label>
        {customPassword ? <><Field label="初始密码"><input type="password" value={password} autoComplete="new-password" aria-invalid={Boolean(passwordError)} onChange={(event) => setPassword(event.target.value)} /></Field>{passwordError ? <p className="mt-1 text-xs text-red-700">{passwordError}</p> : null}</> : <p className="text-xs text-muted">创建后仅显示一次。</p>}
      </div>
      <ActionButton disabled={props.busy || !username || !name || (customPassword && (!password || Boolean(passwordError)))} onClick={() => void submit()}>新增</ActionButton>
    </div>
    {credential ? <AccountCredentialDeliveryDialog credential={credential} onClose={() => { setCredential(undefined); props.onDone(); }} /> : null}
  </>;
}

function AgencyWecomWorkspace(props: Parameters<typeof WorkspaceContent>[0]) {
  const [connections, setConnections] = useState<AgencyWecomConnection[]>([]);
  const [setupOpen, setSetupOpen] = useState(false);
  const [name, setName] = useState('');
  const [corpId, setCorpId] = useState('');
  const [agentId, setAgentId] = useState('');
  const [secret, setSecret] = useState('');
  const [callback, setCallback] = useState<AgencyWecomCallbackDelivery>();
  const [selectedConnectionId, setSelectedConnectionId] = useState('');
  const [enterpriseId, setEnterpriseId] = useState('');
  const [customerUserId, setCustomerUserId] = useState('');
  const [externalChannelId, setExternalChannelId] = useState('');
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const load = useCallback(async () => {
    try {
      const result = await listAgencyWecomConnections();
      setConnections(result.connections || []);
      setSelectedConnectionId((current) => current || result.connections?.[0]?.id || '');
    } catch (cause) { setError(messageOf(cause)); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  async function createConnection() {
    setBusy('create'); setError(''); setNotice('');
    try {
      const result = await createAgencyWecomConnection({ name, connectionMode: 'self_built_app', corpId, agentId, secret });
      setSecret(''); setCallback(result.callback); setNotice('连接参数已生成，请立即复制到本机构企业微信后台。');
      await load();
    } catch (cause) { setError(messageOf(cause)); } finally { setBusy(''); }
  }
  async function testConnection(connectionId: string) {
    setBusy(`test:${connectionId}`); setError(''); setNotice('');
    try { await testAgencyWecomConnection(connectionId); setNotice('企业微信连接成功。'); await load(); }
    catch (cause) { setError(messageOf(cause)); } finally { setBusy(''); }
  }
  async function bindRoute() {
    setBusy('route'); setError(''); setNotice('');
    try {
      await upsertAgencyWecomRoute({ connectionId: selectedConnectionId, enterpriseId, customerUserId, externalChannelType: 'direct_user', externalChannelId });
      setExternalChannelId(''); setNotice('客户路由已保存为暂停状态，真实消息验收后再启用。');
    } catch (cause) { setError(messageOf(cause)); } finally { setBusy(''); }
  }
  if (error === '当前功能暂未开放。' && !connections.length) {
    return <SettingsUnavailable title="企业微信连接暂未开放" detail="当前不需要配置，不影响其他功能使用。" />;
  }
  return <div className="management-workspace" data-wecom-setup={setupOpen ? 'open' : 'choice'}>
    {error ? <div className="management-alert" data-tone="danger">{error}</div> : null}
    {notice ? <div className="management-alert" data-tone="success">{notice}</div> : null}
    <section className="management-panel">
      <div className="management-section-header"><div><h3>是否需要连接企业微信？</h3><p>连接后可以把客户消息交给本系统处理；暂时不用可以直接跳过。</p></div></div>
      {!connections.length && !setupOpen ? (
        <div className="settings-choice-panel">
          <div><strong>现在不连接也能正常使用其他功能</strong><p>以后需要时，随时可以回来完成连接。</p></div>
          <div className="flex flex-wrap gap-2">
            <button type="button" className="management-button-secondary" onClick={() => props.onWorkspaceChange('settings_home')}>暂不连接</button>
            <button type="button" className="management-button-primary" onClick={() => setSetupOpen(true)}>开始连接</button>
          </div>
        </div>
      ) : null}
      {setupOpen ? <>
        <div className="settings-step-note"><strong>准备以下 4 项信息</strong><p>都可以在企业微信管理后台的“应用管理”中找到。</p></div>
        <div className="grid gap-3 p-4 md:grid-cols-2">
          <Field label="给这次连接起个名称"><input value={name} placeholder="例如：客户服务" onChange={(event) => setName(event.target.value)} /></Field>
          <Field label="企业编号"><input value={corpId} placeholder="在企业微信管理后台复制" onChange={(event) => setCorpId(event.target.value)} /></Field>
          <Field label="应用编号"><input value={agentId} placeholder="在应用详情中复制" onChange={(event) => setAgentId(event.target.value)} /></Field>
          <Field label="应用密钥"><input type="password" autoComplete="off" value={secret} placeholder="只用于建立连接" onChange={(event) => setSecret(event.target.value)} /></Field>
        </div>
        <div className="flex flex-wrap gap-2 px-4 pb-4">
          <ActionButton disabled={Boolean(busy) || !name || !corpId || !agentId || !secret} onClick={() => void createConnection()}>{busy === 'create' ? '正在连接…' : '完成连接'}</ActionButton>
          <button type="button" className="management-button-secondary" onClick={() => setSetupOpen(false)}>取消</button>
        </div>
      </> : null}
      {callback ? <div className="mx-4 mb-4 rounded-md border border-amber-200 bg-amber-50 p-4 text-sm"><p className="font-semibold text-amber-900">企业微信验证信息仅显示一次</p><p className="mt-2 break-all">服务器地址：{callback.url}</p><p className="mt-2 break-all">验证信息：{callback.token}</p><p className="mt-2 break-all">消息加密信息：{callback.encodingAesKey}</p><button type="button" className="management-button-secondary mt-3" onClick={() => setCallback(undefined)}>我已保存</button></div> : null}
      {connections.length ? <div className="management-data-grid">
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line px-4 py-3"><strong>已连接的企业微信</strong><button type="button" className="management-button-secondary" onClick={() => setSetupOpen(true)}>再连接一个</button></div>
        {connections.map((connection) => <div key={connection.id} className="grid gap-3 border-t border-line px-4 py-3 text-sm md:grid-cols-[1fr_150px_160px_auto]"><strong>{connection.name}</strong><span>{wecomStatusLabel(connection.status)}</span><span>{connection.externalOrganizationIdMasked || '企业信息已保护'}</span><button type="button" className="management-button-secondary" disabled={Boolean(busy)} onClick={() => void testConnection(connection.id)}>{busy === `test:${connection.id}` ? '正在检查…' : '检查连接'}</button></div>)}
      </div> : null}
    </section>
    {connections.length ? <section className="management-panel">
      <div className="management-section-header"><div><h3>选择消息对应的客户</h3><p>选择后，客户无需再做任何设置。</p></div></div>
      <div className="grid gap-3 p-4 md:grid-cols-2">
        <Field label="企业微信连接"><select value={selectedConnectionId} onChange={(event) => setSelectedConnectionId(event.target.value)}><option value="">请选择</option>{connections.map((connection) => <option key={connection.id} value={connection.id}>{connection.name}</option>)}</select></Field>
        <Field label="企业客户"><select value={enterpriseId} onChange={(event) => { const next = event.target.value; setEnterpriseId(next); setCustomerUserId(props.bootstrap.users.find((user) => user.enterpriseId === next && isBackendEnterpriseCustomer(user))?.id || ''); }}><option value="">请选择</option>{props.bootstrap.enterprises.map((enterprise) => <option key={enterprise.id} value={enterprise.id}>{enterprise.name}</option>)}</select></Field>
        <Field label="企业微信联系人编号"><input value={externalChannelId} placeholder="从企业微信联系人资料中复制" onChange={(event) => setExternalChannelId(event.target.value)} /></Field>
      </div>
      <div className="px-4 pb-4"><ActionButton disabled={Boolean(busy) || !selectedConnectionId || !enterpriseId || !customerUserId || !externalChannelId} onClick={() => void bindRoute()}>{busy === 'route' ? '正在保存…' : '保存对应关系'}</ActionButton></div>
    </section> : null}
  </div>;
}

function AccountCredentialDeliveryDialog({ credential, onClose }: { credential: AccountCredentialDelivery; onClose: () => void }) {
  const [showPassword, setShowPassword] = useState(false);
  const [copied, setCopied] = useState('');
  async function copy(value: string, label: string) {
    await navigator.clipboard.writeText(value);
    setCopied(label);
  }
  function downloadCredential() {
    const content = [`账号：${credential.username}`, `初始密码：${credential.initialPassword}`, credential.enterpriseName ? `企业：${credential.enterpriseName}` : ''].filter(Boolean).join('\n');
    const url = URL.createObjectURL(new Blob([content], { type: 'text/plain;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = `${credential.username}-登录凭证.txt`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
  }
  return <dialog open aria-labelledby="account-credential-title" className="fixed inset-0 z-50 m-0 flex h-screen w-screen max-w-none items-center justify-center border-0 bg-slate-950/30 p-4">
    <section className="w-full max-w-lg overflow-hidden rounded-lg border border-line bg-white shadow-xl">
      <header className="border-b border-line px-5 py-4"><p className="text-xs font-semibold text-muted">创建成功</p><h2 id="account-credential-title" className="mt-1 text-lg font-semibold text-ink">{credential.subjectName}的登录凭证</h2></header>
      <div className="grid gap-4 px-5 py-4">
        <div className="management-alert" data-tone="warning">账号与初始密码仅显示一次，请立即安全交给本人。</div>
        <CredentialRow label="登录账号" value={credential.username} actionLabel={copied === '账号' ? '已复制' : '复制账号'} onAction={() => void copy(credential.username, '账号')} />
        <CredentialRow label="初始密码" value={showPassword ? credential.initialPassword : '••••••••••••'} actionLabel={copied === '密码' ? '已复制' : '复制密码'} onAction={() => void copy(credential.initialPassword, '密码')} secondaryLabel={showPassword ? '隐藏密码' : '显示密码'} onSecondary={() => setShowPassword((value) => !value)} />
        <p className="text-xs leading-5 text-muted">关闭后系统不再展示明文密码，操作记录也不会保存明文。</p>
      </div>
      <footer className="flex flex-wrap justify-end gap-2 border-t border-line bg-canvas px-5 py-4"><button type="button" className="management-button-secondary" onClick={downloadCredential}>下载凭证</button><button type="button" className="management-button-primary" onClick={onClose}>我已保存，关闭</button></footer>
    </section>
  </dialog>;
}

function CredentialRow({ label, value, actionLabel, onAction, secondaryLabel, onSecondary }: { label: string; value: string; actionLabel: string; onAction: () => void; secondaryLabel?: string; onSecondary?: () => void }) {
  return <div className="rounded-md border border-line bg-canvas p-3"><p className="text-xs font-medium text-muted">{label}</p><div className="mt-2 flex flex-wrap items-center gap-2"><code className="min-w-0 flex-1 select-all break-all text-sm font-semibold text-ink">{value}</code>{secondaryLabel ? <button type="button" className="management-button-secondary" onClick={onSecondary}>{secondaryLabel}</button> : null}<button type="button" className="management-button-secondary" onClick={onAction}>{actionLabel}</button></div></div>;
}

function CustomerRows({ customers, selectedId, onSelect, renderActions }: { customers: OperationCustomer[]; selectedId?: string; onSelect: (id: string) => void; renderActions?: (customer: OperationCustomer) => ReactNode }) {
  if (!customers.length) return <Empty text="暂无客户数据" />;
  return <div className="management-data-grid">{customers.map((customer) => <div key={customer.enterpriseId} data-active={selectedId === customer.enterpriseId} className="management-customer-row"><button type="button" className="min-w-0 flex-1 text-left" onClick={() => onSelect(customer.enterpriseId)}><span className="min-w-0"><strong>{customer.name}</strong><small>负责人 {customer.responsibleUserName || '未分配'} · {customer.nextAction}</small></span><span>待办 {customer.openTaskCount} · 风险 {customer.riskCount}</span></button>{renderActions?.(customer)}</div>)}</div>;
}

function managedAccountRoleLabel(account: ManagedAccount) {
  if (account.roles.includes('organization_owner')) return '机构主管理员';
  if (account.roles.includes('organization_admin')) return '机构管理员';
  if (account.roles.includes('finance_operator')) return account.roleLabel || '财税人员';
  if (account.roles.includes('enterprise_user')) return '企业客户';
  return account.roleLabel || '成员';
}

function LifecycleStateBadge({ state }: { state: AccountLifecycleState }) {
  const labels: Record<AccountLifecycleState, string> = {
    active: '正常',
    disabled: '已关停',
    pending_deletion: '待删除',
    anonymized: '已匿名化'
  };
  return (
    <span className="inline-flex w-fit rounded-md border border-line bg-canvas px-2 py-1 text-xs font-medium text-slate-700">
      {labels[state]}
    </span>
  );
}

function StatusBadge({ value, tone }: { value: string; tone: 'success' | 'warning' | 'muted' }) {
  const toneClass = tone === 'success'
    ? 'border-blue-200 bg-blue-50 text-blue-700'
    : tone === 'warning'
      ? 'border-amber-200 bg-amber-50 text-amber-800'
      : 'border-line bg-canvas text-slate-600';
  return <span className={`inline-flex w-fit rounded-md border px-2 py-1 text-xs font-medium ${toneClass}`}>{value}</span>;
}

function accountActionLabel(action: 'disable' | 'restore' | 'request_deletion' | 'cancel_deletion') {
  return {
    disable: '关停',
    restore: '恢复',
    request_deletion: '申请删除',
    cancel_deletion: '撤销删除'
  }[action];
}

function accountActionConfirmLabel(action: 'disable' | 'restore' | 'request_deletion' | 'cancel_deletion') {
  return {
    disable: '确认关停账号',
    restore: '确认恢复账号',
    request_deletion: '确认进入删除窗口',
    cancel_deletion: '确认撤销删除'
  }[action];
}

function transferStatusLabel(status: ResponsibilityTransfer['status']) {
  return {
    pending_receiver: '等待接收人确认',
    pending_review: '等待确认',
    approved: '已批准',
    applied: '已完成转移',
    partially_failed: '部分项目失败',
    rejected: '已驳回',
    cancelled: '已取消'
  }[status];
}

function organizationLifecycleLabel(state: OrganizationLifecycle['state']) {
  return {
    active: '正常服务',
    disabled: '已停用',
    frozen: '已冻结，仅可导出和恢复',
    pending_deletion: '待删除，处于恢复窗口',
    deleted: '已删除'
  }[state];
}

function exportScopeLabel(scope: string) {
  return {
    accounts: '账号',
    enterprises: '企业客户',
    account_lifecycle: '账号状态记录',
    attachments: '附件',
    communications: '沟通记录',
    formal_accounting: '正式账务',
    cross_year: '跨年度数据',
    all: '全部数据'
  }[scope] || scope;
}

function exportStatusLabel(status: DataExportRequest['status']) {
  return {
    pending_approval: '待确认',
    generating: '正在生成',
    ready: '可下载',
    failed: '生成失败',
    expired: '已过期',
    cancelled: '已取消'
  }[status];
}

function cleanupTargetLabel(type: CleanupJob['targetType']) {
  return {
    account: '账号身份清理',
    organization: '机构数据清理',
    export_artifact: '导出文件销毁'
  }[type];
}

function cleanupStatusLabel(status: CleanupJob['status']) {
  return {
    pending: '等待执行',
    running: '正在执行',
    completed: '已完成',
    failed: '执行失败'
  }[status];
}

function formatLifecycleDate(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? value
    : date.toLocaleString('zh-CN', { hour12: false });
}

function Metric({ label, value, tone }: { label: string; value: number; tone?: 'warning' | 'danger' }) { return <div className="management-metric" data-tone={tone || 'default'}><p>{label}</p><strong>{value}</strong></div>; }
function Fact({ label, value }: { label: string; value: string }) { return <div><dt className="text-xs text-muted">{label}</dt><dd className="mt-1 text-sm text-slate-700">{value}</dd></div>; }
function Tab({ active, onClick, children }: { active: boolean; onClick: () => void; children: React.ReactNode }) { return <button type="button" className={`border-b-2 px-3 py-2 text-sm font-medium ${active ? 'border-brand text-brand' : 'border-transparent text-muted'}`} onClick={onClick}>{children}</button>; }
function Field({ label, children }: { label: string; children: React.ReactNode }) { return <label className="block text-sm"><span className="mb-1 block text-xs font-medium text-slate-600">{label}</span><span className="block [&_input]:w-full [&_input]:rounded-md [&_input]:border [&_input]:border-line [&_input]:px-3 [&_input]:py-2 [&_select]:w-full [&_select]:rounded-md [&_select]:border [&_select]:border-line [&_select]:px-3 [&_select]:py-2 [&_textarea]:w-full [&_textarea]:rounded-md [&_textarea]:border [&_textarea]:border-line [&_textarea]:px-3 [&_textarea]:py-2">{children}</span></label>; }
function ActionButton({ disabled, onClick, children }: { disabled?: boolean; onClick: () => void; children: React.ReactNode }) { return <button type="button" className="management-button-primary self-end" disabled={disabled} onClick={onClick}>{children}</button>; }
function SettingsUnavailable({ title, detail }: { title: string; detail: string }) { return <section className="management-panel settings-unavailable"><span className="management-status">暂未开放</span><h2>{title}</h2><p>{detail}</p></section>; }
function Alert({ tone, text, onRetry }: { tone: 'error' | 'success'; text: string; onRetry?: () => void }) { return <div className="management-alert" data-tone={tone} aria-live={tone === 'error' ? 'assertive' : 'polite'}><span>{text}</span>{onRetry ? <button type="button" onClick={onRetry}>重新加载</button> : null}</div>; }
function Empty({ text }: { text: string }) { return <div className="flex min-h-48 items-center justify-center text-sm text-muted">{text}</div>; }
function formatDate(value?: string | null) { if (!value) return '未设置'; const date = new Date(value); return Number.isNaN(date.getTime()) ? value : date.toLocaleDateString('zh-CN'); }
function money(cents: number) { return new Intl.NumberFormat('zh-CN', { style: 'currency', currency: 'CNY' }).format(cents / 100); }
function centsInput(cents: number) { return (cents / 100).toFixed(2); }
function inputCents(value: string) { const [whole = '0', fraction = ''] = value.trim().split('.'); return Number(whole) * 100 + Number(fraction.padEnd(2, '0').slice(0, 2)); }
function cryptoId() { return globalThis.crypto?.randomUUID?.() || String(Date.now()); }
function messageOf(cause: unknown) {
  const message = cause instanceof Error ? cause.message : '';
  if (message.includes('API_NOT_FOUND')) return '当前功能暂未开放。';
  if (message.includes('UNAUTHORIZED') || message.includes('FORBIDDEN')) return '当前账号没有访问权限。';
  return message || '操作失败，请稍后重试。';
}
function wecomStatusLabel(status: string) {
  return ({ active: '连接正常', ready: '可以使用', pending: '等待完成', disabled: '已暂停', failed: '连接失败' } as Record<string, string>)[status] || '等待检查';
}
function emptyCustomerLifecycle(): CustomerLifecycle {
  return {
    stage: 'acceptance_assessment',
    riskLevel: 'low',
    riskReason: '',
    confirmations: {
      contractConfirmed: false,
      feeConfirmed: false,
      taxProfileConfirmed: false,
      authorizationConfirmed: false,
      responsibleUserConfirmed: false
    },
    handoverChecklist: [],
    history: [],
    updatedAt: null
  };
}
function standardHandoverChecklist(): HandoverItem[] {
  return [
    { code: 'service_contract', label: '服务合同', status: 'pending', required: true, evidenceRefs: [] },
    { code: 'tax_profile', label: '税务基础信息', status: 'pending', required: true, evidenceRefs: [] },
    { code: 'accounting_opening', label: '期初账务资料', status: 'pending', required: true, evidenceRefs: [] },
    { code: 'business_authorization', label: '业务办理授权', status: 'pending', required: true, evidenceRefs: [] },
    { code: 'contact_handover', label: '客户联系人交接', status: 'pending', required: true, evidenceRefs: [] }
  ];
}
function lifecycleActions(stage: CustomerLifecycleStage): Array<{ nextStage: CustomerLifecycleStage; label: string; danger?: boolean }> {
  const actions: Record<CustomerLifecycleStage, Array<{ nextStage: CustomerLifecycleStage; label: string; danger?: boolean }>> = {
    acceptance_assessment: [{ nextStage: 'accepted', label: '通过承接评估' }, { nextStage: 'terminated', label: '终止承接', danger: true }],
    accepted: [{ nextStage: 'profile_ready', label: '确认客户建档' }, { nextStage: 'terminated', label: '终止承接', danger: true }],
    profile_ready: [{ nextStage: 'handover_pending', label: '开始资料交接' }, { nextStage: 'terminated', label: '终止服务', danger: true }],
    handover_pending: [{ nextStage: 'service_ready', label: '确认交接完成' }, { nextStage: 'terminated', label: '终止服务', danger: true }],
    service_ready: [{ nextStage: 'service_active', label: '确认服务启动' }, { nextStage: 'handover_pending', label: '退回继续交接' }, { nextStage: 'terminated', label: '终止服务', danger: true }],
    service_active: [{ nextStage: 'paused', label: '暂停服务', danger: true }, { nextStage: 'terminated', label: '终止服务', danger: true }],
    paused: [{ nextStage: 'service_active', label: '恢复服务' }, { nextStage: 'terminated', label: '终止服务', danger: true }],
    terminated: [{ nextStage: 'archived', label: '完成移交归档', danger: true }],
    archived: []
  };
  return actions[stage];
}
function customerLifecycleLabel(stage?: CustomerLifecycleStage) {
  const labels: Record<CustomerLifecycleStage, string> = {
    acceptance_assessment: '承接评估',
    accepted: '已接受服务',
    profile_ready: '客户已建档',
    handover_pending: '资料交接中',
    service_ready: '服务已就绪',
    service_active: '服务中',
    paused: '已暂停',
    terminated: '已终止',
    archived: '已归档'
  };
  return stage ? labels[stage] : '承接评估';
}
function servicePlanLabel(status: OperationCustomer['planStatus']) {
  return {
    draft: '计划草稿',
    collecting_materials: '收集资料',
    ready: '可以处理',
    processing: '处理中',
    completed: '已完成',
    archived: '已归档'
  }[status];
}
function serviceExceptionStatusLabel(status: ServiceException['status']) {
  return {
    open: '待分配',
    assigned: '处理中',
    waiting_customer: '等待客户',
    waiting_manual: '等待人工处理',
    resolved: '待复查',
    reviewed: '复查通过',
    closed: '已关闭'
  }[status];
}
function serviceExceptionSeverityLabel(severity: ServiceException['severity']) {
  return { low: '低风险', medium: '中风险', high: '高风险', critical: '重大风险' }[severity];
}
function serviceExceptionActionLabel(action: Parameters<typeof actOnEnterpriseServiceException>[0]['action']) {
  return {
    create: '异常登记',
    assign: '责任分配',
    wait: '等待状态',
    resolve: '处理结果',
    review: '确认结果',
    close: '异常关闭',
    reopen: '异常重开'
  }[action];
}
function workspaceCount(workspace: Workspace, snapshot: OrganizationOperationsSnapshot): number | null {
  if (workspace === 'customers') return snapshot.metrics.serviceCustomerCount;
  if (workspace === 'team') return snapshot.team.length;
  if (workspace === 'risk') {
    return new Set(snapshot.customers
      .filter((customer) => customer.riskCount > 0 || customer.serviceExceptions.some((exception) => exception.status !== 'closed'))
      .map((customer) => customer.enterpriseId)).size;
  }
  if (workspace === 'approvals') return snapshot.metrics.pendingApprovalCount;
  if (workspace === 'billing') return snapshot.customers.filter((item) => item.receivable?.status !== 'paid').length;
  if (workspace === 'ai') return snapshot.agentMetrics.totals.totalRuns;
  return null;
}
