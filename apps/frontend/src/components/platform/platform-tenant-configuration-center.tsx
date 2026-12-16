'use client';

import { useEffect, useMemo, useState } from 'react';
import {
  loadPlatformBranding,
  upsertPlatformBranding,
  type PlatformBranding,
  type PlatformEntryMapping,
  type PlatformTenant
} from '@/lib/platform-api';
import { WorkspaceChoicePresets } from '@/components/workspace/workspace-intelligence';
import { WorkspaceOperationFeedback } from '@/components/workspace/workspace-operation-primitives';

const brandTonePresets = [
  { value: '#2563EB', label: '经典蓝', detail: '稳健清晰', swatch: '#2563EB' },
  { value: '#175CD3', label: '专业蓝', detail: '克制可信', swatch: '#175CD3' },
  { value: '#087E6A', label: '服务青', detail: '温和专业', swatch: '#087E6A' },
  { value: '#344054', label: '深灰蓝', detail: '中性沉稳', swatch: '#344054' }
];

const welcomeMessagePresets = [
  { value: '您好，您可以在这里咨询问题、提交资料或查看服务进度。', label: '标准服务', detail: '咨询、资料与进度' },
  { value: '您好，请选择您要办理的事项，我们会同步后续进度。', label: '事项办理', detail: '强调下一步选择' },
  { value: '您好，如需人工协助，请直接说明事项和期望完成时间。', label: '人工协助', detail: '强调服务响应' }
];

export function PlatformTenantConfigurationCenter({
  tenants,
  mappings,
  onReload
}: {
  tenants: PlatformTenant[];
  mappings: PlatformEntryMapping[];
  onReload: () => Promise<void>;
}) {
  const [organizationId, setOrganizationId] = useState(tenants[0]?.id || '');
  const [branding, setBranding] = useState<PlatformBranding>();
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const tenant = tenants.find((item) => item.id === organizationId);
  const tenantMappings = useMemo(
    () => mappings.filter((item) => item.organizationId === organizationId),
    [mappings, organizationId]
  );

  useEffect(() => {
    if (!organizationId) return;
    setLoading(true);
    setError('');
    loadPlatformBranding(organizationId)
      .then((result) => setBranding(result.branding))
      .catch((cause) => setError(messageOf(cause)))
      .finally(() => setLoading(false));
  }, [organizationId]);

  async function saveBranding() {
    if (!branding) return;
    setBusy('branding');
    setError('');
    setNotice('');
    try {
      const result = await upsertPlatformBranding({
        organizationId,
        botName: branding.botName,
        themeColor: branding.themeColor,
        welcomeMessage: branding.welcomeMessage
      });
      setBranding(result.branding);
      setNotice('机构品牌信息已保存。');
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setBusy('');
    }
  }

  if (!tenants.length) return <State text="暂无机构，创建机构后才能维护配置。" />;
  return (
    <div className="grid min-w-0 gap-4">
      {busy ? <WorkspaceOperationFeedback state="pending" title="正在保存机构品牌" detail="保存完成前请勿重复提交。" /> : null}
      {!busy && error ? <WorkspaceOperationFeedback state="error" title="机构品牌保存失败" detail={error} actionLabel="重新加载" onAction={() => void onReload()} /> : null}
      {!busy && notice ? <WorkspaceOperationFeedback state="success" title="新的品牌配置已由服务端确认" detail={notice} /> : null}
      <section className="management-panel px-4 py-3">
        <label className="block max-w-md text-sm font-medium text-slate-700">选择机构<select className="mt-1 block w-full rounded-md border border-line bg-white px-3 py-2" value={organizationId} onChange={(event) => setOrganizationId(event.target.value)}>{tenants.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
      </section>
      <div className="grid min-w-0 gap-4">
        <section className="management-panel min-w-0 p-5">
          <h3 className="font-semibold text-ink">机构品牌</h3>
          {loading ? <State text="正在读取品牌配置…" /> : branding ? (
            <div className="mt-5 grid gap-4" data-selection-first="branding">
              <Field label="对外服务名称"><input value={branding.botName} maxLength={60} onChange={(event) => setBranding({ ...branding, botName: event.target.value })} /></Field>
              <WorkspaceChoicePresets
                label="主题色方案"
                value={branding.themeColor.toUpperCase()}
                options={brandTonePresets}
                onChange={(themeColor) => setBranding({ ...branding, themeColor })}
                testId="branding-theme-presets"
              />
              <details className="workspace-selection-custom">
                <summary>需要品牌专属色？自定义主题色</summary>
                <div className="mt-2 max-w-xs">
                  <Field label="自定义主题色"><div className="flex items-center gap-3"><input aria-label="自定义主题色" type="color" className="h-10 w-16" value={branding.themeColor} onChange={(event) => setBranding({ ...branding, themeColor: event.target.value.toUpperCase() })} /><output className="text-sm text-muted">{branding.themeColor.toUpperCase()}</output></div></Field>
                </div>
              </details>
              <WorkspaceChoicePresets
                label="欢迎语模板"
                value={branding.welcomeMessage}
                options={welcomeMessagePresets}
                onChange={(welcomeMessage) => setBranding({ ...branding, welcomeMessage })}
                testId="branding-welcome-presets"
              />
              <details className="workspace-selection-custom">
                <summary>需要不同表达？自定义欢迎语</summary>
                <div className="mt-2"><Field label="自定义欢迎语"><textarea rows={4} value={branding.welcomeMessage} maxLength={240} onChange={(event) => setBranding({ ...branding, welcomeMessage: event.target.value })} /></Field></div>
              </details>
              <button type="button" className="management-button-primary justify-self-end" disabled={busy === 'branding'} onClick={() => void saveBranding()}>保存品牌信息</button>
            </div>
          ) : null}
        </section>
      </div>
      <section className="management-panel">
        <div className="management-section-header"><div><h3>渠道状态（只读）</h3><p>{tenantMappings.length} 个入口；客户绑定由机构管理员维护</p></div></div>
        {tenantMappings.length ? <div className="management-data-grid">{tenantMappings.map((item) => (
          <div key={item.id} className="grid grid-cols-[1fr_1fr_120px] gap-3 border-t border-line px-4 py-3 text-sm">
            <span>{platformLabel(item.platform)}</span>
            <span>{tenant?.enterprises.find((entry) => entry.id === item.enterpriseId)?.name || '已授权客户'}</span>
            <span>{item.connectionStatus === 'active' ? '已启用' : '已停用'}</span>
          </div>
        ))}</div> : <State text="该机构暂无渠道入口。" />}
      </section>
    </div>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return <label className="block text-sm"><span className="mb-1 block font-medium text-slate-700">{label}</span><span className="block [&_input]:w-full [&_input]:rounded-md [&_input]:border [&_input]:border-line [&_input]:px-3 [&_input]:py-2 [&_select]:w-full [&_select]:rounded-md [&_select]:border [&_select]:border-line [&_select]:px-3 [&_select]:py-2 [&_textarea]:w-full [&_textarea]:rounded-md [&_textarea]:border [&_textarea]:border-line [&_textarea]:px-3 [&_textarea]:py-2">{children}</span></label>;
}

function State({ text }: { text: string }) {
  return <div className="flex min-h-32 items-center justify-center text-sm text-muted">{text}</div>;
}

function platformLabel(value: string) {
  return ({ wecom: '企业微信', feishu: '飞书', dingtalk: '钉钉', enterprise_portal: '企业客户入口' } as Record<string, string>)[value] || '其他渠道';
}

function messageOf(cause: unknown) {
  return cause instanceof Error ? cause.message : '操作未完成，请稍后重试。';
}
