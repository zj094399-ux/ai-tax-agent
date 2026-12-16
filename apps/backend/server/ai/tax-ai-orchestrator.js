import crypto from 'node:crypto';
import {
  getEnterpriseOnboarding,
  handleOnboardingMessage,
  ONBOARDING_STATES
} from '../onboarding/state-machine.js';
import {
  createOrSyncBusinessObject,
  synchronizeBusinessObjectsForTasks
} from '../business-objects/service.js';
import { createOrSyncBusinessCaseForTask } from '../business-cases/service.js';
import { BusinessInsightEngine } from '../insights/business-insight-engine.js';
import { AlertEngine } from '../insights/alert-engine.js';
import { getAgentForIntent, recordAgentInvocation } from '../agents/fixed-agent-registry.js';
import { listAgentWorkflows } from '../agents/workflow-studio.js';
import { runAgentModelCompletion } from '../model-gateway/index.js';
import { classifyCentralIntent } from './deepseek-intent-classifier.js';
import { recordAiCostEvent, recordTaskDurationEvent } from '../efficiency/metrics.js';
import { createTaskOsQueue } from '../task-os/queue.js';
import { initializeWhitelistedTaskStateV2 } from '../task-state-v2/runtime.js';
import {
  attachT80TaskConfigurationSnapshot,
  attachT80TaskWorkflowExecution,
  deriveT80AgentReadiness
} from '../t80/standard-configuration.js';
import {
  assertT81PlanTaskEntitlement,
  recordProviderInvocations,
  reserveRootTaskCredit,
  transitionRootTaskCredit
} from '../billing/credits.js';

const now = () => new Date().toISOString();
const newId = (prefix) => `${prefix}_${crypto.randomUUID()}`;
const insightEngine = new BusinessInsightEngine();
const alertEngine = new AlertEngine();
const defaultTaskQueue = createTaskOsQueue({
  globalConcurrency: Number(process.env.TASK_OS_QUEUE_GLOBAL_CONCURRENCY || 4),
  tenantConcurrency: Number(process.env.TASK_OS_QUEUE_TENANT_CONCURRENCY || 2),
  maxAttempts: Number(process.env.TASK_OS_QUEUE_MAX_ATTEMPTS || 3),
  baseDelayMs: Number(process.env.TASK_OS_QUEUE_BASE_DELAY_MS || 1000)
});
const T80_INTENT_CONFIGURATION = Object.freeze({
  invoice: Object.freeze({
    workflowId: 'invoice_application_review',
    agentId: 'invoice-agent'
  }),
  tax: Object.freeze({
    workflowId: 'filing_authorization_receipt',
    agentId: 'tax-filing-agent'
  }),
  bookkeeping: Object.freeze({
    workflowId: 'bookkeeping_review_posting',
    agentId: 'bookkeeping-agent'
  }),
  risk: Object.freeze({
    workflowId: 'exception_resolution_recheck',
    agentId: 'risk-agent'
  }),
  consultation: Object.freeze({
    workflowId: 'customer_acceptance_handover',
    agentId: 'customer-agent'
  }),
  other: Object.freeze({
    workflowId: 'customer_acceptance_handover',
    agentId: 'customer-agent'
  })
});

