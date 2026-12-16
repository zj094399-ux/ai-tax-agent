import crypto from 'node:crypto';
import { hashPassword } from '../security/credentials.js';
import {
  CURRENT_PASSWORD_POLICY_VERSION,
  buildSecurityMetadata,
  validateProductionPassword
} from '../security/password-policy.js';

const POSITION_LABELS = Object.freeze({
  admin: '管理员',
  accountant: '会计',
  consultant: '顾问',
  custom: '自定义岗位'
});

export class PostgresAccountManagementService {
  constructor(repository, authService) {
    this.repository = repository;
    this.authService = authService;
  }

  async createCustomer(token, input = {}) {
    const authenticated = await this.authorize(token);
    const requestId = requiredRequestId(input.requestId);
    const username = String(input.username || '').trim();
    const name = String(input.name || '').trim();
    const company = String(input.company || '').trim();
    if (!username || !name || !company) throw codedError('CUSTOMER_FIELDS_REQUIRED', 400);

    const providedPassword = String(input.initialPassword || '').trim();
    if (providedPassword) requireValidPassword(providedPassword, username);
    const initialPassword = providedPassword || temporaryPassword();
    const customer = {
      id: `user_${crypto.randomUUID()}`,
      username,
      name,
      company,
      role: 'customer',
      roleLabel: '企业客户',
      organizationId: authenticated.actor.organizationId,
      roles: ['enterprise_user'],
      status: 'active',
      approvalStatus: input.approvalMode === 'pending' ? 'pending' : 'active',
      passwordHash: hashPassword(initialPassword),
      mustChangePassword: false
    };
    const enterprise = {
      id: `enterprise_${crypto.randomUUID()}`,
      organizationId: authenticated.actor.organizationId,
      name: company,
      status: 'active',
      approvalStatus: customer.approvalStatus
    };

    let created;
    try {
      created = await this.repository.createCustomerAccount({
        actor: authenticated.actor,
        sessionId: authenticated.session.id,
        customer,
        enterprise,
        responsibleUserId: String(input.responsibleUserId || '').trim(),
        requestId,
        traceId: String(input.traceId || '')
      });
    } catch (error) {
      await this.auditQuotaDenial(error, authenticated, input.traceId);
      throw error;
    }

    if (created?.replayed) {
      return {
        ok: true,
        alreadyCreated: true,
        customer: created.customer ? publicAccount(created.customer) : undefined,
        enterprise: created.enterprise
          ? { ...created.enterprise, responsibleUserId: created.responsibleUserId || null }
          : undefined
      };
    }

    return {
      ok: true,
      customer: publicAccount(customer),
      enterprise: { ...enterprise, responsibleUserId: created?.responsibleUserId || null },
      tempPassword: providedPassword ? '' : initialPassword,
      initialPassword,
      credentialDelivery: {
        username,
        initialPassword,
        subjectName: name,
        enterpriseName: company,
        displayOnce: true
      }
    };
  }

  async createOperator(token, input = {}) {
    const authenticated = await this.authorize(token);
    const requestId = requiredRequestId(input.requestId);
    const username = String(input.username || '').trim();
    const name = String(input.name || '').trim();
    if (!username || !name) throw codedError('OPERATOR_FIELDS_REQUIRED', 400);

    const position = POSITION_LABELS[input.position] ? input.position : 'custom';
    const isAdmin = position === 'admin';
    const providedPassword = String(input.initialPassword || '').trim();
    if (providedPassword) requireValidPassword(providedPassword, username);
    const initialPassword = providedPassword || temporaryPassword();
    const operator = {
      id: `user_${crypto.randomUUID()}`,
      username,
      name,
      company: String(input.company || '').trim(),
      role: isAdmin ? 'admin' : 'service',
      roleLabel: String(input.positionLabel || '').trim() || POSITION_LABELS[position],
      position,
      positionLabel: String(input.positionLabel || '').trim() || POSITION_LABELS[position],
      organizationId: authenticated.actor.organizationId,
      roles: isAdmin ? ['organization_admin', 'reviewer'] : ['finance_operator', 'reviewer'],
      status: 'active',
      passwordHash: hashPassword(initialPassword),
      mustChangePassword: false
    };

    let created;
    try {
      created = await this.repository.createFinanceUser({
        actor: authenticated.actor,
        sessionId: authenticated.session.id,
        operator,
        requestId,
        traceId: String(input.traceId || '')
      });
    } catch (error) {
      await this.auditQuotaDenial(error, authenticated, input.traceId);
      throw error;
    }

    if (created?.replayed) {
      return {
        ok: true,
        alreadyCreated: true,
        operator: created.operator ? publicAccount(created.operator) : undefined
      };
    }

    return {
      ok: true,
      operator: publicAccount(operator),
      tempPassword: providedPassword ? '' : initialPassword,
      initialPassword,
      credentialDelivery: {
        username,
        initialPassword,
        subjectName: name,
        displayOnce: true
      }
    };
  }

  async listManagedAccounts(token, input = {}) {
    const authenticated = await this.authenticateFull(token);
    const actor = authenticated.actor;
    const organizationId = managedOrganizationId(actor, input.organizationId);
    const accounts = await this.repository.listManagedAccounts({
      actor,
      organizationId,
      systemScope: hasRole(actor, 'system_admin')
    });
    return {
      ok: true,
      accounts: accounts.filter((target) => canManageTarget(actor, target, { includeSelf: false }))
    };
  }

