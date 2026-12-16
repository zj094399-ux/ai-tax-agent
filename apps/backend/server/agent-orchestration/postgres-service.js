import {
  orchestrateTaxAIMessage,
  prepareTaxAIMessageRoot
} from '../ai/tax-ai-orchestrator.js';
import { buildTrustedAccessContext, hasPermission, PERMISSIONS } from '../security/access-context.js';
import { buildCustomerAnswerEnvelope } from '../ai/customer-intelligent-answer.js';
import { bindTrustedPlatformGlobalKnowledge } from '../knowledge/workflow.js';
import { transitionRootTaskCredit } from '../billing/credits.js';
import {
  persistUnknownRootCredit,
  replayedRootCreditError
} from '../billing/postgres-credit-recovery.js';

const CREDIT_COLLECTIONS = Object.freeze([
  'tenantCreditPeriods',
  'tenantCreditBatches',
  'tenantCreditUserLimits',
  'tenantCreditReservations',
  'tenantCreditLedger',
  'externalProviderCostRecords'
]);

export class PostgresAgentOrchestrationService {
  constructor(repository, authService, orchestrator = orchestrateTaxAIMessage) {
    this.repository = repository;
    this.authService = authService;
    this.orchestrator = orchestrator;
  }

  async run(token, input = {}) {
    const authenticated = await this.authService.authenticate(token);
    const actor = authenticated?.actor;
    if (!actor || authenticated?.session?.authenticationLevel !== 'full') throw coded('UNAUTHORIZED', 401);
    if (actor.mustChangePassword) throw coded('PASSWORD_CHANGE_REQUIRED', 403);
    if (!hasPermission({ permissions: actor.permissions || [] }, PERMISSIONS.CONVERSATION_WRITE)) throw coded('PERMISSION_DENIED', 403);
    const message = String(input.message || input.input || input.prompt || '').trim();
    if (!message) throw coded('MESSAGE_REQUIRED', 400);
    const store = await this.repository.loadOrchestrationStore(contextFor(actor), input.sessionId);
    const session = store.sessions?.[0];
    if (!session) throw coded('SESSION_NOT_FOUND', 404);
    let before = structuredClone(store);
    const platformKnowledge = typeof this.repository.loadPlatformGlobalKnowledge === 'function'
      ? await this.repository.loadPlatformGlobalKnowledge()
      : [];
    bindTrustedPlatformGlobalKnowledge(store, platformKnowledge);
    const context = buildTrustedAccessContext(store, actor, authenticated.session.id);
    if (!context) throw coded('PERMISSION_DENIED', 403);
    context.sessionId = session.id;
    context.enterpriseId = session.enterpriseId;
    const preparation = prepareTaxAIMessageRoot(store, context, message);
    const preparedRoot = preparation?.preparedRoot || null;
    let preReservationPersisted = false;
    if (preparedRoot?.credit?.billingApplied) {
      if (preparedRoot.credit.replayed) {
        const replayError = replayedRootCreditError(preparedRoot);
        throw coded(replayError.code, replayError.httpStatus);
      }
      if (typeof this.repository.persistPreOrchestrationCreditReservation !== 'function') {
        throw coded('T81_PRE_RESERVATION_PERSISTENCE_REQUIRED', 503);
      }
      await this.repository.persistPreOrchestrationCreditReservation(before, store);
      preReservationPersisted = true;
      before = persistedCreditBaseline(before, store);
    }
    let result;
    try {
      result = await this.orchestrator(
        store,
        context,
        message,
        async () => ({ ok: true, intent: 'human', response: '' }),
        { preparedRoot }
      );
    } catch (error) {
      if (preReservationPersisted) {
        const reservation = (store.tenantCreditReservations || []).find(
          (item) => item.id === preparedRoot.credit.reservation.id
        );
        if (reservation?.status === 'reserved') {
          transitionRootTaskCredit(store, context, {
            rootTaskId: preparedRoot.rootTaskId,
            toStatus: 'released_safe',
            reason: 'postgres_orchestration_failed_before_task_creation'
          });
          await this.repository.persistPreOrchestrationCreditReservation(before, store);
        } else if (reservation) {
          try {
            await this.repository.persistOrchestration(before, store);
          } catch (persistError) {
            await persistUnknownRootCredit({
              repository: this.repository,
              persistedBaseline: before,
              attemptedStore: store,
              context,
              preparedRoot,
              reason: 'postgres_agent_orchestration_error_persist_failed'
            });
            throw persistError;
          }
        }
      }
      throw error;
    }
    if (result.intent === 'consultation' && !result.task) {
      if (preReservationPersisted) {
        await persistUnknownRootCredit({
          repository: this.repository,
          persistedBaseline: before,
          attemptedStore: store,
          context,
          preparedRoot,
          reason: 'postgres_agent_orchestration_task_result_missing'
        });
      }
      throw coded('AGGREGATE_CHAT_FALLBACK_REQUIRED', 409);
    }
    let persistedResult = result;
    try {
      await this.repository.persistOrchestration(before, store);
    } catch (error) {
      if (error?.code !== 'T80_IDEMPOTENT_CREATE_REPLAY' || !error.replayedTask) {
        if (preReservationPersisted) {
          await persistUnknownRootCredit({
            repository: this.repository,
            persistedBaseline: before,
            attemptedStore: store,
            context,
            preparedRoot,
            reason: 'postgres_agent_orchestration_final_persist_failed'
          });
        }
        throw error;
      }
      persistedResult = canonicalReplayResult(result, error.replayedTask);
    }
    const response={ ...persistedResult, sessionId: session.id, requestId: input.requestId || '', taskOs: taskContract(persistedResult.task, store) };
    return actor.role==='customer'?customerProjection(response):response;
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
    agent: result.agent,
    response: '请求已由并发任务受理，已返回原任务。',
    intentClassification: result.intentClassification,
    task,
    taskLink: { taskId: task.id }
  };
}

function contextFor(actor) { return { actorId: actor.id, organizationId: actor.organizationId, role: actor.role, roles: actor.roles || [], permissions: actor.permissions || [] }; }
function taskContract(task, store) { if (!task) return null; const enterprise=(store.enterprises||[]).find((item)=>item.id===task.enterpriseId); return { id:task.id,type:task.type==='tax'&&/做账|凭证|流水/.test(`${task.title} ${task.summary}`)?'accounting':task.type,status:['processing','done'].includes(task.status)?(task.status==='done'?'completed':'collecting'):'created',tenantId:task.organizationId,enterpriseId:task.enterpriseId,enterpriseName:enterprise?.name||'',payload:{title:task.title,source:task.source,sourceMessage:task.sourceMessage,statusLabel:task.statusLabel},aiSummary:task.summary||'',riskLevel:task.type==='risk'?'high':['invoice','tax'].includes(task.type)?'medium':'low' }; }
function customerProjection(result){return{...buildCustomerAnswerEnvelope({result:{...result,requiresHumanReview:true},requestId:result.requestId}),taskId:result.task?.id||result.taskOs?.id||result.taskLink?.taskId||null,businessCaseId:result.businessCase?.id||null,...(result.businessCase?{businessCase:{id:result.businessCase.id,status:result.businessCase.status,businessType:result.businessCase.businessType,businessObjectId:result.businessCase.businessObjectId||null,sourceTaskId:result.businessCase.sourceTaskId,customerConfirmationStatus:result.businessCase.customerConfirmationStatus||'pending',updatedAt:result.businessCase.updatedAt}}:{})};}
function coded(code,httpStatus){const error=new Error(code);error.code=code;error.httpStatus=httpStatus;return error;}
