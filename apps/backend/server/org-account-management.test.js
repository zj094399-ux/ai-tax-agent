import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readCaptchaCode, withLoginCaptcha } from '../tests/helpers/login-captcha.js';

const passwords = {
  admin: 'OrgAccountAdminTest!',
  service: 'OrgAccountServiceTest!'
};
const backendDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('登录必须校验一次性四位验证码', async () => {
  const fixture = await startServer();
  try {
    const missing = await api(fixture.baseUrl, '/api/auth/login', {
      body: { username: 'admin', password: passwords.admin }
    });
    assert.equal(missing.response.status, 401);
    assert.equal(missing.body.error, 'CAPTCHA_INVALID');

    const captcha = await getCaptcha(fixture.baseUrl);
    assert.match(captcha.image, /^data:image\/svg\+xml;base64,/);
    assert.equal('captchaCode' in captcha, false);
    const captchaCode = readCaptchaCode(captcha.image);
    const loggedIn = await api(fixture.baseUrl, '/api/auth/login', {
      body: {
        username: 'admin',
        password: passwords.admin,
        captchaId: captcha.captchaId,
        captchaCode
      }
    });
    assert.equal(loggedIn.response.status, 200);
    assert.equal(loggedIn.body.ok, true);

    const reused = await api(fixture.baseUrl, '/api/auth/login', {
      body: {
        username: 'admin',
        password: passwords.admin,
        captchaId: captcha.captchaId,
        captchaCode
      }
    });
    assert.equal(reused.response.status, 401);
    assert.equal(reused.body.error, 'CAPTCHA_INVALID');
  } finally {
    await fixture.stop();
  }
});

test('机构管理员创建客户和会计账号返回一次性临时密码但不强制首登改密', async () => {
  const fixture = await startServer();
  try {
    const admin = await login(fixture.baseUrl, 'admin', passwords.admin);
    const service = await login(fixture.baseUrl, 'service', passwords.service);
    const cookieLogin = await api(fixture.baseUrl, '/api/auth/login', {
      body: await withLoginCaptcha(fixture.baseUrl, { username: 'admin', password: passwords.admin })
    });
    const authCookie = cookieLogin.response.headers.get('set-cookie');
    assert.match(authCookie || '', /zhangling_session=/);
    assert.match(authCookie || '', /HttpOnly/i);
    assert.match(authCookie || '', /SameSite=Strict/i);
    const cookieBootstrap = await api(fixture.baseUrl, '/api/bootstrap', {
      method: 'GET',
      cookie: authCookie
    });
    assert.equal(cookieBootstrap.response.status, 200);
    assert.equal(cookieBootstrap.body.currentUser.username, 'admin');
    const serviceCookieLogin = await api(fixture.baseUrl, '/api/auth/login', {
      body: await withLoginCaptcha(fixture.baseUrl, { username: 'service', password: passwords.service })
    });
    const serviceAuthCookie = serviceCookieLogin.response.headers.get('set-cookie');
    const accountingWithoutSession = await api(fixture.baseUrl, '/api/accounting/account-books/list', {
      body: {}
    });
    assert.equal(accountingWithoutSession.response.status, 401);
    const accountingWithForgedToken = await api(fixture.baseUrl, '/api/accounting/account-books/list', {
      token: 'forged-accounting-token',
      body: {}
    });
    assert.equal(accountingWithForgedToken.response.status, 401);
    const accountingWithCookie = await api(fixture.baseUrl, '/api/accounting/account-books/list', {
      cookie: serviceAuthCookie,
      body: {}
    });
    assert.equal(accountingWithCookie.response.status, 200);
    assert.equal(accountingWithCookie.body.ok, true);
    assert.equal(Array.isArray(accountingWithCookie.body.accountBooks), true);

    const denied = await api(fixture.baseUrl, '/api/operators', {
      token: service.token,
      body: { username: 'operator_denied_http', name: '无权会计', organizationId: 'tenant_demo' }
    });
    assert.equal(denied.response.status, 403);
    assert.equal(denied.body.error, 'PERMISSION_DENIED');

    const customer = await api(fixture.baseUrl, '/api/customers', {
      token: admin.token,
      body: {
        organizationId: 'forged_tenant',
        username: 'http_customer_demo',
        name: '客户联系人',
        company: 'HTTP 客户企业'
      }
    });
    assert.equal(customer.response.status, 200);
    assert.equal(customer.body.ok, true);
    assert.match(customer.body.tempPassword, /^.{12,}$/);
    assert.equal(customer.body.customer.mustChangePassword, false);
    assert.equal(customer.body.customer.organizationId, 'tenant_demo');
    assert.equal(customer.body.customer.passwordHash, undefined);

    const bootstrap = await api(fixture.baseUrl, '/api/bootstrap', {
      method: 'GET',
      token: admin.token
    });
    assert.equal(JSON.stringify(bootstrap.body).includes(customer.body.tempPassword), false);

    const firstLogin = await api(fixture.baseUrl, '/api/auth/login', {
      body: await withLoginCaptcha(fixture.baseUrl, {
        username: 'http_customer_demo',
        password: customer.body.tempPassword
      })
    });
    assert.equal(firstLogin.response.status, 200);
    assert.equal(firstLogin.body.ok, true);
    assert.equal(firstLogin.body.user.mustChangePassword, false);

    const weak = await api(fixture.baseUrl, '/api/auth/change-password', {
      token: firstLogin.body.user.token,
      body: { newPassword: 'abc12', confirmPassword: 'abc12' }
    });
    assert.equal(weak.body.ok, false);
    assert.match(weak.body.error, /至少需要 10 位/);

    const changed = await api(fixture.baseUrl, '/api/auth/change-password', {
      token: firstLogin.body.user.token,
      body: { newPassword: 'Quarterly123', confirmPassword: 'Quarterly123' }
    });
    assert.equal(changed.body.ok, true);
    assert.equal(changed.body.user.mustChangePassword, false);
    assert.equal(changed.body.user.passwordHash, undefined);

    const oldPassword = await api(fixture.baseUrl, '/api/auth/login', {
      body: await withLoginCaptcha(fixture.baseUrl, {
        username: 'http_customer_demo',
        password: customer.body.tempPassword
      })
    });
    assert.equal(oldPassword.response.status, 401);
    assert.equal(oldPassword.body.ok, false);

    const newPassword = await login(fixture.baseUrl, 'http_customer_demo', 'Quarterly123');
    assert.equal(newPassword.mustChangePassword, false);

    const operator = await api(fixture.baseUrl, '/api/operators', {
      token: admin.token,
      body: {
        organizationId: 'forged_tenant',
        username: 'http_operator_demo',
        name: 'HTTP 会计'
      }
    });
    assert.equal(operator.body.ok, true);
    assert.match(operator.body.tempPassword, /^.{12,}$/);
    assert.equal(operator.body.operator.role, 'service');
    assert.equal(operator.body.operator.organizationId, 'tenant_demo');
    assert.equal(operator.body.operator.mustChangePassword, false);
    assert.equal(operator.body.operator.passwordHash, undefined);

    const imported = await api(fixture.baseUrl, '/api/customers/import', {
      token: admin.token,
      body: {
        approvalMode: 'pending',
        rows: [
          {
            company: 'HTTP 待审批客户',
            name: '待审联系人',
            username: 'http_pending_customer',
            initialPassword: 'Pending@2026'
          }
        ]
      }
    });
    assert.equal(imported.response.status, 200);
    assert.equal(imported.body.ok, true);
    assert.equal(imported.body.accounts[0].approvalStatus, 'pending');

    const pendingLogin = await api(fixture.baseUrl, '/api/auth/login', {
      body: await withLoginCaptcha(fixture.baseUrl, {
        username: 'http_pending_customer',
        password: 'Pending@2026'
      })
    });
    assert.equal(pendingLogin.response.status, 401);
    assert.equal(pendingLogin.body.ok, false);

    const afterImport = await api(fixture.baseUrl, '/api/bootstrap', {
      method: 'GET',
      token: admin.token
    });
    const pendingCustomer = afterImport.body.users.find((user) => user.username === 'http_pending_customer');
    assert.equal(pendingCustomer.approvalStatus, 'pending');

    const deniedReview = await api(fixture.baseUrl, '/api/customers/import/review', {
      token: service.token,
      body: { customerId: pendingCustomer.id, decision: 'approve' }
    });
    assert.equal(deniedReview.response.status, 403);
    assert.equal(deniedReview.body.error, 'PERMISSION_DENIED');

    const approved = await api(fixture.baseUrl, '/api/customers/import/review', {
      token: admin.token,
      body: { customerId: pendingCustomer.id, decision: 'approve' }
    });
    assert.equal(approved.response.status, 200);
    assert.equal(approved.body.ok, true);
    assert.equal(approved.body.customer.approvalStatus, 'active');

    const approvedLogin = await api(fixture.baseUrl, '/api/auth/login', {
      body: await withLoginCaptcha(fixture.baseUrl, {
        username: 'http_pending_customer',
        password: 'Pending@2026'
      })
    });
    assert.equal(approvedLogin.response.status, 200);
    assert.equal(approvedLogin.body.ok, true);
  } finally {
    await fixture.stop();
  }
});

