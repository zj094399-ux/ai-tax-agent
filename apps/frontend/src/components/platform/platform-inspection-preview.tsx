'use client';

import type { ReactNode } from 'react';
import type { InspectionSnapshotRecord, PlatformInspection } from '@/lib/platform-api';

type Metric = { label: string; value: string };
type TableColumn = { key: string; label: string; className?: string };
type TableRow = { id: string; values: Record<string, string>; status?: string };

export function TaskOsReadOnlyPreview({ inspection }: { inspection: PlatformInspection }) {
  const snapshot = inspection.snapshot;
  if (inspection.targetProjection === 'org_admin') {
    return <AgencyInspectionPreview inspection={inspection} />;
  }
  if (inspection.targetProjection === 'customer') {
    return <CustomerInspectionPreview inspection={inspection} />;
  }
  if (inspection.targetProjection === 'knowledge') {
    return <KnowledgeInspectionPreview inspection={inspection} />;
  }
  return <OperatorInspectionPreview inspection={inspection} />;
}

function KnowledgeInspectionPreview({ inspection }: { inspection: PlatformInspection }) {
  const records = sortRecords(inspection.snapshot.knowledgeRecords);
  const rows = records.map((item, index) => ({
    id: `${text(item, 'knowledgeSourceId') || 'knowledge'}-${index}`,
    status: text(item, 'status'),
    values: {
      layer: knowledgeLayerLabel(text(item, 'knowledgeLayer')),
      source: knowledgeSourceLabel(text(item, 'sourceType')),
      scope: text(item, 'enterpriseId') ? '指定企业' : '机构通用',
      version: text(item, 'latestVersionNo') ? `第 ${text(item, 'latestVersionNo')} 次更新` : '暂无更新记录',
      sensitivity: sensitivityLabel(text(item, 'sensitivity')),
      status: knowledgeStatusLabel(text(item, 'status')),
      updated: formatDateTime(text(item, 'updatedAt'))
    }
  }));
  const published = records.filter((item) => text(item, 'status') === 'published').length;
  const sensitive = records.filter((item) => ['sensitive', 'restricted'].includes(text(item, 'sensitivity'))).length;
  const expiring = records.filter((item) => {
    const expiresAt = new Date(text(item, 'expiresAt')).getTime();
    return Number.isFinite(expiresAt) && expiresAt <= Date.now() + 30 * 24 * 60 * 60 * 1000;
  }).length;

  return (
    <InspectionFrame
      title="标准知识发布信息"
      metrics={[
        { label: '知识记录', value: records.length.toString() },
        { label: '已发布', value: published.toString() },
        { label: '敏感记录', value: sensitive.toString() },
        { label: '30 天内到期', value: expiring.toString() }
      ]}
      columns={[
        { key: 'layer', label: '知识层级' },
        { key: 'source', label: '来源类型' },
        { key: 'scope', label: '适用范围' },
        { key: 'version', label: '更新记录' },
        { key: 'sensitivity', label: '敏感级别' },
        { key: 'updated', label: '更新时间' },
        { key: 'status', label: '状态' }
      ]}
      rows={rows}
      emptyText="该范围暂无可抽查的标准知识"
      asideTitle="访问边界"
      asideRows={[]}
      asideContent={(
        <div className="space-y-3 text-sm leading-6 text-slate-700">
          <p>仅展示分类、范围、更新记录、敏感级别和状态。</p>
          <p>知识标题、正文、来源地址、负责人和复核人均不返回。</p>
          <p>平台管理员不能在此编辑、发布、回滚或停用机构知识。</p>
        </div>
      )}
    />
  );
}