export async function orchestrateTaxAIMessage(store, context, message, fallbackHandler, options = {}) {
  const onboarding = getEnterpriseOnboarding(store, context);
  if (onboarding.state !== ONBOARDING_STATES.CONFIRMED) {
    const result = handleOnboardingMessage(store, context, message);
    const businessObjects = synchronizeBusinessObjectsForTasks(store, context);
    const businessInsights = businessObjects.flatMap((businessObject) => {
      return insightEngine.analyze(store, context, { businessObject });
    });
    const alerts = alertEngine.evaluate(store, context);
    return { ...result, businessObjects, businessInsights, alerts };
  }

  // 先按该租户已发布 workflow 的 triggerIntents 匹配(让租户自定义触发词生效),
  // 未命中再回退内置关键词识别,保证不破坏现状。
  const legacyIntent = matchIntentFromPublishedWorkflows(store, context, message) || detectTaxIntent(message);
  const existingRoot = findExistingIntentTaskRoot(store, context, legacyIntent, message);
  if (existingRoot) {
    return replayExistingIntentTask(store, context, legacyIntent, message, existingRoot);
  }
  const legacyConfiguration = T80_INTENT_CONFIGURATION[legacyIntent];
  assertIntentTaskEntitlement(store, context, legacyConfiguration);
  const legacyAgent = agentForTaskIntent(store, legacyIntent, context);
  if (legacyConfiguration && !legacyAgent?.enabled) {
    return appendUnavailableAgentMessage(store, context, message, legacyAgent);
  }
  const preparedRoot = options.preparedRoot
    || prepareIntentTaskRoot(store, context, legacyIntent, message);
  try {
    let classification = await classifyCentralIntent({
      message,
      context,
      env: options.env || process.env,
      fetchImpl: options.fetchImpl || globalThis.fetch,
      fallbackIntent: legacyIntent
    });
    appendDeepSeekIntentAudit(store, context, classification);
    let intent = internalIntentForCentralClassification(classification, legacyIntent);
    let configuration = T80_INTENT_CONFIGURATION[intent];
    try {
      assertIntentTaskEntitlement(store, context, configuration);
    } catch (error) {
      if (!isClassificationEntitlementMismatch(error, intent, legacyIntent)) throw error;
      classification = fallBackClassificationToLegacy(classification, legacyIntent);
      intent = legacyIntent;
      configuration = legacyConfiguration;
    }
    let selectedAgent = agentForTaskIntent(store, intent, context);
    if (configuration && !selectedAgent?.enabled && intent !== legacyIntent) {
      classification = fallBackClassificationToLegacy(classification, legacyIntent);
      intent = legacyIntent;
      configuration = legacyConfiguration;
      selectedAgent = legacyAgent;
    }
    if (configuration && !selectedAgent?.enabled) {
      releasePreparedIntentRoot(store, context, preparedRoot, 'tax_ai_agent_unavailable');
      return appendUnavailableAgentMessage(store, context, message, selectedAgent);
    }
  if (classification.source === 'deepseek' && ['invoice', 'bookkeeping', 'filing'].includes(classification.intent)) {
    const task = createIntentTask(store, context, intent, message, { classification, preparedRoot });
    recordTaskProviderInvocations(store, context, task, classification.modelResult?.providerInvocations);
    const businessCase = createOrSyncBusinessCaseForTask(store, task, null, context);
    await enqueueTaxAiRoute(store, context, task, intent, options);
    appendAudit(store, context, task, 'tax_ai:task_registered');
    return appendRegisteredIntentMessage(store, context, message, classification.intent, task, {
      response: '已登记，已进入财税运营处理；AI 仅生成草稿和资料清单，正式办理需人工授权。',
      classification,
      businessCase
    });
  }
  if (classification.source === 'deepseek' && classification.intent === 'other') {
    const task = createIntentTask(store, context, 'other', message, { classification, preparedRoot });
    recordTaskProviderInvocations(store, context, task, classification.modelResult?.providerInvocations);
    await enqueueTaxAiRoute(store, context, task, 'other', options);
    appendAudit(store, context, task, 'tax_ai:task_registered');
    return appendRegisteredIntentMessage(store, context, message, 'other', task, {
      response: '已收到,请补充开票、做账、申报或咨询事项。',
      classification
    });
  }
  if (['invoice', 'tax', 'bookkeeping', 'risk'].includes(intent)) {
    const agent = selectedAgent;
    const workflow = getPublishedWorkflowForAgent(store, context, agent.id);
    const task = createIntentTask(store, context, intent, message, { classification, preparedRoot });
    recordTaskProviderInvocations(store, context, task, classification.modelResult?.providerInvocations);
    await enqueueTaxAiRoute(store, context, task, intent, options);
    if (workflow) {
      task.requiresHumanReview = task.t80Execution
        ? true
        : workflow.requiresHumanReview !== false;
      const workflowTools = new Set(
        (Array.isArray(workflow.toolPermissions) ? workflow.toolPermissions : [])
          .map((item) => typeof item === 'string' ? item : item?.id)
          .filter(Boolean)
      );
      task.allowedTools = (task.allowedTools || []).filter(
        (toolId) => workflowTools.has(toolId)
      );
    }
    const businessObject = createOrSyncBusinessObject(store, task, context, businessTypeForIntent(intent));
    const businessCase = createOrSyncBusinessCaseForTask(store, task, businessObject, context);
    if (intent === 'risk') businessObject.payload.riskLevel = 'high';
    const businessInsights = insightEngine.analyze(store, context, { businessObject });
    const alerts = alertEngine.evaluate(store, context, { businessObject });
    const session = store.sessions.find((item) => item.id === context.sessionId);
    const modelDraft = await runTaxAgentModelDraft({
      context,
      agent,
      intent,
      message,
      task,
      insight: businessInsights[0],
      alert: alerts[0],
      workflow
    });
    recordModelCostEvent(store, context, modelDraft, { source: 'tax_agent_model_draft', taskId: task.id });
    recordTaskProviderInvocations(store, context, task, modelDraft?.providerInvocations);
    const response = responseForIntent(intent, task, businessInsights[0], alerts[0], modelDraft);
    const previousTime = new Date(session.messages.at(-1)?.createdAt || 0).getTime();
    const userCreatedAt = new Date(Math.max(Date.now(), previousTime + 1));
    session.messages.push(
      {
        id: newId('msg'),
        role: 'user',
        content: String(message).trim(),
        createdAt: userCreatedAt.toISOString(),
        toolCallIds: []
      },
      {
        id: newId('msg'),
        role: 'assistant',
        content: response,
        createdAt: new Date(userCreatedAt.getTime() + 1).toISOString(),
        toolCallIds: []
      }
    );
    session.currentIntent = intent;
    session.workflowState = '已生成运营任务';
    session.updatedAt = now();
    recordTaskDurationEvent(store, context, task, {
      source: 'tax_ai_orchestrator_reply',
      resolvedByAi: true,
      humanInvolved: false,
      payload: { intent, centralIntent: classification.intent }
    });
    appendAudit(store, context, task, 'tax_ai:task_routed');
    recordAgentInvocation(store, context, agent, {
      intent,
      outputType: 'task',
      taskId: task.id,
      businessObjectId: businessObject.id,
      modelGateway: modelAuditDetails(modelDraft)
    });
    return {
      ok: true,
      intent,
      centralIntent: classification.intent,
      agent,
      businessObject,
      businessCase,
      taskLink: { taskId: task.id, businessObjectId: businessObject.id },
      task,
      businessInsight: businessInsights[0],
      businessInsights,
      alert: alerts[0] || null,
      alerts,
      response,
      intentClassification: classificationSummary(classification),
      modelDraft: modelAuditDetails(modelDraft),
      onboarding: getEnterpriseOnboarding(store, context)
    };
  }
  const agent = getAgentForIntent(store, 'consultation', context);
  if (!agent?.enabled) return appendUnavailableAgentMessage(store, context, message, agent);
  const fallback = await fallbackHandler();
  const session = store.sessions.find((item) => item.id === context.sessionId);
  const assistantMessage = [...(session?.messages || [])].reverse().find((item) => item.role === 'assistant');
  if (assistantMessage) {
    fallback.response = fallback.response || assistantMessage.content;
  }
  recordAgentInvocation(store, context, agent, {
    intent: 'consultation',
    outputType: 'message',
    taskId: null,
    modelGateway: modelAuditDetails(classification.modelResult)
  });
  const resolvedByAi = isAiAnsweredConsultation(fallback);
  const consultTask = createIntentTask(store, context, 'consultation', message, {
    classification,
    preparedRoot,
    auditOnly: resolvedByAi,
    sourceCount: Array.isArray(fallback.sources) ? fallback.sources.length : 0
  });
  recordTaskProviderInvocations(store, context, consultTask, classification.modelResult?.providerInvocations);
  recordTaskProviderInvocations(store, context, consultTask, providerInvocationsFromToolCalls(fallback.toolCalls));
  if (!resolvedByAi) await enqueueTaxAiRoute(store, context, consultTask, 'consultation', options);
  recordTaskDurationEvent(store, context, consultTask, {
    source: 'consultation_reply',
    resolvedByAi,
    humanInvolved: !resolvedByAi,
    handoff: !resolvedByAi,
    payload: { intent: fallback.intent || 'consultation' }
  });
  appendAudit(store, context, consultTask, 'tax_ai:task_registered');
  return {
    ...fallback,
    intent: 'consultation',
    centralIntent: classification.intent,
    agent,
    task: consultTask,
    intentClassification: classificationSummary(classification)
  };
  } catch (error) {
    releasePreparedIntentRoot(store, context, preparedRoot, 'tax_ai_root_task_not_created');
    throw error;
  }
}

