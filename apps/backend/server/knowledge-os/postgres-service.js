import {
  buildTrustedAccessContext,
  hasPermission,
  PERMISSIONS
} from '../security/access-context.js';
import {
  createKnowledgeSource,
  createKnowledgeSourceVersion,
  deprecateKnowledgeSource,
  publishKnowledgeSourceVersion,
  rollbackKnowledgeSourceVersion
} from './service.js';

export class PostgresKnowledgeGovernanceService {
  constructor(repository, authService) {
    this.repository = repository;
    this.authService = authService;
  }

  async execute(token, action, input = {}) {
    const authenticated = await this.authenticate(token);
    const repositoryContext = {
      actorId: authenticated.actor.id,
      organizationId: authenticated.actor.organizationId,
      roles: authenticated.actor.roles || [],
      allowedEnterpriseIds: []
    };
    const store = await this.repository.loadStore(repositoryContext);
    const context = buildTrustedAccessContext(store, authenticated.actor, authenticated.session.id);
    if (!context) throw coded('UNAUTHORIZED', 401);
    repositoryContext.allowedEnterpriseIds = context.allowedEnterpriseIds;
    if (action === 'list') {
      assertKnowledgeReadPermission(context);
      return { ok: true, ...listSources(store, context, input) };
    }

    const before = structuredClone(store);
    let result;
    if (action === 'create') result = createKnowledgeSource(store, context, input);
    else if (action === 'createVersion') result = createKnowledgeSourceVersion(store, context, input);
    else if (action === 'publish') result = publishKnowledgeSourceVersion(store, context, input);
    else if (action === 'rollback') result = rollbackKnowledgeSourceVersion(store, context, input);
    else if (action === 'deprecate') result = deprecateKnowledgeSource(store, context, input);
    else throw coded('KNOWLEDGE_GOVERNANCE_ACTION_NOT_FOUND', 404);

    await this.repository.persist(before, store, repositoryContext);
    return { ok: true, ...result };
  }

  async authenticate(token) {
    const authenticated = await this.authService.authenticate(token);
    if (!authenticated?.actor || authenticated.session?.authenticationLevel !== 'full') throw coded('UNAUTHORIZED', 401);
    if (authenticated.actor.mustChangePassword) throw coded('PASSWORD_CHANGE_REQUIRED', 403);
    return authenticated;
  }
}

function assertKnowledgeReadPermission(context) {
  if (!hasPermission(context, PERMISSIONS.CONVERSATION_READ)
    && !hasPermission(context, PERMISSIONS.KNOWLEDGE_EDIT)
    && !hasPermission(context, PERMISSIONS.KNOWLEDGE_PUBLISH)) {
    throw coded('PERMISSION_DENIED', 403);
  }
}

function listSources(store, context, input) {
  const enterpriseId = String(input.enterpriseId || '');
  if (enterpriseId && !context.allowedEnterpriseIds.includes(enterpriseId)) throw coded('ENTERPRISE_NOT_FOUND', 404);
  const statuses = new Set(['draft', 'published', 'deprecated']);
  const status = String(input.status || '');
  if (status && !statuses.has(status)) throw coded('INVALID_KNOWLEDGE_STATUS');
  const items = (store.knowledgeSources || [])
    .filter((source) => source.organizationId === context.organizationId)
    .filter((source) => !enterpriseId || source.enterpriseId === enterpriseId)
    .filter((source) => !status || source.status === status)
    .filter((source) => !source.enterpriseId || context.allowedEnterpriseIds.includes(source.enterpriseId))
    .map((source) => ({
      ...source,
      versions: (store.knowledgeSourceVersions || [])
        .filter((version) => version.knowledgeSourceId === source.knowledgeSourceId)
        .sort((left, right) => right.versionNo - left.versionNo)
    }));
  return { sources: items, total: items.length };
}

function coded(code, httpStatus = 400) {
  const error = new Error(code);
  error.code = code;
  error.httpStatus = httpStatus;
  return error;
}
