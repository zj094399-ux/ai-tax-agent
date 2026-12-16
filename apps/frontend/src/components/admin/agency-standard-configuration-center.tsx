'use client';

import { useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  isT80ConfigurationConflict,
  isT80ConfigurationForbidden,
  listT80Configuration,
  publishT80Configuration,
  saveT80ConfigurationDraft,
  type T80AgentConfiguration,
  type T80AgentOverride,
  type T80ConfigurationDraftInput,
  type T80ConfigurationRelease,
  type T80ProtectedField,
  type T80ResponsibilityRoles,
  type T80TenantConfiguration,
  type T80WorkflowConfiguration,
  type T80WorkflowOverride
} from '@/lib/t80-configuration-api';
import {
  listGovernedKnowledge,
  type KnowledgeCapabilityId
} from '@/lib/knowledge-governance-api';
import { listKnowledge } from '@/lib/configuration-api';
import { WorkspaceCommitDock } from '@/components/workspace/workspace-operation-primitives';

const T80_WORKFLOW_EDITABLE_FIELDS = [
  'responsibilityRoles',
  'reminderFrequency',
  'serviceDeadlineDays',
  'notificationChannels',
  'lowRiskNodes'
] as const;

const T80_AGENT_EDITABLE_FIELDS = [
  'organizationKnowledgeIds',
  'callQuota'
] as const;

const allowedEditableFields = new Set<string>([
  ...T80_WORKFLOW_EDITABLE_FIELDS,
  ...T80_AGENT_EDITABLE_FIELDS
]);

const reminderOptions: Array<{
  value: NonNullable<T80WorkflowOverride['reminderFrequency']>;
  label: string;
}> = [
  { value: 'none', label: '不额外提醒' },
  { value: 'daily', label: '每天提醒' },
  { value: 'every_2_days', label: '每两天提醒' },
  { value: 'weekly', label: '每周提醒' }
];

const notificationOptions: Array<{
  value: NonNullable<T80WorkflowOverride['notificationChannels']>[number];
  label: string;
}> = [
  { value: 'in_app', label: '站内通知' },
  { value: 'wecom', label: '企业微信' },
  { value: 'dingtalk', label: '钉钉' },
  { value: 'feishu', label: '飞书' },
  { value: 'email', label: '邮件' }
];

const deadlineOptions = [1, 3, 5, 7, 10, 15, 30, 60, 90] as const;

const publishReasonOptions = [
  '调整负责人、提醒与服务期限',
  '调整通知方式与内部提醒',
  '更新已发布知识绑定与额度'
] as const;

type KnowledgeOption = {
  id: string;
  title: string;
  capabilityIds: KnowledgeCapabilityId[];
  versionLabel: string;
};

type StandardKnowledgeOption = {
  id: string;
  title: string;
  capabilityIds: string[];
  domain: string;
};

const workflowResponsibilityRoleFallbacks: Record<string, string[]> = {
  customer_acceptance_handover: ['client_service', 'accounting_operator', 'reviewer', 'organization_admin'],
  monthly_service_materials: ['client_service', 'accounting_operator', 'reviewer'],
  invoice_application_review: ['invoice_operator', 'reviewer', 'organization_admin'],
  bookkeeping_review_posting: ['accounting_operator', 'reviewer', 'organization_admin'],
  filing_authorization_receipt: ['accounting_operator', 'finance_operator', 'reviewer', 'organization_admin'],
  exception_resolution_recheck: ['client_service', 'accounting_operator', 'reviewer', 'organization_admin'],
  employee_departure_transfer: ['organization_admin', 'reviewer'],
  customer_pause_termination_archive: ['client_service', 'accounting_operator', 'reviewer', 'organization_admin']
};

const roleLabels: Record<string, string> = {
  organization_admin: '机构管理员',
  client_service: '客户服务',
  accounting_operator: '做账经办',
  invoice_operator: '开票经办',
  finance_operator: '申报经办',
  reviewer: '确认人'
};

const protectedFieldLabels: Record<T80ProtectedField, string> = {
  protectedControls: '固定执行要求',
  humanReviewPoints: '执行前确认事项',
  independentReviewPoints: '再次确认事项',
  externalAuthorization: '对外执行确认',
  receiptRequirements: '回执确认要求',
  auditFields: '操作记录',
  accountingServiceOnly: '正式账务按标准流程处理',
  noSelfReview: '风险动作执行前确认',
  tenantIsolation: '机构与企业数据范围'
};

const protectedControlLabels: Record<string, string> = {
  independentReview: '风险动作执行前确认',
  accountingServiceOnly: '正式账务按标准流程处理',
  externalExecutionAuthorization: '对外执行前确认',
  receiptReview: '外部结果和回执需要确认',
  auditTrail: '全过程保留操作记录',
  noSelfReview: '风险动作执行前确认',
  highRiskHumanConfirmation: '高风险事项执行前确认',
  tenantIsolation: '机构与企业数据分开处理'
};

type WorkflowDraft = Required<T80WorkflowOverride>;
type AgentDraft = Required<T80AgentOverride>;
type ConfigurationDraft = {
  workflowOverrides: Record<string, WorkflowDraft>;
  agentOverrides: Record<string, AgentDraft>;
};
type CenterTab = 'workflows' | 'agents' | 'history';
type BusyAction = '' | 'save' | 'publish';

