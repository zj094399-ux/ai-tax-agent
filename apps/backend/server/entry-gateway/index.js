import crypto from 'node:crypto';
import { createOrSyncBusinessCaseForTask } from '../business-cases/service.js';
import {
  createTaskOsTask,
  transitionTaskOsTask
} from '../task-os/lifecycle.js';
import { initializeWhitelistedTaskStateV2 } from '../task-state-v2/runtime.js';
import {
  attachT80TaskConfigurationSnapshot,
  attachT80TaskWorkflowExecution,
  matchesT80WorkflowExecutionIdempotencyPayload
} from '../t80/standard-configuration.js';
import {
  assertT81PlanTaskEntitlement,
  reserveRootTaskCredit,
  transitionRootTaskCredit
} from '../billing/credits.js';

export const ENTRY_GATEWAY_PLATFORMS = Object.freeze(['enterprise_portal', 'wecom', 'wechat_work', 'dingtalk', 'feishu']);
export const ENTRY_PROTOCOL_SOURCES = Object.freeze(['enterprise_portal', 'wecom', 'dingtalk', 'feishu']);
const BUSINESS_CASE_INTENTS = new Set(['invoice', 'tax_filing', 'bookkeeping', 'invoice_verification', 'risk']);
const T80_ENTRY_CONFIGURATION = Object.freeze({
  invoice: Object.freeze({
    workflowId: 'invoice_application_review',
    agentId: 'invoice-agent'
  }),
  tax_filing: Object.freeze({
    workflowId: 'filing_authorization_receipt',
    agentId: 'tax-filing-agent'
  }),
  bookkeeping: Object.freeze({
    workflowId: 'bookkeeping_review_posting',
    agentId: 'bookkeeping-agent'
  }),
  invoice_verification: Object.freeze({
    workflowId: 'invoice_application_review',
    agentId: 'invoice-agent'
  }),
  risk: Object.freeze({
    workflowId: 'exception_resolution_recheck',
    agentId: 'risk-agent'
  })
});

export function normalizeEntryMessage(input = {}) {
  const platform = String(input.platform || '').trim();
  if (!ENTRY_GATEWAY_PLATFORMS.includes(platform)) throw codedError('ENTRY_PLATFORM_UNSUPPORTED');
  return {
    platform,
    groupId: String(input.groupId || ''),
    senderId: String(input.senderId || ''),
    messageType: normalizeMessageType(input.messageType, input.attachments),
    text: String(input.text || '').trim(),
    attachments: Array.isArray(input.attachments) ? input.attachments : [],
    mentioned: Boolean(input.mentioned),
    tenantCandidates: Array.isArray(input.tenantCandidates) ? input.tenantCandidates : [],
    enterpriseCandidates: Array.isArray(input.enterpriseCandidates) ? input.enterpriseCandidates : [],
    receivedAt: input.receivedAt || new Date().toISOString()
  };
}

export function normalizeEntryProtocol(input = {}, context = {}) {
  const message = normalizeEntryMessage({
    ...input,
    platform: input.platform || input.source || context.source || 'enterprise_portal'
  });
  const source = normalizeEntrySource(input.source || message.platform || context.source);
  const organizationId = cleanText(
    context.organizationId || input.organizationId || input.tenantId || message.tenantCandidates[0]?.id,
    120
  );
  const enterpriseId = cleanText(
    context.enterpriseId || input.enterpriseId || message.enterpriseCandidates[0]?.id,
    120
  );
  const actorUserId = cleanText(context.actorUserId || input.actorUserId || message.senderId, 120);
  const intent = detectEntryIntent(message);
  const businessType = normalizeEntryBusinessType(input.businessType || intent);
  const idempotencyKey = cleanText(input.idempotencyKey || buildEntryIdempotencyKey({
    source,
    organizationId,
    enterpriseId,
    actorUserId,
    message
  }), 240);
  return {
    source,
    requestedOrganizationId: cleanText(input.organizationId || input.tenantId, 120),
    requestedEnterpriseId: cleanText(input.enterpriseId, 120),
    organizationId,
    enterpriseId,
    actorUserId,
    businessType,
    intent,
    message,
    attachments: sanitizeAttachments(message.attachments, source),
    idempotencyKey,
    receivedAt: message.receivedAt
  };
}

