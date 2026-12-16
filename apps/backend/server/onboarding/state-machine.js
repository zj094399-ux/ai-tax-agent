import crypto from 'node:crypto';
import { recordTaskDurationEvent } from '../efficiency/metrics.js';
import { hasPermission, PERMISSIONS } from '../security/access-context.js';
import {
  applyTaskActionStateV2,
  assertTaskStateV2Ready,
  isTaskStateV2
} from '../task-state-v2/runtime.js';
import {
  attachT80TaskConfigurationSnapshot,
  attachT80TaskWorkflowExecution
} from '../t80/standard-configuration.js';

export const ONBOARDING_STATES = Object.freeze({
  INIT: 'INIT',
  ASK_COMPANY: 'ASK_COMPANY',
  ASK_PROFILE: 'ASK_PROFILE',
  GENERATE_PROFILE: 'GENERATE_PROFILE',
  CREATE_TASKS: 'CREATE_TASKS',
  WAIT_OPERATOR: 'WAIT_OPERATOR',
  CONFIRMED: 'CONFIRMED'
});

const now = () => new Date().toISOString();
const APPROVED_PENDING_MANUAL_EXECUTION = 'approved_pending_manual_execution';
const newId = (prefix) => `${prefix}_${crypto.randomUUID()}`;
const creditCodePattern = /\b[0-9A-HJ-NPQRTUWXY]{18}\b/i;
const T80_ONBOARDING_CONFIGURATION = Object.freeze({
  invoice: Object.freeze({
    workflowId: 'invoice_application_review',
    agentId: 'invoice-agent'
  }),
  tax: Object.freeze({
    workflowId: 'filing_authorization_receipt',
    agentId: 'tax-filing-agent'
  }),
  risk: Object.freeze({
    workflowId: 'exception_resolution_recheck',
    agentId: 'risk-agent'
  })
});

export function getEnterpriseOnboarding(store, context) {
  const enterprise = requireEnterprise(store, context);
  return {
    state: enterprise.onboardingStatus || ONBOARDING_STATES.INIT,
    enterprise: publicEnterpriseProfile(enterprise),
    tasks: scopedTasks(store, context),
    prompt: promptForState(enterprise.onboardingStatus || ONBOARDING_STATES.INIT)
  };
}

export function handleOnboardingMessage(store, context, message) {
  const enterprise = requireEnterprise(store, context);
  const session = requireSession(store, context);
  const text = String(message || '').trim().slice(0, 2000);
  if (!text) throw codedError('ONBOARDING_MESSAGE_REQUIRED');

  appendMessage(session, 'user', text, context.actorUserId);
  let state = enterprise.onboardingStatus || ONBOARDING_STATES.INIT;
  if (state === ONBOARDING_STATES.INIT) {
    transition(store, enterprise, context, ONBOARDING_STATES.ASK_COMPANY);
    state = ONBOARDING_STATES.ASK_COMPANY;
  }

  let response;
  if (state === ONBOARDING_STATES.ASK_COMPANY) {
    response = captureCompany(store, enterprise, context, text);
  } else if (state === ONBOARDING_STATES.ASK_PROFILE) {
    response = captureProfile(store, enterprise, context, text);
  } else if (state === ONBOARDING_STATES.WAIT_OPERATOR) {
    response = '企业初始化任务已同步至财税运营中心，当前正在等待运营人员审核确认。';
  } else if (state === ONBOARDING_STATES.CONFIRMED) {
    response = confirmedMessage();
  } else {
    response = promptForState(state);
  }

  appendMessage(session, 'assistant', response, context.actorUserId);
  session.currentIntent = 'enterprise_onboarding';
  session.workflowState = enterprise.onboardingStatus;
  session.updatedAt = now();
  return {
    ok: true,
    onboarding: getEnterpriseOnboarding(store, context),
    response
  };
}

