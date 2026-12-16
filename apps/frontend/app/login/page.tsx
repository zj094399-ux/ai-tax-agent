'use client';

import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import {
  loadLoginCaptcha,
  loginWithPassword,
  type BackendUser,
  type LoginCaptcha
} from '@/lib/agency-api';
import { spacesForBackendUser } from '@/policies';

const workspaceOptions = [
  {
    id: 'admin',
    label: '机构后台',
    href: '/app/internal/org-admin',
    detail: '看经营、管员工、控审批、补配置。'
  },
  {
    id: 'workbench',
    label: '财税工作台',
    href: '/app/internal',
    detail: '处理客户事项、审核资料、人工办理、上传回执。'
  }
] as const;

type LoginState =
  | { status: 'idle'; message?: string }
  | { status: 'choose_workspace'; user: BackendUser; allowedSpaces: ReadonlyArray<'admin' | 'workbench'> };

export default function LoginPage() {
  const router = useRouter();
  const [account, setAccount] = useState('');
  const [password, setPassword] = useState('');
  const [captcha, setCaptcha] = useState<LoginCaptcha>();
  const [captchaCode, setCaptchaCode] = useState('');
  const [captchaLoading, setCaptchaLoading] = useState(true);
  const [captchaError, setCaptchaError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [loginState, setLoginState] = useState<LoginState>({ status: 'idle' });

  const canSubmit = account.trim().length > 0
    && password.trim().length > 0
    && /^\d{4}$/.test(captchaCode)
    && Boolean(captcha)
    && !captchaLoading;
  const availableWorkspaceOptions = useMemo(() => {
    if (loginState.status !== 'choose_workspace') return [];
    return workspaceOptions.filter((option) => loginState.allowedSpaces.includes(option.id));
  }, [loginState]);

  const refreshCaptcha = useCallback(async () => {
    setCaptchaLoading(true);
    setCaptchaError('');
    setCaptchaCode('');
    try {
      setCaptcha(await loadLoginCaptcha());
    } catch (error) {
      setCaptcha(undefined);
      setCaptchaError(readableLoginError(error, '验证码加载失败，请稍后重试。'));
    } finally {
      setCaptchaLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshCaptcha();
  }, [refreshCaptcha]);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!captcha) return;
    setSubmitting(true);
    try {
      const user = await loginWithPassword(account.trim(), password, captcha.captchaId, captchaCode);
      continueAfterLogin(user);
    } catch (error) {
      setLoginState({ status: 'idle', message: readableLoginError(error, '账号或密码不正确。') });
    } finally {
      setSubmitting(false);
      void refreshCaptcha();
    }
  }

  function continueAfterLogin(user: BackendUser) {
    const spaces = spacesForBackendUser(user);
    if (spaces.includes('platform')) {
      router.replace('/app/platform');
      return;
    }
    if (spaces.includes('client')) {
      router.replace('/app/customer');
      return;
    }
    const allowedSpaces = spaces.filter((space): space is 'admin' | 'workbench' => space === 'admin' || space === 'workbench');
    if (allowedSpaces.length > 1) {
      setLoginState({ status: 'choose_workspace', user, allowedSpaces });
      return;
    }
    router.replace(allowedSpaces.includes('admin') ? '/app/internal/org-admin' : '/app/internal');
  }

  return (
    <main className="login-page">
      <aside className="login-brand-panel" aria-label="帐灵品牌介绍">
        <a className="login-brand" href="/" aria-label="返回帐灵官网">
          <LoginBrandMark />
          <strong>帐灵</strong>
        </a>
        <div className="login-brand-copy">
          <h2>
            <span>让 AI 成为</span>
            <span>财税团队的数字员工</span>
          </h2>
          <span className="login-brand-accent" aria-hidden="true" />
          <p>整理资料、生成草稿、提示风险，让财税人员专注审核与交付。</p>
        </div>
        <div className="login-brand-mesh" aria-hidden="true" />
      </aside>

      <section className="login-access-panel" aria-labelledby="login-title">
        <div className="login-form-shell">
          <a className="login-mobile-brand" href="/" aria-label="返回帐灵官网">
            <LoginBrandMark />
            <strong>帐灵</strong>
          </a>
          <h1 id="login-title">登录帐灵</h1>
          {loginState.status === 'choose_workspace' ? (
            <section className="login-state-panel">
              <p className="text-sm font-semibold text-ink">{loginState.user.name}，请选择进入的工作区</p>
              <p className="mt-2 text-sm leading-6 text-muted">该账号同时具备机构管理和财税处理权限。</p>
              <div className="mt-4 grid gap-3 sm:grid-cols-2">
                {availableWorkspaceOptions.map((option) => (
                  <a
                    key={option.id}
                    href={option.href}
                    data-workspace-option={option.id}
                    className="rounded-md border border-line bg-white p-4 transition hover:border-brand hover:bg-brand-soft focus:outline-none focus:ring-2 focus:ring-brand"
                  >
                    <span className="text-base font-semibold text-ink">{option.label}</span>
                    <span className="mt-2 block text-sm leading-6 text-muted">{option.detail}</span>
                  </a>
                ))}
              </div>
              <button
                type="button"
                onClick={() => setLoginState({ status: 'idle' })}
                className="mt-4 text-sm font-medium text-brand transition hover:text-brand-hover"
              >
                返回重新登录
              </button>
            </section>
          ) : (
            <form className="login-form" onSubmit={handleSubmit}>
              <label className="login-field">
                <span>账号 / 手机号</span>
                <input
                  name="account"
                  type="text"
                  value={account}
                  onChange={(event) => {
                    setAccount(event.target.value);
                    if (loginState.status === 'idle' && loginState.message) setLoginState({ status: 'idle' });
                  }}
                  autoComplete="username"
                  placeholder="请输入账号或手机号"
                  className="login-input"
                />
              </label>

              <label className="login-field">
                <span>密码</span>
                <input
                  name="password"
                  type="password"
                  value={password}
                  onChange={(event) => {
                    setPassword(event.target.value);
                    if (loginState.status === 'idle' && loginState.message) setLoginState({ status: 'idle' });
                  }}
                  autoComplete="current-password"
                  placeholder="请输入密码"
                  className="login-input"
                />
              </label>

              <div className="login-field">
                <span>验证码</span>
                <div className="login-captcha-row">
                  <input
                    name="captchaCode"
                    type="text"
                    value={captchaCode}
                    onChange={(event) => {
                      setCaptchaCode(event.target.value.replace(/\D/g, '').slice(0, 4));
                      if (loginState.status === 'idle' && loginState.message) setLoginState({ status: 'idle' });
                    }}
                    inputMode="numeric"
                    autoComplete="off"
                    maxLength={4}
                    aria-label="验证码"
                    placeholder="请输入验证码"
                    className="login-input"
                  />
                  <button
                    type="button"
                    aria-label="换一张验证码"
                    title="换一张验证码"
                    disabled={captchaLoading}
                    onClick={() => void refreshCaptcha()}
                    className="login-captcha"
                  >
                    {captcha?.image ? (
                      <img src={captcha.image} alt="登录验证码" width={128} height={44} />
                    ) : (
                      <span>{captchaLoading ? '加载中' : '重新获取'}</span>
                    )}
                  </button>
                </div>
                {captchaError ? <p className="mt-2 text-sm text-warning">{captchaError}</p> : null}
              </div>

              {loginState.message ? (
                <p className="rounded-md border border-warning/30 bg-warning-soft px-3 py-2 text-sm leading-6 text-warning">
                  {loginState.message}
                </p>
              ) : null}

              <button
                type="submit"
                disabled={!canSubmit || submitting}
                className="login-submit"
              >
                {submitting ? '正在登录' : '登录'}
              </button>
            </form>
          )}
        </div>
      </section>
    </main>
  );
}

function readableLoginError(error: unknown, fallback: string) {
  const message = error instanceof Error ? error.message.trim() : '';
  if (!message) return fallback;
  if (/BACKEND_UNAVAILABLE|FAILED TO FETCH|NETWORK ERROR/i.test(message)) {
    return '登录服务暂不可用，请稍后重试。';
  }
  return message;
}

function LoginBrandMark() {
  return (
    <span className="login-brand-mark" aria-hidden="true">
      <i className="login-brand-bar bar-one" />
      <i className="login-brand-bar bar-two" />
      <i className="login-brand-bar bar-three" />
      <i className="login-brand-bar bar-four" />
    </span>
  );
}
