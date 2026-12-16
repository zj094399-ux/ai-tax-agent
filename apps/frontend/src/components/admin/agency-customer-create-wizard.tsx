'use client';

import { useState, type ReactNode } from 'react';
import { createAgencyCustomer, type AccountCredentialDelivery } from '@/lib/agency-api';
import type { OperationTeamMember } from '@/lib/org-operations-api';
import { defaultCustomerOwner } from './customer-create-defaults';
import { getPasswordPolicyError } from '@/policies/password-policy';

type CreateInput = Parameters<typeof createAgencyCustomer>[0];
type CreateResult = Awaited<ReturnType<typeof createAgencyCustomer>>;

export function AgencyCustomerCreateWizard({
  team,
  currentUserId,
  busy,
  onCreate,
  onDone
}: {
  team: OperationTeamMember[];
  currentUserId: string;
  busy: boolean;
  onCreate: (input: CreateInput) => Promise<CreateResult | undefined>;
  onDone: () => void;
}) {
  const [step, setStep] = useState(1);
  const [company, setCompany] = useState('');
  const [name, setName] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [owner, setOwner] = useState(() => defaultCustomerOwner(team, currentUserId));
  const [customPassword, setCustomPassword] = useState(false);
  const [servicePlan, setServicePlan] = useState('standard');
  const [credential, setCredential] = useState<AccountCredentialDelivery>();
  const passwordError = password ? getPasswordPolicyError(password) : '';
  const steps = ['基本信息', '账号与服务', '完成'];

  async function submit() {
    const result = await onCreate({
      username,
      name,
      company,
      initialPassword: customPassword ? password : undefined,
      assignedTeamId: '',
      servicePlan,
      responsibleUserId: owner
    });
    const delivery = result?.credentialDelivery || (result?.initialPassword ? {
      username,
      initialPassword: result.initialPassword,
      subjectName: name,
      enterpriseName: company,
      displayOnce: true as const
    } : undefined);
    if (delivery) {
      setCredential(delivery);
      setStep(3);
    }
  }

  return (
    <section className="management-inline-form" aria-label="新建客户向导">
      <ol className="customer-create-steps" aria-label="创建步骤">
        {steps.map((label, index) => (
          <li key={label} data-active={step === index + 1} data-complete={step > index + 1}>
            <span>{index + 1}</span>{label}
          </li>
        ))}
      </ol>
      <div data-customer-wizard-step={step} className="customer-create-step">
        {step === 1 ? (
          <div className="grid gap-3 sm:grid-cols-2">
            <WizardField label="企业名称"><input autoFocus value={company} onChange={(event) => setCompany(event.target.value)} /></WizardField>
            <WizardField label="联系人"><input value={name} onChange={(event) => setName(event.target.value)} /></WizardField>
          </div>
        ) : null}
        {step === 2 ? (
          <div className="grid gap-3 sm:grid-cols-2">
            <WizardField label="登录账号"><input autoFocus value={username} onChange={(event) => setUsername(event.target.value)} /></WizardField>
            <WizardField label="负责人">
              <select value={owner} onChange={(event) => setOwner(event.target.value)}>
                <option value="">请选择</option>
                {team.map((member) => <option key={member.userId} value={member.userId}>{member.name}</option>)}
              </select>
            </WizardField>
            <div className="sm:col-span-2">
              <label className="flex min-h-11 items-center gap-2 text-sm text-ink">
                <input type="checkbox" checked={!customPassword} onChange={(event) => { setCustomPassword(!event.target.checked); setPassword(''); }} />
                系统生成初始密码
              </label>
              {customPassword ? (
                <WizardField label="初始密码">
                  <input type="password" value={password} autoComplete="new-password" aria-invalid={Boolean(passwordError)} aria-describedby={passwordError ? 'customer-password-error' : undefined} onChange={(event) => setPassword(event.target.value)} />
                </WizardField>
              ) : <p className="text-xs text-muted">创建完成后仅显示一次。</p>}
              {passwordError ? <p id="customer-password-error" className="mt-1 text-xs text-red-700">{passwordError}</p> : null}
            </div>
            <WizardField label="服务配置">
              <select autoFocus value={servicePlan} onChange={(event) => setServicePlan(event.target.value)}>
                <option value="standard">标准财税服务</option>
              </select>
            </WizardField>
            <dl className="grid gap-2 rounded-md bg-canvas p-3 text-sm sm:grid-cols-2">
              <ReviewFact label="企业" value={company} />
              <ReviewFact label="客户账号" value={username} />
              <ReviewFact label="联系人" value={name} />
              <ReviewFact label="负责人" value={team.find((member) => member.userId === owner)?.name || '未选择'} />
            </dl>
          </div>
        ) : null}
        {step === 3 && credential ? <AccountCredentialDelivery credential={credential} /> : null}
      </div>
      <footer className="customer-create-actions">
        {step < 3 ? <button type="button" className="management-button-secondary" disabled={busy} onClick={step === 1 ? onDone : () => setStep((current) => current - 1)}>{step === 1 ? '取消' : '上一步'}</button> : null}
        {step === 1 ? <button type="button" className="management-button-primary" disabled={!company.trim() || !name.trim()} onClick={() => setStep(2)}>下一步</button> : null}
        {step === 2 ? <button type="button" className="management-button-primary" disabled={busy || !servicePlan || !username.trim() || !owner || (customPassword && (!password || Boolean(passwordError)))} onClick={() => void submit()}>{busy ? '正在创建…' : '确认创建'}</button> : null}
        {step === 3 ? <button type="button" className="management-button-primary" onClick={onDone}>我已保存，完成</button> : null}
      </footer>
    </section>
  );
}

