import { buildTrustedAccessContext, hasPermission, PERMISSIONS } from '../security/access-context.js';
import { reviewOnboardingTask, transitionOnboardingTask } from '../onboarding/state-machine.js';
import { createOrSyncBusinessObject } from '../business-objects/service.js';
import { BusinessInsightEngine } from '../insights/business-insight-engine.js';
import { AlertEngine } from '../insights/alert-engine.js';
import { transitionT80TaxTaskWorkflow } from '../t80/standard-configuration.js';
import { sendMaterialReminder } from './material-reminders.js';

const insightEngine = new BusinessInsightEngine();
const alertEngine = new AlertEngine();
const T80_MANUAL_RECEIPT_PERMISSION_POLICY = Object.freeze({
  anyOf: Object.freeze([
    PERMISSIONS.EXECUTION_MANAGE,
    PERMISSIONS.STANDARD_WORKFLOW_TRANSITION
  ]),
  allowsTarget(actor, task) {
    return hasPermission(actor, PERMISSIONS.EXECUTION_MANAGE)
      || (Boolean(task?.t80Execution?.state)
        && hasPermission(actor, PERMISSIONS.STANDARD_WORKFLOW_TRANSITION));
  }
});

export class PostgresTaskOsService {
  constructor(repository, authService, approvalOperation = null, manualExecutionOperations = {}) {
    this.repository = repository;
    this.authService = authService;
    this.approvalOperation = approvalOperation;
    this.manualExecutionOperations = manualExecutionOperations;
  }

  async list(token, options = {}) {
    const actor = await this.authenticate(token);
    const result = await this.repository.listTasks(contextFor(actor), options);
    return { ok: true, tasks: result.items, total: result.total, page: result.page, pageSize: result.pageSize };
  }

  async queueMetrics(token) {
    const actor = await this.authenticate(token);
    return { ok: true, metrics: await this.repository.queueMetrics(contextFor(actor)) };
  }

  async review(token, input) {
    return this.mutate(token, input, reviewOnboardingTask);
  }

  async transition(token, input) {
    return this.mutate(token, input, transitionOnboardingTask);
  }

  async transitionStandardWorkflow(token, input) {
    return this.mutate(
      token,
      input,
      transitionT80TaxTaskWorkflow,
      PERMISSIONS.STANDARD_WORKFLOW_TRANSITION
    );
  }

  async approval(token, input) {
    if (!this.approvalOperation) throw codedError('TASK_OS_APPROVAL_NOT_CONFIGURED', 500);
    return this.mutate(token, input, this.approvalOperation);
  }

  async materialReminder(token, input) {
    const authenticated = await this.authService.authenticate(token);
    const actor = authenticated?.actor;
    if (!actor || authenticated?.session?.authenticationLevel !== 'full') throw codedError('UNAUTHORIZED', 401);
    if (actor.mustChangePassword) throw codedError('PASSWORD_CHANGE_REQUIRED', 403);
    if (!hasPermission({ permissions: actor.permissions || [] }, PERMISSIONS.TICKET_UPDATE)
      || !hasPermission({ permissions: actor.permissions || [] }, PERMISSIONS.CONVERSATION_WRITE)) {
      throw codedError('PERMISSION_DENIED', 403);
    }
    const store = await this.repository.loadMutationStore(contextFor(actor), input.taskId);
    const context = buildTrustedAccessContext(store, actor, authenticated.session.id);
    if (!context) throw codedError('TAX_TASK_NOT_FOUND', 404);
    const before = structuredClone(store);
    const result = sendMaterialReminder(store, {
      ...context,
      requestId: String(input.requestId || '').slice(0, 120)
    }, input);
    await this.repository.persistMutation(before, store);
    return result;
  }

  async startExecution(token, input) {
    if (!this.manualExecutionOperations.start) throw codedError('MANUAL_EXECUTION_NOT_CONFIGURED', 500);
    return this.mutate(
      token,
      input,
      this.manualExecutionOperations.start,
      PERMISSIONS.EXECUTION_MANAGE
    );
  }