export function prepareTaxAIMessageRoot(store, context, message) {
  const onboarding = getEnterpriseOnboarding(store, context);
  if (onboarding.state !== ONBOARDING_STATES.CONFIRMED) return null;
  const legacyIntent = matchIntentFromPublishedWorkflows(store, context, message)
    || detectTaxIntent(message);
  const existingRoot = findExistingIntentTaskRoot(store, context, legacyIntent, message);
  if (existingRoot) {
    const reservation = (store.tenantCreditReservations || []).find((item) => (
      item.organizationId === context.organizationId
      && item.rootTaskId === existingRoot.rootTaskId
    ));
    const preparedRoot = reservation?.status === 'unknown'
      ? {
          ...existingRoot,
          credit: {
            ok: true,
            billingApplied: true,
            reservation: structuredClone(reservation),
            replayed: true
          }
        }
      : null;
    return { existingTask: true, legacyIntent, preparedRoot };
  }
  const configuration = T80_INTENT_CONFIGURATION[legacyIntent];
  assertIntentTaskEntitlement(store, context, configuration);
  const agent = agentForTaskIntent(store, legacyIntent, context);
  if (configuration && !agent?.enabled) {
    return { agentUnavailable: true, legacyIntent, preparedRoot: null };
  }
  return {
    existingTask: false,
    agentUnavailable: false,
    legacyIntent,
    preparedRoot: prepareIntentTaskRoot(store, context, legacyIntent, message)
  };
}

async function enqueueTaxAiRoute(store, context, task, intent, options = {}) {
  const queue = options.taskQueue || defaultTaskQueue;
  return queue.runInline(store, context, {
    task,
    jobType: 'tax_ai_route',
    idempotencyKey: `tax-ai-route:${task.idempotencyKey}`,
    payload: {
      intent,
      source: task.source,
      recognizedIntent: task.recognizedIntent
    }
  }, async () => ({
    taskId: task.id,
    intent,
    next: 'manual_review_required'
  }));
}

function internalIntentForCentralClassification(classification, legacyIntent) {
  if (classification?.source === 'keyword_fallback' && legacyIntent === 'risk') return 'risk';
  return {
    invoice: 'invoice',
    bookkeeping: 'bookkeeping',
    filing: 'tax',
    consult: 'consultation',
    other: 'other'
  }[classification?.intent] || 'consultation';
}

function centralIntentForInternalIntent(intent) {
  if (intent === 'invoice') return 'invoice';
  if (intent === 'bookkeeping') return 'bookkeeping';
  if (intent === 'tax') return 'filing';
  if (intent === 'consultation') return 'consult';
  return 'other';
}

function assertIntentTaskEntitlement(store, context, configuration) {
  if (!configuration) return;
  assertT81PlanTaskEntitlement(store, context, {
    agentId: configuration.agentId,
    workflowId: configuration.workflowId,
    knowledgeCollectionId: 'platform-common-knowledge-v1'
  });
}

function agentForTaskIntent(store, intent, context) {
  return getAgentForIntent(store, intent === 'other' ? 'consultation' : intent, context);
}

