import { hasPermission, PERMISSIONS } from '../security/access-context.js';

export class PostgresConversationService {
  constructor(repository, authService) {
    this.repository = repository;
    this.authService = authService;
  }

  async get(token, conversationId) {
    const authenticated = await this.authService.authenticate(token);
    const actor = authenticated?.actor;
    if (!actor || authenticated?.session?.authenticationLevel !== 'full') throw codedError('UNAUTHORIZED', 401);
    if (actor.mustChangePassword) throw codedError('PASSWORD_CHANGE_REQUIRED', 403);
    if (!hasPermission({ permissions: actor.permissions }, PERMISSIONS.CONVERSATION_READ)) throw codedError('PERMISSION_DENIED', 403);
    const session = await this.repository.getConversation({
      actorId: actor.id,
      organizationId: actor.organizationId,
      roles: actor.roles
    }, conversationId);
    if (!session) throw codedError('SESSION_NOT_FOUND', 404);
    return { session };
  }
}

function codedError(code, httpStatus) {
  const error = new Error(code);
  error.code = code;
  error.httpStatus = httpStatus;
  return error;
}