function AgencyInspectionPreview({ inspection }: { inspection: PlatformInspection }) {
  const { snapshot } = inspection;
  const workItems = sortRecords([
    ...snapshot.taxTasks,
    ...snapshot.businessObjects,
    ...snapshot.tickets,
    ...snapshot.invoices
  ]);
  const staff = snapshot.users.filter((record) => !recordRoles(record).some((role) => ['system_admin', 'enterprise_user'].includes(role)));
  const rows = snapshot.enterprises.map((enterprise) => {
    const enterpriseItems = workItems.filter((item) => text(item, 'enterpriseId') === text(enterprise, 'id'));
    return {
      id: text(enterprise, 'id'),
      status: text(enterprise, 'status'),
      values: {
        customer: text(enterprise, 'name') || '未命名客户',
        owner: text(enterprise, 'responsibleUserName') || '未分配具体负责人',
        service: text(enterprise, 'servicePlan') || '-',
        matters: enterpriseItems.length.toString(),
        status: statusLabel(text(enterprise, 'status'))
      }
    };
  });
  const alerts = sortRecords(snapshot.businessAlerts);

  return (
    <InspectionFrame
      title="机构经营"
      metrics={[
        { label: '服务客户', value: snapshot.enterprises.length.toString() },
        { label: '服务事项', value: workItems.length.toString() },
        { label: '风险事项', value: alerts.length.toString() },
        { label: '机构成员', value: staff.length.toString() }
      ]}
      columns={[
        { key: 'customer', label: '客户' },
        { key: 'owner', label: '负责人' },
        { key: 'service', label: '服务方案' },
        { key: 'matters', label: '事项' },
        { key: 'status', label: '状态' }
      ]}
      rows={rows}
      emptyText="当前机构没有可巡检的客户"
      asideTitle="风险事项"
      asideRows={alerts.slice(0, 8)}
    />
  );
}

function OperatorInspectionPreview({ inspection }: { inspection: PlatformInspection }) {
  const { snapshot } = inspection;
  const workItems = sortRecords([
    ...snapshot.taxTasks,
    ...snapshot.businessObjects,
    ...snapshot.tickets,
    ...snapshot.invoices
  ]);
  const enterpriseNames = new Map(snapshot.enterprises.map((item) => [text(item, 'id'), text(item, 'name')]));
  const rows = workItems.map((item, index) => ({
    id: `${text(item, 'id') || 'record'}-${index}`,
    status: text(item, 'status'),
    values: {
      customer: enterpriseNames.get(text(item, 'enterpriseId')) || '未关联客户',
      matter: recordTitle(item),
      type: recordTypeLabel(text(item, 'type')),
      owner: text(item, 'assigneeName') || '未分配',
      updated: formatDateTime(text(item, 'updatedAt') || text(item, 'createdAt')),
      status: statusLabel(text(item, 'status'))
    }
  }));
  const alerts = sortRecords(snapshot.businessAlerts);

  return (
    <InspectionFrame
      title="财税工作台"
      metrics={[
        { label: '申报事项', value: snapshot.taxTasks.length.toString() },
        { label: '业务事项', value: snapshot.businessObjects.length.toString() },
        { label: '客户咨询', value: snapshot.tickets.length.toString() },
        { label: '风险提示', value: alerts.length.toString() }
      ]}
      columns={[
        { key: 'customer', label: '客户' },
        { key: 'matter', label: '当前事项' },
        { key: 'type', label: '类型' },
        { key: 'owner', label: '负责人' },
        { key: 'updated', label: '更新时间' },
        { key: 'status', label: '状态' }
      ]}
      rows={rows}
      emptyText="当前没有可巡检事项"
      asideTitle="风险提示"
      asideRows={alerts}
    />
  );
}

function CustomerInspectionPreview({ inspection }: { inspection: PlatformInspection }) {
  const { snapshot } = inspection;
  const enterprise = snapshot.enterprises[0];
  const workItems = sortRecords([
    ...snapshot.businessObjects,
    ...snapshot.taxTasks,
    ...snapshot.tickets,
    ...snapshot.invoices
  ]);
  const rows = workItems.map((item, index) => ({
    id: `${text(item, 'id') || 'record'}-${index}`,
    status: text(item, 'status'),
    values: {
      matter: recordTitle(item),
      type: recordTypeLabel(text(item, 'type')),
      updated: formatDateTime(text(item, 'updatedAt') || text(item, 'createdAt')),
      status: statusLabel(text(item, 'status'))
    }
  }));
  return (
    <InspectionFrame
      title={text(enterprise, 'name') || inspection.enterprise?.name || '企业客户'}
      metrics={[
        { label: '服务事项', value: snapshot.businessObjects.length.toString() },
        { label: '申报事项', value: snapshot.taxTasks.length.toString() },
        { label: '客户咨询', value: snapshot.tickets.length.toString() },
        { label: '开票事项', value: snapshot.invoices.length.toString() }
      ]}
      columns={[
        { key: 'matter', label: '服务事项' },
        { key: 'type', label: '类型' },
        { key: 'updated', label: '更新时间' },
        { key: 'status', label: '状态' }
      ]}
      rows={rows}
      emptyText="当前没有服务事项"
      asideTitle="服务事项"
      asideRows={sortRecords(snapshot.businessObjects).slice(0, 8)}
    />
  );
}

