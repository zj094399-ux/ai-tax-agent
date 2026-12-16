import { buildTrustedAccessContext, hasPermission, PERMISSIONS } from '../security/access-context.js';
import { assignTicket, replyTicket, transitionTicket } from './workflow.js';

export class PostgresTicketService {
  constructor(repository, authService) {
    this.repository = repository;
    this.authService = authService;
  }

  async list(token, options = {}) {
    const authenticated = await this.authService.authenticate(token);
    const actor = authenticated?.actor;
    if (!actor || authenticated?.session?.authenticationLevel !== 'full') throw codedError('UNAUTHORIZED', 401);
    if (actor.mustChangePassword) throw codedError('PASSWORD_CHANGE_REQUIRED', 403);
    if (!hasPermission({ permissions: actor.permissions }, PERMISSIONS.CONVERSATION_READ)) {
      throw codedError('PERMISSION_DENIED', 403);
    }
    const result = await this.repository.listTickets({
      actorId: actor.id,
      organizationId: actor.organizationId,
      roles: actor.roles,
      permissions: actor.permissions
    }, options);
    return { ok: true, ...result };
  }

  async assign(token, input) {
    return this.mutate(token, input, assignTicket);
  }

  async transition(token, input) {
    return this.mutate(token, input, transitionTicket);
  }

  async reply(token, input) {
    return this.mutate(token, input, replyTicket);
  }

  async mutate(token, input, operation) {
    const authenticated = await this.authService.authenticate(token);
    const actor = authenticated?.actor;
    if (!actor || authenticated?.session?.authenticationLevel !== 'full') throw codedError('UNAUTHORIZED', 401);
    if (actor.mustChangePassword) throw codedError('PASSWORD_CHANGE_REQUIRED', 403);
    const store = await this.repository.loadTicketMutationStore(actor.organizationId, input.ticketId);
    const context = buildTrustedAccessContext(store, actor, authenticated.session.id);
    if (!context) throw codedError('PERMISSION_DENIED', 403);
    const ticket = store.tickets[0];
    const expectedVersion = Number(input.version);
    const existingMessageIds = (store.sessions[0]?.messages || []).map((message) => message.id);
    let result;
    try {
      result = operation(store, context, input);
    } catch (error) {
      if (error.code === 'TICKET_VERSION_CONFLICT' || error.message === 'TICKET_VERSION_CONFLICT') {
        throw codedError('STORE_VERSION_CONFLICT', 409);
      }
      throw error;
    }
    await this.repository.persistTicketMutation({
      organizationId: actor.organizationId,
      expectedVersion,
      ticket: result.ticket,
      conversation: store.sessions.find((session) => session.id === result.ticket.sessionId) || null,
      existingMessageIds,
      ticketEvents: store.ticketEvents,
      auditRows: store.auditLogs
    });
    return result;
  }
}

function codedError(code, httpStatus) {
  const error = new Error(code);
  error.code = code;
  error.httpStatus = httpStatus;
  return error;
}