export function reviewOnboardingTask(store, context, payload) {
  if (!['save', 'confirm'].includes(payload.action)) throw codedError('TAX_TASK_ACTION_INVALID');
  const task = (store.taxTasks || []).find((item) => {
    return item.id === payload.taskId
      && item.organizationId === context.organizationId
      && context.allowedEnterpriseIds.includes(item.enterpriseId);
  });
  if (!task) throw codedError('TAX_TASK_NOT_FOUND');
  if (task.t80Execution) throw codedError('T80_STANDARD_WORKFLOW_TRANSITION_REQUIRED');
  assertTaskStateV2Ready(task);
  if (isTaskStateV2(task) && payload.action === 'confirm') {
    throw codedError('TASK_STATE_V2_TRANSITION_REQUIRED');
  }
  if (task.status === 'done' || task.status === APPROVED_PENDING_MANUAL_EXECUTION) {
    return { ok: true, task, duplicate: true };
  }

  const before = { title: task.title, summary: task.summary, status: task.status };
  if (payload.title !== undefined) task.title = boundedText(payload.title, 120, 'TAX_TASK_TITLE_REQUIRED');
  if (payload.summary !== undefined) task.summary = boundedText(payload.summary, 1000, 'TAX_TASK_SUMMARY_REQUIRED');
  if (payload.businessData && typeof payload.businessData === 'object') {
    task.payload = {
      ...(task.payload || {}),
      businessData: sanitizeBusinessData(payload.businessData)
    };
  }
  const isBusinessTask = task.source === 'tax_ai_orchestrator';
  task.status = payload.action === 'save'
    ? 'processing'
    : isBusinessTask
      ? APPROVED_PENDING_MANUAL_EXECUTION
      : 'done';
  task.statusLabel = payload.action === 'save'
    ? '运营处理中'
    : isBusinessTask
      ? '已审批，等待人工办理'
      : '已确认';
  task.reviewedBy = context.actorUserId;
  task.reviewedAt = now();
  task.updatedAt = task.reviewedAt;
  task.version = Number(task.version || 1) + 1;
  appendTaskEvent(store, task, context, payload.action === 'save' ? 'updated' : 'confirmed', before);
  if (payload.action === 'confirm') {
    recordTaskDurationEvent(store, context, task, {
      source: isBusinessTask ? 'operator_task_approved_pending_manual_execution' : 'onboarding_task_confirmed',
      humanInvolved: true,
      resolvedByAi: false,
      payload: {
        beforeStatus: before.status,
        afterStatus: task.status,
        taskType: task.type
      }
    });
  }
  appendAudit(store, context, task.enterpriseId, `onboarding:task_${payload.action === 'save' ? 'updated' : 'confirmed'}`, 'tax_task', task.id, {
    taskType: task.type,
    beforeStatus: before.status,
    afterStatus: task.status
  });

  if (payload.action === 'confirm' && task.source === 'tax_ai_orchestrator') {
    appendTaskResultToChat(store, task, context);
  }

  const enterprise = store.enterprises.find((item) => item.id === task.enterpriseId);
  const remaining = scopedTasks(store, {
    ...context,
    allowedEnterpriseIds: [task.enterpriseId]
  }).filter((item) => item.status !== 'done');
  if (enterprise && enterprise.onboardingStatus !== ONBOARDING_STATES.CONFIRMED && remaining.length === 0) {
    transition(store, enterprise, context, ONBOARDING_STATES.CONFIRMED);
    const session = store.sessions.find((item) => item.enterpriseId === enterprise.id);
    if (session) {
      appendMessage(session, 'assistant', confirmedMessage(), context.actorUserId);
      session.workflowState = ONBOARDING_STATES.CONFIRMED;
      session.updatedAt = now();
    }
  }
  return { ok: true, task, onboardingState: enterprise?.onboardingStatus };
}

const TAX_TASK_ACTIONS = Object.freeze({
  assign: {
    from: ['pending', 'created', 'draft', 'processing'],
    to: 'assigned',
    label: '已分配智能体',
    event: 'assigned',
    sensitive: false
  },
  execute: {
    from: ['pending', 'created', 'assigned', 'draft', 'processing'],
    to: 'processing',
    label: '智能体执行中',
    event: 'executed',
    sensitive: false
  },
  draft: {
    from: ['pending', 'created', 'assigned', 'processing', 'reviewing'],
    to: 'draft',
    label: '草稿待补充',
    event: 'drafted',
    sensitive: false
  },
  review: {
    from: ['assigned', 'processing', 'draft', 'submitted'],
    to: 'reviewing',
    label: '待人工复核',
    event: 'review_requested',
    sensitive: true
  },
  authorize: {
    from: ['reviewing', 'draft', 'processing', 'submitted'],
    to: 'authorized',
    label: '已人工授权',
    event: 'authorized',
    sensitive: true
  },
  submit: {
    from: ['assigned', 'processing', 'draft', 'authorized'],
    to: 'submitted',
    label: '已提交沙箱',
    event: 'submitted',
    sensitive: false
  },
  complete: {
    from: ['assigned', 'processing', 'draft', 'reviewing', 'authorized', 'submitted'],
    to: 'done',
    label: '已完成',
    event: 'completed',
    sensitive: false
  },
  archive: {
    from: ['done'],
    to: 'archived',
    label: '已归档',
    event: 'archived',
    sensitive: false
  }
});

