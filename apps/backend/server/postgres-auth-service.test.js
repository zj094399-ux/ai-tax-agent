import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { hashPassword } from './security/credentials.js';
import { PostgresAuthService } from './security/postgres-auth-service.js';

test('postgres auth login uses targeted repository operations and persists an audit', async () => {
  const repository = fakeRepository({
    principal: principal({ passwordHash: hashPassword('ValidPass123') })
  });
  const service = new PostgresAuthService(repository, { tokenSecret: 'test-token-secret' });

  const result = await service.login({ username: 'operator_a', password: 'ValidPass123', attemptKeyHash: 'attempt_hash' });

  assert.equal(result.ok, true);
  assert.equal(result.user.username, 'operator_a');
  assert.equal(typeof result.user.token, 'string');
  assert.equal(repository.calls.createSession.length, 1);
  assert.equal(repository.calls.recordLoginAttempt[0].succeeded, true);
  assert.equal(repository.calls.appendAudit[0].action, 'login');
});

test('postgres auth login awaits the asynchronous password verifier', async () => {
  const repository = fakeRepository({ principal: principal() });
  const calls = [];
  const service = new PostgresAuthService(repository, {
    tokenSecret: 'test-token-secret',
    passwordVerifier: async (password, storedHash) => {
      calls.push({ password, storedHash });
      await new Promise((resolve) => setImmediate(resolve));
      return true;
    }
  });

  const result = await service.login({ username: 'operator_a', password: 'accepted-by-verifier', attemptKeyHash: 'attempt_hash' });

  assert.equal(result.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].password, 'accepted-by-verifier');
  assert.equal(repository.calls.recordLoginAttempt[0].succeeded, true);
});

test('T41 postgres auth performs a dummy password verification for an unknown username', async () => {
  const repository = fakeRepository({ principal: null });
  const calls = [];
  const service = new PostgresAuthService(repository, {
    tokenSecret: 'test-token-secret',
    passwordVerifier: async (password, storedHash) => {
      calls.push({ password, storedHash });
      return false;
    },
    dummyPasswordHash: hashPassword('DummyPassword123')
  });

  const result = await service.login({ username: 'missing', password: 'wrong', attemptKeyHash: 'attempt_hash' });
  assert.deepEqual(result, { ok: false, error: '账号或密码不正确' });
  assert.equal(calls.length, 1);
  assert.match(calls[0].storedHash, /^pbkdf2\$210000\$/);
});

test('legacy-policy login remains usable without forcing a first-login password change', async () => {
  const actor = principal({
    security: { schemaVersion: 1, passwordPolicyVersion: 1, mustChangePassword: false },
    passwordPolicyVersion: 1,
    mustChangePassword: false
  });
  const repository = fakeRepository({ principal: actor });
  const service = new PostgresAuthService(repository, { tokenSecret: 'test-token-secret' });

  const result = await service.login({ username: actor.username, password: 'ValidPass123', attemptKeyHash: 'attempt_hash' });
  assert.equal(result.ok, true);
  assert.equal(result.user.mustChangePassword, false);
  assert.equal(repository.calls.updateUserSecurityState.length, 0);
  assert.equal(repository.calls.appendAudit.some((item) => item.action === 'auth:password_policy_upgrade_required'), false);
});

test('T41 password change rejects weak/common/username-derived passwords and writes policy version 2', async () => {
  const actor = principal({ mustChangePassword: true, passwordPolicyVersion: 1 });
  const repository = fakeRepository({ authenticated: { actor, session: { id: 'session_old', authenticationLevel: 'full' } } });
  const service = new PostgresAuthService(repository, { tokenSecret: 'test-token-secret' });

  for (const password of ['Abc123', 'Password123', 'operator_a123']) {
    const denied = await service.changePassword('old-token', { newPassword: password, confirmPassword: password });
    assert.equal(denied.ok, false, password);
  }
  const accepted = await service.changePassword('old-token', {
    newPassword: 'QuarterlySafe2026',
    confirmPassword: 'QuarterlySafe2026'
  });
  assert.equal(accepted.ok, true);
  const metadata = repository.calls.updateUserSecurityState.at(-1).profileMetadata;
  assert.deepEqual(metadata.security, { schemaVersion: 1, passwordPolicyVersion: 2, mustChangePassword: false });
});

