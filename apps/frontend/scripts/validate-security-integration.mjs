import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const failures = [];

const loginSource = await read('app/login/page.tsx');
const agencyApiSource = await read('src/lib/agency-api.ts');
const customerApiSource = await read('src/lib/customer-api.ts');
const workflowApiSource = await read('src/lib/workflow-api.ts');
const platformApiSource = await readOptional('src/lib/platform-api.ts');
const platformWorkspaceSource = await readOptional('src/components/platform/platform-workspaces.tsx');
const platformWorkspaceShellSource = await readOptional('src/components/platform/platform-workspace-shell.tsx');
const platformCreateTenantDialogSource = await readOptional('src/components/platform/platform-create-tenant-dialog.tsx');
const agencyAccessPolicySource = await read('src/policies/agency-access-policy.ts');
const adminProjectionSource = await read('src/components/admin/admin-projection.tsx');
const agencyServerWorkspaceSource = await read('src/components/admin/agency-server-workspace.tsx');
const passwordResetDialogSource = await read('src/components/accounts/password-reset-dialog.tsx');
const operatorServerWorkspaceSource = await read('src/components/workbench/operator-server-workspace.tsx');
const protectedShellSource = await readOptional('src/components/auth/authenticated-task-os-shell.tsx');
const devServerSource = await read('scripts/dev-server.mjs');
const passwordPolicySource = await readOptional('src/policies/password-policy.ts');
const localLoginPolicyExists = await exists('src/policies/local-login-account-policy.ts');

