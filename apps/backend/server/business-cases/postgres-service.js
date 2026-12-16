import { buildTrustedAccessContext } from '../security/access-context.js';
import { confirmBusinessCaseByCustomer, disputeBusinessCaseByCustomer } from '../business-objects/service.js';

export class PostgresBusinessCaseService {
  constructor(repository, authService) {
    this.repository = repository;
    this.authService = authService;
  }

  async confirm(token, businessObjectId, input = {}) {
    return this.mutate(token, businessObjectId, input, confirmBusinessCaseByCustomer);
  }

  async dispute(token, businessObjectId, input = {}) {
    return this.mutate(token, businessObjectId, input, disputeBusinessCaseByCustomer);
  }

  async mutate(token, businessObjectId, input, operation) {
    const authenticated = await this.authService.authenticate(token);
    const actor = authenticated?.actor;
    if (!actor || authenticated?.session?.authenticationLevel !== 'full') throw codedError('UNAUTHORIZED', 401);
    if (actor.mustChangePassword) throw codedError('PASSWORD_CHANGE_REQUIRED', 403);
    if (!actor.roles?.includes('enterprise_user')) throw codedError('BUSINESS_CASE_CUSTOMER_REQUIRED', 403);
    const store = await this.repository.loadCustomerControlStore(actor.organizationId, businessObjectId, actor.id);
    const context = buildTrustedAccessContext(store, actor, authenticated.session.id);
    if (!context) throw codedError('BUSINESS_CASE_NOT_FOUND', 404);
    const beforeObject = store.businessObjects[0];
    const beforeCase = store.businessCases[0];
    if (!beforeObject || !beforeCase) throw codedError('BUSINESS_CASE_NOT_FOUND', 404);
    const expectedObjectUpdatedAt = beforeObject.updatedAt;
    const expectedCaseUpdatedAt = beforeCase.updatedAt;
    let result;
    try {
      result = operation(store, context, { ...input, businessObjectId });
    } catch (error) {
      if (error.code === 'STORE_VERSION_CONFLICT') throw error;
      throw error;
    }
    const businessCaseId = result.businessObject?.payload?.businessCaseId;
    const businessCase = store.businessCases.find((item) => item.id === businessCaseId) || store.businessCases[0];
    await this.repository.persistCustomerControl({
      organizationId: actor.organizationId,
      expectedObjectUpdatedAt,
      expectedCaseUpdatedAt,
      businessObject: result.businessObject,
      businessCase,
      businessObjectEvents: store.businessObjectEvents,
      businessCaseEvents: store.businessCaseEvents,
      tickets: store.tickets,
      ticketEvents: store.ticketEvents,
      auditRows: store.auditLogs
    });
    return { ...result, businessCase };
  }
}

function codedError(code, httpStatus) {
  const error = new Error(code);
  error.code = code;
  error.httpStatus = httpStatus;
  return error;
}