async function login(baseUrl, username, password) {
  const result = await api(baseUrl, '/api/auth/login', {
    body: await withLoginCaptcha(baseUrl, { username, password })
  });
  assert.equal(result.response.status, 200);
  assert.equal(result.body.ok, true);
  return result.body.user;
}

async function getCaptcha(baseUrl) {
  const result = await api(baseUrl, '/api/auth/captcha', { method: 'GET' });
  assert.equal(result.response.status, 200);
  assert.equal(result.body.ok, true);
  return result.body;
}

async function api(baseUrl, requestPath, {
  token,
  cookie,
  body,
  method = 'POST'
} = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (cookie) headers.cookie = cookie;
  if (cookie && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) headers.origin = baseUrl;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${baseUrl}${requestPath}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return { response, body: await response.json() };
}

async function startServer() {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'org-account-api-'));
  const port = 7300 + Math.floor(Math.random() * 200);
  const child = spawn(process.execPath, ['server/index.js'], {
    cwd: backendDir,
    env: {
      ...process.env,
      PORT: String(port),
      SQLITE_DATABASE_PATH: path.join(tempDir, 'org-account.sqlite'),
      ADMIN_INITIAL_PASSWORD: passwords.admin,
      SERVICE_INITIAL_PASSWORD: passwords.service,
      TOKEN_SECRET: 'org-account-management-test-secret-not-for-production',
      API_EXECUTION_ENABLED: 'false',
      PROVIDER_EXECUTION_ENV: 'sandbox',
      MODEL_PROVIDER: 'disabled',
      MODEL_GATEWAY_ENABLED: 'false',
      LOG_LEVEL: 'info'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  await waitForServer(port, child);
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    async stop() {
      child.kill('SIGTERM');
      await new Promise((resolve) => child.once('exit', resolve));
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  };
}

async function waitForServer(port, child) {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    if (child.exitCode !== null) throw new Error(`server exited with code ${child.exitCode}`);
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health/live`);
      if (response.ok) return;
    } catch {
      // Wait for the isolated server to finish starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('server did not start');
}
