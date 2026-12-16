import crypto from 'node:crypto';
import { hashAuthToken, hashPassword, verifyPasswordHashAsync } from './credentials.js';
import {
  CURRENT_PASSWORD_POLICY_VERSION,
  buildSecurityMetadata,
  projectSecurityMetadata,
  validateProductionPassword
} from './password-policy.js';

const defaultTokenTtlMs = 12 * 60 * 60 * 1000;

export class PostgresAuthService {
  constructor(repository, {
    tokenSecret,
    tokenTtlMs = defaultTokenTtlMs,
    environment = process.env,
    passwordVerifier = verifyPasswordHashAsync,
    dummyPasswordHash = hashPassword(crypto.randomBytes(24).toString('base64url'))
  } = {}) {
    if (!tokenSecret) throw new Error('TOKEN_SECRET_REQUIRED');
    this.repository = repository;
    this.tokenSecret = tokenSecret;
    this.tokenTtlMs = tokenTtlMs;
    this.environment = environment;
    this.passwordVerifier = passwordVerifier;
    this.dummyPasswordHash = dummyPasswordHash;
  }

  async login({ username, password, attemptKeyHash, attemptKeys }) {
    const controls = normalizeAttemptKeys(attemptKeys, attemptKeyHash);
    if (await anyRateLimited(this.repository, controls)) {
      return { ok: false, error: 'LOGIN_RATE_LIMITED' };
    }
    const actor = await this.repository.findLoginPrincipal(String(username || '').trim());
    const actorEligible = Boolean(actor
      && actor.status !== 'disabled'
      && organizationLoginEligible(actor)
      && actor.approvalStatus !== 'pending'
      && actor.approvalStatus !== 'rejected');
    const passwordMatches = await this.passwordVerifier(
      password,
      actorEligible ? actor.passwordHash : this.dummyPasswordHash,
      this.environment
    );
    const succeeded = actorEligible && passwordMatches;
    await recordAttemptControls(this.repository, controls, succeeded);
    if (!succeeded) return { ok: false, error: '账号或密码不正确' };

    actor.mustChangePassword = false;
    actor.security = {
      ...projectSecurityMetadata(actor),
      mustChangePassword: false
    };
    const auth = await this.issueSession(actor);
    await this.repository.appendAudit(auditFor(actor, 'login', '用户登录'));
    return {
      ok: true,
      user: {
        ...publicUser(actor),
        mfaEnrollmentRequired: false,
        token: auth.token,
        tokenExpiresAt: auth.expiresAt
      }
    };
  }

  async authenticate(token) {
    const value = normalizeToken(token);
    if (!value) return null;
    const authenticated = await this.repository.findSessionPrincipal(hashAuthToken(value, this.tokenSecret));
    if (!authenticated?.actor || !organizationLoginEligible(authenticated.actor)) return null;
    return authenticated;
  }

  async changePassword(token, payload) {
    const authenticated = await this.authenticate(token);
    if (!authenticated?.actor) return { ok: false, error: 'UNAUTHORIZED' };
    const actor = authenticated.actor;
    const password = String(payload.newPassword || payload.password || '').trim();
    const confirmation = String(payload.confirmPassword || payload.passwordConfirm || password).trim();
    const validation = validateProductionPassword(password, { username: actor.username, label: '新密码' });
    if (!validation.ok) return validation;
    if (password !== confirmation) return { ok: false, error: '两次输入的新密码不一致' };

    const changedAt = new Date().toISOString();
    const profileMetadata = securityMetadata(actor, {
      passwordPolicyVersion: CURRENT_PASSWORD_POLICY_VERSION,
      mustChangePassword: false
    });
    await this.repository.updateUserSecurityState({
      userId: actor.id,
      organizationId: actor.organizationId,
      expectedUpdatedAt: actor.updatedAt,
      passwordHash: hashPassword(password),
      passwordChangedAt: changedAt,
      profileMetadata,
      updatedAt: changedAt
    });
    await this.repository.revokeUserSessions({
      actorId: actor.id,
      organizationId: actor.organizationId,
      revokedAt: changedAt
    });
    const nextActor = {
      ...actor,
      security: profileMetadata.security,
      passwordPolicyVersion: CURRENT_PASSWORD_POLICY_VERSION,
      passwordChangedAt: changedAt,
      mustChangePassword: false,
      updatedAt: changedAt
    };
    const auth = await this.issueSession(nextActor);
    await this.repository.appendAudit(auditFor(nextActor, 'auth:change_password', '用户修改密码'));
    return { ok: true, user: { ...publicUser(nextActor), token: auth.token, tokenExpiresAt: auth.expiresAt } };
  }