function intentTaskIdentity(context, intent, message) {
  const recognizedIntent = centralIntentForInternalIntent(intent);
  const idempotencyKey = `chat:${context.sessionId}:${crypto
    .createHash('sha256')
    .update(`${recognizedIntent}:${String(message).trim()}`)
    .digest('hex')
    .slice(0, 20)}`;
  const rootTaskId = `tax_task_${crypto
    .createHash('sha256')
    .update(`${context.organizationId}:${context.enterpriseId}:${idempotencyKey}`)
    .digest('hex')
    .slice(0, 32)}`;
  return { idempotencyKey, rootTaskId };
}

function findExistingIntentTaskRoot(store, context, intent, message) {
  const identity = intentTaskIdentity(context, intent, message);
  const task = (store.taxTasks || []).find((item) => (
    item.organizationId === context.organizationId
    && item.enterpriseId === context.enterpriseId
    && item.idempotencyKey === identity.idempotencyKey
  ));
  if (!task) return null;
  return {
    ...identity,
    rootTaskId: task.id,
    taskCreatedAt: task.createdAt,
    credit: null,
    existingTask: true
  };
}

function replayExistingIntentTask(store, context, intent, message, preparedRoot) {
  const classification = {
    source: 'keyword_fallback',
    intent: centralIntentForInternalIntent(intent),
    entities: {},
    fallbackReason: 'TASK_IDEMPOTENT_REPLAY',
    modelResult: null
  };
  const task = createIntentTask(store, context, intent, message, { classification, preparedRoot });
  return {
    ok: true,
    intent,
    centralIntent: classification.intent,
    agent: agentForTaskIntent(store, intent, context),
    task,
    response: '任务已登记，继续按原责任链处理。',
    intentClassification: classificationSummary(classification),
    replayed: true
  };
}

function prepareIntentTaskRoot(store, context, intent, message) {
  const { idempotencyKey, rootTaskId } = intentTaskIdentity(context, intent, message);
  const existingReservation = (store.tenantCreditReservations || []).find((item) => (
    item.organizationId === context.organizationId && item.rootTaskId === rootTaskId
  ));
  const mutationAt = now();
  const taskCreatedAt = existingReservation?.taskCreatedAt || mutationAt;
  const credit = reserveRootTaskCredit(store, context, {
    rootTaskId,
    enterpriseId: context.enterpriseId,
    idempotencyKey,
    taskCreatedAt,
    now: mutationAt
  });
  return { rootTaskId, idempotencyKey, taskCreatedAt, credit, existingTask: false };
}

function isClassificationEntitlementMismatch(error, intent, legacyIntent) {
  return intent !== legacyIntent && [
    'T81_PLAN_AGENT_NOT_INCLUDED',
    'T81_PLAN_WORKFLOW_NOT_INCLUDED',
    'T81_PLAN_KNOWLEDGE_NOT_INCLUDED'
  ].includes(error?.code);
}

function fallBackClassificationToLegacy(classification, legacyIntent) {
  return {
    ...classification,
    source: 'keyword_fallback',
    intent: centralIntentForInternalIntent(legacyIntent),
    fallbackReason: 'T81_PLAN_CLASSIFICATION_NOT_INCLUDED'
  };
}

function releasePreparedIntentRoot(store, context, preparedRoot, reason) {
  if (!preparedRoot?.credit?.billingApplied || !preparedRoot.credit.reservation?.id) return;
  const reservation = (store.tenantCreditReservations || []).find((item) => (
    item.id === preparedRoot.credit.reservation.id
  ));
  if (reservation?.status !== 'reserved') return;
  transitionRootTaskCredit(store, context, {
    rootTaskId: preparedRoot.rootTaskId,
    toStatus: 'released_safe',
    reason,
    now: now()
  });
}

function recordTaskProviderInvocations(store, context, task, invocations) {
  if (!Array.isArray(invocations) || invocations.length === 0) return null;
  return recordProviderInvocations(store, {
    ...context,
    enterpriseId: task.enterpriseId,
    providerRuntimeTrusted: true
  }, {
    taskId: task.id,
    enterpriseId: task.enterpriseId,
    invocations
  });
}

function providerInvocationsFromToolCalls(toolCalls) {
  return (Array.isArray(toolCalls) ? toolCalls : []).flatMap((toolCall) => (
    Array.isArray(toolCall?.output?.providerInvocations)
      ? toolCall.output.providerInvocations
      : []
  ));
}

function isAiAnsweredConsultation(fallback) {
  return fallback?.requiresHumanReview !== true
    && fallback?.intent !== 'human'
    && !fallback?.ticket
    && Boolean(String(fallback?.response || fallback?.message?.content || '').trim());
}

function classificationSummary(classification) {
  return {
    source: classification?.source || '',
    intent: classification?.intent || 'other',
    entities: classification?.entities || {},
    fallbackReason: classification?.fallbackReason || '',
    modelGateway: modelAuditDetails(classification?.modelResult)
  };
}

function businessTypeForIntent(intent) {
  return intent === 'tax' ? 'tax_filing' : intent;
}

export function detectTaxIntent(message) {
  const text = String(message || '');
  if (/(开票|发票|票据|红冲|作废|上传附件)/.test(text)) return 'invoice';
  if (/(风险|体检|异常|合规)/.test(text)) return 'risk';
  if (/(申报|报税|税务|缴税)/.test(text)) return 'tax';
  if (/(做账|记账|凭证|银行流水|工资表)/.test(text)) return 'bookkeeping';
  return 'consultation';
}