export function detectEntryIntent(message) {
  const text = String(message?.text || '');
  if (/(绑定|关联).*(企业|公司|客户)|群.*(绑定|关联)/.test(text)) return 'group_binding';
  if (/(风险|异常|合规|稽查)/.test(text)) return 'risk';
  if (/(催票|催资料|缺票|补票|资料催收|发票催收|催收资料|催款|回款|应收)/.test(text)) return 'collection';
  if (/(客户成功|客户维护|健康评分|服务缺失|续费|活跃|留存|流失)/.test(text)) return 'customer_success';
  if (/(开票|发票|红冲|作废)/.test(text)) return 'invoice';
  if (/(做账|记账|凭证|流水)/.test(text)) return 'bookkeeping';
  if (/(申报|报税|缴税|企业所得税|增值税)/.test(text)) return 'tax_filing';
  return 'consultation';
}

export function registerEntryBusinessCase(store, input = {}, context = {}, options = {}) {
  const protocol = normalizeEntryProtocol(input, context);
  const processingAt = trustedProcessingAt(options.processingAt);
  assertEntryScope(context, protocol);
  if (!BUSINESS_CASE_INTENTS.has(protocol.businessType)) {
    return {
      ok: true,
      protocol,
      task: null,
      businessCase: null,
      reply: '已收到消息。该入口消息暂不创建业务单，请补充开票、做账、申报、发票查验或风险复核需求。'
    };
  }
  const task = findOrCreateEntryTaxTask(store, protocol, context, { processingAt });
  const businessCase = findRecordedEntryProtocolBusinessCase(store, task, protocol)
    || createOrSyncBusinessCaseForTask(store, task, null, {
      ...context,
      actorUserId: protocol.actorUserId,
      organizationId: protocol.organizationId,
      enterpriseId: protocol.enterpriseId
    });
  attachEntryProtocolToBusinessCase(store, businessCase, protocol, task);
  return {
    ok: true,
    protocol,
    task,
    businessCase,
    reply: '已按统一入口协议创建业务单，等待财税运营中心按状态机流转。'
  };
}

export function attachEntryProtocolBusinessCase(store, input = {}, context = {}, task = null) {
  const protocol = normalizeEntryProtocol(input, context);
  assertEntryScope(context, protocol);
  if (!task?.id || !BUSINESS_CASE_INTENTS.has(protocol.businessType)) {
    return { ok: true, protocol, businessCase: null };
  }
  const businessCase = findRecordedEntryProtocolBusinessCase(store, task, protocol)
    || createOrSyncBusinessCaseForTask(store, task, null, {
      ...context,
      actorUserId: protocol.actorUserId,
      organizationId: protocol.organizationId,
      enterpriseId: protocol.enterpriseId
    });
  attachEntryProtocolToBusinessCase(store, businessCase, protocol, task);
  return { ok: true, protocol, businessCase };
}

export function createTaskFromEntryMessage(input, context = {}) {
  const message = normalizeEntryMessage(input);
  const intent = detectEntryIntent(message);
  if (intent === 'consultation') {
    return {
      ok: true,
      message,
      intent,
      task: null,
      reply: '已收到消息。请补充开票、做账、申报、风险、催票、客户成功或群绑定需求。'
    };
  }
  const task = createTaskOsTask({
    type: intent,
    organizationId: context.organizationId || message.tenantCandidates[0]?.id || '',
    enterpriseId: context.enterpriseId || message.enterpriseCandidates[0]?.id || '',
    source: `entry_gateway:${message.platform}`,
    title: intent === 'group_binding' ? '群绑定任务' : '',
    summary: message.text,
    createdBy: context.actorUserId || message.senderId,
    payload: {
      entryMessage: message,
      bindingRequired: intent === 'group_binding',
      accountantApprovalRequired: intent === 'group_binding'
    },
    now: message.receivedAt
  });
  if (intent === 'group_binding') {
    transitionTaskOsTask(task, 'parsed', {
      actorId: context.actorUserId || message.senderId,
      expectedVersion: task.version,
      now: message.receivedAt
    });
  }
  return {
    ok: true,
    message,
    intent,
    task,
    reply: intent === 'group_binding'
      ? '已创建群绑定任务，等待会计审批。'
      : '已创建统一任务，等待财税运营中心按任务状态流转。'
  };
}

function normalizeMessageType(messageType, attachments) {
  const value = String(messageType || '').trim();
  if (['text', 'image', 'file', 'mixed'].includes(value)) return value;
  return Array.isArray(attachments) && attachments.length ? 'mixed' : 'text';
}

function trustedProcessingAt(value) {
  const timestamp = value === undefined ? new Date() : new Date(value);
  if (Number.isNaN(timestamp.getTime())) throw codedError('T81_TASK_TIME_INVALID');
  return timestamp.toISOString();
}