export function transitionOnboardingTask(store, context, payload) {
  const action = String(payload.action || '').trim();
  const definition = TAX_TASK_ACTIONS[action];
  if (!definition) throw codedError('TAX_TASK_ACTION_INVALID');
  const task = (store.taxTasks || []).find((item) => {
    return item.id === payload.taskId
      && item.organizationId === context.organizationId
      && context.allowedEnterpriseIds.includes(item.enterpriseId);
  });
  if (!task) throw codedError('TAX_TASK_NOT_FOUND');
  if (task.t80Execution) throw codedError('T80_STANDARD_WORKFLOW_TRANSITION_REQUIRED');
  assertTaskStateV2Ready(task);
  const currentStatus = task.status || 'pending';
  if (definition.sensitive && !canReviewTaxTask(context)) throw codedError('PERMISSION_DENIED');
  if (action === 'submit' && task.type === 'risk' && currentStatus !== 'authorized') {
    throw codedError('TAX_TASK_AUTHORIZATION_REQUIRED');
  }
  if (!definition.from.includes(currentStatus)) throw codedError('TAX_TASK_TRANSITION_INVALID');
  applyTaskActionStateV2(store, task, context, payload, action);

  const before = { title: task.title, summary: task.summary, status: currentStatus };
  if (payload.summary !== undefined) task.summary = boundedOptionalText(payload.summary, 1000) || task.summary;
  if (payload.agentId !== undefined) task.assignedAgentId = boundedOptionalText(payload.agentId, 120);
  if (action === 'assign' && !task.assignedAgentId) task.assignedAgentId = defaultAgentForTask(task.type);
  const isBusinessCompletion = action === 'complete' && task.source === 'tax_ai_orchestrator';
  task.status = isBusinessCompletion ? APPROVED_PENDING_MANUAL_EXECUTION : definition.to;
  task.statusLabel = isBusinessCompletion ? '已审批，等待人工办理' : definition.label;
  task.lastAction = action;
  task.reviewedBy = context.actorUserId;
  task.reviewedAt = now();
  task.updatedAt = task.reviewedAt;
  task.version = Number(task.version || 1) + 1;
  appendTaskEvent(store, task, context, definition.event, before);
  appendAudit(store, context, task.enterpriseId, `onboarding:task_${definition.event}`, 'tax_task', task.id, {
    taskType: task.type,
    beforeStatus: before.status,
    afterStatus: task.status,
    action
  });

  if (task.status === 'done' || task.status === APPROVED_PENDING_MANUAL_EXECUTION) {
    recordTaskDurationEvent(store, context, task, {
      source: task.source === 'tax_ai_orchestrator'
        ? 'operator_task_approved_pending_manual_execution'
        : 'onboarding_task_completed',
      humanInvolved: true,
      resolvedByAi: false,
      payload: {
        beforeStatus: before.status,
        afterStatus: task.status,
        taskType: task.type,
        action
      }
    });
    if (task.source === 'tax_ai_orchestrator') appendTaskResultToChat(store, task, context);
  }

  return { ok: true, task };
}

function canReviewTaxTask(context) {
  return [
    PERMISSIONS.INVOICE_REVIEW,
    PERMISSIONS.BOOKKEEPING_VOUCHER_REVIEW,
    PERMISSIONS.DECLARATION_REVIEW
  ].some((permission) => hasPermission(context, permission));
}

function defaultAgentForTask(type) {
  return {
    invoice: 'invoice-agent',
    tax: 'tax-filing-agent',
    risk: 'risk-agent',
    bookkeeping: 'bookkeeping-agent',
    consultation: 'customer-service-agent'
  }[type] || 'finance-supervisor-agent';
}

