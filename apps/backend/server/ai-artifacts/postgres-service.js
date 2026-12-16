import { reviewAIArtifact } from './store.js';
import { buildTrustedAccessContext, PERMISSIONS } from '../security/access-context.js';

const reviewerRoles = new Set(['system_admin', 'organization_admin', 'reviewer']);
const reviewerPermissions = new Set([
  PERMISSIONS.INVOICE_REVIEW,
  PERMISSIONS.BOOKKEEPING_VOUCHER_REVIEW,
  PERMISSIONS.DECLARATION_REVIEW
]);

export class PostgresAiArtifactService {
  constructor(repository, authService) {
    this.repository = repository;
    this.authService = authService;
  }

  async list(token, options = {}) {
    const { actor } = await this.authenticate(token);
    const result = await this.repository.list(contextFor(actor), options);
    return { ok: true, artifacts: result.items, total: result.total, page: result.page, pageSize: result.pageSize };
  }

  async review(token, input) {
    const { actor, session } = await this.authenticate(token);
    const canReview = (actor.roles || []).some((role) => reviewerRoles.has(role))
      || (actor.permissions || []).some((permission) => reviewerPermissions.has(permission));
    if (!canReview) throw codedError('PERMISSION_DENIED', 403);
    const repositoryContext = contextFor(actor);
    const store = await this.repository.loadMutationStore(repositoryContext, input.artifactId);
    const context = buildTrustedAccessContext(store, actor, session.id);
    if (!context || !store.aiArtifacts[0]) throw codedError('AI_ARTIFACT_NOT_FOUND', 404);
    const expectedUpdatedAt = store.aiArtifacts[0].updatedAt;
    const artifact = reviewAIArtifact(store, context, input);
    await this.repository.persistReview({
      organizationId: actor.organizationId,
      expectedUpdatedAt,
      artifact,
      events: store.aiArtifactEvents,
      auditRows: store.auditLogs
    });
    return { ok: true, artifact };
  }

  async authenticate(token) {
    const authenticated = await this.authService.authenticate(token);
    const actor = authenticated?.actor;
    if (!actor || authenticated?.session?.authenticationLevel !== 'full') throw codedError('UNAUTHORIZED', 401);
    if (actor.mustChangePassword) throw codedError('PASSWORD_CHANGE_REQUIRED', 403);
    return authenticated;
  }
}

function contextFor(actor) {
  return { actorId: actor.id, organizationId: actor.organizationId, roles: actor.roles, permissions: actor.permissions };
}

function codedError(code, httpStatus) {
  const error = new Error(code);
  error.code = code;
  error.httpStatus = httpStatus;
  return error;
}