test('postgres auth login rejects a shared-store lock before password verification', async () => {
  const repository = fakeRepository({ locked: true, principal: principal() });
  const service = new PostgresAuthService(repository, { tokenSecret: 'test-token-secret' });

  const result = await service.login({ username: 'operator_a', password: 'wrong', attemptKeyHash: 'attempt_hash' });

  assert.deepEqual(result, { ok: false, error: 'LOGIN_RATE_LIMITED' });
  assert.equal(repository.calls.findLoginPrincipal.length, 0);
  assert.equal(repository.calls.createSession.length, 0);
});

test('T41 postgres auth checks pair, account and IP controls and records all failed scopes', async () => {
  const repository = fakeRepository({ principal: null });
  const service = new PostgresAuthService(repository, { tokenSecret: 'test-token-secret' });
  const attemptKeys = [
    { scope: 'pair', keyHash: 'pair_hash', maxFailures: 5, clearOnSuccess: true },
    { scope: 'account', keyHash: 'account_hash', maxFailures: 10, clearOnSuccess: true },
    { scope: 'ip', keyHash: 'ip_hash', maxFailures: 30, clearOnSuccess: false }
  ];
  const result = await service.login({ username: 'missing', password: 'wrong', attemptKeys });
  assert.equal(result.ok, false);
  assert.deepEqual(repository.calls.isLoginRateLimited, ['pair_hash', 'account_hash', 'ip_hash']);
  assert.deepEqual(repository.calls.recordLoginAttempt.map((item) => item.scope), ['pair', 'account', 'ip']);
});

test('T41 successful login clears pair and account failures without resetting the shared IP defense', async () => {
  const repository = fakeRepository({ principal: principal() });
  const service = new PostgresAuthService(repository, { tokenSecret: 'test-token-secret' });
  const attemptKeys = [
    { scope: 'pair', keyHash: 'pair_hash', maxFailures: 5, clearOnSuccess: true },
    { scope: 'account', keyHash: 'account_hash', maxFailures: 10, clearOnSuccess: true },
    { scope: 'ip', keyHash: 'ip_hash', maxFailures: 30, clearOnSuccess: false }
  ];
  const result = await service.login({ username: 'operator_a', password: 'ValidPass123', attemptKeys });
  assert.equal(result.ok, true);
  assert.deepEqual(repository.calls.recordLoginAttempt.map((item) => item.scope), ['pair', 'account']);
  assert.equal(repository.calls.recordLoginAttempt.every((item) => item.succeeded), true);
});

test('postgres auth validates a token through one session-principal query', async () => {
  const repository = fakeRepository({ authenticated: { actor: principal(), session: { id: 'session_1', authenticationLevel: 'full' } } });
  const service = new PostgresAuthService(repository, { tokenSecret: 'test-token-secret' });

  const authenticated = await service.authenticate('raw-token');

  assert.equal(authenticated.actor.id, 'user_a');
  assert.equal(repository.calls.findSessionPrincipal.length, 1);
  assert.notEqual(repository.calls.findSessionPrincipal[0], 'raw-token');
});

test('postgres password change revokes old sessions and issues a replacement session', async () => {
  const actor = principal({
    roles: ['organization_admin'],
    mustChangePassword: true,
    updatedAt: '2026-07-11T00:00:00.000Z'
  });
  const repository = fakeRepository({ authenticated: { actor, session: { id: 'session_old', authenticationLevel: 'full' } } });
  const service = new PostgresAuthService(repository, { tokenSecret: 'test-token-secret' });

  const result = await service.changePassword('old-token', {
    newPassword: 'NewPassword123',
    confirmPassword: 'NewPassword123'
  });

  assert.equal(result.ok, true);
  assert.equal(repository.calls.revokeUserSessions.length, 1);
  assert.equal(repository.calls.updateUserSecurityState[0].profileMetadata.security.mustChangePassword, false);
  assert.equal(repository.calls.updateUserSecurityState[0].profileMetadata.security.passwordPolicyVersion, 2);
  assert.equal(repository.calls.createSession.length, 1);
  assert.equal(repository.calls.appendAudit.at(-1).action, 'auth:change_password');
});

