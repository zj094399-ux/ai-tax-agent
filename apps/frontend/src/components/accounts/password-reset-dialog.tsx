'use client';

import { useState } from 'react';
import {
  resetManagedAccountPassword,
  type ManagedAccount,
  type ManagedPasswordResetResult
} from '@/lib/agency-api';
import { getPasswordPolicyError } from '@/policies/password-policy';

export function PasswordResetDialog({
  account,
  organizationId,
  onClose,
  onReset
}: {
  account: ManagedAccount;
  organizationId?: string;
  onClose: () => void;
  onReset?: (result: ManagedPasswordResetResult) => void;
}) {
  const [newPassword, setNewPassword] = useState('');
  const [result, setResult] = useState<ManagedPasswordResetResult>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const passwordError = newPassword ? getPasswordPolicyError(newPassword, { minimumLength: 10 }) : undefined;

  async function resetPassword() {
    if (passwordError || busy) return;
    setBusy(true);
    setError('');
    try {
      const next = await resetManagedAccountPassword({
        userId: account.id,
        organizationId,
        newPassword: newPassword || undefined
      });
      setNewPassword('');
      setResult(next);
      onReset?.(next);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '密码重置失败，请稍后重试。');
    } finally {
      setBusy(false);
    }
  }

  async function copyPassword() {
    if (!result?.initialPassword) return;
    try {
      await navigator.clipboard.writeText(result.initialPassword);
      setCopied(true);
    } catch {
      setError('复制失败，请手动选择密码并复制。');
    }
  }

  return (
    <dialog
      open
      aria-labelledby="managed-password-reset-title"
      className="fixed inset-0 z-50 m-0 flex h-screen w-screen max-w-none items-center justify-center border-0 bg-slate-950/30 p-4"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
    >
      <section className="w-full max-w-lg overflow-hidden rounded-lg border border-line bg-white shadow-xl">
        <header className="border-b border-line px-5 py-4">
          <p className="text-xs font-semibold text-muted">{result ? '重置完成' : '账号安全'}</p>
          <h2 id="managed-password-reset-title" className="mt-1 text-lg font-semibold text-ink">
            {result ? `${account.name}的新密码` : `重置“${account.name}”的密码`}
          </h2>
        </header>

        {result ? (
          <div className="grid gap-4 px-5 py-4">
            <div className="management-alert" data-tone="success" aria-live="polite">
              密码已重置，原有 {result.revokedSessionCount} 个登录会话已退出。
            </div>
            <div>
              <p className="text-sm font-medium text-ink">请立即安全交给本人</p>
              <p className="mt-1 text-sm leading-6 text-muted">该密码只显示这一次。关闭窗口后无法再次查看。</p>
            </div>
            <div className="flex items-center gap-2 rounded-md border border-line bg-canvas p-3">
              <code className="min-w-0 flex-1 select-all break-all text-sm font-semibold text-ink">
                {result.initialPassword}
              </code>
              <button type="button" onClick={() => void copyPassword()} className="management-button-secondary shrink-0">
                {copied ? '已复制' : '复制密码'}
              </button>
            </div>
            <p className="text-xs leading-5 text-muted">
              客户、任务、账务事实、审批记录和操作记录均未删除或改变。
            </p>
            {error ? <div className="management-alert" data-tone="danger">{error}</div> : null}
          </div>
        ) : (
          <div className="grid gap-4 px-5 py-4">
            <div>
              <p className="text-sm font-medium text-ink">账号：{account.username}</p>
              <p className="mt-1 text-sm leading-6 text-muted">
                重置后，该账号在其他设备上的登录会话会立即退出，业务数据和历史责任记录不受影响。
              </p>
            </div>
            <label className="block text-sm">
              <span className="font-medium text-ink">指定新密码（可选）</span>
              <input
                autoFocus
                type="password"
                value={newPassword}
                onChange={(event) => {
                  setNewPassword(event.target.value);
                  setError('');
                }}
                autoComplete="new-password"
                placeholder="留空则由系统生成安全密码"
                aria-invalid={Boolean(passwordError)}
                className="mt-2 h-10 w-full rounded-md border border-line bg-white px-3 text-sm text-ink outline-none focus:border-brand focus:ring-2 focus:ring-blue-100"
              />
              <span className={`mt-2 block text-xs leading-5 ${passwordError ? 'text-red-700' : 'text-muted'}`}>
                {passwordError || '手动指定时至少 10 位，并同时包含字母和数字。'}
              </span>
            </label>
            <div className="rounded-md border border-line bg-canvas px-3 py-3 text-xs leading-5 text-muted">
              系统不会保存或再次展示明文密码，也不会通过操作记录写入密码。
            </div>
            {error ? <div className="management-alert" data-tone="danger" aria-live="polite">{error}</div> : null}
          </div>
        )}

        <footer className="flex justify-end gap-2 border-t border-line bg-canvas px-5 py-4">
          {result ? (
            <button type="button" onClick={onClose} className="management-button-primary">我已保存，关闭</button>
          ) : (
            <>
              <button type="button" disabled={busy} onClick={onClose} className="management-button-secondary">取消</button>
              <button
                type="button"
                disabled={busy || Boolean(passwordError)}
                onClick={() => void resetPassword()}
                className="management-button-primary"
              >
                {busy ? '正在重置…' : '确认重置密码'}
              </button>
            </>
          )}
        </footer>
      </section>
    </dialog>
  );
}