check(!localLoginPolicyExists, 'plaintext local login policy must be removed');
check(loginSource.includes('loginWithPassword'), 'login page must use the server authentication client');
check(!loginSource.includes('changeCurrentPassword'), 'login page must not block first login on password rotation');
check(!loginSource.includes('setupCurrentMfa'), 'login page must not enroll MFA while MFA is temporarily disabled');
check(!loginSource.includes('enableCurrentMfa'), 'login page must not enable MFA while MFA is temporarily disabled');
check(!loginSource.includes('verifyLoginMfa'), 'login page must not request an MFA challenge while MFA is temporarily disabled');
check(!loginSource.includes("status: 'mfa_enrollment'"), 'login page must not render an MFA enrollment state');
check(!loginSource.includes("status: 'mfa_verify'"), 'login page must not render an MFA verification state');
check(!loginSource.includes("status: 'change_password'"), 'login page must not render a first-login password change state');
check(!agencyApiSource.includes("'/api/auth/mfa/"), 'browser client must not expose unavailable MFA actions');
check(agencyApiSource.includes("'/api/auth/captcha'"), 'login client must request a server captcha');
check(agencyApiSource.includes('captchaId') && agencyApiSource.includes('captchaCode'), 'login request must submit the captcha challenge');
check(loginSource.includes('loadLoginCaptcha'), 'login page must load a server captcha');
check(loginSource.includes('inputMode="numeric"'), 'captcha input must use a numeric keyboard');
check(loginSource.includes('aria-label="换一张验证码"'), 'captcha image must expose a refresh action');
check(passwordPolicySource.includes('minimumLength = 6'), 'frontend password policy must support role-specific minimum length');
check(passwordPolicySource.includes('/[A-Za-z]/') && passwordPolicySource.includes('/[0-9]/'), 'frontend password policy must require letters and numbers');
check(!loginSource.includes('#forgot-password'), 'login page must not expose a fake password recovery link');
check(!loginSource.includes('name="remember"'), 'login page must not expose a non-functional remember-account checkbox');
check(agencyServerWorkspaceSource.includes('getPasswordPolicyError'), 'member and customer forms must use the shared password policy');
check(!loginSource.includes('至少 12 位') && !agencyServerWorkspaceSource.includes('至少 12 位'), 'frontend must not retain the old 12-character message');
check(protectedShellSource.includes('loadAgencyBootstrap'), 'protected workspace shell must validate the server session');
check(
  /const refresh = useCallback\(async \(\) =>/.test(protectedShellSource),
  'protected workspace refresh callback must remain stable across bootstrap updates'
);
check(agencyServerWorkspaceSource.includes('createAgencyMember'), 'agency member creation must use the backend API');
check(agencyServerWorkspaceSource.includes('createAgencyCustomer'), 'agency customer creation must use the backend API');
check(agencyApiSource.includes("'/api/managed-accounts/list'"), 'managed account list must use the backend API');
check(agencyApiSource.includes("'/api/managed-accounts/reset-password'"), 'managed password reset must use the backend API');
check(agencyServerWorkspaceSource.includes('loadManagedAccounts'), 'agency account management must load the server-authorized account projection');
check(platformWorkspaceSource.includes('loadManagedAccounts(tenant.id)'), 'platform account management must request the selected organization explicitly');
check(platformWorkspaceSource.includes('平台只能管理该机构的主管理员'), 'platform account management must explain its restricted scope');
check(passwordResetDialogSource.includes('只显示这一次'), 'temporary password must be described as one-time visible');
check(passwordResetDialogSource.includes('navigator.clipboard.writeText'), 'temporary password must provide an explicit copy action');
check(!passwordResetDialogSource.includes('localStorage'), 'temporary password must never be stored in browser local storage');
check(passwordResetDialogSource.includes('原有') && passwordResetDialogSource.includes('登录会话已退出'), 'password reset success must report revoked sessions');
check(passwordResetDialogSource.includes('业务数据和历史责任记录不受影响'), 'password reset confirmation must explain preserved business data');
check(agencyServerWorkspaceSource.includes('updateAgencyAgent'), 'Agent configuration must use the backend API');
check(!agencyServerWorkspaceSource.includes('agentEnabledStorageKey'), 'Agent enabled state must not use localStorage');
check(!adminProjectionSource.includes('registerLocalLoginAccount'), 'admin projection must not register browser-local credentials');
check(devServerSource.includes("startsWith('/api/')"), 'local frontend development must proxy API requests to the backend');
[
  '/api/platform/tenants/list',
  '/api/platform/plans/list',
  '/api/platform/inspections/start',
  '/api/platform/inspections/get',
  '/api/platform/inspections/end'
].forEach((endpoint) => {
  check(platformApiSource.includes(endpoint), `platform client must use ${endpoint}`);
});
check(platformApiSource.includes("credentials: 'same-origin'"), 'platform client must use the authenticated same-origin session');
check(platformApiSource.includes("'/api/platform/tenants/upsert'"), 'platform client must create organizations through the tenant upsert API');
check(platformApiSource.includes('createPlatformTenant'), 'platform client must expose a typed organization creation action');
check(platformCreateTenantDialogSource.includes('getPasswordPolicyError'), 'organization administrator password must use the shared password policy');
check(platformCreateTenantDialogSource.includes('{ minimumLength: 10 }'), 'organization administrator creation must require a ten-character password');
check(platformCreateTenantDialogSource.includes('confirmPassword'), 'organization creation must confirm the administrator password');
check((platformWorkspaceSource.match(/新增机构/g) || []).length === 1, 'organization creation entry must appear once in the tenant workspace');
check(platformWorkspaceSource.includes('onTenantCreate'), 'tenant workspace must receive the organization creation action');
check(platformWorkspaceShellSource.includes('createPlatformTenant'), 'platform shell must submit organization creation through the server API');
check(!platformApiSource.includes('Promise.all(['), 'audited platform reads must be serialized to avoid store revision conflicts');
check(!agencyAccessPolicySource.includes("actual === 'platform_admin' && required"), 'platform admin must not bypass business projection boundaries');
check(workflowApiSource.includes("credentials: 'same-origin'"), 'Accounting client must use the authenticated same-origin session');
check(!workflowApiSource.includes('authorization'), 'Accounting client must not build a browser Bearer authorization header');
check(
  customerApiSource.includes("'x-attachment-download-grant': authorization.downloadGrant"),
  'attachment download grant must travel in a request header'
);
check(!/[?&]grant=/.test(customerApiSource), 'attachment download grant must never travel in the URL');
check(operatorServerWorkspaceSource.includes("from '@/lib/workflow-api'"), 'operator workbench must use the shared Accounting API client');
check(!operatorServerWorkspaceSource.includes('readAccountingAuthToken'), 'operator workbench must not read Accounting credentials from localStorage');

if (failures.length) {
  console.error('Frontend security integration validation failed:');
  failures.forEach((failure) => console.error(`- ${failure}`));
  process.exit(1);
}

console.log('Frontend security integration validation passed');

function check(condition, message) {
  if (!condition) failures.push(message);
}

async function read(relativePath) {
  return fs.readFile(path.join(root, relativePath), 'utf8');
}

async function readOptional(relativePath) {
  try {
    return await read(relativePath);
  } catch (error) {
    if (error?.code === 'ENOENT') return '';
    throw error;
  }
}

async function exists(relativePath) {
  try {
    await fs.access(path.join(root, relativePath));
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}
