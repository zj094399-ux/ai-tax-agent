'use client';

import type { ReactNode } from 'react';

export type WorkspaceActionItem = {
  id: string;
  label: string;
  detail: string;
  meta?: string | number;
  tone?: 'default' | 'success' | 'warning' | 'danger';
  primary?: boolean;
  disabled?: boolean;
  disabledReason?: string;
  onClick: () => void;
};

export function WorkspaceActionList({
  label,
  title,
  detail,
  items,
  className = ''
}: {
  label: string;
  title: string;
  detail?: string;
  items: WorkspaceActionItem[];
  className?: string;
}) {
  const primaryActionCount = items.filter((item) => item.primary).length;
  return (
    <section
      className={`workspace-operation-system workspace-operation-list ${className}`.trim()}
      data-operation-list
      data-primary-action-count={primaryActionCount}
      aria-label={label}
    >
      <header className="workspace-operation-list-heading">
        <div><p>{label}</p><h2>{title}</h2>{detail ? <span>{detail}</span> : null}</div>
      </header>
      <div role="list">
        {items.map((item) => (
          <div key={item.id} role="listitem">
            <button
              type="button"
              data-visual-role="row"
              data-operation-action={item.id}
              data-primary={item.primary || undefined}
              data-tone={item.tone || 'default'}
              data-disabled-reason={item.disabled ? item.disabledReason || '当前不可操作' : undefined}
              title={item.disabled ? item.disabledReason : undefined}
              disabled={item.disabled}
              onClick={item.onClick}
            >
              <span className="workspace-operation-marker" aria-hidden="true" />
              <span className="workspace-operation-action-copy"><strong>{item.label}</strong><small>{item.detail}</small></span>
              {item.meta !== undefined ? <span className="workspace-operation-action-meta">{item.meta}</span> : null}
              <span className="workspace-operation-action-arrow" aria-hidden="true">→</span>
            </button>
          </div>
        ))}
      </div>
    </section>
  );
}

export function WorkspaceOperationFeedback({
  state,
  title,
  detail,
  actionLabel,
  onAction,
  className = ''
}: {
  state: 'idle' | 'pending' | 'success' | 'error' | 'disabled';
  title: string;
  detail?: string;
  actionLabel?: string;
  onAction?: () => void;
  className?: string;
}) {
  return (
    <div
      className={`workspace-operation-system workspace-operation-feedback ${className}`.trim()}
      data-operation-feedback
      data-operation-state={state}
      role="status"
      aria-live={state === 'error' ? 'assertive' : 'polite'}
    >
      <span className="workspace-operation-feedback-indicator" aria-hidden="true" />
      <div><strong>{title}</strong>{detail ? <p>{detail}</p> : null}</div>
      {actionLabel && onAction ? <button type="button" onClick={onAction}>{actionLabel}</button> : null}
    </div>
  );
}

type CommitAction = {
  label: string;
  onClick: () => void;
  dataAction?: string;
  disabled?: boolean;
  disabledReason?: string;
  danger?: boolean;
};

export function WorkspaceCommitDock({
  eyebrow,
  title,
  detail,
  stateLabel,
  stateTone = 'default',
  primaryAction,
  secondaryAction,
  children,
  className = ''
}: {
  eyebrow: string;
  title: string;
  detail: string;
  stateLabel: string;
  stateTone?: 'default' | 'success' | 'warning' | 'danger';
  primaryAction: CommitAction;
  secondaryAction?: CommitAction;
  children?: ReactNode;
  className?: string;
}) {
  return (
    <footer
      className={`workspace-operation-system workspace-commit-dock ${className}`.trim()}
      data-operation-card
      data-operation-commit-dock
      data-operation-state={stateTone}
      data-primary-action-count="1"
    >
      <div className="workspace-commit-copy">
        <p>{eyebrow}<span data-tone={stateTone}>{stateLabel}</span></p>
        <strong>{title}</strong>
        <small>{detail}</small>
      </div>
      {children ? <div className="workspace-commit-options">{children}</div> : null}
      <div className="workspace-commit-actions">
        {secondaryAction ? (
          <button
            type="button"
            data-action={secondaryAction.dataAction}
            data-danger={secondaryAction.danger || undefined}
            data-disabled-reason={secondaryAction.disabled ? secondaryAction.disabledReason || '当前不可操作' : undefined}
            title={secondaryAction.disabled ? secondaryAction.disabledReason : undefined}
            disabled={secondaryAction.disabled}
            onClick={secondaryAction.onClick}
          >
            {secondaryAction.label}
          </button>
        ) : null}
        <button
          type="button"
          data-action={primaryAction.dataAction}
          data-primary="true"
          data-danger={primaryAction.danger || undefined}
          data-disabled-reason={primaryAction.disabled ? primaryAction.disabledReason || '当前不可操作' : undefined}
          title={primaryAction.disabled ? primaryAction.disabledReason : undefined}
          disabled={primaryAction.disabled}
          onClick={primaryAction.onClick}
        >
          {primaryAction.label}
        </button>
      </div>
    </footer>
  );
}
