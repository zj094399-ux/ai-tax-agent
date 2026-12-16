import {
  ensureCurrentCreditPeriod,
  getTenantCreditSummary,
  getUserCreditUsage,
  listTenantCreditLedger,
  listTenantUserCreditUsage,
  setTenantUserCreditLimit
} from './credits.js';

export class PostgresTenantCreditService {
  constructor(repository, authService) {
    this.repository = repository;
    this.authService = authService;
  }

  async summary(token, input = {}) {
    return this.execute(token, input, (store, context, payload) => ({
      ...getTenantCreditSummary(store, context, payload),
      userLimits: listTenantUserCreditUsage(store, context, payload)
    }), { ensurePeriod: true });
  }

  async ledger(token, input = {}) {
    return this.execute(token, input, (store, context, payload) => ({
      ok: true,
      organizationId: context.organizationId,
      items: listTenantCreditLedger(store, context, payload)
    }));
  }

  async setUserLimit(token, input = {}) {
    return this.execute(token, input, setTenantUserCreditLimit, {
      ensurePeriod: true,
      persist: true
    });
  }

  async me(token, input = {}) {
    return this.execute(token, input, getUserCreditUsage, { ensurePeriod: true });
  }

  async execute(token, input, operation, options = {}) {
    const authenticated = await this.authenticate(token);
    const actor = authenticated.actor;
    const organizationId = String(actor.organizationId || actor.tenantId || '').trim();
    if (!organizationId) throw coded('T81_TENANT_SCOPE_REQUIRED', 403);
    const requestedOrganizationId = String(input?.organizationId || '').trim();
    if (requestedOrganizationId && requestedOrganizationId !== organizationId) {
      throw coded('T81_TENANT_SCOPE_DENIED', 403);
    }
    const store = await this.repository.loadTenantCredits(organizationId);
    const before = structuredClone(store);
    const context = {
      actorUserId: actor.id,
      organizationId,
      role: actor.role,
      roles: actor.roles || [],
      permissions: actor.permissions || [],
      allowedEnterpriseIds: (store.enterprises || [])
        .filter((item) => item.organizationId === organizationId)
        .map((item) => item.id),
      sessionId: authenticated.session.id
    };
    const payload = { ...(input || {}), organizationId };
    if (options.ensurePeriod) ensurePeriodWhenActive(store, context, payload);
    const result = await operation(store, context, payload);
    if (options.persist || JSON.stringify(store) !== JSON.stringify(before)) {
      await this.repository.persistTenantCredits(before, store);
    }
    return result;
  }

  async authenticate(token) {
    const authenticated = await this.authService.authenticate(token);
    const actor = authenticated?.actor;
    if (!actor || authenticated?.session?.authenticationLevel !== 'full') {
      throw coded('UNAUTHORIZED', 401);
    }
    if (actor.mustChangePassword) throw coded('PASSWORD_CHANGE_REQUIRED', 403);
    return authenticated;
  }
}

function ensurePeriodWhenActive(store, context, input) {
  const binding = (store.tenantPlanBindings || []).find(
    (item) => item.organizationId === context.organizationId
  );
  const now = input.now || new Date().toISOString();
  if (
    binding?.billingStatus === 'active'
    && binding.billingEffectiveAt
    && Date.parse(now) >= Date.parse(binding.billingEffectiveAt)
  ) {
    ensureCurrentCreditPeriod(store, context, {
      organizationId: context.organizationId,
      now
    });
  }
}

function coded(code, httpStatus) {
  const error = new Error(code);
  error.code = code;
  error.httpStatus = httpStatus;
  return error;
}