export function AgencyStandardConfigurationCenter() {
  const [configuration, setConfiguration] = useState<T80TenantConfiguration>();
  const [draft, setDraft] = useState<ConfigurationDraft>();
  const [tab, setTab] = useState<CenterTab>('workflows');
  const [selectedWorkflowId, setSelectedWorkflowId] = useState('');
  const [selectedAgentId, setSelectedAgentId] = useState('');
  const [loading, setLoading] = useState(true);
  const [forbidden, setForbidden] = useState(false);
  const [busy, setBusy] = useState<BusyAction>('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [publishReason, setPublishReason] = useState('');
  const [knowledgeOptions, setKnowledgeOptions] = useState<KnowledgeOption[]>([]);
  const [standardKnowledgeOptions, setStandardKnowledgeOptions] = useState<StandardKnowledgeOption[]>([]);

  const selectedWorkflow = useMemo(
    () => configuration?.workflows.find((item) => item.id === selectedWorkflowId)
      || configuration?.workflows[0],
    [configuration, selectedWorkflowId]
  );
  const selectedAgent = useMemo(
    () => configuration?.agents.find((item) => item.id === selectedAgentId)
      || configuration?.agents[0],
    [configuration, selectedAgentId]
  );
  const unexpectedEditableFields = configuration?.editableFields
    .filter((field) => !allowedEditableFields.has(field)) || [];
  const writesSafelyEnabled = unexpectedEditableFields.length === 0;

  function applyConfiguration(next: T80TenantConfiguration) {
    setConfiguration(next);
    setDraft(configurationDraft(next));
    setSelectedWorkflowId((current) => next.workflows.some((item) => item.id === current)
      ? current
      : next.workflows[0]?.id || '');
    setSelectedAgentId((current) => next.agents.some((item) => item.id === current)
      ? current
      : next.agents[0]?.id || '');
  }

  async function load(mode: 'normal' | 'conflict' = 'normal') {
    setLoading(true);
    setError('');
    setForbidden(false);
    if (mode === 'normal') setNotice('');
    try {
      const [result, knowledgeResult, standardKnowledgeResult] = await Promise.all([
        listT80Configuration(),
        listGovernedKnowledge({ status: 'published' }).catch(() => ({ sources: [] })),
        listKnowledge({ status: 'published', scope: 'global' }).catch(() => ({ items: [] }))
      ]);
      applyConfiguration(result.configuration);
      setKnowledgeOptions(knowledgeResult.sources
        .filter((item) => Boolean(item.publishedVersionId))
        .map((item) => ({
          id: item.knowledgeSourceId,
          title: item.title,
          capabilityIds: item.allowedCapabilityIds,
          versionLabel: item.versions.find((version) => version.knowledgeVersionId === item.publishedVersionId)?.versionLabel
            || `第 ${item.latestVersionNo} 版`
        })));
      setStandardKnowledgeOptions(standardKnowledgeResult.items
        .filter((item) => item.scope === 'global')
        .map((item) => ({
          id: item.id,
          title: item.title,
          capabilityIds: item.allowedCapabilityIds || [],
          domain: item.domain || item.category || '通用服务'
        })));
      if (mode === 'conflict') {
        setNotice('其他管理员刚刚更新了设置，已刷新为最新内容，请核对后重新提交。');
      }
    } catch (cause) {
      if (isT80ConfigurationForbidden(cause)) {
        setForbidden(true);
        setConfiguration(undefined);
        setDraft(undefined);
      } else {
        setError(messageOf(cause));
      }
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void load();
  }, []);

  async function run(
    action: Exclude<BusyAction, ''>,
    operation: () => Promise<{ ok: true; configuration: T80TenantConfiguration }>,
    success: string
  ) {
    if (busy) return;
    setBusy(action);
    setError('');
    setNotice('');
    try {
      const result = await operation();
      applyConfiguration(result.configuration);
      setNotice(success);
    } catch (cause) {
      if (isT80ConfigurationConflict(cause)) {
        await load('conflict');
      } else if (isT80ConfigurationForbidden(cause)) {
        setForbidden(true);
      } else {
        setError(messageOf(cause));
      }
    } finally {
      setBusy('');
    }
  }

  function saveDraft() {
    if (!configuration || !draft) return;
    const validation = validateDraft(draft, configuration);
    if (validation) {
      setError(validation);
      return;
    }
    void run('save', () => saveT80ConfigurationDraft({
      expectedVersion: configuration.version,
      ...buildT80DraftPayload(draft)
    }), '设置已保存，执行前确认和数据范围保持不变。');
  }

  function publishDraft() {
    if (!configuration) return;
    if (!publishReason.trim()) {
      setError('请选择调整说明，说明本次机构常用设置调整。');
      return;
    }
    if (!window.confirm('确认将当前设置应用到后续新任务？已开始任务和历史记录不会改写。')) return;
    void run('publish', () => publishT80Configuration({
      expectedVersion: configuration.version,
      reason: publishReason.trim()
    }), '当前设置已应用，仅供之后创建的新任务使用。');
  }

  if (loading && !configuration) {
    return <CenterState title="正在加载标准服务流程…" detail="正在读取机构当前服务规则和执行要求。" />;
  }
  if (forbidden) {
    return <CenterState title="当前账号无权管理标准配置" detail="请使用机构管理员账号，或联系有权限的管理员处理。" />;
  }
  if (error && !configuration) {
    return <CenterState title="标准配置暂时无法加载" detail={error} action="重新加载" onAction={() => void load()} />;
  }
  if (!configuration || !draft) {
    return <CenterState title="标准配置暂时无法加载" detail="未收到可用配置数据。" action="重新加载" onAction={() => void load()} />;
  }
  if (!configuration.workflows.length || !configuration.agents.length) {
    return <CenterState
      title="尚未提供标准服务流程"
      detail="当前机构没有完整的标准服务规则，请重新加载；系统不会用演示数据代替真实配置。"
      action="重新加载"
      onAction={() => void load()}
    />;
  }

  return (
    <div className="management-workspace" data-feature="t80-standard-configuration">
      <section className="management-panel p-5">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <p className="text-xs font-semibold tracking-[0.08em] text-sky-700">机构服务规则</p>
            <h3 className="mt-1 text-xl font-semibold text-ink">标准服务流程</h3>
            <p className="mt-2 max-w-3xl text-sm leading-6 text-muted">
              机构继承平台标准服务方案，日常只维护负责人、提醒、期限、通知和允许的内部提醒。
            </p>
          </div>
          <div className="grid grid-cols-2 gap-2 text-center text-sm sm:grid-cols-4">
            <SummaryMetric label="标准流程" value={configuration.workflows.length} />
            <SummaryMetric label="智能服务" value={configuration.agents.length} />
            <SummaryMetric label="配置状态" value={statusLabel(configuration.status)} />
            <SummaryMetric label="可维护项" value="常用设置" />
          </div>
        </div>
        <p className="mt-4 text-sm leading-6 text-muted">日常只需维护负责人、提醒、期限、通知和允许的内部提醒。</p>
      </section>

      {error ? <Alert tone="error" text={error} action="重新加载" onAction={() => void load()} /> : null}
      {notice ? <Alert tone="success" text={notice} /> : null}
      {!writesSafelyEnabled ? (
        <Alert
          tone="error"
          text={`系统检测到不在允许范围内的设置项：${unexpectedEditableFields.length} 项。为防止误改，保存与应用已暂停。`}
        />
      ) : null}

      <section className="management-panel">
        <div className="flex flex-wrap gap-2 border-b border-line p-3" aria-label="标准配置分类">
          <TabButton active={tab === 'workflows'} onClick={() => setTab('workflows')}>
            标准服务流程
          </TabButton>
          <TabButton active={tab === 'agents'} onClick={() => setTab('agents')}>
            智能服务
          </TabButton>
          <TabButton active={tab === 'history'} onClick={() => setTab('history')}>
            应用记录
          </TabButton>
        </div>

        {tab === 'workflows' && selectedWorkflow ? (
          <div className="grid min-w-0 xl:grid-cols-[280px_minmax(0,1fr)]">
            <nav className="border-b border-line p-3 xl:border-b-0 xl:border-r" aria-label="标准服务流程">
              <div className="grid gap-2">
                {configuration.workflows.map((workflow, index) => (
                  <button
                    key={workflow.id}
                    type="button"
                    data-active={workflow.id === selectedWorkflow.id}
                    className="management-customer-row text-left"
                    onClick={() => setSelectedWorkflowId(workflow.id)}
                  >
                    <span>
                      <strong>{index + 1}. {workflow.name}</strong>
                      <small>{workflow.reminderFrequency === 'none' ? '不额外提醒' : reminderLabel(workflow.reminderFrequency)}</small>
                    </span>
                    <span>{workflow.serviceDeadlineDays} 天</span>
                  </button>
                ))}
              </div>
            </nav>
            <WorkflowConfigurationEditor
              workflow={selectedWorkflow}
              value={draft.workflowOverrides[selectedWorkflow.id]}
              protectedFields={configuration.protectedFields}
              onChange={(patch) => setDraft((current) => current ? {
                ...current,
                workflowOverrides: {
                  ...current.workflowOverrides,
                  [selectedWorkflow.id]: {
                    ...current.workflowOverrides[selectedWorkflow.id],
                    ...patch
                  }
                }
              } : current)}
            />
          </div>
        ) : null}

        {tab === 'agents' && selectedAgent ? (
          <div className="grid min-w-0 xl:grid-cols-[280px_minmax(0,1fr)]">
            <nav className="border-b border-line p-3 xl:border-b-0 xl:border-r" aria-label="智能服务">
              <div className="grid gap-2">
                {configuration.agents.map((agent, index) => (
                  <button
                    key={agent.id}
                    type="button"
                    data-active={agent.id === selectedAgent.id}
                    className="management-customer-row text-left"
                    onClick={() => setSelectedAgentId(agent.id)}
                  >
                    <span>
                      <strong>{index + 1}. {businessServiceName(agent.name)}</strong>
                      <small>{agent.readiness === 'available_for_safe_preparation' ? '可用于日常协助' : '暂不可用'}</small>
                    </span>
                    <span>{agent.callQuota}/{agent.platformCallQuotaUpperLimit}</span>
                  </button>
                ))}
              </div>
            </nav>
            <AgentConfigurationEditor
              agent={selectedAgent}
              value={draft.agentOverrides[selectedAgent.id]}
              knowledgeOptions={knowledgeOptions}
              standardKnowledgeOptions={standardKnowledgeOptions}
              protectedFields={configuration.protectedFields}
              onChange={(patch) => setDraft((current) => current ? {
                ...current,
                agentOverrides: {
                  ...current.agentOverrides,
                  [selectedAgent.id]: {
                    ...current.agentOverrides[selectedAgent.id],
                    ...patch
                  }
                }
              } : current)}
            />
          </div>
        ) : null}

        {tab === 'history' ? (
          <ReleaseHistory
            releaseHistory={configuration.releaseHistory}
            activeVersionId={configuration.configurationVersionId}
          />
        ) : null}
      </section>

      <div data-role-journey="agency-rules-commit">
        <WorkspaceCommitDock
          eyebrow="配置发布"
          title={configuration.status === 'draft' ? '草稿已保存，确认后应用到后续任务' : '先保存当前设置，再应用到后续任务'}
          detail="只更新负责人、提醒、期限、通知和内部提醒；已开始任务与历史记录不会改写。"
          stateLabel={busy ? '处理中' : configuration.status === 'draft' ? '草稿待应用' : '当前已发布'}
          stateTone={busy || configuration.status === 'draft' ? 'warning' : 'success'}
          secondaryAction={{
            label: busy === 'save' ? '保存中…' : '保存设置',
            disabled: Boolean(busy) || !writesSafelyEnabled,
            disabledReason: busy ? '当前操作正在处理' : '当前环境不允许安全写入配置',
            onClick: saveDraft
          }}
          primaryAction={{
            label: busy === 'publish' ? '应用中…' : '确认应用',
            disabled: Boolean(busy) || configuration.status !== 'draft' || !writesSafelyEnabled || !publishReason,
            disabledReason: busy
              ? '当前操作正在处理'
              : configuration.status !== 'draft'
                ? '请先保存配置草稿'
                : !publishReason
                  ? '请先选择调整说明'
                  : '当前环境不允许安全应用配置',
            onClick: publishDraft
          }}
        >
            <label className="grid gap-1 text-sm">
              <span className="font-medium text-slate-700">调整说明</span>
              <select
                value={publishReason}
                onChange={(event) => setPublishReason(event.target.value)}
                className="rounded-md border border-line px-3 py-2"
              >
                <option value="">选择调整说明</option>
                {publishReasonOptions.map((reason) => <option key={reason} value={reason}>{reason}</option>)}
              </select>
            </label>
        </WorkspaceCommitDock>
      </div>
    </div>
  );
}

function WorkflowConfigurationEditor({
  workflow,
  value,
  protectedFields,
  onChange
}: {
  workflow: T80WorkflowConfiguration;
  value: WorkflowDraft;
  protectedFields: T80ProtectedField[];
  onChange: (patch: Partial<WorkflowDraft>) => void;
}) {
  const roleOptions = workflowRoleOptions(workflow);

  function toggleNotification(channel: WorkflowDraft['notificationChannels'][number]) {
    const selected = value.notificationChannels.includes(channel);
    if (selected && value.notificationChannels.length === 1) return;
    onChange({
      notificationChannels: selected
        ? value.notificationChannels.filter((item) => item !== channel)
        : [...value.notificationChannels, channel]
    });
  }

  function toggleLowRiskNode(node: string) {
    onChange({
      lowRiskNodes: value.lowRiskNodes.includes(node)
        ? value.lowRiskNodes.filter((item) => item !== node)
        : [...value.lowRiskNodes, node]
    });
  }

  return (
    <div className="min-w-0 p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h4 className="text-lg font-semibold text-ink">{workflow.name}</h4>
          <p className="mt-1 text-sm leading-6 text-muted">{workflow.objective}</p>
          <p className="mt-1 text-xs text-slate-500">适用范围：{workflow.scope}</p>
        </div>
        <span className="management-status">已启用</span>
      </div>

      <div className="mt-5 grid gap-5">
        <EditableSection title="负责人和确认人" description="单人机构可由同一人办理并确认；多人机构也可以按分工指定确认人。">
          <div className="grid gap-3 md:grid-cols-2">
            <SelectField
              label="办理责任角色"
              value={value.responsibilityRoles.ownerRole}
              options={roleOptions}
              onChange={(ownerRole) => onChange({
                responsibilityRoles: { ...value.responsibilityRoles, ownerRole }
              })}
            />
            <SelectField
              label="确认人"
              value={value.responsibilityRoles.independentReviewRole}
              options={roleOptions}
              onChange={(independentReviewRole) => onChange({
                responsibilityRoles: { ...value.responsibilityRoles, independentReviewRole }
              })}
            />
          </div>
        </EditableSection>

        <EditableSection title="提醒与服务期限" description="仅调整机构内部节奏；开票、申报、纳税等风险动作仍会在执行前请求确认。">
          <div className="grid gap-3 md:grid-cols-2">
            <label className="grid gap-1 text-sm">
              <span className="font-medium text-slate-700">提醒频率</span>
              <select
                value={value.reminderFrequency}
                onChange={(event) => onChange({
                  reminderFrequency: event.target.value as WorkflowDraft['reminderFrequency']
                })}
                className="rounded-md border border-line px-3 py-2"
              >
                {reminderOptions.map((option) => (
                  <option key={option.value} value={option.value}>{option.label}</option>
                ))}
              </select>
            </label>
            <label className="grid gap-1 text-sm">
              <span className="font-medium text-slate-700">服务期限（1–90 天）</span>
              <select
                value={value.serviceDeadlineDays}
                onChange={(event) => onChange({ serviceDeadlineDays: Number(event.target.value) })}
                className="rounded-md border border-line px-3 py-2"
              >
                {deadlineOptions.map((days) => <option key={days} value={days}>{days} 天</option>)}
              </select>
            </label>
          </div>
        </EditableSection>

        <EditableSection title="通知方式" description="至少保留一种通知方式；通知不会代替风险动作的执行前确认。">
          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {notificationOptions.map((option) => {
              const checked = value.notificationChannels.includes(option.value);
              return (
                <label key={option.value} className="flex items-center gap-2 rounded-md border border-line px-3 py-2 text-sm">
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={checked && value.notificationChannels.length === 1}
                    onChange={() => toggleNotification(option.value)}
                  />
                  <span>{option.label}</span>
                </label>
              );
            })}
          </div>
        </EditableSection>

        <EditableSection title="内部提醒动作" description="只能选择当前服务已开放的提醒动作，不能自行增加其他操作。">
          {workflow.configurableLowRiskNodes.length ? (
            <div className="grid gap-2 md:grid-cols-2">
              {workflow.configurableLowRiskNodes.map((node) => (
                <label key={node} className="flex items-start gap-2 rounded-md border border-line px-3 py-3 text-sm leading-5">
                  <input
                    type="checkbox"
                    checked={value.lowRiskNodes.includes(node)}
                    onChange={() => toggleLowRiskNode(node)}
                    className="mt-0.5"
                  />
                  <span>{node}</span>
                </label>
              ))}
            </div>
          ) : <p className="text-sm text-muted">本服务没有开放可调整的内部提醒动作。</p>}
        </EditableSection>

        <ProtectedConfigurationPanel workflow={workflow} protectedFields={protectedFields} />
      </div>
    </div>
  );
}

function AgentConfigurationEditor({
  agent,
  value,
  knowledgeOptions,
  standardKnowledgeOptions,
  protectedFields,
  onChange
}: {
  agent: T80AgentConfiguration;
  value: AgentDraft;
  knowledgeOptions: KnowledgeOption[];
  standardKnowledgeOptions: StandardKnowledgeOption[];
  protectedFields: T80ProtectedField[];
  onChange: (patch: Partial<AgentDraft>) => void;
}) {
  const safelyDisabled = agent.readiness !== 'available_for_safe_preparation';
  const readinessCopy = agentReadinessCopy(agent);
  const availableKnowledge = knowledgeOptions.filter((item) => item.capabilityIds.includes(agent.capabilityId as KnowledgeCapabilityId));
  const standardKnowledge = standardKnowledgeOptions.filter((item) => item.capabilityIds.includes(agent.capabilityId));
  const quotaOptions = [...new Set([
    0,
    value.callQuota,
    Math.min(100, agent.platformCallQuotaUpperLimit),
    Math.min(500, agent.platformCallQuotaUpperLimit),
    agent.platformCallQuotaUpperLimit
  ])].filter((value) => value >= 0 && value <= agent.platformCallQuotaUpperLimit).sort((left, right) => left - right);

  function toggleKnowledge(id: string) {
    onChange({
      organizationKnowledgeIds: value.organizationKnowledgeIds.includes(id)
        ? value.organizationKnowledgeIds.filter((item) => item !== id)
        : [...value.organizationKnowledgeIds, id]
    });
  }
  return (
    <div className="min-w-0 p-5" data-readiness={agent.readiness}>
      <section className="flex flex-wrap items-start justify-between gap-3" data-config-section="responsibility">
        <div>
          <h4 className="text-lg font-semibold text-ink">{businessServiceName(agent.name)}</h4>
          <p className="mt-1 text-sm leading-6 text-muted">
            服务职责：{agent.knowledgeScope.join('、')}。智能服务只协助准备资料、生成草稿和提示风险，最终由负责人确认。
          </p>
        </div>
        <span className="management-status">
          {safelyDisabled ? '暂不可用' : '可用于日常协助'}
        </span>
      </section>

      {safelyDisabled ? (
        <div className="mt-4 rounded-md border border-amber-200 bg-amber-50 px-4 py-3 text-sm leading-6 text-amber-900">
          <strong>暂不可用 · {readinessCopy.title}</strong>
          {readinessCopy.detail}
        </div>
      ) : null}

      <div className="mt-5 grid gap-5">
        <div data-config-section="knowledge">
          <EditableSection title="服务依据" description="平台标准内容自动使用；机构可以勾选已经审核并与当前服务匹配的补充内容。">
            <div className="agency-config-knowledge-groups">
              <section aria-readonly="true">
                <h6>平台标准 · 自动使用</h6>
                <div className="agency-config-knowledge-list">
                  {standardKnowledge.length
                    ? standardKnowledge.slice(0, 8).map((item) => (
                      <span key={item.id}><strong>{item.title}</strong><small>{knowledgeDomainLabel(item.domain)}</small></span>
                    ))
                    : <p>当前服务暂未匹配平台标准内容，将保持人工处理。</p>}
                </div>
              </section>
              <section>
                <h6>机构补充 · 可选择</h6>
                {availableKnowledge.length ? (
                  <div className="agency-config-knowledge-list" aria-label="已发布机构知识">
                    {availableKnowledge.map((item) => (
                      <label key={item.id}>
                        <input
                          type="checkbox"
                          checked={value.organizationKnowledgeIds.includes(item.id)}
                          onChange={() => toggleKnowledge(item.id)}
                        />
                        <span><strong>{item.title}</strong><small>{item.versionLabel}</small></span>
                      </label>
                    ))}
                  </div>
                ) : <p>当前没有匹配的机构补充内容，可继续使用平台标准内容。</p>}
              </section>
            </div>
          </EditableSection>
        </div>

        <EditableSection title="使用额度" description={`可在 0–${agent.platformCallQuotaUpperLimit} 次之间选择，不会超过平台上限。`}>
          <label className="grid max-w-xs gap-1 text-sm">
            <span className="font-medium text-slate-700">本机构可用次数</span>
            <select
              value={value.callQuota}
              onChange={(event) => onChange({ callQuota: Number(event.target.value) })}
              className="rounded-md border border-line px-3 py-2"
            >
              {quotaOptions.map((quota) => <option key={quota} value={quota}>{quota} 次</option>)}
            </select>
          </label>
          <p className="text-sm text-muted">次数为 0 时暂停智能协助；人工办理、审核和接管入口仍然保留。</p>
        </EditableSection>

        <div data-config-section="assistance">
          <EditableSection title="可协助事项" description="以下事项由平台预设，机构无需手动编写。">
            <ReadOnlyList title="当前可协助" items={agent.allowedActions} />
          </EditableSection>
        </div>

        <div data-config-section="handoff">
          <EditableSection title="需要人员处理" description="出现以下情况时立即交给对应人员，不继续自动处理。">
            <ReadOnlyList title="转交条件" items={agent.handoffConditions} />
          </EditableSection>
        </div>

        <section className="rounded-md border border-rose-200 bg-rose-50/60 p-4" aria-readonly="true">
          <div>
            <h5 className="font-semibold text-rose-900">风险动作确认方式</h5>
            <p className="mt-1 text-sm leading-6 text-rose-800">
              日常事项由 AI 协助处理；开票、申报、纳税、入账等动作会在执行前等待确认。
              当前负责人为 {roleLabel(agent.defaultResponsibleRole)}，确认人为 {roleLabel(agent.independentReviewRole)}。
            </p>
          </div>
          <div className="mt-3 grid gap-3 md:grid-cols-2">
            <ReadOnlyList title="执行前确认事项" items={agent.prohibitedActions} />
            <ReadOnlyList title="固定规则" items={protectedFields.map((field) => protectedFieldLabels[field])} />
          </div>
        </section>
      </div>
    </div>
  );
}

function ProtectedConfigurationPanel({
  workflow,
  protectedFields
}: {
  workflow: T80WorkflowConfiguration;
  protectedFields: T80ProtectedField[];
}) {
  const enabledControls = Object.entries(workflow.protectedControls)
    .filter(([, enabled]) => enabled)
    .map(([key]) => protectedControlLabels[key] || key);
  return (
    <details className="t84-advanced-audit" aria-readonly="true">
      <summary>执行规则（只读）</summary>
      <div className="t84-advanced-audit__content">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h5 className="font-semibold text-rose-900">始终保留的执行规则</h5>
          <p className="mt-1 text-sm leading-6 text-rose-800">
            风险动作执行前确认，并保留回执、操作记录和机构数据范围。
          </p>
        </div>
        <span className="rounded-full border border-rose-200 bg-white px-2.5 py-1 text-xs font-semibold text-rose-800">只读</span>
      </div>
      <div className="mt-4 grid gap-4 lg:grid-cols-2">
        <ReadOnlyList title="流程名称" items={[workflow.name]} />
        <ReadOnlyList title="负责人与确认" items={workflow.humanReviewPoints} />
        <ReadOnlyList title="提醒与期限状态" items={[`${workflow.reminderFrequency} · ${workflow.serviceDeadlineDays} 天`]} />
        <ReadOnlyList title="固定执行规则" items={enabledControls} />
        <ReadOnlyList title="执行前确认" items={workflow.humanReviewPoints} />
        <ReadOnlyList title="再次确认" items={workflow.independentReviewPoints} />
        <ReadOnlyList
          title="对外执行确认"
          items={[workflow.externalAuthorization.required ? '对外执行前必须确认' : '本流程不直接对外执行', workflow.externalAuthorization.rule]}
        />
        <ReadOnlyList title="回执确认" items={workflow.receiptRequirements} />
      </div>
      <div className="mt-4 border-t border-rose-200 pt-3">
        <p className="text-xs font-semibold tracking-wide text-rose-800">固定规则</p>
        <p className="mt-1 text-sm leading-6 text-rose-900">
          {protectedFields.map((field) => protectedFieldLabels[field]).join('；')}
        </p>
      </div>
      </div>
    </details>
  );
}

function ReleaseHistory({
  releaseHistory,
  activeVersionId
}: {
  releaseHistory: T80ConfigurationRelease[];
  activeVersionId: string;
}) {
  return (
    <div className="p-5" aria-readonly="true" data-governance-level="advanced-readonly">
      <div>
        <h4 className="text-lg font-semibold text-ink">应用记录</h4>
        <p className="mt-1 text-sm leading-6 text-muted">只读查看每次应用记录，不作为日常设置入口。</p>
      </div>
      {releaseHistory.length ? (
        <div className="mt-4 grid gap-3">
          {[...releaseHistory].reverse().map((release) => (
            <article key={release.configurationVersionId} className="rounded-md border border-line p-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <h5 className="font-semibold text-ink">
                    第 {release.releaseNumber} 次应用
                    {release.configurationVersionId === activeVersionId ? ' · 当前生效' : ''}
                  </h5>
                  <p className="mt-1 text-sm text-muted">{release.reason}</p>
                </div>
                <span className="text-xs text-slate-500">{formatDate(release.publishedAt)}</span>
              </div>
              <p className="mt-2 text-xs text-slate-500">
                操作人：{auditActorLabel(release.publishedBy)}
                {release.rolledBackToVersionId ? ' · 本次为恢复操作' : ''}
              </p>
            </article>
          ))}
        </div>
      ) : (
        <p className="mt-4 rounded-md border border-line bg-canvas px-4 py-8 text-center text-sm text-muted">
          暂无应用记录。当前继续使用平台标准方案。
        </p>
      )}
    </div>
  );
}

function buildT80DraftPayload(
  draft: ConfigurationDraft
): Pick<T80ConfigurationDraftInput, 'workflowOverrides' | 'agentOverrides'> {
  const workflowOverrides: Record<string, T80WorkflowOverride> = {};
  for (const [workflowId, value] of Object.entries(draft.workflowOverrides)) {
    workflowOverrides[workflowId] = {
      responsibilityRoles: {
        ownerRole: value.responsibilityRoles.ownerRole,
        independentReviewRole: value.responsibilityRoles.independentReviewRole
      },
      reminderFrequency: value.reminderFrequency,
      serviceDeadlineDays: value.serviceDeadlineDays,
      notificationChannels: [...value.notificationChannels],
      lowRiskNodes: [...value.lowRiskNodes]
    };
  }
  const agentOverrides: Record<string, T80AgentOverride> = {};
  for (const [agentId, value] of Object.entries(draft.agentOverrides)) {
    agentOverrides[agentId] = {
      organizationKnowledgeIds: [...value.organizationKnowledgeIds],
      callQuota: value.callQuota
    };
  }
  return { workflowOverrides, agentOverrides };
}

function configurationDraft(configuration: T80TenantConfiguration): ConfigurationDraft {
  const workflowOverrides: Record<string, WorkflowDraft> = {};
  for (const workflow of configuration.workflows) {
    workflowOverrides[workflow.id] = {
      responsibilityRoles: { ...workflow.responsibilityRoles },
      reminderFrequency: workflow.reminderFrequency,
      serviceDeadlineDays: workflow.serviceDeadlineDays,
      notificationChannels: [...workflow.notificationChannels],
      lowRiskNodes: [...workflow.lowRiskNodes]
    };
  }
  const agentOverrides: Record<string, AgentDraft> = {};
  for (const agent of configuration.agents) {
    agentOverrides[agent.id] = {
      organizationKnowledgeIds: [...agent.organizationKnowledgeIds],
      callQuota: agent.callQuota
    };
  }
  return { workflowOverrides, agentOverrides };
}

function validateDraft(draft: ConfigurationDraft, configuration: T80TenantConfiguration) {
  for (const value of Object.values(draft.workflowOverrides)) {
    if (!value.responsibilityRoles.ownerRole || !value.responsibilityRoles.independentReviewRole) {
      return '每条流程都必须设置负责人和确认人。';
    }
    if (!Number.isInteger(value.serviceDeadlineDays) || value.serviceDeadlineDays < 1 || value.serviceDeadlineDays > 90) {
      return '服务期限必须是 1 至 90 天的整数。';
    }
    if (!value.notificationChannels.length) return '每条流程至少保留一种通知方式。';
  }
  for (const [agentId, value] of Object.entries(draft.agentOverrides)) {
    if (!Number.isInteger(value.callQuota) || value.callQuota < 0) {
      return '智能服务额度必须是大于或等于 0 的整数。';
    }
    const upperLimit = configuration.agents.find((agent) => agent.id === agentId)?.platformCallQuotaUpperLimit;
    if (upperLimit === undefined || value.callQuota > upperLimit) {
      return '智能服务额度不能超过平台上限。';
    }
  }
  return '';
}

function workflowRoleOptions(workflow: T80WorkflowConfiguration) {
  return [...new Set([
    ...(workflow.allowedResponsibilityRoles || workflowResponsibilityRoleFallbacks[workflow.id] || []),
    workflow.responsibilityRoles.ownerRole,
    workflow.responsibilityRoles.independentReviewRole
  ])];
}

function roleLabel(role: string) {
  return roleLabels[role] || role;
}

function reminderLabel(value: T80WorkflowConfiguration['reminderFrequency']) {
  return reminderOptions.find((option) => option.value === value)?.label || value;
}

function statusLabel(status: T80TenantConfiguration['status']) {
  const labels: Record<T80TenantConfiguration['status'], string> = {
    inherited: '平台继承',
    draft: '机构草稿',
    published: '已发布'
  };
  return labels[status];
}

function knowledgeDomainLabel(value: string) {
  return ({
    enterprise_taxpayer_basics: '企业与纳税人基础',
    vat: '增值税',
    corporate_income_tax: '企业所得税',
    individual_income_and_surcharges: '个税与附加税费',
    invoice_management: '发票管理',
    accounting_records: '账务处理',
    agency_bookkeeping_operations: '代账服务管理',
    risk_and_human_confirmation: '风险与人工确认',
    customer_communication_materials: '客户沟通与资料',
    annual_tasks_archiving: '年度事项与归档'
  } as Record<string, string>)[value] || '通用服务';
}

function formatDate(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString('zh-CN', { hour12: false });
}

function auditActorLabel(value: string) {
  if (!value) return '系统记录';
  if (/^(?:user|organization|tenant|account)_/i.test(value)) return '机构管理员（详情见操作记录）';
  return value;
}

function messageOf(cause: unknown) {
  return cause instanceof Error ? cause.message : '操作未完成，请稍后重试。';
}

function SummaryMetric({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="min-w-24 rounded-md border border-line bg-white px-3 py-2">
      <strong className="block text-sm text-ink">{value}</strong>
      <span className="mt-0.5 block text-xs text-muted">{label}</span>
    </div>
  );
}

function TabButton({
  active,
  onClick,
  children
}: {
  active: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      data-active={active}
      className="management-button-secondary"
      onClick={onClick}
    >
      {children}
    </button>
  );
}

function agentReadinessCopy(agent: T80AgentConfiguration) {
  if (agent.readiness === 'safely_disabled_pending_published_knowledge') {
    return {
      title: '暂无已发布知识。',
      detail: '当前智能服务不可用；先完成适用内容的人工核验、发布和服务匹配。'
    };
  }
  if (agent.readiness === 'safely_disabled_pending_call_quota') {
    return {
      title: '可用次数为 0。',
      detail: '当前智能服务不可用；可先设置机构可用次数，系统仍会继续检查服务依据和费用上限。'
    };
  }
  if (agent.readiness === 'safely_disabled_pending_supplier_budget') {
    return {
      title: '外部服务费用上限为 0。',
      detail: '当前智能服务不可用；费用上限由平台维护，机构无法绕过。'
    };
  }
  return {
    title: '可用于日常协助。',
    detail: 'AI 负责准备资料、生成草稿和提示风险；开票、申报、纳税、入账等动作确认后执行。'
  };
}

function EditableSection({
  title,
  description,
  children
}: {
  title: string;
  description: string;
  children: ReactNode;
}) {
  return (
    <section className="rounded-md border border-line p-4">
      <h5 className="font-semibold text-ink">{title}</h5>
      <p className="mt-1 mb-3 text-sm leading-6 text-muted">{description}</p>
      {children}
    </section>
  );
}

function SelectField({
  label,
  value,
  options,
  disabledOption,
  onChange
}: {
  label: string;
  value: string;
  options: string[];
  disabledOption?: string;
  onChange: (value: string) => void;
}) {
  return (
    <label className="grid gap-1 text-sm">
      <span className="font-medium text-slate-700">{label}</span>
      <select
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className="rounded-md border border-line px-3 py-2"
      >
        {options.map((option) => (
          <option key={option} value={option} disabled={option === disabledOption}>
            {roleLabel(option)}
          </option>
        ))}
      </select>
    </label>
  );
}

function businessServiceName(name: string) {
  return name.replace(/\s*Agent\s*/gi, '').trim() || '智能服务';
}

function ReadOnlyList({ title, items }: { title: string; items: string[] }) {
  const visibleItems = [...new Set(items)];
  return (
    <div className="min-w-0 border-t border-line/70 py-3 first:border-t-0">
      <h6 className="text-sm font-semibold text-slate-800">{title}</h6>
      {visibleItems.length ? (
        <ul className="mt-2 grid gap-1 text-sm leading-5 text-slate-700">
          {visibleItems.map((item) => <li key={item}>· {item}</li>)}
        </ul>
      ) : <p className="mt-2 text-sm text-muted">本流程无额外要求。</p>}
    </div>
  );
}

function Alert({
  tone,
  text,
  action,
  onAction
}: {
  tone: 'error' | 'success';
  text: string;
  action?: string;
  onAction?: () => void;
}) {
  return (
    <div className="management-alert" data-tone={tone} aria-live={tone === 'error' ? 'assertive' : 'polite'}>
      <span>{text}</span>
      {action && onAction ? <button type="button" onClick={onAction}>{action}</button> : null}
    </div>
  );
}

function CenterState({
  title,
  detail,
  action,
  onAction
}: {
  title: string;
  detail?: string;
  action?: string;
  onAction?: () => void;
}) {
  return (
    <section className="management-panel flex min-h-72 flex-col items-center justify-center p-6 text-center">
      <h3 className="text-lg font-semibold text-ink">{title}</h3>
      {detail ? <p className="mt-2 max-w-xl text-sm leading-6 text-muted">{detail}</p> : null}
      {action && onAction ? (
        <button type="button" className="management-button-secondary mt-4" onClick={onAction}>{action}</button>
      ) : null}
    </section>
  );
}
