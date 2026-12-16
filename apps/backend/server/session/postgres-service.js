export class PostgresSessionContextService {
  constructor(authService) {
    this.authService = authService;
  }

  async get(token) {
    const authenticated = await this.authService.authenticate(token);
    const actor = authenticated?.actor;
    if (!actor || authenticated?.session?.authenticationLevel !== 'full') {
      throw coded('UNAUTHORIZED', 401);
    }
    if (actor.mustChangePassword) throw coded('PASSWORD_CHANGE_REQUIRED', 403);
    return buildSessionContext(actor);
  }
}

export function buildSessionContext(actor) {
  return {
    ok: true,
    currentUser: safeActor(actor),
    organization: {
      id: actor.organizationId,
      name: actor.organizationName || actor.company || '当前机构',
      shortName: actor.organizationShortName || actor.organizationName || actor.company || '当前机构'
    },
    allowedWorkspaces: allowedWorkspacesForActor(actor)
  };
}

function allowedWorkspacesForActor(actor) {
  const roles = actor.roles || [];
  if (roles.includes('system_admin')) return ['platform'];
  if (roles.includes('enterprise_user') || actor.role === 'customer') return ['customer'];
  if (roles.includes('organization_admin')) return ['admin', 'workbench'];
  return ['workbench'];
}

function safeActor(actor) {
  const result = { ...actor };
  for (const key of [
    'passwordHash',
    'password',
    'token',
    'tokenHash',
    'permissions',
    'mfaSecretEncrypted',
    'mfaPendingSecretEncrypted'
  ]) delete result[key];
  return result;
}

function coded(code, httpStatus) {
  const error = new Error(code);
  error.code = code;
  error.httpStatus = httpStatus;
  return error;
}