test('postgres platform admin login stays fully authenticated when MFA configuration exists', async () => {
  const actor = principal({ roles: ['system_admin'], mfaEnabled: true });
  const repository = fakeRepository({ principal: actor });
  const service = new PostgresAuthService(repository, {
    tokenSecret: 'test-token-secret',
    environment: { MFA_ENFORCEMENT_REQUIRED: 'true' }
  });

  const result = await service.login({ username: 'operator_a', password: 'ValidPass123', attemptKeyHash: 'attempt_hash' });

  assert.equal(result.user.mfaRequired, undefined);
  assert.equal(typeof result.user.token, 'string');
  assert.equal(repository.calls.createSession[0].authenticationLevel, 'full');
});

test('postgres platform admin login does not require MFA enrollment', async () => {
  const actor = principal({ roles: ['system_admin'], mfaEnabled: false });
  const repository = fakeRepository({ principal: actor });
  const service = new PostgresAuthService(repository, {
    tokenSecret: 'test-token-secret',
    environment: { MFA_ENFORCEMENT_REQUIRED: 'true' }
  });

  const result = await service.login({ username: 'operator_a', password: 'ValidPass123', attemptKeyHash: 'attempt_hash' });

  assert.equal(result.user.mfaEnrollmentRequired, false);
  assert.equal(typeof result.user.token, 'string');
});

test('postgres organization admin login stays fully authenticated without MFA', async () => {
  const actor = principal({ roles: ['organization_admin'], mfaEnabled: true });
  const repository = fakeRepository({ principal: actor });
  const service = new PostgresAuthService(repository, {
    tokenSecret: 'test-token-secret',
    environment: { MFA_ENFORCEMENT_REQUIRED: 'true' }
  });

  const result = await service.login({ username: 'operator_a', password: 'ValidPass123', attemptKeyHash: 'attempt_hash' });

  assert.equal(result.user.mfaRequired, undefined);
  assert.equal(result.user.mfaEnrollmentRequired, false);
  assert.equal(typeof result.user.token, 'string');
  assert.equal(repository.calls.createSession[0].authenticationLevel, 'full');
});

test('postgres MFA verification is unavailable for every role', async () => {
  const actor = principal({ roles: ['system_admin'], mfaEnabled: true, mfaSecretEncrypted: 'encrypted' });
  const repository = fakeRepository({
    authenticated: { actor, session: { id: 'challenge_1', authenticationLevel: 'mfa_pending', mfaAttemptCount: 0 } }
  });
  const service = new PostgresAuthService(repository, {
    tokenSecret: 'test-token-secret',
    mfaSecretDecryptor: () => 'secret',
    mfaVerifier: () => true
  });

  const result = await service.verifyMfaLogin({ challengeToken: 'challenge-token', code: '123456' });

  assert.deepEqual(result, { ok: false, error: 'MFA_NOT_AVAILABLE' });
  assert.equal(repository.calls.revokeUserSessions.length, 0);
  assert.equal(repository.calls.createSession.length, 0);
});

test('postgres MFA setup is unavailable for platform administrators', async () => {
  const actor = principal({ roles: ['system_admin'], mustChangePassword: false });
  const repository = fakeRepository({ authenticated: { actor, session: { id: 'session_1', authenticationLevel: 'full' } } });
  const service = new PostgresAuthService(repository, {
    tokenSecret: 'test-token-secret',
    mfaSecretGenerator: () => 'BASE32SECRET',
    mfaSecretEncryptor: () => 'encrypted-pending'
  });

  const result = await service.setupMfa('token');

  assert.deepEqual(result, { ok: false, error: 'MFA_NOT_AVAILABLE' });
  assert.equal(repository.calls.updateUserSecurityState.length, 0);
});