// 读取某租户某 agent 当前已发布的 workflow(无则返回 null)。
function getPublishedWorkflowForAgent(store, context, agentId) {
  const workflow = listAgentWorkflows(store, context).find((item) => item.agentId === agentId);
  return workflow && workflow.status === 'published' ? workflow : null;
}

// 按该租户已发布 workflow 的 triggerIntents 匹配消息,命中则返回对应意图。
// 让租户在工作流里自定义的触发词真实影响路由。
export function matchIntentFromPublishedWorkflows(store, context, message) {
  const text = String(message || '');
  if (!text) return null;
  for (const workflow of listAgentWorkflows(store, context)) {
    if (workflow.status !== 'published') continue;
    const intents = Array.isArray(workflow.triggerIntents) ? workflow.triggerIntents : [];
    const hit = intents.some((token) => {
      const value = String(token || '').trim();
      return value.length >= 2 && text.includes(value);
    });
    if (hit) {
      const mapped = intentTypeToOrchestratorIntent(workflow.agentType);
      if (mapped) return mapped;
    }
  }
  return null;
}

function intentTypeToOrchestratorIntent(agentType) {
  if (agentType === 'customer') return 'consultation';
  if (['invoice', 'tax', 'bookkeeping', 'risk'].includes(agentType)) return agentType;
  return null;
}

function createIntentTask(store, context, intent, message, meta = {}) {
  store.taxTasks = Array.isArray(store.taxTasks) ? store.taxTasks : [];
  store.taxTaskEvents = Array.isArray(store.taxTaskEvents) ? store.taxTaskEvents : [];
  const taskType = intent === 'bookkeeping'
    ? 'tax'
    : ['consultation', 'other'].includes(intent)
      ? 'consultation'
      : intent;
  const recognizedIntent = meta.classification?.intent || centralIntentForInternalIntent(intent);
  const entities = meta.classification?.entities || {};
  const idempotencyKey = meta.preparedRoot?.idempotencyKey || `chat:${context.sessionId}:${crypto
    .createHash('sha256')
    .update(`${recognizedIntent}:${String(message).trim()}`)
    .digest('hex')
    .slice(0, 20)}`;
  const existing = store.taxTasks.find((item) => {
    return item.organizationId === context.organizationId
      && item.enterpriseId === context.enterpriseId
      && item.idempotencyKey === idempotencyKey;
  });
  if (existing) {
    if (meta.auditOnly === true && intent === 'consultation') {
      settleAiAnsweredConsultation(existing, meta.sourceCount);
      return existing;
    }
    const hadConfigurationSnapshot = Boolean(existing.configurationSnapshot);
    const hadT80Execution = Boolean(existing.t80Execution);
    attachT80TaskConfigurationSnapshot(
      store,
      context,
      existing,
      T80_INTENT_CONFIGURATION[intent]
    );
    attachT80TaskWorkflowExecution(
      store,
      context,
      existing,
      T80_INTENT_CONFIGURATION[intent]
    );
    if ((!hadConfigurationSnapshot || !hadT80Execution)
      && existing.configurationSnapshot
      && existing.t80Execution) {
      const upgradedAt = now();
      existing.version = Number(existing.version || 1) + 1;
      existing.updatedAt = upgradedAt;
      existing.t80Execution.updatedAt = upgradedAt;
    }
    applyT80AgentRuntimePolicy(existing);
    return existing;
  }
  const labels = {
    invoice: ['开票任务', 'AI 已识别开票需求，等待运营人员补充资料并审核'],
    tax: ['申报任务', 'AI 已识别申报需求，等待运营人员核对所属期和税种'],
    bookkeeping: ['做账任务', 'AI 已识别做账需求，等待运营人员核对资料完整性'],
    risk: ['风险复核任务', 'AI 已识别风险检查需求，等待运营人员审核'],
    consultation: ['咨询任务', 'AI 已识别咨询需求，等待客服 Agent 继续处理'],
    other: ['待分流任务', 'AI 暂未识别明确业务意图，等待补充信息']
  };
  const [title, summary] = labels[intent];
  const auditOnly = meta.auditOnly === true && intent === 'consultation';
  const requiredData = requiredDataForIntent(intent);
  const riskTips = defaultRiskTipsForIntent(intent);
  const task = {
    id: meta.preparedRoot?.rootTaskId || newId('tax_task'),
    organizationId: context.organizationId,
    enterpriseId: context.enterpriseId,
    type: taskType,
    title,
    summary: auditOnly ? '客服 Agent 已完成答复，无需人工处理' : summary,
    aiSummary: auditOnly ? '客服 Agent 已完成答复，无需人工处理' : summary,
    requiredData,
    riskTips,
    riskLevel: intent === 'risk' ? 'high' : intent === 'invoice' || intent === 'tax' ? 'medium' : 'low',
    status: auditOnly ? 'done' : 'created',
    statusLabel: auditOnly ? 'AI 已答复' : '已登记',
    source: 'tax_ai_orchestrator',
    sourceMessage: String(message).trim().slice(0, 500),
    recognizedIntent,
    entities,
    payload: {
      centralIntent: recognizedIntent,
      entities,
      intentSource: meta.classification?.source || 'keyword_fallback',
      fallbackReason: meta.classification?.fallbackReason || '',
      modelGateway: modelAuditDetails(meta.classification?.modelResult),
      resolutionMode: auditOnly ? 'ai_answered' : 'human_follow_up',
      sourceCount: Number(meta.sourceCount || 0)
    },
    requiresHumanReview: !auditOnly,
    createdBy: context.actorUserId,
    reviewedBy: null,
    reviewedAt: null,
    idempotencyKey,
    version: 1,
    createdAt: meta.preparedRoot?.taskCreatedAt || now(),
    updatedAt: meta.preparedRoot?.taskCreatedAt || now()
  };
  assertT81PlanTaskEntitlement(store, context, {
    organizationId: task.organizationId,
    agentId: T80_INTENT_CONFIGURATION[intent].agentId,
    workflowId: T80_INTENT_CONFIGURATION[intent].workflowId,
    knowledgeCollectionId: 'platform-common-knowledge-v1'
  });
  const credit = meta.preparedRoot?.credit || reserveRootTaskCredit(store, context, {
      rootTaskId: task.id,
      enterpriseId: task.enterpriseId,
      idempotencyKey: task.idempotencyKey,
      taskCreatedAt: task.createdAt,
      now: now()
    });
  try {
    if (!auditOnly) {
      initializeWhitelistedTaskStateV2(task, { store });
      attachT80TaskConfigurationSnapshot(
        store,
        context,
        task,
        T80_INTENT_CONFIGURATION[intent]
      );
      attachT80TaskWorkflowExecution(
        store,
        context,
        task,
        T80_INTENT_CONFIGURATION[intent]
      );
      applyT80AgentRuntimePolicy(task);
    }
    store.taxTasks.unshift(task);
    if (credit.billingApplied) {
      transitionRootTaskCredit(store, context, {
        rootTaskId: task.id,
        toStatus: 'consumed',
        linkedTaskId: task.id,
        reason: 'tax_ai_root_task_created',
        now: task.createdAt
      });
      task.creditReservationId = credit.reservation.id;
    }
    store.taxTaskEvents.unshift({
      id: newId('tax_task_event'),
      taxTaskId: task.id,
      organizationId: task.organizationId,
      enterpriseId: task.enterpriseId,
      actorUserId: context.actorUserId,
      action: 'created',
      before: null,
      after: {
        title: task.title,
        summary: task.summary,
        status: task.status,
        recognizedIntent,
        entities
      },
      createdAt: now()
    });
  } catch (error) {
    if (credit.billingApplied
      && store.tenantCreditReservations.find((item) => item.id === credit.reservation.id)?.status === 'reserved') {
      const taskIndex = store.taxTasks.indexOf(task);
      if (taskIndex >= 0) store.taxTasks.splice(taskIndex, 1);
      transitionRootTaskCredit(store, context, {
        rootTaskId: task.id,
        toStatus: 'released_safe',
        reason: 'tax_ai_root_task_not_created',
        now: task.createdAt
      });
    }
    throw error;
  }
  return task;
}

