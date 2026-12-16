import {
  orchestrateTaxAIMessage,
  prepareTaxAIMessageRoot,
} from "../ai/tax-ai-orchestrator.js";
import {
  buildTrustedAccessContext,
  hasPermission,
  PERMISSIONS,
} from "../security/access-context.js";
import { createHumanHandoffTicket } from "../tickets/workflow.js";
import { buildCustomerAnswerEnvelope } from "../ai/customer-intelligent-answer.js";
import { bindTrustedPlatformGlobalKnowledge } from "../knowledge/workflow.js";
import { transitionRootTaskCredit } from "../billing/credits.js";
import {
  persistUnknownRootCredit,
  replayedRootCreditError,
} from "../billing/postgres-credit-recovery.js";

const CREDIT_COLLECTIONS = Object.freeze([
  "tenantCreditPeriods",
  "tenantCreditBatches",
  "tenantCreditUserLimits",
  "tenantCreditReservations",
  "tenantCreditLedger",
  "externalProviderCostRecords",
]);
export class PostgresConsultationService {
  constructor(
    bootstrapRepository,
    taskRepository,
    authService,
    fallbackHandler,
    ensureSession,
    orchestrator = orchestrateTaxAIMessage,
  ) {
    this.bootstrapRepository = bootstrapRepository;
    this.taskRepository = taskRepository;
    this.authService = authService;
    this.fallbackHandler = fallbackHandler;
    this.ensureSession = ensureSession;
    this.orchestrator = orchestrator;
  }
  async run(token, input = {}) {
    const authenticated = await this.authService.authenticate(token);
    const actor = authenticated?.actor;
    if (!actor || authenticated?.session?.authenticationLevel !== "full")
      throw coded("UNAUTHORIZED", 401);
    if (actor.mustChangePassword) throw coded("PASSWORD_CHANGE_REQUIRED", 403);
    if (
      !hasPermission(
        { permissions: actor.permissions || [] },
        PERMISSIONS.CONVERSATION_WRITE,
      )
    )
      throw coded("PERMISSION_DENIED", 403);
    let store = await this.taskRepository.loadConsultationStore(
      repositoryContext(actor),
      input.sessionId,
    );
    let session = (store.sessions || []).find(
      (item) => !input.sessionId || item.id === input.sessionId,
    );
    if (!session && !input.sessionId) {
      store = await this.bootstrapRepository.load(actor);
      session = (store.sessions || [])[0] || null;
    }
    store.orchestrationActorId = actor.id;
    let before = structuredClone(store);
    const platformKnowledge = typeof this.taskRepository.loadPlatformGlobalKnowledge === "function"
      ? await this.taskRepository.loadPlatformGlobalKnowledge()
      : [];
    bindTrustedPlatformGlobalKnowledge(store, platformKnowledge);
    session ||= !input.sessionId
      ? this.ensureSession(store, { ...input, actorId: actor.id })
      : null;
    const context = buildTrustedAccessContext(
      store,
      actor,
      authenticated.session.id,
    );
    if (!session) throw coded("SESSION_NOT_FOUND", 404);
    if (!context) throw coded("PERMISSION_DENIED", 403);
    context.sessionId = session.id;
    context.enterpriseId = session.enterpriseId;
    const message = String(input.message || input.input || "").trim();
    const preparation = prepareTaxAIMessageRoot(store, context, message);
    const preparedRoot = preparation?.preparedRoot || null;
    let preReservationPersisted = false;
    if (preparedRoot?.credit?.billingApplied) {
      if (preparedRoot.credit.replayed) {
        const replayError = replayedRootCreditError(preparedRoot);
        throw coded(replayError.code, replayError.httpStatus);
      }
      if (typeof this.taskRepository.persistPreOrchestrationCreditReservation !== "function") {
        throw coded("T81_PRE_RESERVATION_PERSISTENCE_REQUIRED", 503);
      }
      await this.taskRepository.persistPreOrchestrationCreditReservation(before, store);
      preReservationPersisted = true;
      before = persistedCreditBaseline(before, store);
    }
    let result;
    try {
      result = await this.orchestrator(store, context, message, () =>
        this.fallbackHandler(store, {
          ...input,
          actorId: actor.id,
          sessionId: session.id,
          enterpriseId: session.enterpriseId,
          accessContext: context,
          message,
        }),
      { preparedRoot });
    } catch (error) {
      if (preReservationPersisted) {
        const reservation = (store.tenantCreditReservations || []).find(
          (item) => item.id === preparedRoot.credit.reservation.id,
        );
        if (reservation?.status === "reserved") {
          transitionRootTaskCredit(store, context, {
            rootTaskId: preparedRoot.rootTaskId,
            toStatus: "released_safe",
            reason: "postgres_orchestration_failed_before_task_creation",
          });
          await this.taskRepository.persistPreOrchestrationCreditReservation(before, store);
        } else if (reservation) {
          try {
            await this.taskRepository.persistOrchestration(before, store);
          } catch (persistError) {
            await persistUnknownRootCredit({
              repository: this.taskRepository,
              persistedBaseline: before,
              attemptedStore: store,
              context,
              preparedRoot,
              reason: 'postgres_consultation_error_persist_failed',
            });
            throw persistError;
          }
        }
      }
      throw error;
    }
    if (result.intent !== "consultation" && !result.task) {
      if (preReservationPersisted) {
        await persistUnknownRootCredit({
          repository: this.taskRepository,
          persistedBaseline: before,
          attemptedStore: store,
          context,
          preparedRoot,
          reason: 'postgres_consultation_task_result_missing',
        });
      }
      throw coded("AGGREGATE_CHAT_FALLBACK_REQUIRED", 409);
    }
    let persistedResult = result;
    try {
      await this.taskRepository.persistOrchestration(before, store);
    } catch (error) {
      if (error?.code !== 'T80_IDEMPOTENT_CREATE_REPLAY' || !error.replayedTask) {
        if (preReservationPersisted) {
          await persistUnknownRootCredit({
            repository: this.taskRepository,
            persistedBaseline: before,
            attemptedStore: store,
            context,
            preparedRoot,
            reason: 'postgres_consultation_final_persist_failed',
          });
        }
        throw error;
      }
      persistedResult = canonicalReplayResult(result, error.replayedTask);
    }
    return actor.role === "customer"
      ? {
          ...buildCustomerAnswerEnvelope({
            result: {
              ...persistedResult,
              sessionId: session.id,
            },
            requestId: input.requestId,
          }),
          replayed: Boolean(persistedResult.replayed),
          taskId: persistedResult.task?.id || null,
        }
      : { ...persistedResult, sessionId: session.id };
  }