function sanitizeBusinessData(data = {}) {
  return {
    amount: numericText(data.amount),
    tax: numericText(data.tax),
    declaration: boundedOptionalText(data.declaration, 240),
    businessField: boundedOptionalText(data.businessField, 240)
  };
}

function numericText(value) {
  const text = String(value || '').replace(/[^\d.]/g, '');
  return /^\d+(?:\.\d{1,2})?$/.test(text) ? text : '';
}

function boundedOptionalText(value, maxLength) {
  return String(value || '').trim().slice(0, maxLength);
}

function appendTaskResultToChat(store, task, context) {
  const session = (store.sessions || []).find((item) => {
    return item.organizationId === task.organizationId && item.enterpriseId === task.enterpriseId;
  });
  if (!session) return;
  const alreadyWritten = (session.messages || []).some((message) => message.taskResultId === task.id);
  if (alreadyWritten) return;
  appendMessage(
    session,
    'assistant',
    [
      '【任务处理结果】',
      `${task.title}已由财税运营中心处理完成。`,
      '',
      '【处理说明】',
      task.summary || '运营人员已完成审核。',
      '',
      '【风险判断】',
      task.type === 'risk' ? '风险事项已完成初步复核，正式结论以运营人员留存依据为准。' : '未改变原有人工审核和正式执行要求。',
      '',
      '【下一步】',
      '如需继续办理，请直接在当前对话中说明。'
    ].join('\n'),
    context.actorUserId,
    { taskResultId: task.id, taskStatus: 'completed' }
  );
  session.workflowState = '任务已完成并回写';
  session.updatedAt = now();
}

function captureCompany(store, enterprise, context, text) {
  const creditCode = text.match(creditCodePattern)?.[0]?.toUpperCase() || '';
  const companyName = creditCode
    ? text.replace(creditCodePattern, '').replace(/[，,。；;]/g, ' ').trim()
    : text;
  if (!creditCode && companyName.length < 2) {
    return '请提供完整企业名称，或输入 18 位统一社会信用代码。';
  }
  if (companyName) enterprise.name = companyName.slice(0, 160);
  if (creditCode) {
    const duplicate = store.enterprises.find((item) => {
      return item.id !== enterprise.id
        && item.organizationId === context.organizationId
        && item.taxpayerIdentifier === creditCode;
    });
    if (duplicate) throw codedError('ENTERPRISE_CREDIT_CODE_CONFLICT');
    enterprise.taxpayerIdentifier = creditCode;
    enterprise.creditCode = creditCode;
  }
  const customer = store.users.find((item) => item.id === context.actorUserId && item.role === 'customer');
  if (customer && companyName) customer.company = enterprise.name;
  const session = store.sessions.find((item) => item.id === context.sessionId);
  if (session && companyName) {
    session.customer = { ...(session.customer || {}), company: enterprise.name };
  }
  enterprise.updatedAt = now();
  transition(store, enterprise, context, ONBOARDING_STATES.ASK_PROFILE);
  appendAudit(store, context, enterprise.id, 'onboarding:company_identified', 'enterprise', enterprise.id, {
    companyNameProvided: Boolean(companyName),
    creditCodeProvided: Boolean(creditCode)
  });
  return '已识别企业。请补充以下信息：\n1. 企业类型（小规模 / 一般纳税人）\n2. 主要业务类型（贸易 / 服务 / 制造）\n3. 是否已有代账公司';
}