function settleAiAnsweredConsultation(task, sourceCount = 0) {
  task.status = 'done';
  task.statusLabel = 'AI 已答复';
  task.summary = '客服 Agent 已完成答复，无需人工处理';
  task.aiSummary = task.summary;
  task.requiresHumanReview = false;
  task.allowedTools = [];
  task.payload = {
    ...(task.payload || {}),
    resolutionMode: 'ai_answered',
    sourceCount: Number(sourceCount || 0)
  };
  task.updatedAt = now();
  return task;
}

function applyT80AgentRuntimePolicy(task) {
  const snapshot = task.configurationSnapshot || {};
  const readiness = deriveT80AgentReadiness(snapshot);
  const runtimeAvailable = readiness === 'available_for_safe_preparation';
  task.t80AgentRuntimeStatus = readiness;
  task.requiresHumanReview = true;
  task.allowedTools = runtimeAvailable
    ? (snapshot.toolPermissions || [])
      .map((item) => typeof item === 'string' ? item : item?.id)
      .filter(Boolean)
    : [];
}

function responseForIntent(intent, task, insight, alert, modelDraft = null) {
  const modelOutput = parseModelDraft(modelDraft?.content);
  return formatChatOutput({
    intent,
    risk: alert?.message || (intent === 'risk'
      ? '检测到需要人工复核的风险信号，该提示不是正式财税结论。'
      : '正式财税操作必须经过财税运营中心审核。'),
    suggestion: insight?.suggestedActions?.[0] || task.summary,
    task,
    modelOutput
  });
}

function appendRegisteredIntentMessage(store, context, message, intent, task, { response, classification, businessCase = null }) {
  const session = store.sessions.find((item) => item.id === context.sessionId);
  const previousTime = new Date(session.messages.at(-1)?.createdAt || 0).getTime();
  const userCreatedAt = new Date(Math.max(Date.now(), previousTime + 1));
  session.messages.push(
    {
      id: newId('msg'),
      role: 'user',
      content: String(message).trim(),
      createdAt: userCreatedAt.toISOString(),
      toolCallIds: []
    },
    {
      id: newId('msg'),
      role: 'assistant',
      content: response,
      createdAt: new Date(userCreatedAt.getTime() + 1).toISOString(),
      toolCallIds: []
    }
  );
  session.currentIntent = intent;
  session.workflowState = '已登记中枢任务';
  session.updatedAt = now();
  recordTaskDurationEvent(store, context, task, {
    source: 'central_intent_reply',
    resolvedByAi: intent !== 'other',
    humanInvolved: false,
    payload: {
      intent,
      classificationSource: classification?.source || ''
    }
  });
  return {
    ok: true,
    intent: internalIntentForCentralClassification(classification, intent),
    centralIntent: intent,
    task,
    businessCase,
    taskLink: { taskId: task.id },
    response,
    intentClassification: classificationSummary(classification),
    onboarding: getEnterpriseOnboarding(store, context)
  };
}