  async logout(token) {
    const authenticated = await this.authenticate(token);
    if (!authenticated?.actor || !authenticated?.session) return { ok: false, error: 'UNAUTHORIZED' };
    const revokedAt = new Date().toISOString();
    await this.repository.revokeSession({
      sessionId: authenticated.session.id,
      actorId: authenticated.actor.id,
      organizationId: authenticated.actor.organizationId,
      revokedAt
    });
    await this.repository.appendAudit(auditFor(authenticated.actor, 'logout', '撤销当前登录会话'));
    return { ok: true };
  }

  async verifyMfaLogin(payload) {
    return { ok: false, error: 'MFA_NOT_AVAILABLE' };
  }

  async setupMfa(token) {
    return { ok: false, error: 'MFA_NOT_AVAILABLE' };
  }

  async enableMfa(token, payload) {
    return { ok: false, error: 'MFA_NOT_AVAILABLE' };
  }

  async issueSession(actor, { authenticationLevel = 'full', ttlMs = this.tokenTtlMs } = {}) {
    const token = crypto.randomBytes(24).toString('hex');
    const createdAt = new Date().toISOString();
    const session = {
      id: `auth_${crypto.randomUUID()}`,
      organizationId: actor.organizationId,
      actorId: actor.id,
      tokenHash: hashAuthToken(token, this.tokenSecret),
      authenticationLevel,
      mfaAttemptCount: 0,
      createdAt,
      expiresAt: new Date(Date.now() + ttlMs).toISOString()
    };
    await this.repository.createSession(session);
    return { ...session, token };
  }
}

function normalizeAttemptKeys(attemptKeys, legacyKeyHash) {
  const provided = Array.isArray(attemptKeys) ? attemptKeys : [];
  if (provided.length) return provided.filter((item) => item?.keyHash);
  return legacyKeyHash ? [{
    scope: 'pair', keyHash: legacyKeyHash, maxFailures: 5,
    windowMs: 10 * 60 * 1000, lockMs: 10 * 60 * 1000, clearOnSuccess: true
  }] : [];
}

async function anyRateLimited(repository, controls) {
  for (const control of controls) {
    if (await repository.isLoginRateLimited(control.keyHash)) return true;
  }
  return false;
}

async function recordAttemptControls(repository, controls, succeeded) {
  for (const control of controls) {
    if (succeeded && !control.clearOnSuccess) continue;
    await repository.recordLoginAttempt({ ...control, succeeded });
  }
}

function normalizeToken(value) {
  return String(value || '').replace(/^Bearer\s+/i, '').trim();
}

function organizationLoginEligible(actor) {
  if (actor.roles?.includes('system_admin')) return true;
  const state = actor.organizationLifecycleState || 'active';
  if (state === 'active') return true;
  if (['frozen', 'pending_deletion'].includes(state)) {
    return actor.roles?.includes('organization_owner');
  }
  return false;
}

function publicUser(actor) {
  const { passwordHash, mfaSecretEncrypted, mfaPendingSecretEncrypted, ...safe } = actor;
  return safe;
}

function securityMetadata(actor, changes) {
  const excluded = new Set([
    'id', 'organizationId', 'tenantId', 'username', 'passwordHash', 'displayName', 'name',
    'status', 'role', 'roleLabel', 'company', 'enterpriseId', 'roles', 'permissions',
    'passwordChangedAt', 'createdAt', 'updatedAt'
  ]);
  const metadata = {};
  for (const [key, value] of Object.entries(actor)) if (!excluded.has(key)) metadata[key] = value;
  return buildSecurityMetadata(metadata, changes);
}

function auditFor(actor, action, detail) {
  return {
    id: `audit_${crypto.randomUUID()}`,
    organizationId: actor.organizationId,
    enterpriseId: actor.enterpriseId || null,
    actorUserId: actor.id,
    action,
    resourceType: 'auth',
    resourceId: actor.id,
    result: 'success',
    detail,
    createdAt: new Date().toISOString()
  };
}