function findOrCreateEntryTaxTask(store, protocol, context, { processingAt }) {
  store.taxTasks = Array.isArray(store.taxTasks) ? store.taxTasks : [];
  store.taxTaskEvents = Array.isArray(store.taxTaskEvents) ? store.taxTaskEvents : [];
  const existing = store.taxTasks.find((item) => {
    return item.organizationId === protocol.organizationId
      && item.enterpriseId === protocol.enterpriseId
      && item.idempotencyKey === protocol.idempotencyKey;
  });
  const entryPayloadFingerprint = fingerprintEntryPayload(protocol);
  if (existing) {
    if (!matchesEntryTaskReplay(existing, protocol, entryPayloadFingerprint)) {
      throw codedError('T80_IDEMPOTENCY_KEY_REUSE_CONFLICT', 409);
    }
    return existing;
  }
  const task = {
    id: `tax_task_${crypto.randomUUID()}`,
    organizationId: protocol.organizationId,
    enterpriseId: protocol.enterpriseId,
    type: taxTaskTypeForBusinessType(protocol.businessType),
    title: titleForBusinessType(protocol.businessType),
    summary: protocol.message.text || '入口消息已登记，等待运营处理。',
    aiSummary: '入口层仅完成身份映射和业务单登记，正式办理需人工审核和授权。',
    requiredData: [],
    riskTips: [],
    riskLevel: protocol.businessType === 'risk' ? 'high' : 'medium',
    status: 'created',
    statusLabel: '已登记',
    source: protocol.source,
    sourceMessage: protocol.message.text,
    recognizedIntent: protocol.intent,
    entities: {},
    payload: {
      entryProtocol: protocolSnapshot(protocol),
      attachments: protocol.attachments,
      entryPayloadFingerprint
    },
    createdBy: protocol.actorUserId,
    reviewedBy: null,
    reviewedAt: null,
    idempotencyKey: protocol.idempotencyKey,
    version: 1,
    createdAt: protocol.receivedAt,
    updatedAt: protocol.receivedAt
  };
  assertT81PlanTaskEntitlement(store, context, {
    organizationId: task.organizationId,
    agentId: T80_ENTRY_CONFIGURATION[protocol.businessType].agentId,
    workflowId: T80_ENTRY_CONFIGURATION[protocol.businessType].workflowId,
    knowledgeCollectionId: 'platform-common-knowledge-v1'
  });
  const credit = reserveRootTaskCredit(store, context, {
    rootTaskId: task.id,
    enterpriseId: task.enterpriseId,
    idempotencyKey: task.idempotencyKey,
    taskCreatedAt: processingAt,
    now: processingAt
  });
  try {
    initializeWhitelistedTaskStateV2(task, { store });
    attachT80TaskConfigurationSnapshot(
      store,
      context,
      task,
      T80_ENTRY_CONFIGURATION[protocol.businessType]
    );
    attachT80TaskWorkflowExecution(
      store,
      context,
      task,
      T80_ENTRY_CONFIGURATION[protocol.businessType]
    );
    task.t80Execution.state.entryPayloadFingerprint = entryPayloadFingerprint;
    store.taxTasks.unshift(task);
    if (credit.billingApplied) {
      transitionRootTaskCredit(store, context, {
        rootTaskId: task.id,
        toStatus: 'consumed',
        linkedTaskId: task.id,
        reason: 'entry_root_task_created',
        now: processingAt
      });
      task.creditReservationId = credit.reservation.id;
    }
    store.taxTaskEvents.unshift({
      id: `tax_task_event_${crypto.randomUUID()}`,
      taxTaskId: task.id,
      organizationId: task.organizationId,
      enterpriseId: task.enterpriseId,
      actorUserId: protocol.actorUserId,
      action: 'entry_protocol_registered',
      before: null,
      after: {
        status: task.status,
        source: protocol.source,
        businessType: protocol.businessType
      },
      createdAt: protocol.receivedAt
    });
  } catch (error) {
    if (credit.billingApplied
      && store.tenantCreditReservations.find((item) => item.id === credit.reservation.id)?.status === 'reserved') {
      const taskIndex = store.taxTasks.indexOf(task);
      if (taskIndex >= 0) store.taxTasks.splice(taskIndex, 1);
      transitionRootTaskCredit(store, context, {
        rootTaskId: task.id,
        toStatus: 'released_safe',
        reason: 'entry_root_task_not_created',
        now: processingAt
      });
    }
    throw error;
  }
  return task;
}

