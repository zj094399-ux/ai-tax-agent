import crypto from 'node:crypto';

const now = () => new Date().toISOString();
const newId = (prefix) => `${prefix}_${crypto.randomUUID()}`;

const AI_COST_CENTS_PER_1K_TOKENS = 0.2;
const MANUAL_HOURLY_COST_CENTS = 6000;
const CUSTOMER_SELF_SERVICE_SAVED_MINUTES = 8;
const AI_TASK_REPLY_SAVED_MINUTES = 5;

export function recordEfficiencyEvent(store, context, event = {}) {
  store.efficiencyEvents = Array.isArray(store.efficiencyEvents) ? store.efficiencyEvents : [];
  const organizationId = context?.organizationId || context?.tenantId || event.organizationId || event.tenantId || '';
  const enterpriseId = context?.enterpriseId || event.enterpriseId || null;
  if (!organizationId) return null;
  const normalized = {
    id: event.id || newId('efficiency_event'),
    tenantId: organizationId,
    organizationId,
    enterpriseId,
    eventType: normalizeEventType(event.eventType),
    taskId: event.taskId || null,
    sessionId: context?.sessionId || event.sessionId || null,
    source: String(event.source || 'system').slice(0, 80),
    durationMs: nonNegativeInteger(event.durationMs),
    humanInvolved: Boolean(event.humanInvolved),
    resolvedByAi: Boolean(event.resolvedByAi),
    handoff: Boolean(event.handoff),
    aiProvider: String(event.aiProvider || '').slice(0, 80),
    aiModel: String(event.aiModel || '').slice(0, 120),
    promptTokens: nonNegativeInteger(event.promptTokens),
    completionTokens: nonNegativeInteger(event.completionTokens),
    totalTokens: nonNegativeInteger(event.totalTokens),
    estimatedCostCents: nonNegativeInteger(event.estimatedCostCents),
    estimatedManualMinutesSaved: nonNegativeInteger(event.estimatedManualMinutesSaved),
    payload: sanitizePayload(event.payload),
    occurredAt: event.occurredAt || now()
  };
  store.efficiencyEvents.unshift(normalized);
  return normalized;
}

export function recordAiCostEvent(store, context, {
  provider = '',
  model = '',
  usage = {},
  source = 'model_gateway',
  taskId = null,
  payload = {},
  occurredAt = now()
} = {}) {
  const promptTokens = nonNegativeInteger(usage?.prompt_tokens || usage?.promptTokens);
  const completionTokens = nonNegativeInteger(usage?.completion_tokens || usage?.completionTokens);
  const totalTokens = nonNegativeInteger(usage?.total_tokens || usage?.totalTokens || promptTokens + completionTokens);
  return recordEfficiencyEvent(store, context, {
    eventType: 'ai_cost',
    source,
    taskId,
    aiProvider: provider,
    aiModel: model,
    promptTokens,
    completionTokens,
    totalTokens,
    estimatedCostCents: estimateAiCostCents(totalTokens),
    payload,
    occurredAt
  });
}

export function recordTaskDurationEvent(store, context, task, {
  source = 'task',
  completedAt = now(),
  humanInvolved = false,
  resolvedByAi = false,
  handoff = false,
  payload = {}
} = {}) {
  if (!task) return null;
  const startedAt = new Date(task.createdAt || task.created_at || completedAt).getTime();
  const endedAt = new Date(completedAt).getTime();
  return recordEfficiencyEvent(store, {
    ...context,
    organizationId: context?.organizationId || task.organizationId,
    enterpriseId: context?.enterpriseId || task.enterpriseId
  }, {
    eventType: 'task_duration',
    taskId: task.id,
    source,
    durationMs: Number.isFinite(startedAt) && Number.isFinite(endedAt) ? Math.max(0, endedAt - startedAt) : 0,
    humanInvolved,
    resolvedByAi,
    handoff,
    estimatedManualMinutesSaved: resolvedByAi && !humanInvolved ? AI_TASK_REPLY_SAVED_MINUTES : 0,
    payload: {
      taskType: task.type,
      taskStatus: task.status,
      ...payload
    },
    occurredAt: completedAt
  });
}

export function recordCustomerServiceEvent(store, context, {
  source = 'chat',
  resolvedByAi = false,
  handoff = false,
  payload = {},
  occurredAt = now()
} = {}) {
  return recordEfficiencyEvent(store, context, {
    eventType: 'customer_service',
    source,
    resolvedByAi,
    handoff,
    humanInvolved: handoff,
    estimatedManualMinutesSaved: resolvedByAi && !handoff ? CUSTOMER_SELF_SERVICE_SAVED_MINUTES : 0,
    payload,
    occurredAt
  });
}