test('postgres MFA enable is unavailable for platform administrators', async () => {
  const actor = principal({ roles: ['system_admin'], mfaPendingSecretEncrypted: 'encrypted-pending' });
  const repository = fakeRepository({ authenticated: { actor, session: { id: 'session_1', authenticationLevel: 'full' } } });
  const service = new PostgresAuthService(repository, {
    tokenSecret: 'test-token-secret',
    mfaSecretDecryptor: () => 'secret',
    mfaVerifier: () => true
  });

  const result = await service.enableMfa('token', { code: '123456' });

  assert.deepEqual(result, { ok: false, error: 'MFA_NOT_AVAILABLE' });
  assert.equal(repository.calls.updateUserSecurityState.length, 0);
  assert.equal(repository.calls.revokeUserSessions.length, 0);
});

test('postgres organization admin cannot enroll platform MFA', async () => {
  const actor = principal({ roles: ['organization_admin'], mustChangePassword: false });
  const repository = fakeRepository({ authenticated: { actor, session: { id: 'session_1', authenticationLevel: 'full' } } });
  const service = new PostgresAuthService(repository, {
    tokenSecret: 'test-token-secret',
    mfaSecretGenerator: () => 'BASE32SECRET',
    mfaSecretEncryptor: () => 'encrypted-pending'
  });

  assert.deepEqual(await service.setupMfa('token'), { ok: false, error: 'MFA_NOT_AVAILABLE' });
  assert.equal(repository.calls.updateUserSecurityState.length, 0);
});

test('postgres logout revokes only the authenticated session', async () => {
  const actor = principal();
  const repository = fakeRepository({ authenticated: { actor, session: { id: 'session_1', authenticationLevel: 'full' } } });
  const service = new PostgresAuthService(repository, { tokenSecret: 'test-token-secret' });

  const result = await service.logout('token');

  assert.deepEqual(result, { ok: true });
  assert.equal(repository.calls.revokeSession[0].sessionId, 'session_1');
  assert.equal(repository.calls.appendAudit.at(-1).action, 'logout');
});

test('postgres auth routes are handled before aggregate store loading', () => {
  const source = fs.readFileSync(new URL('./index.js', import.meta.url), 'utf8');
  const nativeAuth = source.indexOf('await handlePostgresAuthApi(req, res, url, body)');
  const aggregateRead = source.indexOf('const store = await readStore();', source.indexOf('const body = await readBody(req)'));
  assert.notEqual(nativeAuth, -1);
  assert.equal(nativeAuth < aggregateRead, true);
});

function principal(overrides = {}) {
  return {
    id: 'user_a',
    organizationId: 'org_a',
    tenantId: 'org_a',
    username: 'operator_a',
    passwordHash: hashPassword('ValidPass123'),
    displayName: '张会计',
    role: 'service',
    roleLabel: '财税人员',
    status: 'active',
    roles: ['finance_operator'],
    permissions: ['conversation:read'],
    security: { schemaVersion: 1, passwordPolicyVersion: 2, mustChangePassword: false },
    passwordPolicyVersion: 2,
    mustChangePassword: false,
    updatedAt: '2026-07-11T00:00:00.000Z',
    ...overrides
  };
}

function fakeRepository({ principal: loginPrincipal = null, locked = false, authenticated = null } = {}) {
  const calls = Object.fromEntries([
    'isLoginRateLimited', 'findLoginPrincipal', 'recordLoginAttempt', 'createSession',
    'appendAudit', 'findSessionPrincipal', 'revokeUserSessions', 'updateUserSecurityState',
    'updateSessionMfaAttemptCount', 'revokeSession'
  ].map((name) => [name, []]));
  return {
    calls,
    async isLoginRateLimited(value) { calls.isLoginRateLimited.push(value); return locked; },
    async findLoginPrincipal(value) { calls.findLoginPrincipal.push(value); return loginPrincipal; },
    async recordLoginAttempt(value) { calls.recordLoginAttempt.push(value); return {}; },
    async createSession(value) { calls.createSession.push(value); },
    async appendAudit(value) { calls.appendAudit.push(value); },
    async findSessionPrincipal(value) { calls.findSessionPrincipal.push(value); return authenticated; },
    async revokeUserSessions(value) { calls.revokeUserSessions.push(value); },
    async updateUserSecurityState(value) { calls.updateUserSecurityState.push(value); },
    async updateSessionMfaAttemptCount(value) { calls.updateSessionMfaAttemptCount.push(value); },
    async revokeSession(value) { calls.revokeSession.push(value); }
  };
}
