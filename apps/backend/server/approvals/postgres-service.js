export class PostgresApprovalService {
  constructor(repository, authService) {
    this.repository = repository;
    this.authService = authService;
  }

  async list(token, options = {}) {
    const authenticated = await this.authService.authenticate(token);
    const actor = authenticated?.actor;
    if (!actor || authenticated?.session?.authenticationLevel !== 'full') {
      throw codedError('UNAUTHORIZED', 401);
    }
    if (actor.mustChangePassword) throw codedError('PASSWORD_CHANGE_REQUIRED', 403);
    const result = await this.repository.list({
      actorId: actor.id,
      organizationId: actor.organizationId,
      roles: actor.roles,
      permissions: actor.permissions
    }, options);
    return {
      ok: true,
      approvals: result.items,
      items: result.unifiedItems || [],
      total: result.total,
      page: result.page,
      pageSize: result.pageSize
    };
  }

  async submit(token, input) {
    return this.mutate(token, input, 'pending_review');
  }

  async review(token, input) {
    return this.mutate(token, input, input.decision === 'reject' ? 'rejected' : 'approved');
  }

  async mutate(token, input, toState) {
    const authenticated = await this.authService.authenticate(token);
    const actor = authenticated?.actor;
    if (!actor || authenticated?.session?.authenticationLevel !== 'full') {
      throw codedError('UNAUTHORIZED', 401);
    }
    if (actor.mustChangePassword) throw codedError('PASSWORD_CHANGE_REQUIRED', 403);
    const store = await this.repository.loadMutationStore(actor.organizationId, input.approvalId, actor.id);
    const context = buildTrustedAccessContext(store, actor, authenticated.session.id);
    if (!context) throw codedError('APPROVAL_NOT_FOUND', 404);
    const before = store.approvals[0];
    if (!before) throw codedError('APPROVAL_NOT_FOUND', 404);
    const expectedState = before.currentState;
    const result = transitionApproval(store, context, { ...input, toState });
    if (!result.ok) throw codedError(result.error, approvalErrorStatus(result.error));
    await this.repository.persistTransition({
      organizationId: actor.organizationId,
      expectedVersion: Number(input.version),
      expectedState,
      approval: result.approval,
      approvalEvents: store.approvalEvents,
      auditRows: store.auditLogs
    });
    return result;
  }
}

import { buildTrustedAccessContext } from '../security/access-context.js';
import { transitionApproval } from './state-machine.js';

function approvalErrorStatus(code) {
  if (code === 'APPROVAL_VERSION_CONFLICT') return 409;
  if (['SELF_REVIEW_FORBIDDEN', 'REVIEW_ROLE_REQUIRED', 'EXECUTION_ROLE_REQUIRED'].includes(code)) return 403;
  return 400;
}

function codedError(code, httpStatus) {
  const error = new Error(code);
  error.code = code;
  error.httpStatus = httpStatus;
  return error;
}