function formatChatOutput({ intent = 'consultation', conclusion = '', risk, suggestion, task, modelOutput = null }) {
  const enterprise = task ? {
    企业编号: task.enterpriseId,
    租户编号: task.organizationId
  } : {};
  const modelRisks = Array.isArray(modelOutput?.['风险提示']) ? modelOutput['风险提示'] : [];
  const modelRequiredData = Array.isArray(modelOutput?.['所需资料']) ? modelOutput['所需资料'] : [];
  const output = {
    任务类型: task?.title || modelOutput?.['任务类型'] || taskTypeText(intent),
    企业信息: enterprise,
    所需资料: modelRequiredData.length ? modelRequiredData.slice(0, 8) : (task?.requiredData || requiredDataForIntent(intent)),
    风险提示: [...modelRisks.slice(0, 6), risk || '正式财税操作必须经过财税运营中心审核。'].filter(Boolean),
    下一步操作: task ? '提交审批' : (modelOutput?.['下一步操作'] || suggestion || conclusion || '补充业务信息')
  };
  if (modelOutput?.['处理建议'] || suggestion) output.处理建议 = modelOutput?.['处理建议'] || suggestion;
  if (task?.id) output.任务编号 = task.id;
  return JSON.stringify(output, null, 2);
}

async function runTaxAgentModelDraft({ context, agent, intent, message, task, insight, alert, workflow }) {
  const t80Runtime = task?.configurationSnapshot;
  if (
    t80Runtime?.agentConfigVersionId
    && deriveT80AgentReadiness(t80Runtime) !== 'available_for_safe_preparation'
  ) {
    return {
      ok: false,
      skipped: true,
      reason: 'T80_AGENT_SAFELY_DISABLED',
      purpose: 'tax_task_structuring',
      taskId: task.id
    };
  }
  const systemLines = [
    '你是帐灵内部财税 Agent 的分析层，只能输出 JSON。',
    '不要执行开票、做账、申报或任何外部动作。',
    '不要要求绕过审批；下一步操作固定只能是“提交审批”或“补充资料”。',
    '输出必须包含中文键：任务类型、企业信息、所需资料、风险提示、下一步操作、处理建议。',
    '风险提示必须是数组，所需资料必须是数组。'
  ];
  // 注入该租户已发布 workflow 的配置，让"调整工作流"真实改变模型输出。
  if (workflow) {
    if (workflow.roleDefinition) systemLines.push(`Agent 职责：${workflow.roleDefinition}`);
    if (Array.isArray(workflow.workflowSteps) && workflow.workflowSteps.length) {
      systemLines.push(`工作流步骤：${workflow.workflowSteps.join(' → ')}`);
    }
    if (workflow.outputTemplate) systemLines.push(`输出要求：${workflow.outputTemplate}`);
  }
  const messages = [
    {
      role: 'system',
      content: systemLines.join('\n')
    },
    {
      role: 'user',
      content: JSON.stringify({
        用户输入: String(message || '').slice(0, 1000),
        意图: intent,
        任务: {
          id: task.id,
          title: task.title,
          summary: task.summary,
          requiredData: task.requiredData,
          riskLevel: task.riskLevel
        },
        系统风险: alert?.message || '',
        系统建议: insight?.suggestedActions?.[0] || ''
      })
    }
  ];
  return runAgentModelCompletion({
    agent,
    context: { ...context, taskId: task.id },
    purpose: 'tax_task_structuring',
    routeTask: routeTaskForIntent(intent),
    modelPipeline: workflow?.modelPipeline || '',
    messages,
    responseFormat: 'json_object',
    maxTokens: 1200,
    temperature: 0.2
  });
}

function routeTaskForIntent(intent) {
  return {
    invoice: '开票可行性判断',
    tax: '申报计算',
    bookkeeping: '做账',
    risk: '风险判断'
  }[intent] || '客服';
}

function parseModelDraft(content) {
  if (!content) return null;
  try {
    const parsed = JSON.parse(content);
    if (!parsed || typeof parsed !== 'object') return null;
    return parsed;
  } catch {
    return null;
  }
}

function modelAuditDetails(result) {
  if (!result) return { used: false };
  return {
    used: Boolean(result.ok),
    skipped: Boolean(result.skipped),
    provider: result.provider || '',
    model: result.model || '',
    logicalModel: result.logicalModel || '',
    pipeline: Array.isArray(result.pipeline) ? result.pipeline : [],
    routeReason: result.routeReason || '',
    purpose: result.purpose || '',
    taskId: result.taskId || '',
    latencyMs: result.latencyMs || 0,
    error: result.error || result.reason || '',
    usage: sanitizeUsage(result.usage)
  };
}

