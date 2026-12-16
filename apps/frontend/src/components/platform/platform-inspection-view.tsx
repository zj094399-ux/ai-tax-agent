'use client';

import type { PlatformInspection, PlatformInspectionTarget } from '@/lib/platform-api';
import { TaskOsReadOnlyPreview } from './platform-inspection-preview';

const targetOptions: Array<{ id: PlatformInspectionTarget; label: string }> = [
  { id: 'org_admin', label: '机构经营' },
  { id: 'operator', label: '财税工作台' },
  { id: 'customer', label: '企业客户' },
  { id: 'knowledge', label: '标准知识' }
];

export function PlatformInspectionView({
  inspection,
  ending,
  error,
  onExit,
  onSwitchTarget
}: {
  inspection: PlatformInspection;
  ending: boolean;
  error?: string;
  onExit: () => Promise<void>;
  onSwitchTarget: (target: PlatformInspectionTarget) => Promise<void>;
}) {
  return (
    <div className="grid h-[calc(100vh-40px)] min-h-[680px] min-w-0 grid-rows-[auto_minmax(0,1fr)] gap-3 overflow-hidden bg-white">
      <header className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3">
        <div className="flex min-w-0 flex-wrap items-center gap-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-semibold text-amber-900">
                {inspection.targetProjection === 'knowledge' ? '标准知识临时抽查' : '超级管理员预览'}
              </span>
              <span className="rounded-md border border-amber-300 bg-white px-2 py-0.5 text-xs font-semibold text-amber-800">只读</span>
            </div>
            <p className="mt-1 max-w-64 truncate text-sm text-amber-800">
              {inspection.enterprise?.name || inspection.organization.name}
            </p>
            {inspection.targetProjection === 'knowledge' ? (
              <p className="mt-1 text-xs text-amber-700">不含知识正文 · 最长 15 分钟 · 全程留痕</p>
            ) : null}
          </div>

          <nav className="flex flex-wrap items-center gap-1" aria-label="切换工作界面">
            {targetOptions.map((target) => (
              <button
                key={target.id}
                type="button"
                onClick={() => void onSwitchTarget(target.id)}
                disabled={ending || inspection.targetProjection === target.id}
                aria-current={inspection.targetProjection === target.id ? 'page' : undefined}
                className={`h-11 rounded-md border px-3 text-sm font-semibold focus:outline-none focus:ring-2 focus:ring-amber-400 sm:h-10 ${
                  inspection.targetProjection === target.id
                    ? 'border-amber-400 bg-amber-100 text-amber-950'
                    : 'border-amber-300 bg-white text-amber-900 hover:border-amber-400'
                } disabled:cursor-default disabled:opacity-100`}
              >
                {target.label}
              </button>
            ))}
          </nav>
        </div>

        <div className="flex items-center gap-3">
          {error ? <span className="text-sm text-red-700" aria-live="polite">{error}</span> : null}
          <button type="button" onClick={() => void onExit()} disabled={ending} className="h-11 rounded-md border border-amber-300 bg-white px-3 text-sm font-semibold text-amber-900 hover:border-amber-400 disabled:opacity-60 focus:outline-none focus:ring-2 focus:ring-amber-400 sm:h-10">
            {ending ? '正在切换' : '返回平台管理'}
          </button>
        </div>
      </header>

      <main className="min-h-0 overflow-auto">
        <TaskOsReadOnlyPreview inspection={inspection} />
      </main>
    </div>
  );
}