export function buildEfficiencyMetrics(store, context, referenceDate = new Date()) {
  const organizationId = context?.organizationId;
  const allowedEnterpriseIds = new Set(context?.allowedEnterpriseIds || []);
  const scopedEvents = (store.efficiencyEvents || []).filter((event) => {
    return event.organizationId === organizationId
      && (!event.enterpriseId || allowedEnterpriseIds.has(event.enterpriseId));
  });
  const taskEvents = scopedEvents.filter((event) => event.eventType === 'task_duration');
  const serviceEvents = scopedEvents.filter((event) => event.eventType === 'customer_service');
  const costEvents = scopedEvents.filter((event) => event.eventType === 'ai_cost');
  const activeAccountantCount = (store.users || []).filter((user) => {
    return user.organizationId === organizationId
      && user.status !== 'disabled'
      && (user.role === 'service' || (user.roles || []).includes('finance_operator'));
  }).length;
  const servedEnterpriseCount = (store.enterprises || []).filter((enterprise) => {
    return enterprise.organizationId === organizationId
      && enterprise.status !== 'disabled'
      && !enterprise.deletedAt
      && allowedEnterpriseIds.has(enterprise.id);
  }).length;
  const aiCostCents = sum(costEvents, 'estimatedCostCents');
  const manualMinutesSaved = sum(scopedEvents, 'estimatedManualMinutesSaved');
  const manualSavingsCents = Math.round((manualMinutesSaved / 60) * MANUAL_HOURLY_COST_CENTS);
  const netEfficiencyCents = manualSavingsCents - aiCostCents;
  const selfResolved = serviceEvents.filter((event) => event.resolvedByAi && !event.handoff).length;
  const handoffs = serviceEvents.filter((event) => event.handoff).length;
  return {
    tenantId: organizationId,
    organizationId,
    asOf: referenceDate.toISOString(),
    activeAccountantCount,
    servedEnterpriseCount,
    accountantLoad: activeAccountantCount ? round(servedEnterpriseCount / activeAccountantCount, 2) : servedEnterpriseCount,
    averageTaskDurationMs: taskEvents.length ? Math.round(sum(taskEvents, 'durationMs') / taskEvents.length) : 0,
    customerSelfServiceRate: ratio(selfResolved, serviceEvents.length),
    handoffRate: ratio(handoffs, serviceEvents.length),
    aiCostCents,
    aiCallCount: costEvents.length,
    aiTokenTotal: sum(costEvents, 'totalTokens'),
    estimatedManualMinutesSaved: manualMinutesSaved,
    estimatedManualSavingsCents: manualSavingsCents,
    netEfficiencyCents,
    eventCount: scopedEvents.length,
    assumptions: {
      aiCostCentsPer1kTokens: AI_COST_CENTS_PER_1K_TOKENS,
      manualHourlyCostCents: MANUAL_HOURLY_COST_CENTS,
      customerSelfServiceSavedMinutes: CUSTOMER_SELF_SERVICE_SAVED_MINUTES,
      aiTaskReplySavedMinutes: AI_TASK_REPLY_SAVED_MINUTES,
      note: '净提效=AI自助解决和AI任务答复估算节省工时折算金额-模型调用估算成本；后续按真实工时和供应商账单校准。'
    }
  };
}

function normalizeEventType(value) {
  return ['task_duration', 'ai_cost', 'customer_service'].includes(value) ? value : 'task_duration';
}

function estimateAiCostCents(totalTokens) {
  if (!totalTokens) return 0;
  return Math.ceil((totalTokens / 1000) * AI_COST_CENTS_PER_1K_TOKENS);
}

function nonNegativeInteger(value) {
  const number = Number(value || 0);
  return Number.isFinite(number) && number > 0 ? Math.round(number) : 0;
}

function sanitizePayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return {};
  const serialized = JSON.stringify(payload);
  if (!serialized) return {};
  if (serialized.length <= 2000) return JSON.parse(serialized);
  return { truncated: serialized.slice(0, 1900) };
}

function sum(items, key) {
  return items.reduce((total, item) => total + nonNegativeInteger(item[key]), 0);
}

function ratio(part, total) {
  return total ? round(part / total, 4) : 0;
}

function round(value, digits) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}
