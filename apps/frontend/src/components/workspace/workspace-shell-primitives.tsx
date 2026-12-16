'use client';

import { useEffect, useRef, type ButtonHTMLAttributes, type ReactNode } from 'react';
import { workspaceTargetLabel, type WorkspaceNavigationGroup } from './workspace-navigation';
import { WorkspaceIcon } from './workspace-icons';

export function WorkspacePrimaryNavigation<T extends string>({
  ariaLabel,
  items,
  activeTarget,
  onSelectTarget,
  countForTarget,
  variant = 'management',
  showSecondary = true
}: {
  ariaLabel: string;
  items: readonly WorkspaceNavigationGroup<T>[];
  activeTarget: T;
  onSelectTarget: (target: T) => void;
  countForTarget?: (target: T) => number | null;
  variant?: 'management' | 'operator';
  showSecondary?: boolean;
}) {
  const activeGroup = items.find((item) => item.targets.includes(activeTarget));
  const buttonClass = variant === 'operator' ? 'operator-workbench-nav-item' : 'management-console-nav-item';
  return (
    <nav className="workspace-navigation" aria-label={ariaLabel}>
      <div className="workspace-primary-navigation" data-navigation-level="primary">
        {items.map((item) => {
          const active = item.id === activeGroup?.id;
          const count = item.targets.reduce((sum, target) => sum + (countForTarget?.(target) || 0), 0);
          return (
            <button
              key={item.id}
              type="button"
              data-primary-navigation-id={item.id}
              data-default-workspace-id={item.targets[0]}
              data-navigation-targets={item.targets.join(' ')}
              data-active={active}
              aria-current={active && (item.targets.length === 1 || !showSecondary) ? 'page' : undefined}
              aria-expanded={showSecondary && item.targets.length > 1 ? active : undefined}
              className={buttonClass}
              onClick={() => onSelectTarget(item.targets[0])}
            >
              <span className="workspace-navigation-label">
                <span className="workspace-navigation-icon"><WorkspaceIcon name={item.id} /></span>
                <span>{item.label}</span>
              </span>
              {count > 0 ? <span className="workspace-navigation-count">{count}</span> : null}
            </button>
          );
        })}
      </div>
      {showSecondary && activeGroup && activeGroup.targets.length > 1 ? (
        <div className="workspace-secondary-navigation" data-navigation-level="secondary" aria-label={`${activeGroup.label}内页`}>
          {activeGroup.targets.map((target) => {
            const active = target === activeTarget;
            const count = countForTarget?.(target);
            return (
              <button
                key={target}
                type="button"
                data-workspace-id={target}
                data-active={active}
                aria-current={active ? 'page' : undefined}
                onClick={() => onSelectTarget(target)}
              >
                <span>{activeGroup.targetLabels?.[target] || workspaceTargetLabel(target)}</span>
                {count && count > 0 ? <span>{count}</span> : null}
              </button>
            );
          })}
        </div>
      ) : null}
    </nav>
  );
}

export function WorkspacePageHeader({ title, action, children }: { title: string; action?: ReactNode; children?: ReactNode }) {
  return <header className="zl-workspace-page-header"><div><h1>{title}</h1>{children}</div>{action}</header>;
}

export type WorkspaceButtonVariant = 'primary' | 'secondary' | 'danger' | 'ghost';
export type WorkspaceButtonSize = 'compact' | 'regular' | 'touch';

export function WorkspaceButton({
  variant = 'secondary',
  size = 'regular',
  className = '',
  type = 'button',
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: WorkspaceButtonVariant;
  size?: WorkspaceButtonSize;
}) {
  return (
    <button
      {...props}
      type={type}
      className={`zl-workspace-button ${className}`.trim()}
      data-variant={variant}
      data-size={size}
    />
  );
}

export function WorkspaceSurface({ children, as = 'section' }: { children: ReactNode; as?: 'section' | 'article' | 'div' }) {
  const Element = as;
  return <Element className="zl-workspace-surface">{children}</Element>;
}

export function WorkspaceState({ title, detail, action }: { title: string; detail?: string; action?: ReactNode }) {
  return <div className="zl-workspace-state" role="status"><strong>{title}</strong>{detail ? <p>{detail}</p> : null}{action}</div>;
}

export function WorkspaceField({ label, error, children }: { label: string; error?: string; children: ReactNode }) {
  return <label className="zl-workspace-field"><span>{label}</span>{children}{error ? <small role="alert">{error}</small> : null}</label>;
}

export function WorkspaceList({ label, children }: { label: string; children: ReactNode }) {
  return <div className="zl-workspace-list" role="list" aria-label={label}>{children}</div>;
}

export function WorkspaceDrawer({ open, title, onClose, children }: OverlayProps) {
  return <WorkspaceOverlay kind="drawer" open={open} title={title} onClose={onClose}>{children}</WorkspaceOverlay>;
}

export function WorkspaceDialog({ open, title, onClose, children }: OverlayProps) {
  return <WorkspaceOverlay kind="dialog" open={open} title={title} onClose={onClose}>{children}</WorkspaceOverlay>;
}

type OverlayProps = { open: boolean; title: string; onClose: () => void; children: ReactNode };

function WorkspaceOverlay({ kind, open, title, onClose, children }: OverlayProps & { kind: 'drawer' | 'dialog' }) {
  const panelRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!open) return;
    triggerRef.current = document.activeElement as HTMLElement;
    panelRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
      if (event.key === 'Tab') trapOverlayFocus(event, panelRef.current);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      triggerRef.current?.focus();
    };
  }, [onClose, open]);
  if (!open) return null;
  return (
    <div className="zl-workspace-overlay" data-kind={kind} role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div ref={panelRef} className="zl-workspace-overlay-panel" role="dialog" aria-modal="true" aria-label={title} tabIndex={-1}>
        <header><h2>{title}</h2><button type="button" onClick={onClose} aria-label={`关闭${title}`}>关闭</button></header>
        <div>{children}</div>
      </div>
    </div>
  );
}

function trapOverlayFocus(event: KeyboardEvent, panel: HTMLElement | null) {
  if (!panel) return;
  const focusable = [...panel.querySelectorAll<HTMLElement>(
    'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
  )].filter((element) => !element.hidden && element.getAttribute('aria-hidden') !== 'true');
  if (!focusable.length) {
    event.preventDefault();
    panel.focus();
    return;
  }
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (document.activeElement === panel || !panel.contains(document.activeElement)) {
    event.preventDefault();
    (event.shiftKey ? last : first).focus();
  } else if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
}