function taskTypeText(intent) {
  return {
    invoice: '开票任务',
    tax: '申报任务',
    bookkeeping: '做账任务',
    risk: '风险复核任务',
    consultation: '咨询记录',
    other: '待分流任务'
  }[intent] || '咨询记录';
}

function requiredDataForIntent(intent) {
  return {
    invoice: ['开票抬头', '纳税人识别号', '开票金额', '项目名称', '接收邮箱'],
    tax: ['申报所属期', '税种', '收入数据', '成本费用资料', '上期申报记录'],
    bookkeeping: ['发票票据', '银行流水', '工资表', '费用明细'],
    risk: ['风险事项说明', '相关票据', '合同或交易背景', '历史申报记录'],
    consultation: ['企业基本信息', '需要办理的事项'],
    other: ['业务事项说明', '企业基本信息']
  }[intent] || ['企业基本信息', '需要办理的事项'];
}

function defaultRiskTipsForIntent(intent) {
  return {
    invoice: ['发票信息不完整时不能进入执行流', '正式开票前必须由运营中心复核'],
    tax: ['申报数据缺失会影响税负判断', '正式申报前必须核对所属期和税种'],
    bookkeeping: ['票据和流水不匹配可能导致成本异常', '资料缺失会影响做账完整性'],
    risk: ['风险结论需要人工复核', '该提示不是正式财税鉴证意见'],
    other: ['需要补充业务事项后再分流']
  }[intent] || ['政策口径和个案事实需要进一步确认'];
}

function appendUnavailableAgentMessage(store, context, message, agent) {
  const session = store.sessions.find((item) => item.id === context.sessionId);
  const timestamp = now();
  session.messages.push(
    { id: newId('msg'), role: 'user', content: String(message).trim(), createdAt: timestamp, toolCallIds: [] },
    {
      id: newId('msg'),
      role: 'assistant',
      content: formatChatOutput({
        conclusion: '对应智能服务当前已停用。',
        risk: '系统不会在智能服务停用时继续生成业务任务。',
        suggestion: '请联系运营人员处理，或转人工处理。',
        task: null
      }),
      createdAt: new Date(new Date(timestamp).getTime() + 1).toISOString(),
      toolCallIds: []
    }
  );
  session.updatedAt = now();
  return { ok: true, intent: agent?.type || 'unknown', agent, task: null, response: session.messages.at(-1).content };
}

function appendDeepSeekIntentAudit(store, context, classification) {
  store.auditLogs = Array.isArray(store.auditLogs) ? store.auditLogs : [];
  const model = classification?.modelResult || {};
  if (!model.provider && !classification?.fallbackReason) return;
  const used = classification?.source === 'deepseek' && model.ok;
  store.auditLogs.unshift({
    id: newId('audit'),
    tenantId: context.organizationId,
    organizationId: context.organizationId,
    enterpriseId: context.enterpriseId,
    actorId: context.actorUserId,
    actorUserId: context.actorUserId,
    sessionId: context.sessionId,
    action: used ? 'deepseek_intent:usage' : 'deepseek_intent:fallback',
    resourceType: 'chat_intent',
    resourceId: context.sessionId || '',
    result: 'success',
    requestId: context.requestId || '',
    ipAddress: context.ipAddress || '',
    userAgent: context.userAgent || '',
    details: {
      intent: classification?.intent || 'other',
      source: classification?.source || '',
      fallbackReason: classification?.fallbackReason || '',
      provider: model.provider || '',
      model: model.model || '',
      logicalModel: model.logicalModel || '',
      latencyMs: model.latencyMs || 0,
      usage: sanitizeUsage(model.usage)
    },
    createdAt: now()
  });
  if (used) {
    recordModelCostEvent(store, context, model, {
      source: 'deepseek_intent_classification',
      payload: { intent: classification?.intent || 'other' }
    });
  }
}

function recordModelCostEvent(store, context, modelResult, { source, taskId = null, payload = {} } = {}) {
  if (!modelResult?.ok || !modelResult.usage) return null;
  return recordAiCostEvent(store, context, {
    provider: modelResult.provider,
    model: modelResult.model,
    usage: modelResult.usage,
    source,
    taskId: taskId || modelResult.taskId || null,
    payload: {
      purpose: modelResult.purpose || '',
      logicalModel: modelResult.logicalModel || '',
      ...payload
    }
  });
}

function sanitizeUsage(usage) {
  if (!usage || typeof usage !== 'object') return null;
  return {
    promptTokens: Number(usage.prompt_tokens || usage.promptTokens || 0),
    completionTokens: Number(usage.completion_tokens || usage.completionTokens || 0),
    totalTokens: Number(usage.total_tokens || usage.totalTokens || 0)
  };
}

function appendAudit(store, context, task, action) {
  store.auditLogs = Array.isArray(store.auditLogs) ? store.auditLogs : [];
  store.auditLogs.unshift({
    id: newId('audit'),
    tenantId: context.organizationId,
    organizationId: context.organizationId,
    enterpriseId: task.enterpriseId,
    actorId: context.actorUserId,
    actorUserId: context.actorUserId,
    sessionId: context.sessionId,
    action,
    resourceType: 'tax_task',
    resourceId: task.id,
    result: 'success',
    requestId: context.requestId || '',
    ipAddress: context.ipAddress || '',
    userAgent: context.userAgent || '',
    details: { type: task.type, source: task.source },
    createdAt: now()
  });
}