  async resetManagedPassword(token, input = {}) {
    const authenticated = await this.authenticateFull(token);
    const actor = authenticated.actor;
    const organizationId = managedOrganizationId(actor, input.organizationId);
    const accounts = await this.repository.listManagedAccounts({
      actor,
      organizationId,
      systemScope: hasRole(actor, 'system_admin')
    });
    const target = accounts.find((item) => item.id === String(input.userId || '').trim());
    if (!target || !canManageTarget(actor, target, { includeSelf: false })) {
      throw codedError('PERMISSION_DENIED', 403);
    }

    const providedPassword = String(input.newPassword || input.initialPassword || '').trim();
    if (providedPassword) requireValidPassword(providedPassword, target.username);
    const initialPassword = providedPassword || temporaryPassword();
    const changedAt = new Date().toISOString();
    const profileMetadata = accountSecurityMetadata(target, {
      passwordPolicyVersion: CURRENT_PASSWORD_POLICY_VERSION,
      mustChangePassword: false
    });
    const reset = await this.repository.resetManagedPassword({
      actor,
      sessionId: authenticated.session.id,
      targetUserId: target.id,
      targetOrganizationId: target.organizationId,
      auditOrganizationId: actor.organizationId,
      expectedUpdatedAt: target.updatedAt,
      passwordHash: hashPassword(initialPassword),
      passwordChangedAt: changedAt,
      profileMetadata,
      changedAt,
      traceId: String(input.traceId || '')
    });
    return {
      ok: true,
      account: publicAccount({ ...target, mustChangePassword: false, updatedAt: changedAt }),
      revokedSessionCount: Number(reset?.revokedSessionCount || 0),
      initialPassword
    };
  }

  async authorize(token) {
    const authenticated = await this.authenticateFull(token);
    const actor = authenticated.actor;
    if (!hasRole(actor, 'organization_owner') && !hasRole(actor, 'organization_admin')) {
      throw codedError('PERMISSION_DENIED', 403);
    }
    return authenticated;
  }

  async authenticateFull(token) {
    const authenticated = await this.authService.authenticate(token);
    if (!authenticated?.actor || authenticated?.session?.authenticationLevel !== 'full') {
      throw codedError('UNAUTHORIZED', 401);
    }
    return authenticated;
  }

  async auditQuotaDenial(error, authenticated, traceId) {
    const quota = error?.quota;
    if (!quota || !String(error.code || '').startsWith('LAUNCH_')) return;
    await this.repository.appendAudit({
      organizationId: authenticated.actor.organizationId,
      actorUserId: authenticated.actor.id,
      sessionId: authenticated.session.id,
      action: `launch_quota:${quota.resource}_denied`,
      resourceType: 'launch_quota',
      resourceId: quota.resource,
      result: 'denied',
      details: {
        resource: quota.resource,
        current: quota.current,
        requested: quota.requested,
        limit: quota.limit,
        traceId: String(traceId || ''),
        time: new Date().toISOString()
      }
    });
  }
}

function requireValidPassword(password, username) {
  const result = validateProductionPassword(password, { username });
  if (!result.ok) throw codedError('PASSWORD_POLICY_INVALID', 400);
}

function temporaryPassword() {
  return `Tmp${crypto.randomBytes(12).toString('base64url')}8`;
}

function requiredRequestId(value) {
  const requestId = String(value || '').trim();
  if (!requestId) throw codedError('REQUEST_ID_REQUIRED', 400);
  return requestId.slice(0, 120);
}

function publicAccount(account) {
  const { passwordHash, ...safe } = account;
  return safe;
}

function managedOrganizationId(actor, requestedOrganizationId) {
  if (hasRole(actor, 'system_admin')) {
    const organizationId = String(requestedOrganizationId || '').trim();
    if (!organizationId) throw codedError('ORGANIZATION_REQUIRED', 400);
    return organizationId;
  }
  if (hasRole(actor, 'organization_owner') || hasRole(actor, 'organization_admin')) {
    return actor.organizationId;
  }
  throw codedError('PERMISSION_DENIED', 403);
}

function canManageTarget(actor, target, { includeSelf = false } = {}) {
  if (!includeSelf && actor.id === target.id) return false;
  const targetRoles = new Set(target.roles || []);
  if (targetRoles.has('system_admin')) return false;
  if (hasRole(actor, 'system_admin')) return targetRoles.has('organization_owner');
  if (target.organizationId !== actor.organizationId) return false;
  if (hasRole(actor, 'organization_owner')) {
    return !targetRoles.has('organization_owner');
  }
  if (hasRole(actor, 'organization_admin')) {
    return !targetRoles.has('organization_owner') && !targetRoles.has('organization_admin');
  }
  return false;
}

function hasRole(actor, role) {
  return Boolean(actor?.roles?.includes(role));
}

function accountSecurityMetadata(account, changes) {
  const metadata = {};
  for (const [key, value] of Object.entries(account || {})) {
    if (![
      'id', 'organizationId', 'username', 'name', 'displayName', 'status', 'role',
      'roleLabel', 'company', 'enterpriseId', 'roles', 'passwordChangedAt',
      'createdAt', 'updatedAt'
    ].includes(key)) metadata[key] = value;
  }
  return buildSecurityMetadata(metadata, changes);
}

function codedError(code, httpStatus) {
  const error = new Error(code);
  error.code = code;
  error.httpStatus = httpStatus;
  return error;
}
