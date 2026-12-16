'use client';

import { useState } from 'react';
import type { PlatformPlan, PlatformTenantCreationInput } from '@/lib/platform-api';
import { getPasswordPolicyError } from '@/policies/password-policy';

type FormState = PlatformTenantCreationInput & { confirmPassword: string };
type FormErrors = Partial<Record<keyof FormState, string>>;

const initialForm: FormState = {
  name: '',
  adminName: '',
  adminUsername: '',
  adminInitialPassword: '',
  confirmPassword: '',
  planId: ''
};

export function PlatformCreateTenantDialog({
  plans,
  busy,
  onClose,
  onSubmit
}: {
  plans: PlatformPlan[];
  busy: boolean;
  onClose: () => void;
  onSubmit: (input: PlatformTenantCreationInput) => Promise<void>;
}) {
  const [form, setForm] = useState<FormState>(initialForm);
  const [errors, setErrors] = useState<FormErrors>({});
  const [serverError, setServerError] = useState('');

  function update<K extends keyof FormState>(key: K, value: FormState[K]) {
    setForm((current) => ({ ...current, [key]: value }));
    setErrors((current) => ({ ...current, [key]: undefined }));
    setServerError('');
  }

  async function submit() {
    const nextErrors = validate(form);
    setErrors(nextErrors);
    if (Object.keys(nextErrors).length || busy) return;
    setServerError('');
    try {
      await onSubmit({
        name: form.name.trim(),
        adminName: form.adminName.trim(),
        adminUsername: form.adminUsername.trim(),
        adminInitialPassword: form.adminInitialPassword,
        ...(form.planId ? { planId: form.planId } : {})
      });
      onClose();
    } catch (error) {
      setServerError(error instanceof Error ? error.message : '新增机构失败，请重试。');
    }
  }

  return (
    <dialog open aria-labelledby="create-tenant-title" className="fixed inset-0 z-50 m-0 flex h-screen w-screen max-w-none items-center justify-center border-0 bg-slate-950/35 p-4" onMouseDown={(event) => {
      if (event.target === event.currentTarget && !busy) onClose();
    }}>
      <section className="w-full max-w-2xl overflow-hidden rounded-lg border border-line bg-white shadow-xl">
        <header className="flex items-center justify-between gap-3 border-b border-line px-5 py-4">
          <h2 id="create-tenant-title" className="text-lg font-semibold text-ink">新增机构</h2>
          <button type="button" aria-label="关闭" disabled={busy} onClick={onClose} className="flex h-8 w-8 items-center justify-center rounded-md text-xl text-muted hover:bg-canvas hover:text-ink disabled:opacity-50 focus:outline-none focus:ring-2 focus:ring-brand">×</button>
        </header>

        <div className="grid gap-4 p-5 sm:grid-cols-2">
          <Field label="机构名称" error={errors.name} className="sm:col-span-2">
            <input autoFocus maxLength={120} value={form.name} onChange={(event) => update('name', event.target.value)} />
          </Field>
          <Field label="机构管理员姓名" error={errors.adminName}>
            <input value={form.adminName} onChange={(event) => update('adminName', event.target.value)} />
          </Field>
          <Field label="管理员登录账号" error={errors.adminUsername}>
            <input autoComplete="off" value={form.adminUsername} onChange={(event) => update('adminUsername', event.target.value)} />
          </Field>
          <Field label="登录密码" error={errors.adminInitialPassword}>
            <input type="password" autoComplete="new-password" placeholder="至少 6 位，包含字母和数字" value={form.adminInitialPassword} onChange={(event) => update('adminInitialPassword', event.target.value)} />
          </Field>
          <Field label="确认密码" error={errors.confirmPassword}>
            <input type="password" autoComplete="new-password" value={form.confirmPassword} onChange={(event) => update('confirmPassword', event.target.value)} />
          </Field>
          <Field label="套餐" className="sm:col-span-2">
            <select value={form.planId} onChange={(event) => update('planId', event.target.value)}>
              <option value="">暂不绑定</option>
              {plans.map((plan) => <option key={plan.id} value={plan.id}>{plan.name}</option>)}
            </select>
          </Field>
        </div>

        {serverError ? <p className="mx-5 mb-4 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700" aria-live="polite">{serverError}</p> : null}

        <footer className="flex justify-end gap-2 border-t border-line bg-slate-50 px-5 py-4">
          <button type="button" disabled={busy} onClick={onClose} className="rounded-md border border-line bg-white px-4 py-2 text-sm font-semibold text-slate-700 hover:border-slate-300 disabled:opacity-50 focus:outline-none focus:ring-2 focus:ring-brand">取消</button>
          <button type="button" data-action="create-tenant-submit" disabled={busy} onClick={() => void submit()} className="rounded-md bg-brand px-4 py-2 text-sm font-semibold text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50 focus:outline-none focus:ring-2 focus:ring-brand focus:ring-offset-2">{busy ? '创建中...' : '确认新增'}</button>
        </footer>
      </section>
    </dialog>
  );
}

function validate(form: FormState): FormErrors {
  const errors: FormErrors = {};
  if (!form.name.trim()) errors.name = '请填写机构名称。';
  if (!form.adminName.trim()) errors.adminName = '请填写机构管理员姓名。';
  if (!form.adminUsername.trim()) errors.adminUsername = '请填写管理员登录账号。';
  const passwordError = getPasswordPolicyError(form.adminInitialPassword, { minimumLength: 10 });
  if (passwordError) errors.adminInitialPassword = passwordError;
  if (!form.confirmPassword) errors.confirmPassword = '请再次输入密码。';
  else if (form.adminInitialPassword !== form.confirmPassword) errors.confirmPassword = '两次输入的密码不一致。';
  return errors;
}

function Field({ label, error, className = '', children }: { label: string; error?: string; className?: string; children: React.ReactNode }) {
  return (
    <label className={`block text-sm ${className}`}>
      <span className="mb-1 block text-xs font-semibold text-slate-600">{label}</span>
      <span className="block [&_input]:w-full [&_input]:rounded-md [&_input]:border [&_input]:border-line [&_input]:px-3 [&_input]:py-2.5 [&_select]:w-full [&_select]:rounded-md [&_select]:border [&_select]:border-line [&_select]:px-3 [&_select]:py-2.5">{children}</span>
      {error ? <span className="mt-1 block text-xs text-red-700">{error}</span> : null}
    </label>
  );
}