function InspectionFrame({
  title,
  metrics,
  columns,
  rows,
  emptyText,
  asideTitle,
  asideRows,
  asideContent
}: {
  title: string;
  metrics: Metric[];
  columns: TableColumn[];
  rows: TableRow[];
  emptyText: string;
  asideTitle: string;
  asideRows: InspectionSnapshotRecord[];
  asideContent?: ReactNode;
}) {
  return (
    <section className="platform-inspection-preview grid min-h-[420px] grid-rows-[auto_auto_minmax(0,1fr)] gap-3 bg-white text-ink">
      <h1 className="text-2xl font-semibold leading-8 text-ink">{title}</h1>
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {metrics.map((metric) => (
          <div key={metric.label} className="rounded-lg border border-line bg-white px-4 py-3 shadow-panel">
            <p className="text-xs font-medium text-muted">{metric.label}</p>
            <p className="mt-2 text-2xl font-semibold text-ink">{metric.value}</p>
          </div>
        ))}
      </div>

      <div className="grid min-h-0 gap-3 xl:grid-cols-[minmax(0,1fr)_280px]">
        <section className="min-h-0 overflow-hidden rounded-lg border border-line bg-white shadow-panel">
          <div className="border-b border-line px-4 py-3">
            <h2 className="text-lg font-semibold leading-[26px] text-ink">事项明细</h2>
          </div>
          <div className="min-h-0 overflow-auto">
            <div className="hidden md:grid gap-3 bg-canvas px-4 py-3 text-xs font-medium text-muted" style={{ gridTemplateColumns: `repeat(${columns.length}, minmax(0, 1fr))` }}>
              {columns.map((column) => <span key={column.key} className={column.className}>{column.label}</span>)}
            </div>
            {rows.map((row) => (
              <div key={row.id}>
                <div className="hidden md:grid items-center gap-3 border-t border-line px-4 py-3 text-sm" style={{ gridTemplateColumns: `repeat(${columns.length}, minmax(0, 1fr))` }}>
                  {columns.map((column) => column.key === 'status'
                    ? <StatusBadge key={column.key} value={row.values[column.key]} status={row.status} />
                    : <span key={column.key} className="min-w-0 truncate text-slate-700" title={row.values[column.key]}>{row.values[column.key] || '-'}</span>)}
                </div>
                <div className="grid gap-2 border-t border-line p-4 md:hidden">
                  {columns.map((column) => (
                    <div key={column.key} className="grid grid-cols-[88px_minmax(0,1fr)] items-start gap-3 text-sm">
                      <span className="text-xs font-medium text-muted">{column.label}</span>
                      {column.key === 'status'
                        ? <StatusBadge value={row.values[column.key]} status={row.status} />
                        : <span className="min-w-0 break-words text-slate-700">{row.values[column.key] || '-'}</span>}
                    </div>
                  ))}
                </div>
              </div>
            ))}
            {!rows.length ? <p className="px-4 py-12 text-center text-sm text-muted">{emptyText}</p> : null}
          </div>
        </section>

        <aside className="min-h-0 overflow-auto rounded-lg border border-line bg-white p-4 shadow-panel">
          <h2 className="text-sm font-semibold text-ink">{asideTitle}</h2>
          <div className="mt-3 space-y-2">
            {asideContent}
            {asideRows.map((item, index) => (
              <div key={`${text(item, 'id') || 'record'}-${index}`} className="rounded-md border border-line bg-canvas p-3">
                <p className="text-sm font-medium text-ink">{recordTitle(item)}</p>
                <div className="mt-2 flex items-center justify-between gap-2 text-xs text-muted">
                  <span>{formatDateTime(text(item, 'updatedAt') || text(item, 'createdAt'))}</span>
                  <span>{statusLabel(text(item, 'status'))}</span>
                </div>
              </div>
            ))}
            {!asideRows.length && !asideContent ? <p className="py-8 text-center text-sm text-muted">暂无数据</p> : null}
          </div>
        </aside>
      </div>
    </section>
  );
}