function AccountCredentialDelivery({ credential }: { credential: AccountCredentialDelivery }) {
  const [showPassword, setShowPassword] = useState(false);
  const [copied, setCopied] = useState('');
  async function copy(value: string, label: string) {
    await navigator.clipboard.writeText(value);
    setCopied(label);
  }
  return (
    <div className="grid gap-3" aria-live="polite">
      <div className="management-alert" data-tone="warning">账号与初始密码仅显示一次，请立即安全交给客户。</div>
      <CredentialRow label="登录账号" value={credential.username} action={copied === '账号' ? '已复制' : '复制账号'} onAction={() => void copy(credential.username, '账号')} />
      <CredentialRow label="初始密码" value={showPassword ? credential.initialPassword : '••••••••••••'} action={copied === '密码' ? '已复制' : '复制密码'} onAction={() => void copy(credential.initialPassword, '密码')} secondary={showPassword ? '隐藏密码' : '显示密码'} onSecondary={() => setShowPassword((value) => !value)} />
    </div>
  );
}

function CredentialRow({ label, value, action, onAction, secondary, onSecondary }: { label: string; value: string; action: string; onAction: () => void; secondary?: string; onSecondary?: () => void }) {
  return <div className="rounded-md border border-line bg-canvas p-3"><p className="text-xs text-muted">{label}</p><div className="mt-2 flex flex-wrap items-center gap-2"><code className="min-w-0 flex-1 select-all break-all text-sm font-semibold text-ink">{value}</code>{secondary ? <button type="button" className="management-button-secondary" onClick={onSecondary}>{secondary}</button> : null}<button type="button" className="management-button-secondary" onClick={onAction}>{action}</button></div></div>;
}

function WizardField({ label, children }: { label: string; children: ReactNode }) {
  return <label className="block text-sm"><span className="mb-1 block font-medium text-slate-700">{label}</span><span className="block [&_input]:min-h-11 [&_input]:w-full [&_input]:rounded-md [&_input]:border [&_input]:border-line [&_input]:px-3 [&_select]:min-h-11 [&_select]:w-full [&_select]:rounded-md [&_select]:border [&_select]:border-line [&_select]:bg-white [&_select]:px-3">{children}</span></label>;
}

function ReviewFact({ label, value }: { label: string; value: string }) {
  return <div><dt className="text-xs text-muted">{label}</dt><dd className="mt-1 font-medium text-ink">{value}</dd></div>;
}
