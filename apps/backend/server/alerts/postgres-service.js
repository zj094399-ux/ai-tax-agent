import { hasPermission } from '../security/access-context.js';
import { PERMISSIONS, ROLES } from '../db/statuses.js';
import {
  evaluateOperationalAlerts,
  listAlertAssignees,
  listAlertEvents,
  listAlerts,
  transitionAlert
} from './workflow.js';

export class PostgresOperationalAlertService {
  constructor(repository, authService) {
    this.repository = repository;
    this.authService = authService;
  }

  async list(token) {
    const context = await this.authorize(token);
    const store = await this.repository.loadListingStore(context);
    return {
      ok: true,
      alerts: listAlerts(store, context).map((alert) => ({
        ...alert,
        events: listAlertEvents(store, context, alert.id)
      })),
      assignees: listAlertAssignees(store, context)
    };
  }

  async evaluate(token, input = {}) {
    const context = await this.authorize(token, input);
    const alerts = await this.repository.runEvaluation(context, (store) => {
      return evaluateOperationalAlerts(store, context);
    });
    return { ok: true, alerts };
  }

  async transition(token, input = {}) {
    const context = await this.authorize(token, input);
    return this.repository.runTransition(context, input.alertId, (store) => {
      return transitionAlert(store, context, input);
    });
  }

  async authorize(token, input = {}) {
    const authenticated = await this.authService.authenticate(token);
    const actor = authenticated?.actor;
    if (!actor || authenticated?.session?.authenticationLevel !== 'full') {
      throw codedError('UNAUTHORIZED', 401);
    }
    if (actor.mustChangePassword) {
      throw codedError('PASSWORD_CHANGE_REQUIRED', 403);
    }
    const platformScope = Array.isArray(actor.roles)
      && actor.roles.includes(ROLES.SYSTEM_ADMIN);
    if (!platformScope
      && !hasPermission({ permissions: actor.permissions }, PERMISSIONS.ALERT_MANAGE)) {
      throw codedError('PERMISSION_DENIED', 403);
    }
    return {
      actorUserId: actor.id,
      actorId: actor.id,
      organizationId: actor.organizationId,
      roles: Array.isArray(actor.roles) ? actor.roles : [],
      permissions: Array.isArray(actor.permissions) ? actor.permissions : [],
      sessionId: authenticated.session.id || null,
      requestId: boundedText(input.requestId, 120) || null,
      traceId: boundedText(input.traceId, 120) || null,
      ipAddress: boundedText(input.ipAddress, 120),
      userAgent: boundedText(input.userAgent, 300),
      platformScope
    };
  }
}

function boundedText(value, maximumLength) {
  return String(value || '').slice(0, maximumLength);
}

function codedError(code, httpStatus) {
  const error = new Error(code);
  error.code = code;
  error.httpStatus = httpStatus;
  return error;
}