  async handoff(token, input = {}) {
    const authenticated = await this.authService.authenticate(token);
    const actor = authenticated?.actor;
    if (!actor || authenticated?.session?.authenticationLevel !== "full")
      throw coded("UNAUTHORIZED", 401);
    if (actor.mustChangePassword) throw coded("PASSWORD_CHANGE_REQUIRED", 403);
    if (!hasPermission({ permissions: actor.permissions || [] }, PERMISSIONS.TICKET_CREATE))
      throw coded("PERMISSION_DENIED", 403);
    const store = await this.taskRepository.loadConsultationStore(repositoryContext(actor), input.sessionId);
    const session = (store.sessions || []).find((item) => item.id === input.sessionId);
    if (!session) throw coded("SESSION_NOT_FOUND", 404);
    const context = buildTrustedAccessContext(store, actor, authenticated.session.id);
    if (!context) throw coded("PERMISSION_DENIED", 403);
    context.sessionId = session.id;
    context.enterpriseId = session.enterpriseId;
    const before = structuredClone(store);
    const ticket = createHumanHandoffTicket(store, context, {
      session,
      reason: input.reason,
      priority: input.priority,
      reasonCode: input.reasonCode,
      requestId: input.requestId,
      originalRequest: input.originalRequest,
    });
    await this.taskRepository.persistOrchestration(before, store);
    return { ok: true, ticket };
  }
}

function persistedCreditBaseline(before, after) {
  const baseline = structuredClone(before);
  for (const collection of CREDIT_COLLECTIONS) {
    baseline[collection] = structuredClone(after[collection] || []);
  }
  baseline.auditLogs = structuredClone(after.auditLogs || []);
  return baseline;
}

function canonicalReplayResult(result, task) {
  return {
    ok: true,
    replayed: true,
    intent: result.intent,
    centralIntent: result.centralIntent,
    response: '请求已由并发任务受理，已返回原任务。',
    intentClassification: result.intentClassification,
    task
  };
}

function repositoryContext(actor) {
  return {
    actorId: actor.id,
    organizationId: actor.organizationId || actor.tenantId,
    role: actor.role,
    roles: actor.roles || [],
    permissions: actor.permissions || [],
  };
}

function coded(code, httpStatus) {
  const error = new Error(code);
  error.code = code;
  error.httpStatus = httpStatus;
  return error;
}