function attachEntryProtocolToBusinessCase(store, businessCase, protocol, task) {
  if (!businessCase) return;
  const alreadyRecorded = (store.businessCaseEvents || []).some((event) => {
    return event.businessCaseId === businessCase.id
      && event.action === 'entry_protocol_registered'
      && event.detail?.idempotencyKey === protocol.idempotencyKey;
  });
  if (alreadyRecorded) return;

  const previousSource = businessCase.source;
  businessCase.source = protocol.source;
  businessCase.businessType = protocol.businessType;
  businessCase.payload = {
    ...(businessCase.payload || {}),
    entryProtocol: protocolSnapshot(protocol),
    entryTaskId: task.id
  };
  businessCase.updatedAt = protocol.receivedAt;
  store.businessCaseEvents = Array.isArray(store.businessCaseEvents) ? store.businessCaseEvents : [];
  store.businessCaseEvents.unshift({
    id: `business_case_event_${crypto.randomUUID()}`,
    businessCaseId: businessCase.id,
    organizationId: businessCase.organizationId,
    enterpriseId: businessCase.enterpriseId,
    actorUserId: protocol.actorUserId,
    action: 'entry_protocol_registered',
    fromStatus: businessCase.status,
    toStatus: businessCase.status,
    note: '统一入口协议已绑定到业务单。',
    detail: {
      source: protocol.source,
      previousSource,
      idempotencyKey: protocol.idempotencyKey
    },
    createdAt: protocol.receivedAt
  });
}

function findRecordedEntryProtocolBusinessCase(store, task, protocol) {
  const businessCase = (store.businessCases || []).find((item) => {
    return item.organizationId === task.organizationId
      && item.enterpriseId === task.enterpriseId
      && item.sourceTaskId === task.id;
  });
  if (!businessCase) return null;
  const alreadyRecorded = (store.businessCaseEvents || []).some((event) => {
    return event.businessCaseId === businessCase.id
      && event.action === 'entry_protocol_registered'
      && event.detail?.idempotencyKey === protocol.idempotencyKey;
  });
  return alreadyRecorded ? businessCase : null;
}

function assertEntryScope(context, protocol) {
  if (!protocol.organizationId) throw codedError('ENTRY_ORGANIZATION_REQUIRED');
  if (!protocol.enterpriseId) throw codedError('ENTRY_ENTERPRISE_REQUIRED');
  if (protocol.requestedOrganizationId && context?.organizationId && protocol.requestedOrganizationId !== context.organizationId) {
    throw codedError('ENTRY_ORGANIZATION_SCOPE_DENIED');
  }
  if (protocol.requestedEnterpriseId
    && Array.isArray(context?.allowedEnterpriseIds)
    && !context.allowedEnterpriseIds.includes(protocol.requestedEnterpriseId)) {
    throw codedError('ENTRY_ENTERPRISE_SCOPE_DENIED');
  }
  if (context?.organizationId && context.organizationId !== protocol.organizationId) {
    throw codedError('ENTRY_ORGANIZATION_SCOPE_DENIED');
  }
  if (Array.isArray(context?.allowedEnterpriseIds)
    && context.allowedEnterpriseIds.length
    && !context.allowedEnterpriseIds.includes(protocol.enterpriseId)) {
    throw codedError('ENTRY_ENTERPRISE_SCOPE_DENIED');
  }
}

function normalizeEntrySource(value) {
  const source = String(value || 'enterprise_portal').trim();
  if (source === 'wechat_work' || source === 'wecom_callback') return 'wecom';
  if (ENTRY_PROTOCOL_SOURCES.includes(source)) return source;
  throw codedError('ENTRY_SOURCE_UNSUPPORTED');
}

function normalizeEntryBusinessType(value) {
  const type = String(value || '').trim();
  if (type === 'tax' || type === 'filing') return 'tax_filing';
  if (type === 'verification') return 'invoice_verification';
  if (['invoice', 'tax_filing', 'bookkeeping', 'invoice_verification', 'risk', 'collection', 'customer_success', 'group_binding', 'consultation'].includes(type)) {
    return type;
  }
  return 'consultation';
}

function buildEntryIdempotencyKey({ source, organizationId, enterpriseId, actorUserId, message }) {
  const hash = crypto.createHash('sha256')
    .update(JSON.stringify({
      source,
      organizationId,
      enterpriseId,
      actorUserId,
      groupId: message.groupId,
      messageType: message.messageType,
      text: message.text,
      attachments: sanitizeAttachments(message.attachments, source)
    }))
    .digest('hex')
    .slice(0, 32);
  return `entry:${source}:${organizationId}:${enterpriseId}:${hash}`;
}