function StatusBadge({ value, status = '' }: { value: string; status?: string }) {
  const className = isCompletedStatus(status)
    ? 'bg-emerald-50 text-emerald-700'
    : /risk|failed|rejected|blocked|overdue/.test(status)
      ? 'bg-red-50 text-red-700'
      : 'bg-amber-50 text-amber-700';
  return <span className={`w-fit rounded-md px-2 py-1 text-xs font-medium ${className}`}>{value || '-'}</span>;
}

function sortRecords(records: InspectionSnapshotRecord[]): InspectionSnapshotRecord[] {
  return [...records].sort((left, right) => {
    return timestamp(right) - timestamp(left);
  });
}

function isCompletedStatus(status: string): boolean {
  return ['completed', 'confirmed', 'customer_confirmed', 'completed_with_evidence', 'archived', 'closed', 'succeeded', 'posted', 'done'].includes(status);
}

function statusLabel(status: string): string {
  const labels: Record<string, string> = {
    active: '服务中',
    pending: '待处理',
    created: '待处理',
    collecting: '收集中',
    processing: '处理中',
    pending_review: '待审核',
    approved: '已批准',
    done: '已完成',
    generated: '待审核',
    completed: '已完成',
    completed_with_evidence: '已提交回执',
    confirmed: '已确认',
    customer_confirmed: '客户已确认',
    archived: '已归档',
    closed: '已关闭',
    succeeded: '已完成',
    rejected: '已驳回',
    failed: '处理失败',
    disabled: '已停用',
    open: '待处理',
    assigned: '已分配',
    waiting_confirmation: '待客户确认',
    pending_approval: '待审批',
    needs_review: '待复核',
    recorded: '已记录'
  };
  return labels[status] || status || '状态未提供';
}

function recordTypeLabel(type: string): string {
  const labels: Record<string, string> = {
    consultation: '客户咨询',
    customer_service: '客户服务',
    invoice: '开票',
    bookkeeping: '做账',
    tax: '申报',
    tax_filing: '申报',
    risk: '风险',
    collection: '收费跟进',
    human_handoff: '人工跟进'
  };
  return labels[type] || '服务事项';
}

function recordTitle(record: InspectionSnapshotRecord): string {
  const title = text(record, 'title');
  const type = text(record, 'type');
  if (title && !/^[a-z][a-z0-9_:-]*$/i.test(title)) return title;
  return recordTypeLabel(type || title);
}

function recordRoles(record: InspectionSnapshotRecord): string[] {
  return Array.isArray(record.roles) ? record.roles.map(String) : [];
}

function knowledgeLayerLabel(value: string): string {
  return ({
    customer_service: '客户服务',
    professional_tax: '财税专业',
    agency_operation: '代账业务',
    organization_policy: '机构制度',
    risk_case: '风险案例'
  } as Record<string, string>)[value] || value || '未分类';
}

function knowledgeSourceLabel(value: string): string {
  return ({
    regulation: '法规政策',
    authority_guidance: '主管部门口径',
    organization_sop: '机构制度',
    professional_standard: '专业规范',
    practical_experience: '实务经验',
    communication_template: '沟通模板'
  } as Record<string, string>)[value] || value || '未分类';
}

function sensitivityLabel(value: string): string {
  return ({
    public: '公开',
    internal: '内部',
    sensitive: '敏感',
    restricted: '受限'
  } as Record<string, string>)[value] || value || '未标注';
}

function knowledgeStatusLabel(value: string): string {
  return ({
    draft: '草稿',
    pending_review: '待复核',
    published: '已发布',
    deprecated: '已停用',
    expired: '已失效'
  } as Record<string, string>)[value] || value || '状态未提供';
}

function text(record: InspectionSnapshotRecord | undefined, key: string): string {
  const value = record?.[key];
  return value === undefined || value === null ? '' : String(value);
}

function timestamp(record: InspectionSnapshotRecord): number {
  return new Date(text(record, 'updatedAt') || text(record, 'createdAt') || 0).getTime();
}

function formatDateTime(value: string): string {
  const date = new Date(value);
  if (!value || Number.isNaN(date.getTime())) return '-';
  return new Intl.DateTimeFormat('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).format(date);
}