function captureProfile(store, enterprise, context, text) {
  const type = /一般纳税人/.test(text) ? '一般纳税人' : /小规模/.test(text) ? '小规模纳税人' : '';
  const industry = /制造/.test(text) ? '制造' : /贸易/.test(text) ? '贸易' : /服务/.test(text) ? '服务' : '';
  const hasAgent = /(已有|有代账|是|已签)/.test(text) && !/(没有|无代账|未有|否)/.test(text)
    ? true
    : /(没有|无代账|未有|否)/.test(text)
      ? false
      : null;
  const missing = [];
  if (!type) missing.push('企业类型（小规模或一般纳税人）');
  if (!industry) missing.push('主要业务类型（贸易、服务或制造）');
  if (hasAgent === null) missing.push('是否已有代账公司');
  if (missing.length) return `还需要补充：${missing.join('、')}。请在一条消息中说明。`;

  transition(store, enterprise, context, ONBOARDING_STATES.GENERATE_PROFILE);
  enterprise.enterpriseType = type;
  enterprise.industry = industry;
  enterprise.hasAgent = hasAgent;
  enterprise.taxConfig = {
    taxpayerType: type,
    declarationCycle: type === '小规模纳税人' ? 'quarterly_review_required' : 'monthly_review_required',
    generatedBy: 'EnterpriseOnboardingStateMachine',
    generatedAt: now(),
    requiresOperatorConfirmation: true
  };
  enterprise.profileGeneratedAt = now();
  enterprise.updatedAt = now();
  transition(store, enterprise, context, ONBOARDING_STATES.CREATE_TASKS);
  createInitialTasks(store, enterprise, context);
  transition(store, enterprise, context, ONBOARDING_STATES.WAIT_OPERATOR);
  appendAudit(store, context, enterprise.id, 'onboarding:profile_generated', 'enterprise', enterprise.id, {
    enterpriseType: type,
    industry,
    hasAgent,
    taskCount: 3
  });

  return [
    '已为您生成财税初始化结果：',
    `企业类型：${type}`,
    `主要业务：${industry}`,
    '当前状态：待财税运营中心确认',
    '',
    '系统已自动生成：',
    '✓ 开票初始化流程',
    '✓ 申报周期配置',
    '✓ 风险检测任务',
    '',
    '任务已同步至财税运营中心，审核完成后我会在这里通知您。'
  ].join('\n');
}

function createInitialTasks(store, enterprise, context) {
  store.taxTasks = Array.isArray(store.taxTasks) ? store.taxTasks : [];
  store.taxTaskEvents = Array.isArray(store.taxTaskEvents) ? store.taxTaskEvents : [];
  const templates = [
    ['invoice', '开票初始化', '核对企业开票资料和内部审批流程'],
    ['tax', '申报周期', `${enterprise.enterpriseType}申报周期建议，须由运营人员确认`],
    ['risk', '风险检测', '创建企业初始化风险检查和资料完整性复核']
  ];
  for (const [type, title, summary] of templates) {
    const idempotencyKey = `onboarding:${enterprise.id}:${type}`;
    if (store.taxTasks.some((item) => {
      return item.organizationId === context.organizationId
        && item.enterpriseId === enterprise.id
        && item.idempotencyKey === idempotencyKey;
    })) continue;
    const task = {
      id: newId('tax_task'),
      organizationId: context.organizationId,
      enterpriseId: enterprise.id,
      type,
      title,
      summary,
      status: 'pending',
      statusLabel: type === 'invoice' ? '待审核' : '已生成',
      source: 'enterprise_onboarding',
      createdBy: context.actorUserId,
      reviewedBy: null,
      reviewedAt: null,
      idempotencyKey,
      version: 1,
      createdAt: now(),
      updatedAt: now()
    };
    attachT80TaskConfigurationSnapshot(
      store,
      context,
      task,
      T80_ONBOARDING_CONFIGURATION[type]
    );
    attachT80TaskWorkflowExecution(
      store,
      context,
      task,
      T80_ONBOARDING_CONFIGURATION[type]
    );
    store.taxTasks.unshift(task);
    appendTaskEvent(store, task, context, 'created', null);
  }
  store.domainEvents = Array.isArray(store.domainEvents) ? store.domainEvents : [];
  if (!store.domainEvents.some((event) => {
    return event.type === 'NEW_ENTERPRISE_CREATED_EVENT'
      && event.organizationId === context.organizationId
      && event.enterpriseId === enterprise.id;
  })) {
    store.domainEvents.unshift({
      id: newId('event'),
      type: 'NEW_ENTERPRISE_CREATED_EVENT',
      organizationId: context.organizationId,
      enterpriseId: enterprise.id,
      actorUserId: context.actorUserId,
      payload: { taskCount: 3, onboardingState: ONBOARDING_STATES.WAIT_OPERATOR },
      createdAt: now()
    });
  }
}

function transition(store, enterprise, context, toState) {
  const fromState = enterprise.onboardingStatus || ONBOARDING_STATES.INIT;
  enterprise.onboardingStatus = toState;
  enterprise.updatedAt = now();
  store.onboardingEvents = Array.isArray(store.onboardingEvents) ? store.onboardingEvents : [];
  store.onboardingEvents.unshift({
    id: newId('onboarding_event'),
    organizationId: context.organizationId,
    enterpriseId: enterprise.id,
    actorUserId: context.actorUserId,
    fromState,
    toState,
    createdAt: now()
  });
}