  async receipt(token, input) {
    if (!this.manualExecutionOperations.receipt) throw codedError('MANUAL_EXECUTION_NOT_CONFIGURED', 500);
    return this.mutate(
      token,
      input,
      this.manualExecutionOperations.receipt,
      T80_MANUAL_RECEIPT_PERMISSION_POLICY
    );
  }

  async reviewExecution(token, input) {
    if (!this.manualExecutionOperations.review) throw codedError('MANUAL_EXECUTION_NOT_CONFIGURED', 500);
    return this.mutate(
      token,
      input,
      this.manualExecutionOperations.review,
      T80_MANUAL_RECEIPT_PERMISSION_POLICY
    );
  }

  async mutate(
    token,
    input,
    operation,
    requiredPermission = PERMISSIONS.TICKET_UPDATE
  ) {
    const authenticated = await this.authService.authenticate(token);
    const actor = authenticated?.actor;
    if (!actor || authenticated?.session?.authenticationLevel !== 'full') throw codedError('UNAUTHORIZED', 401);
    if (actor.mustChangePassword) throw codedError('PASSWORD_CHANGE_REQUIRED', 403);
    if (!allowsMutationPermission(actor, requiredPermission)) {
      throw codedError('PERMISSION_DENIED', 403);
    }
    const store = await this.repository.loadMutationStore(contextFor(actor), input.taskId);
    const context = buildTrustedAccessContext(store, actor, authenticated.session.id);
    const targetTask = store.taxTasks?.find((task) => task.id === input.taskId);
    if (!context || !targetTask) throw codedError('TAX_TASK_NOT_FOUND', 404);
    if (!allowsMutationPermission(actor, requiredPermission, targetTask)) {
      throw codedError('PERMISSION_DENIED', 403);
    }
    const before = structuredClone(store);
    const result = operation(store, {
      ...context,
      enterpriseId: targetTask.enterpriseId,
      requestId: String(input.requestId || '').slice(0, 120),
      traceId: String(input.traceId || input.requestId || '').slice(0, 120)
    }, input);
    const mutatedTask = result.rawTask || result.task;
    result.businessObject = createOrSyncBusinessObject(store, mutatedTask, context);
    const businessCaseId = result.businessObject?.payload?.businessCaseId;
    if (businessCaseId) result.businessCase = store.businessCases.find((item) => item.id === businessCaseId) || null;
    const insightContext = { ...context, enterpriseId: mutatedTask.enterpriseId };
    result.businessInsights = insightEngine.analyze(store, insightContext, { businessObject: result.businessObject });
    result.businessAlerts = alertEngine.evaluate(store, insightContext, { businessObject: result.businessObject });
    await this.repository.persistMutation(before, store);
    return result;
  }

  async authenticate(token) {
    const authenticated = await this.authService.authenticate(token);
    const actor = authenticated?.actor;
    if (!actor || authenticated?.session?.authenticationLevel !== 'full') throw codedError('UNAUTHORIZED', 401);
    if (actor.mustChangePassword) throw codedError('PASSWORD_CHANGE_REQUIRED', 403);
    return actor;
  }
}

function contextFor(actor) {
  return {
    actorId: actor.id,
    organizationId: actor.organizationId,
    roles: actor.roles,
    permissions: actor.permissions
  };
}

function allowsMutationPermission(actor, policy, targetTask = null) {
  if (typeof policy === 'string') {
    return hasPermission({ permissions: actor.permissions || [] }, policy);
  }
  const access = { permissions: actor.permissions || [] };
  const hasPreloadPermission = (policy?.anyOf || []).some(
    (permission) => hasPermission(access, permission)
  );
  if (!hasPreloadPermission || !targetTask) return hasPreloadPermission;
  return typeof policy.allowsTarget === 'function'
    && policy.allowsTarget(access, targetTask);
}

function codedError(code, httpStatus) {
  const error = new Error(code);
  error.code = code;
  error.httpStatus = httpStatus;
  return error;
}
