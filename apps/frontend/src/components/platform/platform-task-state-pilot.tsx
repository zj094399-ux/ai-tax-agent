'use client';

import { useMemo, useState } from 'react';
import { AgencyApiError } from '@/lib/agency-api';
import {
  loadTaskStatePilotReport,
  runTaskStatePilotRehearsal,
  type PlatformTaskStatePilotCapability,
  type PlatformTaskStatePilotRehearsal,
  type PlatformTaskStatePilotReport,
  type PlatformTenant
} from '@/lib/platform-api';

const capabilities: Array<{ id: PlatformTaskStatePilotCapability; label: string }> = [
  { id: 'customer_service', label: '客户服务' },
  { id: 'material_management', label: '资料管理' },
  { id: 'bookkeeping_preparation', label: '做账准备' },
  { id: 'invoice_processing', label: '开票办理' },
  { id: 'filing_preparation', label: '申报准备' },
  { id: 'review_center', label: '审核检查' },
  { id: 'risk_monitoring', label: '风险提醒' },
  { id: 'service_coordination', label: '服务协调' },
  { id: 'fee_management', label: '费用管理' }
];

const rehearsalLabels: Record<string, string> = {
  AI_CANNOT_OWN_TASK: 'AI 不能成为任务责任人',
  SANDBOX_CANNOT_BE_FORMAL_RESULT: '沙箱结果不能成为正式结果',
  PRODUCTION_PROVIDER_REQUIRES_AUTHORIZATION: '生产办理必须取得有效授权',
  COMPLETED_DOES_NOT_IMPLY_FORMAL_RESULT: '任务完成不等于正式财税结果'
};