function appendTaskEvent(store, task, context, action, before) {
  store.taxTaskEvents.unshift({
    id: newId('tax_task_event'),
    taxTaskId: task.id,
    organizationId: task.organizationId,
    enterpriseId: task.enterpriseId,
    actorUserId: context.actorUserId,
    action,
    before,
    after: { title: task.title, summary: task.summary, status: task.status },
    createdAt: now()
  });
}

function appendAudit(store, context, enterpriseId, action, resourceType, resourceId, details) {
  store.auditLogs = Array.isArray(store.auditLogs) ? store.auditLogs : [];
  store.auditLogs.unshift({
    id: newId('audit'),
    tenantId: context.organizationId,
    organizationId: context.organizationId,
    enterpriseId,
    actorId: context.actorUserId,
    actorUserId: context.actorUserId,
    sessionId: context.sessionId || null,
    action,
    resourceType,
    resourceId,
    result: 'success',
    requestId: context.requestId || '',
    ipAddress: context.ipAddress || '',
    userAgent: context.userAgent || '',
    details,
    createdAt: now()
  });
}

function appendMessage(session, role, content, actorUserId, metadata = {}) {
  session.messages = Array.isArray(session.messages) ? session.messages : [];
  const previousTime = new Date(session.messages.at(-1)?.createdAt || 0).getTime();
  const createdAt = new Date(Math.max(Date.now(), previousTime + 1)).toISOString();
  session.messages.push({
    id: newId('msg'),
    role,
    content,
    createdBy: actorUserId,
    createdAt,
    toolCallIds: [],
    ...metadata
  });
}

function requireEnterprise(store, context) {
  const enterpriseId = context.enterpriseId || context.allowedEnterpriseIds?.[0];
  const enterprise = store.enterprises.find((item) => {
    return item.id === enterpriseId && item.organizationId === context.organizationId;
  });
  if (!enterprise || !context.allowedEnterpriseIds.includes(enterprise.id)) {
    throw codedError('ENTERPRISE_NOT_FOUND');
  }
  return enterprise;
}

function requireSession(store, context) {
  const session = store.sessions.find((item) => {
    return item.id === context.sessionId
      && item.organizationId === context.organizationId
      && context.allowedEnterpriseIds.includes(item.enterpriseId);
  });
  if (!session) throw codedError('SESSION_NOT_FOUND');
  return session;
}

function scopedTasks(store, context) {
  return (store.taxTasks || []).filter((item) => {
    return item.organizationId === context.organizationId
      && context.allowedEnterpriseIds.includes(item.enterpriseId);
  });
}

function publicEnterpriseProfile(enterprise) {
  return {
    id: enterprise.id,
    name: enterprise.name,
    creditCode: enterprise.creditCode || enterprise.taxpayerIdentifier || '',
    type: enterprise.enterpriseType || '',
    industry: enterprise.industry || '',
    hasAgent: Boolean(enterprise.hasAgent),
    status: enterprise.onboardingStatus || ONBOARDING_STATES.INIT,
    taxConfig: enterprise.taxConfig || {}
  };
}

function promptForState(state) {
  if ([ONBOARDING_STATES.INIT, ONBOARDING_STATES.ASK_COMPANY].includes(state)) {
    return '欢迎使用「帐灵 AI财税员工」\n请告诉我您的企业名称或统一社会信用代码。';
  }
  if (state === ONBOARDING_STATES.ASK_PROFILE) {
    return '请补充企业类型、主要业务类型，以及是否已有代账公司。';
  }
  if (state === ONBOARDING_STATES.WAIT_OPERATOR) {
    return '企业画像和初始化任务已生成，正在等待财税运营中心确认。';
  }
  if (state === ONBOARDING_STATES.CONFIRMED) return confirmedMessage();
  return '正在生成企业财税画像和初始化任务。';
}

function confirmedMessage() {
  return '财税系统初始化完成。\n已为您配置：\n- 开票流程\n- 申报周期\n- 风险监控\n\n您可以直接说：“帮我开票”或“本月申报情况”。';
}

function boundedText(value, maxLength, code) {
  const text = String(value || '').trim();
  if (!text) throw codedError(code);
  return text.slice(0, maxLength);
}

function codedError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}
