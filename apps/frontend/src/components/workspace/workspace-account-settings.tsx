'use client';

import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

export function WorkspaceAccountSettings({
  userName,
  roleLabel,
  busy = false,
  workspaceOptions = [],
  onSwitchWorkspace,
  onSwitchAccount
}: {
  userName: string;
  roleLabel: string;
  busy?: boolean;
  workspaceOptions?: Array<{ id: string; label: string; href: string }>;
  onSwitchWorkspace?: (href: string) => void;
  onSwitchAccount: () => void | Promise<unknown>;
}) {
  const [switching, setSwitching] = useState(false);
  const [switchError, setSwitchError] = useState('');
  const settingsRef = useRef<HTMLDetailsElement>(null);
  const shieldRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (switching) shieldRef.current?.focus();
  }, [switching]);

  async function switchAccount() {
    if (switching) return;
    setSwitchError('');
    setSwitching(true);
    settingsRef.current?.removeAttribute('open');
    try {
      await onSwitchAccount();
    } catch {
      setSwitching(false);
      setSwitchError('切换账号失败，请重试。');
      settingsRef.current?.setAttribute('open', '');
      requestAnimationFrame(() => settingsRef.current?.querySelector<HTMLElement>('summary')?.focus());
    }
  }

  return (
    <>
      <details ref={settingsRef} className="workspace-account-settings" data-account-settings="top-right">
        <summary className="workspace-account-settings-trigger">
          <span aria-hidden="true">⚙</span>
          <span>设置</span>
        </summary>
        <div className="workspace-account-settings-menu">
          <div className="workspace-account-settings-identity">
            <strong title={userName}>{userName}</strong>
            <span>{roleLabel}</span>
          </div>
          {workspaceOptions.length ? (
            <div className="workspace-account-settings-group" aria-label="切换工作台">
              <span>切换工作台</span>
              {workspaceOptions.map((option) => (
                <button key={option.id} type="button" disabled={busy} onClick={() => onSwitchWorkspace?.(option.href)}>
                  {option.label}
                </button>
              ))}
            </div>
          ) : null}
          <button type="button" disabled={busy || switching} onClick={() => void switchAccount()}>
            切换账号
          </button>
          {switchError ? <p className="workspace-account-settings-error" role="alert">{switchError}</p> : null}
        </div>
      </details>
      {switching ? createPortal((
        <div
          ref={shieldRef}
          className="workspace-account-switching-shield"
          data-account-switching-shield="true"
          role="status"
          aria-live="assertive"
          tabIndex={-1}
        >
          <strong>正在切换账号</strong>
          <span>正在清除当前会话，请稍候。</span>
        </div>
      ), document.body) : null}
    </>
  );
}
