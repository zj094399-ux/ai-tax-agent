import { accountingPermissionForRoute, handleAccountingServiceRoute } from './service.js';

export const POSTGRES_ACCOUNTING_READ_ROUTES = new Set([
  '/api/accounting/operator-overview',
  '/api/accounting/account-books/list',
  '/api/accounting/account-books/overview',
  '/api/accounting/documents/list',
  '/api/accounting/vouchers/list',
  '/api/accounting/posting-requests/list',
  '/api/accounting/subjects/balances',
  '/api/accounting/ledger'
]);

export const POSTGRES_ACCOUNTING_WRITE_ROUTES = new Set([
  '/api/accounting/voucher-drafts/from-bookkeeping-review',
  '/api/accounting/voucher-drafts/create',
  '/api/accounting/voucher-drafts/update',
  '/api/accounting/voucher-drafts/submit-review',
  '/api/accounting/voucher-drafts/approve',
  '/api/accounting/voucher-drafts/review',
  '/api/accounting/vouchers/request-posting',
  '/api/accounting/posting-requests/review',
  '/api/accounting/vouchers/post',
  '/api/accounting/trial-balance/generate',
  '/api/accounting/statements/generate',
  '/api/accounting/reports/export',
  '/api/accounting/filing-preparation/check',
  '/api/accounting/filing-receipts/archive'
]);

export class PostgresAccountingService {
  constructor(repository, authService) {
    this.repository = repository;
    this.authService = authService;
  }

  async handle(pathname, token, input = {}) {
    const isRead = POSTGRES_ACCOUNTING_READ_ROUTES.has(pathname);
    const isWrite = POSTGRES_ACCOUNTING_WRITE_ROUTES.has(pathname);
    if (!isRead && !isWrite) throw codedError('ACCOUNTING_API_NOT_FOUND', 404);
    const authenticated = await this.authService.authenticate(token);
    const actor = authenticated?.actor;
    if (!actor || authenticated?.session?.authenticationLevel !== 'full') throw codedError('UNAUTHORIZED', 401);
    if (actor.mustChangePassword) throw codedError('PASSWORD_CHANGE_REQUIRED', 403);
    const requiredPermission = accountingPermissionForRoute(pathname);
    if (actor.roles?.includes('system_admin') || !requiredPermission || !actor.permissions?.includes(requiredPermission)) {
      throw codedError('PERMISSION_DENIED', 403);
    }
    const repositoryContext = {
      actorId: actor.id,
      organizationId: actor.organizationId,
      roles: actor.roles,
      permissions: actor.permissions
    };
    const loaded = isRead
      ? { store: await this.repository.loadReadStore(repositoryContext, input) }
      : await this.repository.loadMutationStore(repositoryContext, input);
    const store = loaded.store;
    const context = {
      actorUserId: actor.id,
      organizationId: actor.organizationId,
      roles: actor.roles || [],
      permissions: actor.permissions || [],
      allowedEnterpriseIds: store.enterprises.map((enterprise) => enterprise.id),
      sessionId: authenticated.session.id
    };
    if (isRead) return handleAccountingServiceRoute(pathname, store, context, input);
    const before = structuredClone(store);
    const result = handleAccountingServiceRoute(pathname, store, context, input);
    await this.repository.persistChanges(before, store);
    return result;
  }
}

function codedError(code, httpStatus) {
  const error = new Error(code);
  error.code = code;
  error.httpStatus = httpStatus;
  return error;
}
