import type { ReactNode } from 'react';
import { WorkspaceButton } from './workspace-shell-primitives';

export function ManagementOverviewHero({
  eyebrow,
  title,
  detail,
  actionLabel,
  onAction
}: {
  eyebrow: string;
  title: string;
  detail: string;
  actionLabel: string;
  onAction: () => void;
}) {
  return (
    <section className="management-overview-hero">
      <div><p>{eyebrow}</p><h2>{title}</h2><span>{detail}</span></div>
      <WorkspaceButton variant="primary" onClick={onAction}>{actionLabel}</WorkspaceButton>
    </section>
  );
}

export function ManagementPageHeader({ title, action }: { title: string; action?: ReactNode }) {
  return <header className="management-console-header"><div className="management-header-copy"><p>平台运营工作台</p><h1>{title}</h1></div>{action}</header>;
}