function protocolSnapshot(protocol) {
  return {
    source: protocol.source,
    organizationId: protocol.organizationId,
    enterpriseId: protocol.enterpriseId,
    actorUserId: protocol.actorUserId,
    businessType: protocol.businessType,
    intent: protocol.intent,
    messageType: protocol.message.messageType,
    groupId: protocol.message.groupId,
    senderId: protocol.message.senderId,
    mentioned: protocol.message.mentioned,
    attachmentCount: protocol.attachments.length,
    idempotencyKey: protocol.idempotencyKey,
    receivedAt: protocol.receivedAt
  };
}

function fingerprintEntryPayload(protocol, platform = protocol.source) {
  return crypto.createHash('sha256')
    .update(JSON.stringify({
      source: protocol.source,
      platform,
      organizationId: protocol.organizationId,
      enterpriseId: protocol.enterpriseId,
      businessType: protocol.businessType,
      intent: protocol.intent,
      message: {
        text: protocol.message.text,
        messageType: protocol.message.messageType,
        groupId: protocol.message.groupId,
        mentioned: protocol.message.mentioned
      },
      attachments: protocol.attachments
    }))
    .digest('hex');
}

function matchesEntryTaskReplay(task, protocol, canonicalFingerprint) {
  const persistedFingerprints = uniqueNonEmpty([
    task.payload?.entryPayloadFingerprint,
    task.t80Execution?.state?.entryPayloadFingerprint
  ]);
  if (persistedFingerprints.length > 1) return false;
  if (persistedFingerprints[0] === canonicalFingerprint) return true;

  const compatibleFingerprints = legacyEntryPayloadFingerprints(
    protocol,
    canonicalFingerprint
  );
  if (persistedFingerprints.length
    && !compatibleFingerprints.includes(persistedFingerprints[0])) {
    return false;
  }
  return compatibleFingerprints.some((entryPayloadFingerprint) => {
    if (persistedFingerprints.length
      && persistedFingerprints[0] !== entryPayloadFingerprint) {
      return false;
    }
    return matchesT80WorkflowExecutionIdempotencyPayload(
      task.t80Execution,
      entryTaskExecutionIdempotencyPayload(task, protocol, entryPayloadFingerprint)
    );
  });
}

function legacyEntryPayloadFingerprints(protocol, canonicalFingerprint) {
  const platformAliases = protocol.source === 'wecom'
    ? ['wechat_work', 'wecom']
    : [protocol.message.platform];
  return uniqueNonEmpty([
    canonicalFingerprint,
    ...platformAliases.map((platform) => fingerprintEntryPayload(protocol, platform))
  ]);
}

function entryTaskExecutionIdempotencyPayload(
  task,
  protocol,
  entryPayloadFingerprint
) {
  return {
    type: String(task?.type || ''),
    title: String(task?.title || ''),
    summary: String(task?.summary || ''),
    source: String(task?.source || ''),
    sourceMessage: String(task?.sourceMessage || ''),
    recognizedIntent: String(task?.recognizedIntent || protocol.intent || ''),
    entities: task?.entities && typeof task.entities === 'object'
      ? structuredClone(task.entities)
      : {},
    entryPayloadFingerprint
  };
}

function uniqueNonEmpty(values) {
  return [...new Set(values.map((value) => String(value || '')).filter(Boolean))];
}

function sanitizeAttachments(attachments, source = 'enterprise_portal') {
  return (Array.isArray(attachments) ? attachments : []).slice(0, 20).map((item, index) => ({
    id: cleanText(item?.id || item?.mediaId || `attachment_${index + 1}`, 120),
    name: cleanText(item?.name || item?.fileName || '', 180),
    mimeType: cleanText(item?.mimeType || item?.type || '', 120),
    size: Number.isFinite(Number(item?.size)) ? Math.max(0, Number(item.size)) : 0,
    status: cleanText(item?.status || (source === 'enterprise_portal' ? 'received' : 'pending_download'), 40)
  }));
}

function taxTaskTypeForBusinessType(businessType) {
  if (businessType === 'invoice') return 'invoice';
  if (businessType === 'risk') return 'risk';
  if (businessType === 'invoice_verification') return 'invoice_verification';
  return 'tax';
}

function titleForBusinessType(businessType) {
  return {
    invoice: '开票任务',
    tax_filing: '申报任务',
    bookkeeping: '做账任务',
    invoice_verification: '发票查验任务',
    risk: '风险复核任务'
  }[businessType] || '业务任务';
}

function cleanText(value, maxLength) {
  return String(value || '').trim().slice(0, maxLength);
}

function codedError(code, httpStatus) {
  const error = new Error(code);
  error.code = code;
  if (httpStatus) error.httpStatus = httpStatus;
  return error;
}