export function PlatformTaskStatePilot({
  tenants,
  protectedTenantId
}: {
  tenants: PlatformTenant[];
  protectedTenantId: string;
}) {
  const availableTenants = useMemo(
    () => tenants.filter((tenant) => tenant.id !== protectedTenantId),
    [protectedTenantId, tenants]
  );
  const [organizationId, setOrganizationId] = useState(
    () => availableTenants.find((tenant) => tenant.status === 'active')?.id || availableTenants[0]?.id || ''
  );
  const [capabilityId, setCapabilityId] = useState<PlatformTaskStatePilotCapability>('bookkeeping_preparation');
  const [report, setReport] = useState<PlatformTaskStatePilotReport>();
  const [rehearsal, setRehearsal] = useState<PlatformTaskStatePilotRehearsal>();
  const [busy, setBusy] = useState<'report' | 'rehearsal' | ''>('');
  const [error, setError] = useState<{ forbidden: boolean; message: string }>();

  function resetResult() {
    setReport(undefined);
    setRehearsal(undefined);
    setError(undefined);
  }

  async function generateReport() {
    if (!organizationId) return;
    setBusy('report');
    setError(undefined);
    setReport(undefined);
    setRehearsal(undefined);
    try {
      setReport(await loadTaskStatePilotReport({ organizationId, capabilityId }));
    } catch (cause) {
      setError(errorState(cause));
    } finally {
      setBusy('');
    }
  }

  async function rehearse() {
    if (!organizationId || !report) return;
    setBusy('rehearsal');
    setError(undefined);
    setRehearsal(undefined);
    try {
      setRehearsal(await runTaskStatePilotRehearsal({ organizationId, capabilityId }));
    } catch (cause) {
      setError(errorState(cause));
    } finally {
      setBusy('');
    }
  }

  if (!availableTenants.length) {
    return (
      <StatePanel
        title="暂无可选择机构"
        description="请先在机构运营中建立内部验收机构，再进行状态体检。"
      />
    );
  }

  return (
    <div className="grid min-w-0 gap-4">
      <section className="management-panel p-4">
        <div className="flex flex-wrap items-end gap-3">
          <label className="min-w-[240px] flex-1 text-sm font-medium text-slate-700">
            选择试点机构
            <select
              value={organizationId}
              onChange={(event) => {
                setOrganizationId(event.target.value);
                resetResult();
              }}
              className="mt-1 block min-h-10 w-full rounded-md border border-line bg-white px-3 text-sm text-ink focus:border-brand focus:outline-none focus:ring-2 focus:ring-blue-100"
            >
              {availableTenants.map((tenant) => (
                <option key={tenant.id} value={tenant.id}>
                  {tenant.name}{tenant.status === 'active' ? '' : '（已停用）'}
                </option>
              ))}
            </select>
          </label>
          <label className="min-w-[220px] flex-1 text-sm font-medium text-slate-700">
            业务辅助能力
            <select
              value={capabilityId}
              onChange={(event) => {
                setCapabilityId(event.target.value as PlatformTaskStatePilotCapability);
                resetResult();
              }}
              className="mt-1 block min-h-10 w-full rounded-md border border-line bg-white px-3 text-sm text-ink focus:border-brand focus:outline-none focus:ring-2 focus:ring-blue-100"
            >
              {capabilities.map((capability) => (
                <option key={capability.id} value={capability.id}>{capability.label}</option>
              ))}
            </select>
          </label>
          <button
            type="button"
            className="management-button-primary min-h-10"
            disabled={Boolean(busy) || !organizationId}
            onClick={() => void generateReport()}
          >
            {busy === 'report' ? '正在生成状态体检' : '生成状态体检'}
          </button>
        </div>
        <p className="mt-3 text-sm leading-6 text-muted">
          只显示机构级聚合数量，不查看客户或任务明细。
        </p>
      </section>

      {error ? (
        <StatePanel
          title={error.forbidden ? '当前账号无权查看内部试点' : '状态体检未完成'}
          description={error.message}
          action={error.forbidden ? undefined : '重新生成'}
          onAction={error.forbidden ? undefined : () => void generateReport()}
          tone="error"
        />
      ) : busy === 'report' ? (
        <StatePanel title="正在生成状态体检" description="正在读取所选机构的聚合状态，请稍候。" />
      ) : !report ? (
        <StatePanel title="尚未生成状态体检" description="选择机构和业务辅助能力后生成报告。" />
      ) : (
        <>
          <section className="management-panel overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-4 py-4">
              <div>
                <p className="text-sm font-medium text-muted">准入检查</p>
                <h3 className="mt-1 text-lg font-semibold text-ink">
                  {report.readyForInternalRehearsal ? '可进行内部安全演练' : '暂不进入内部试点'}
                </h3>
              </div>
              <span
                className="management-status"
                data-tone={report.readyForInternalRehearsal ? 'default' : 'warning'}
              >
                {report.blockers.length ? `${report.blockers.length} 项待处理` : '检查通过'}
              </span>
            </div>

            <div
              className={report.internalPilotEnrollment === 'active'
                ? 'border-b border-blue-100 bg-blue-50 px-4 py-3'
                : 'border-b border-line bg-canvas px-4 py-3'}
            >
              <p className={report.internalPilotEnrollment === 'active'
                ? 'text-sm font-semibold text-blue-900'
                : 'text-sm font-semibold text-ink'}
              >
                {report.internalPilotEnrollment === 'active' ? '内部试点已启用' : '尚未启用内部试点'}
              </p>
              <p className="mt-1 text-sm leading-6 text-muted">
                {report.internalPilotEnrollment === 'active'
                  ? '只影响发布后新创建的任务，不代表允许生产办理。'
                  : '当前仅可查看聚合状态和运行安全演练，不会改变任何任务。'}
              </p>
            </div>

            <div className="grid gap-px bg-line sm:grid-cols-2 xl:grid-cols-4">
              <Metric label="对照任务" value={report.summary.total} />
              <Metric label="新办理规则正常" value={report.summary.v2Active} />
              <Metric
                label="需要人工核验"
                value={report.summary.comparisonMismatch + report.summary.manualVerificationRequired}
                tone="warning"
              />
              <Metric label="完成但非正式结果" value={report.summary.completedWithoutFormalResult} />
            </div>

            <div className="grid gap-3 border-t border-line p-4 lg:grid-cols-3">
              <Fact label="历史状态待核验" value={`${report.summary.legacyUnverified} 项`} />
              <Fact label="阻断或失败" value={`${report.summary.blockedOrFailed} 项`} />
              <Fact label="包含正式结果" value={`${report.summary.formalResults} 项`} />
            </div>
          </section>

          <div className="grid min-w-0 gap-4 xl:grid-cols-[minmax(0,1.15fr)_minmax(360px,0.85fr)]">
            <section className="management-panel min-w-0">
              <div className="border-b border-line px-4 py-3">
                <h3 className="text-base font-semibold text-ink">待处理事项</h3>
              </div>
              {report.blockers.length ? (
                <div className="grid gap-3 p-4">
                  {report.blockers.map((item) => (
                    <div key={item.code} className="rounded-md border border-amber-200 bg-amber-50 px-3 py-3">
                      <p className="text-sm font-semibold text-amber-900">{blockerTitle(item.code)}</p>
                      <p className="mt-1 text-sm leading-6 text-amber-800">{item.message}</p>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="px-4 py-8 text-center text-sm text-muted">没有发现阻断项，可以继续内部安全演练。</p>
              )}
            </section>

            <section className="management-panel min-w-0">
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-4 py-3">
                <div>
                  <h3 className="text-base font-semibold text-ink">安全演练</h3>
                  <p className="mt-1 text-sm text-muted">只验证安全守卫，不处理真实任务。</p>
                </div>
                <button
                  type="button"
                  className="management-button-secondary"
                  disabled={Boolean(busy)}
                  onClick={() => void rehearse()}
                >
                  {busy === 'rehearsal' ? '演练中…' : '运行安全演练'}
                </button>
              </div>
              {busy === 'rehearsal' ? (
                <p className="px-4 py-8 text-center text-sm text-muted">正在验证安全守卫…</p>
              ) : rehearsal ? (
                <div className="grid gap-2 p-4" aria-live="polite">
                  {rehearsal.checks.map((check) => (
                    <div key={check.name} className="flex items-center justify-between gap-3 rounded-md border border-line px-3 py-2.5">
                      <span className="text-sm text-slate-700">{rehearsalLabels[check.name] || '安全边界检查'}</span>
                      <span className="management-status" data-tone={check.passed ? 'default' : 'danger'}>
                        {check.passed ? '通过' : '未通过'}
                      </span>
                    </div>
                  ))}
                  <p className="mt-2 text-sm leading-6 text-muted">
                    演练完成不代表允许生产启用。
                  </p>
                </div>
              ) : (
                <p className="px-4 py-8 text-center text-sm text-muted">生成状态体检后，可运行一次不落库的安全演练。</p>
              )}
            </section>
          </div>

          <section className="management-panel grid gap-3 p-4 sm:grid-cols-3">
            <Boundary text="不发起外部服务" />
            <Boundary text="不写入正式账务" />
            <Boundary text="不改变正式开放范围" />
          </section>
        </>
      )}
    </div>
  );
}

function Metric({ label, value, tone = 'default' }: { label: string; value: number; tone?: 'default' | 'warning' }) {
  return (
    <div className="bg-white px-4 py-4">
      <p className="text-sm text-muted">{label}</p>
      <strong className={tone === 'warning' && value ? 'mt-1 block text-2xl text-amber-700' : 'mt-1 block text-2xl text-ink'}>
        {value}
      </strong>
    </div>
  );
}

function Fact({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-md bg-canvas px-3 py-3">
      <p className="text-sm text-muted">{label}</p>
      <strong className="mt-1 block text-base text-ink">{value}</strong>
    </div>
  );
}

function Boundary({ text }: { text: string }) {
  return <p className="rounded-md border border-blue-100 bg-blue-50 px-3 py-2.5 text-center text-sm font-medium text-blue-900">{text}</p>;
}

function StatePanel({
  title,
  description,
  action,
  onAction,
  tone = 'default'
}: {
  title: string;
  description: string;
  action?: string;
  onAction?: () => void;
  tone?: 'default' | 'error';
}) {
  return (
    <section className={tone === 'error' ? 'management-panel border-red-200 px-5 py-12 text-center' : 'management-panel px-5 py-12 text-center'}>
      <h3 className="text-base font-semibold text-ink">{title}</h3>
      <p className={tone === 'error' ? 'mx-auto mt-2 max-w-xl text-sm leading-6 text-red-700' : 'mx-auto mt-2 max-w-xl text-sm leading-6 text-muted'}>
        {description}
      </p>
      {action && onAction ? (
        <button type="button" className="management-button-secondary mt-4" onClick={onAction}>{action}</button>
      ) : null}
    </section>
  );
}

function blockerTitle(code: string) {
  const labels: Record<string, string> = {
    GLOBAL_WHITELIST_MUST_REMAIN_EMPTY: '正式开放范围必须保持为空',
    NO_COMPARISON_TASKS: '缺少可对照任务',
    STATE_COMPARISON_MISMATCH: '状态对照不一致',
    MANUAL_VERIFICATION_REQUIRED: '需要人工核验',
    FORMAL_RESULTS_PRESENT: '包含正式财税结果'
  };
  return labels[code] || '需要人工处理';
}

function errorState(cause: unknown) {
  if (cause instanceof AgencyApiError && cause.status === 403) {
    return { forbidden: true, message: '仅平台超级管理员可以查看机构级聚合状态。' };
  }
  return {
    forbidden: false,
    message: cause instanceof Error ? cause.message : '请稍后重试。'
  };
}
