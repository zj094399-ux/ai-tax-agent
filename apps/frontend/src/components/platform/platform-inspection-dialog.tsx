'use client';

import { useMemo, useState, type FormEvent } from 'react';
import type { PlatformInspectionTarget, PlatformTenant } from '@/lib/platform-api';

type InspectionInput = {
  organizationId: string;
  enterpriseId?: string;
  targetProjection: PlatformInspectionTarget;
  reason: string;
};

export function PlatformInspectionDialog({
  tenant,
  tenants = [],
  initialTarget = 'org_admin',
  initialReason = '',
  busy,
  serverError,
  onClose,
  onSubmit
}: {
  tenant?: PlatformTenant;
  tenants?: PlatformTenant[];
  initialTarget?: PlatformInspectionTarget;
  initialReason?: string;
  busy: boolean;
  serverError?: string;
  onClose: () => void;
  onSubmit: (input: InspectionInput) => Promise<void>;
}) {
  const availableTenants = useMemo(() => tenant ? [tenant] : tenants.filter((item) => item.status === 'active'), [tenant, tenants]);
  const [organizationId, setOrganizationId] = useState(tenant?.id || (availableTenants.length === 1 ? availableTenants[0].id : ''));
  const [targetProjection, setTargetProjection] = useState<PlatformInspectionTarget>(initialTarget);
  const [enterpriseId, setEnterpriseId] = useState('');
  const [reason, setReason] = useState(initialReason);
  const [fieldError, setFieldError] = useState('');
  const selectedTenant = availableTenants.find((item) => item.id === organizationId);
  const activeEnterprises = useMemo(
    () => (selectedTenant?.enterprises || []).filter((enterprise) => enterprise.status !== 'disabled'),
    [selectedTenant]
  );

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    const normalizedReason = reason.trim();
    if (!selectedTenant) {
      setFieldError('请选择机构');
      return;
    }
    if (normalizedReason.length < 6) {
      setFieldError('请填写至少 6 个字符的访问原因');
      return;
    }
    if (targetProjection === 'customer' && !enterpriseId) {
      setFieldError('请选择企业客户');
      return;
    }
    setFieldError('');
    await onSubmit({
      organizationId: selectedTenant.id,
      enterpriseId: targetProjection === 'customer' || targetProjection === 'knowledge'
        ? enterpriseId || undefined
        : undefined,
      targetProjection,
      reason: normalizedReason
    });
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/35 p-4">
      <dialog open className="management-detail-dialog relative m-0 w-full max-w-lg border border-line bg-white p-0" aria-labelledby="inspection-title">
        <div className="management-detail-dialog-header flex items-center justify-between">
          <div className="min-w-0">
            <h2 id="inspection-title" className="truncate text-lg font-semibold text-ink">预览工作界面</h2>
            <p className="mt-1 truncate text-sm text-muted">{tenant?.name || '选择需要检查的机构和界面'}</p>
          </div>
          <button type="button" onClick={onClose} disabled={busy} className="management-button-secondary">
            关闭
          </button>
        </div>

        <form onSubmit={handleSubmit} className="management-detail-form">
          {!tenant ? (
            <label className="management-detail-field">
              机构
              <select
                value={organizationId}
                onChange={(event) => {
                  setOrganizationId(event.target.value);
                  setEnterpriseId('');
                  setFieldError('');
                }}
                className="management-input"
              >
                <option value="">请选择机构</option>
                {availableTenants.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
              </select>
            </label>
          ) : null}

          <label className="management-detail-field">
            工作界面
            <select
              value={targetProjection}
              onChange={(event) => {
                setTargetProjection(event.target.value as PlatformInspectionTarget);
                setEnterpriseId('');
                setFieldError('');
              }}
              className="management-input"
            >
              <option value="org_admin">机构经营</option>
              <option value="operator">财税工作台</option>
              <option value="customer">企业客户</option>
              <option value="knowledge">标准知识抽查</option>
            </select>
          </label>

          {targetProjection === 'customer' || targetProjection === 'knowledge' ? (
            <label className="management-detail-field">
              {targetProjection === 'customer' ? '企业客户' : '企业范围（可选）'}
              <select
                value={enterpriseId}
                onChange={(event) => {
                  setEnterpriseId(event.target.value);
                  setFieldError('');
                }}
                disabled={!selectedTenant}
                className="management-input"
              >
                <option value="">{targetProjection === 'customer' ? '请选择企业客户' : '全部机构知识'}</option>
                {activeEnterprises.map((enterprise) => (
                  <option key={enterprise.id} value={enterprise.id}>{enterprise.name}</option>
                ))}
              </select>
            </label>
          ) : null}

          <label className="management-detail-field">
            访问原因
            <input
              value={reason}
              onChange={(event) => {
                setReason(event.target.value);
                setFieldError('');
              }}
              placeholder="例如：检查工作界面和功能"
              maxLength={160}
              className="management-input"
            />
          </label>

          {targetProjection === 'knowledge' ? (
            <div className="rounded-md border border-blue-100 bg-blue-50 px-3 py-3 text-sm leading-6 text-slate-700">
              仅查看知识分类、范围与发布状态，不显示正文，也不能编辑、发布或停用。访问最长 15 分钟，开始、查看和退出均保留操作记录。
            </div>
          ) : null}

          {fieldError || serverError ? (
            <p className="text-sm text-red-700" aria-live="polite">{fieldError || serverError}</p>
          ) : null}

          <div className="management-detail-actions">
            <button type="button" onClick={onClose} disabled={busy} className="management-button-secondary">
              取消
            </button>
            <button type="submit" disabled={busy} className="management-button-primary">
              {busy ? '正在进入' : '进入预览'}
            </button>
          </div>
        </form>
      </dialog>
    </div>
  );
}
