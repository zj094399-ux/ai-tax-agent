import crypto from 'node:crypto';
import {
  createTaskStateV2,
  transitionTaskStateV2
} from '../../../../packages/api-contract/src/task-state-v2.js';
import {
  resolveTrustedKnowledgeVersionsForContext
} from '../knowledge/workflow.js';
import {
  EXECUTION_EVIDENCE_RECEIPT_RULES,
  assertExecutionEvidenceReceipt,
  normalizeReceiptBusinessType
} from '../manual-executions/evidence-rules.js';

export const T80_WORKFLOW_VERSION_ID = 't80-standard-workflows-v1.0.0';
export const T80_AGENT_CONFIG_VERSION_ID = 't80-default-agents-v1.0.0';
export const T80_EFFECTIVE_AT = '2026-07-30T00:00:00.000Z';

export function getT80WorkflowReceiptRequired(
  workflowId,
  workflowVersionId = T80_WORKFLOW_VERSION_ID
) {
  const definition = WORKFLOW_VERSION_REGISTRY[
    String(workflowVersionId || '').trim()
  ]?.byId?.[String(workflowId || '').trim()];
  return definition
    ? definition.runtimeRequirements.receiptRequired === true
    : null;
}

export function isT80ExecutionReceiptUploadReady(task, actorUserId, {
  now = Date.now()
} = {}) {
  const execution = task?.t80Execution;
  const definition = STANDARD_WORKFLOW_DEFINITIONS_V1.find(
    (item) => item.id === execution?.workflowId
  );
  const state = execution?.state;
  if (!definition?.runtimeRequirements?.receiptRequired
    || execution.taxTaskId !== task?.id
    || execution.organizationId !== task?.organizationId
    || execution.enterpriseId !== task?.enterpriseId) {
    return false;
  }
  const authorizationReady = !definition.runtimeRequirements.externalAuthorizationRequired
    || (
      state?.authorizationStatus === 'approved'
      && Boolean(state.externalAuthorizationId)
      && Number.isFinite(Date.parse(state.authorization?.validUntil || ''))
      && Date.parse(state.authorization.validUntil) > Number(now)
    );
  const accountingWriteReady = !definition.runtimeRequirements.accountingServiceWriteRequired
    || Boolean(state?.accountingServiceWriteId
      || state?.execution?.accountingServiceWriteId);
  return state?.mainStatus === 'processing'
    && state.reviewStatus === 'approved'
    && state.owner?.actorType === 'human'
    && state.owner.userId === String(actorUserId || '')
    && !state.receiptId
    && authorizationReady
    && accountingWriteReady;
}

export function deriveT80AgentReadiness({
  knowledgeVersionIds = [],
  callQuota = 0,
  supplierBudgetCents = 0
} = {}) {
  if (!Array.isArray(knowledgeVersionIds) || knowledgeVersionIds.length === 0) {
    return 'safely_disabled_pending_published_knowledge';
  }
  if (Number(callQuota || 0) <= 0) {
    return 'safely_disabled_pending_call_quota';
  }
  if (Number(supplierBudgetCents || 0) <= 0) {
    return 'safely_disabled_pending_supplier_budget';
  }
  return 'available_for_safe_preparation';
}

const STATE_EXPRESSION = Object.freeze([
  'mainStatus',
  'waitingReason',
  'exceptionTags',
  'owner',
  'timeline'
]);

const PROTECTED_CONTROLS = Object.freeze({
  independentReview: true,
  accountingServiceOnly: true,
  externalExecutionAuthorization: true,
  receiptReview: true,
  auditTrail: true,
  noSelfReview: true,
  highRiskHumanConfirmation: true,
  tenantIsolation: true
});

const COMMON_AUDIT_FIELDS = Object.freeze([
  'organizationId',
  'enterpriseId',
  'workflowId',
  'workflowVersionId',
  'agentConfigVersionId',
  'knowledgeVersionIds',
  'taskId',
  'idempotencyKey',
  'actorUserId',
  'actorRole',
  'beforeState',
  'afterState',
  'requestId',
  'createdAt'
]);

const COMMON_MAIN_STATUSES = Object.freeze([
  'created',
  'assigned',
  'processing',
  'reviewing',
  'paused',
  'completed',
  'archived',
  'terminated'
]);

const COMMON_WAITING_REASONS = Object.freeze([
  'waiting_customer_material',
  'waiting_customer_confirmation',
  'waiting_review',
  'waiting_external_authorization',
  'waiting_manual_operation',
  'waiting_external_result',
  'waiting_receipt',
  'waiting_receipt_review'
]);

const COMMON_EXCEPTION_TAGS = Object.freeze([
  'material_incomplete',
  'customer_unresponsive',
  'authorization_missing',
  'review_returned',
  'execution_failed',
  'external_result_unknown',
  'receipt_missing',
  'responsibility_transfer_required'
]);

function workflow(definition) {
  return deepFreeze({
    workflowVersionId: T80_WORKFLOW_VERSION_ID,
    stateExpression: STATE_EXPRESSION,
    mainStatuses: COMMON_MAIN_STATUSES,
    waitingReasons: COMMON_WAITING_REASONS,
    exceptionTags: COMMON_EXCEPTION_TAGS,
    protectedControls: PROTECTED_CONTROLS,
    retryPolicy: {
      maxAttempts: 3,
      backoff: 'bounded_exponential',
      preserveFailedAttempts: true,
      reuseIdempotencyKey: true
    },
    idempotencyPolicy: {
      scope: 'organization_enterprise_workflow_business_period',
      duplicateCreatesNewTask: false,
      retryCreatesNewAttempt: true
    },
    manualHandoff: {
      enabled: true,
      reasonsRequired: true,
      preservePriorOwner: true,
      preserveEvidence: true
    },
    terminationRecoveryReopen: {
      terminationRequiresHuman: true,
      recoveryRequiresReason: true,
      reopenRequiresHuman: true,
      historyIsImmutable: true
    },
    auditFields: COMMON_AUDIT_FIELDS,
    effectiveAt: T80_EFFECTIVE_AT,
    rollbackPolicy: '回滚只影响新任务；已开始任务保留创建时的知识、工作流和 Agent 配置版本。',
    ...definition
  });
}

export const STANDARD_WORKFLOW_DEFINITIONS_V1 = deepFreeze([
  workflow({
    id: 'customer_acceptance_handover',
    name: '客户承接与资料交接',
    objective: '完成承接评估、委托范围确认、责任分配、资料签收和未结事项交接。',
    scope: '新客户承接、原代账交接、首期服务准备',
    lifecycleType: 'customer_relationship',
    initialBusinessStage: 'acceptance_assessment',
    defaultAgentId: 'customer-agent',
    initiatorRoles: ['organization_admin', 'client_service'],
    triggerConditions: ['已形成明确服务意向', '需要接收原代账或客户历史资料'],
    requiredMaterials: ['书面委托范围', '客户基础档案', '交接清单', '未结事项', '办税与开票授权范围'],
    completenessRules: ['合同责任与资料责任已确认', '负责人和确认人已设置', '交接双方完成清单确认'],
    responsibilityRoles: ['client_service', 'accounting_operator', 'reviewer', 'organization_admin'],
    humanReviewPoints: ['承接风险评估', '委托范围确认', '交接清单签收'],
    independentReviewPoints: ['高风险未结事项再次确认', '交接结果确认'],
    externalAuthorization: { required: false, rule: '如涉及外部账号、印章或办税权限，必须另行取得书面授权。' },
    receiptRequirements: ['交接清单签收记录', '双方确认记录'],
    configurableLowRiskNodes: ['客户沟通提醒', '资料提醒升级为机构内部待办'],
    runtimeRequirements: {
      externalAuthorizationRequired: false,
      accountingServiceWriteRequired: false,
      receiptRequired: true
    }
  }),
  workflow({
    id: 'monthly_service_materials',
    name: '月度服务计划与资料收集',
    objective: '按企业、行业和所属期建立计划、资料清单、多轮提醒和客户不配合证据。',
    scope: '每月或每季常规代理记账服务资料收集',
    lifecycleType: 'periodic_service',
    initialBusinessStage: 'period_plan',
    defaultAgentId: 'material-handover-agent',
    initiatorRoles: ['client_service', 'accounting_operator'],
    triggerConditions: ['新所属期开始', '上期任务归档后生成下一期计划'],
    requiredMaterials: ['所属期', '资料清单', '客户回复', '缺失项', '提醒与送达记录'],
    completenessRules: ['不能把未收到资料推断为无业务', '资料完整性由责任人员确认', '长期缺失必须升级人工处理'],
    responsibilityRoles: ['client_service', 'accounting_operator', 'reviewer'],
    humanReviewPoints: ['资料完整性确认', '客户不配合后果告知'],
    independentReviewPoints: ['长期缺失或高风险资料升级确认'],
    externalAuthorization: { required: false, rule: '资料提醒不构成外部财税执行授权。' },
    receiptRequirements: ['客户提交或确认记录', '提醒送达记录'],
    configurableLowRiskNodes: ['普通提醒', '客户沟通提醒', '资料提醒升级为机构内部待办'],
    runtimeRequirements: {
      externalAuthorizationRequired: false,
      accountingServiceWriteRequired: false,
      receiptRequired: false
    }
  }),
  workflow({
    id: 'invoice_application_review',
    name: '开票申请与办理确认',
    objective: '核验真实业务、申请资料、授权身份和票面要素，形成草稿后由人工办理并确认结果。',
    scope: '蓝字、红字及其他需授权办理的开票申请',
    lifecycleType: 'periodic_service',
    initialBusinessStage: 'material_verification',
    defaultAgentId: 'invoice-agent',
    initiatorRoles: ['enterprise_user', 'invoice_operator', 'client_service'],
    triggerConditions: ['客户提交明确开票申请', '内部责任人员代录经确认申请'],
    requiredMaterials: ['交易与履约依据', '购销双方信息', '金额税率与开票时点', '授权身份', '原票或红字资料'],
    completenessRules: ['业务真实性和授权范围必须核对', '高风险或资料冲突必须停止并转人工', 'AI 只生成开票草稿'],
    responsibilityRoles: ['invoice_operator', 'reviewer', 'organization_admin'],
    humanReviewPoints: ['开票草稿审核', '外部办理授权', '异常票面确认'],
    independentReviewPoints: ['正式开票前确认', '红字和高风险申请再次确认'],
    externalAuthorization: { required: true, rule: '正式开票必须由获授权人员办理；AI 或 Agent 不能成为授权人或执行人。' },
    receiptRequirements: ['正式票据或失败结果', '办理人', '办理时间', '结果确认记录'],
    configurableLowRiskNodes: ['普通资料提醒', '草稿生成完成通知'],
    runtimeRequirements: {
      externalAuthorizationRequired: true,
      accountingServiceWriteRequired: false,
      receiptRequired: true
    }
  }),
  workflow({
    id: 'bookkeeping_review_posting',
    name: '做账准备、结果确认与正式入账',
    objective: '完成资料核对、凭证草稿和结果确认，并通过统一账务入口完成正式入账。',
    scope: '周期做账准备、凭证草稿、正式入账与月结前核对',
    lifecycleType: 'periodic_service',
    initialBusinessStage: 'material_collection',
    defaultAgentId: 'bookkeeping-agent',
    initiatorRoles: ['accounting_operator', 'organization_admin'],
    triggerConditions: ['所属期资料核对完成', '需形成凭证建议或草稿'],
    requiredMaterials: ['已核对原始凭证', '银行流水与票据勾稽', '会计制度', '所属期', '审核依据'],
    completenessRules: ['资料核对证据不可缺失', '正式入账前必须确认', '非正式入口不得写入账务结果'],
    responsibilityRoles: ['accounting_operator', 'reviewer', 'organization_admin'],
    humanReviewPoints: ['凭证草稿确认', '正式入账指令确认', '月结与报表核对'],
    independentReviewPoints: ['凭证草稿确认', '正式入账结果与试算平衡确认'],
    externalAuthorization: { required: false, rule: '正式入账由系统在有权限的负责人确认后办理。' },
    receiptRequirements: ['正式入账记录', '办理记录', '结果确认记录'],
    configurableLowRiskNodes: ['草稿生成完成通知', '内部资料整理节点'],
    runtimeRequirements: {
      externalAuthorizationRequired: false,
      accountingServiceWriteRequired: true,
      receiptRequired: true
    }
  }),
  workflow({
    id: 'filing_authorization_receipt',
    name: '申报准备、授权办理与结果确认',
    objective: '完成账税核对、申报草稿、办理前确认、授权办理和结果确认。',
    scope: '周期申报准备、人工或受控外部办理、更正与回执归档',
    lifecycleType: 'periodic_service',
    initialBusinessStage: 'period_plan',
    defaultAgentId: 'tax-filing-agent',
    initiatorRoles: ['accounting_operator', 'finance_operator'],
    triggerConditions: ['当期账务准备达到申报前置要求', '申报日历进入办理窗口'],
    requiredMaterials: ['税费种与申报周期', '账税核对记录', '优惠与税源依据', '草稿', '授权范围'],
    completenessRules: ['税额和优惠由责任人员确认', '未授权不得提交', '失败或结果不明不得显示成功'],
    responsibilityRoles: ['accounting_operator', 'finance_operator', 'reviewer', 'organization_admin'],
    humanReviewPoints: ['申报草稿审核', '缴税与外部执行授权', '更正决定'],
    independentReviewPoints: ['申报结果复核', '回执和缴款结果复核'],
    externalAuthorization: { required: true, rule: '正式申报和缴税必须由获授权人员或已批准的受控接口执行。' },
    receiptRequirements: ['申报回执', '缴款或失败结果', '结果确认记录'],
    configurableLowRiskNodes: ['申报日历提醒', '草稿生成完成通知'],
    runtimeRequirements: {
      externalAuthorizationRequired: true,
      accountingServiceWriteRequired: false,
      receiptRequired: true
    }
  }),
  workflow({
    id: 'exception_resolution_recheck',
    name: '异常发现、处置、复查与关闭',
    objective: '按企业、所属期和责任人记录异常证据、处置、复查、关闭和重新打开。',
    scope: '资料、票据、税务、账务、客户沟通及外部服务异常',
    lifecycleType: 'exception',
    initialBusinessStage: 'detected',
    defaultAgentId: 'risk-agent',
    initiatorRoles: ['client_service', 'accounting_operator', 'reviewer', 'system'],
    triggerConditions: ['规则或人员发现异常', '外部结果失败或不确定', '客户投诉或拒不配合'],
    requiredMaterials: ['异常类型', '所属企业与期间', '发现依据', '负责人', '处理期限', '处置证据'],
    completenessRules: ['重大结论必须人工确认', '关闭前必须复查', '重新打开不得改写原关闭记录'],
    responsibilityRoles: ['client_service', 'accounting_operator', 'reviewer', 'organization_admin'],
    humanReviewPoints: ['异常分级', '处置方案', '关闭或重新打开'],
    independentReviewPoints: ['高风险异常复查', '关闭证据复核'],
    externalAuthorization: { required: false, rule: '如处置涉及外部动作，转入对应受保护工作流取得授权。' },
    receiptRequirements: ['处置证据', '复查记录', '关闭或重开原因'],
    configurableLowRiskNodes: ['普通异常提醒', '内部升级提醒'],
    runtimeRequirements: {
      externalAuthorizationRequired: false,
      accountingServiceWriteRequired: false,
      receiptRequired: false
    }
  }),
  workflow({
    id: 'employee_departure_transfer',
    name: '员工离职与责任转移',
    objective: '回收权限、转移当前责任、取得接收确认并保留历史经办和审核主体。',
    scope: '财税人员离职、停用、转岗或长期不可用',
    lifecycleType: 'customer_relationship',
    initialBusinessStage: 'in_service',
    defaultAgentId: 'service-coordination-agent',
    initiatorRoles: ['organization_admin'],
    triggerConditions: ['员工离职或停用', '岗位调整需要转移当前责任'],
    requiredMaterials: ['离职或转岗依据', '当前任务清单', '客户责任清单', '接收人', '权限回收清单'],
    completenessRules: ['只转移当前和未来责任', '历史办理与确认记录不得改写', '高风险在办任务需再次确认'],
    responsibilityRoles: ['organization_admin', 'reviewer'],
    humanReviewPoints: ['权限回收', '责任转移范围', '接收确认'],
    independentReviewPoints: ['高风险任务转移确认', '历史责任记录完整性确认'],
    externalAuthorization: { required: false, rule: '责任转移不授予任何新的外部执行权限。' },
    receiptRequirements: ['接收人确认', '权限回收记录', '转移前后任务清单'],
    configurableLowRiskNodes: ['内部交接提醒'],
    runtimeRequirements: {
      externalAuthorizationRequired: false,
      accountingServiceWriteRequired: false,
      receiptRequired: true
    }
  }),
  workflow({
    id: 'customer_pause_termination_archive',
    name: '客户暂停、终止与归档',
    objective: '盘点未结事项、确认授权、完成资料移交、通知送达、归档和恢复条件。',
    scope: '客户暂停服务、终止委托、恢复服务和历史档案管理',
    lifecycleType: 'customer_relationship',
    initialBusinessStage: 'renewal_or_pause',
    defaultAgentId: 'service-coordination-agent',
    initiatorRoles: ['organization_admin', 'client_service'],
    triggerConditions: ['客户申请暂停或终止', '合同或风险条件触发暂停评估'],
    requiredMaterials: ['未结事项清单', '暂停或终止依据', '双方确认', '资料移交清单', '通知送达证据'],
    completenessRules: ['未结事项必须明确责任人', '历史任务和账务不得删除', '恢复必须新建受控记录'],
    responsibilityRoles: ['client_service', 'accounting_operator', 'reviewer', 'organization_admin'],
    humanReviewPoints: ['暂停或终止决定', '未结事项处置', '归档和恢复'],
    independentReviewPoints: ['资料移交和未结事项复核', '恢复条件复核'],
    externalAuthorization: { required: false, rule: '终止服务不会自动撤销外部系统权限，权限回收须保留可核验记录。' },
    receiptRequirements: ['双方确认', '通知送达', '资料移交与归档记录'],
    configurableLowRiskNodes: ['客户沟通提醒', '内部归档提醒'],
    runtimeRequirements: {
      externalAuthorizationRequired: false,
      accountingServiceWriteRequired: false,
      receiptRequired: true
    }
  })
]);

function tool(id, roles, {
  highRisk = false,
  requiresHumanConfirmation = false
} = {}) {
  return deepFreeze({
    id,
    allowedRoles: roles,
    organizationScope: 'authenticated_tenant_only',
    enterpriseScope: 'authorized_enterprises_only',
    highRisk,
    requiresHumanConfirmation,
    idempotencyRequired: highRisk,
    auditRequired: true,
    failureMode: 'explicit_failure_and_manual_handoff'
  });
}

function agent(definition) {
  return deepFreeze({
    configurationVersionId: T80_AGENT_CONFIG_VERSION_ID,
    responsibilityMode: 'human_accountable',
    aiCanBeResponsibleParty: false,
    organizationScope: 'authenticated_tenant_only',
    enterpriseScope: 'authorized_enterprises_only',
    confidenceThresholdBasisPoints: 8000,
    supplierBudgetCents: 0,
    platformCallQuotaUpperLimit: 100,
    defaultCallQuota: 0,
    prohibitedActions: ['正式开票', '正式入账', '正式申报', '修改正式账务', '替代人工审核或授权'],
    rollbackPolicy: '回滚仅用于新任务，历史任务保留创建时配置版本。',
    ...definition
  });
}

export const DEFAULT_AGENT_CONFIGURATIONS_V1 = deepFreeze([
  agent({
    id: 'customer-agent',
    legacyRuntimeAgentId: 'customer-agent',
    capabilityId: 'customer_service',
    name: '客户服务 Agent',
    knowledgeScope: ['客户沟通', '服务范围', '资料清单', '进度说明'],
    workflowIds: ['customer_acceptance_handover', 'monthly_service_materials', 'customer_pause_termination_archive'],
    toolPermissions: [tool('knowledge_search', ['client_service']), tool('task_draft', ['client_service'])],
    handoffConditions: ['专业财税判断', '客户投诉', '资料或身份不明确'],
    defaultResponsibleRole: 'client_service',
    independentReviewRole: 'reviewer',
    allowedActions: ['意图分流', '资料清单', '进度说明', '回复草稿', '人工转接']
  }),
  agent({
    id: 'material-handover-agent',
    legacyRuntimeAgentId: 'collection-agent',
    capabilityId: 'material_management',
    name: '资料与交接 Agent',
    knowledgeScope: ['承接交接', '月度资料', '签收', '催收', '保密规范'],
    workflowIds: ['customer_acceptance_handover', 'monthly_service_materials', 'employee_departure_transfer'],
    toolPermissions: [tool('material_checklist', ['client_service', 'accounting_operator']), tool('notification_draft', ['client_service'])],
    handoffConditions: ['资料真实性无法确认', '客户长期不配合', '发现敏感权限或未结事项'],
    defaultResponsibleRole: 'client_service',
    independentReviewRole: 'reviewer',
    allowedActions: ['生成清单', '缺失识别', '签收准备', '提醒草稿', '交接核对']
  }),
  agent({
    id: 'invoice-agent',
    legacyRuntimeAgentId: 'invoice-agent',
    capabilityId: 'invoice_processing',
    name: '开票 Agent',
    knowledgeScope: ['发票合规', '业务真实性', '授权', '税收分类编码', '红字规则'],
    workflowIds: ['invoice_application_review'],
    toolPermissions: [tool('invoice_draft', ['invoice_operator']), tool('invoice_execution_request', ['invoice_operator'], { highRisk: true, requiresHumanConfirmation: true })],
    handoffConditions: ['真实性证据不足', '红字或异常票据', '授权无效', '外部结果不确定'],
    defaultResponsibleRole: 'invoice_operator',
    independentReviewRole: 'reviewer',
    allowedActions: ['申请结构化', '票面核对', '草稿生成', '风险提示']
  }),
  agent({
    id: 'bookkeeping-agent',
    legacyRuntimeAgentId: 'bookkeeping-agent',
    capabilityId: 'bookkeeping_preparation',
    name: '做账 Agent',
    knowledgeScope: ['会计制度', '凭证', '科目', '月结', '企业会计政策'],
    workflowIds: ['bookkeeping_review_posting'],
    toolPermissions: [tool('ocr_read', ['accounting_operator']), tool('voucher_draft', ['accounting_operator']), tool('accounting_service_request', ['accounting_operator'], { highRisk: true, requiresHumanConfirmation: true })],
    handoffConditions: ['会计口径不明确', '资料冲突', '凭证高风险', 'Accounting Service 失败'],
    defaultResponsibleRole: 'accounting_operator',
    independentReviewRole: 'reviewer',
    allowedActions: ['资料整理', '勾稽建议', '科目建议', '凭证草稿', '风险提示']
  }),
  agent({
    id: 'tax-filing-agent',
    legacyRuntimeAgentId: 'tax-filing-agent',
    capabilityId: 'filing_preparation',
    name: '申报 Agent',
    knowledgeScope: ['税费种', '申报期限', '优惠条件', '账税核对', '地区口径'],
    workflowIds: ['filing_authorization_receipt'],
    toolPermissions: [tool('filing_draft', ['accounting_operator', 'finance_operator']), tool('filing_execution_request', ['finance_operator'], { highRisk: true, requiresHumanConfirmation: true })],
    handoffConditions: ['税费种不明确', '优惠条件待确认', '账税不一致', '外部结果失败或未知'],
    defaultResponsibleRole: 'accounting_operator',
    independentReviewRole: 'reviewer',
    allowedActions: ['数据汇总', '草稿生成', '差异说明', '风险提示']
  }),
  agent({
    id: 'review-agent',
    legacyRuntimeAgentId: 'tax-supervisor-agent',
    capabilityId: 'review_center',
    name: '审核 Agent',
    knowledgeScope: ['审核清单', '会计准则', '冲突规则', '风险案例'],
    workflowIds: ['invoice_application_review', 'bookkeeping_review_posting', 'filing_authorization_receipt', 'exception_resolution_recheck'],
    toolPermissions: [tool('review_evidence_read', ['reviewer']), tool('review_recommendation', ['reviewer'])],
    handoffConditions: ['证据不足', '重大口径冲突', '需要专业责任人作出结论'],
    defaultResponsibleRole: 'reviewer',
    independentReviewRole: 'organization_admin',
    allowedActions: ['依据整理', '冲突发现', '抽查清单', '复核建议']
  }),
  agent({
    id: 'risk-agent',
    legacyRuntimeAgentId: 'risk-agent',
    capabilityId: 'risk_monitoring',
    name: '风险 Agent',
    knowledgeScope: ['风险规则', '异常案例', '人工确认规则', '行业风险'],
    workflowIds: ['exception_resolution_recheck', 'invoice_application_review', 'bookkeeping_review_posting', 'filing_authorization_receipt'],
    toolPermissions: [tool('risk_signal_read', ['accounting_operator', 'reviewer']), tool('risk_task_draft', ['accounting_operator', 'reviewer'])],
    handoffConditions: ['重大税务定性', '高风险异常', '证据互相冲突'],
    defaultResponsibleRole: 'accounting_operator',
    independentReviewRole: 'reviewer',
    allowedActions: ['规则检测', '风险分级建议', '证据汇总', '任务建议']
  }),
  agent({
    id: 'service-coordination-agent',
    legacyRuntimeAgentId: 'customer-success-agent',
    capabilityId: 'service_coordination',
    name: '服务协调 Agent',
    knowledgeScope: ['服务合同', '责任转移', '投诉升级', '暂停终止', '客户沟通'],
    workflowIds: ['customer_acceptance_handover', 'monthly_service_materials', 'exception_resolution_recheck', 'employee_departure_transfer', 'customer_pause_termination_archive'],
    toolPermissions: [tool('service_task_read', ['client_service', 'organization_admin']), tool('coordination_task_draft', ['client_service', 'organization_admin'])],
    handoffConditions: ['服务责任冲突', '员工离职', '客户暂停终止', '投诉升级'],
    defaultResponsibleRole: 'client_service',
    independentReviewRole: 'reviewer',
    allowedActions: ['任务协调', '沟通草稿', '责任提醒', '升级建议']
  })
]);

const WORKFLOW_VERSION_REGISTRY = deepFreeze({
  [T80_WORKFLOW_VERSION_ID]: {
    definitions: STANDARD_WORKFLOW_DEFINITIONS_V1,
    byId: Object.fromEntries(
      STANDARD_WORKFLOW_DEFINITIONS_V1.map((item) => [item.id, item])
    )
  }
});
const AGENT_CONFIG_VERSION_REGISTRY = deepFreeze({
  [T80_AGENT_CONFIG_VERSION_ID]: {
    definitions: DEFAULT_AGENT_CONFIGURATIONS_V1,
    byId: Object.fromEntries(
      DEFAULT_AGENT_CONFIGURATIONS_V1.map((item) => [item.id, item])
    )
  }
});
const PLATFORM_TEMPLATE_VERSION_PAIR_REGISTRY = deepFreeze({
  [`${T80_WORKFLOW_VERSION_ID}::${T80_AGENT_CONFIG_VERSION_ID}`]: {
    workflowVersionId: T80_WORKFLOW_VERSION_ID,
    agentConfigVersionId: T80_AGENT_CONFIG_VERSION_ID,
    workflowVersion: WORKFLOW_VERSION_REGISTRY[T80_WORKFLOW_VERSION_ID],
    agentConfigVersion: AGENT_CONFIG_VERSION_REGISTRY[T80_AGENT_CONFIG_VERSION_ID]
  }
});
const TRUSTED_T80_EXECUTION_STORES = new WeakMap();

const WORKFLOW_OVERRIDE_FIELDS = new Set([
  'responsibilityRoles',
  'reminderFrequency',
  'serviceDeadlineDays',
  'notificationChannels',
  'lowRiskNodes'
]);
const AGENT_OVERRIDE_FIELDS = new Set([
  'organizationKnowledgeIds',
  'callQuota'
]);
const REMINDER_FREQUENCIES = new Set([
  'none',
  'daily',
  'every_2_days',
  'weekly'
]);
const NOTIFICATION_CHANNELS = new Set([
  'in_app',
  'wecom',
  'dingtalk',
  'feishu',
  'email'
]);

export function initializeT80TenantConfiguration(store, organizationId, actorUserId, {
  now: initializedAt = now()
} = {}) {
  const id = requiredText(organizationId, 'T80_ORGANIZATION_ID_REQUIRED', 120);
  const tenants = tenantConfigurationMap(store, true);
  if (tenants[id]) return projectConfiguration(store, id, tenants[id]);
  tenants[id] = {
    organizationId: id,
    version: 1,
    status: 'inherited',
    platformWorkflowVersionId: T80_WORKFLOW_VERSION_ID,
    platformAgentConfigVersionId: T80_AGENT_CONFIG_VERSION_ID,
    workflowOverrides: {},
    agentOverrides: {},
    draft: null,
    activeRelease: null,
    releaseHistory: [],
    initializedAt,
    initializedBy: cleanText(actorUserId || 'platform_provisioning', 120),
    updatedAt: initializedAt
  };
  appendAudit(store, {
    organizationId: id,
    actorUserId: actorUserId || 'platform_provisioning'
  }, 't80:tenant_configuration:inherited', 't80_tenant_configuration', id, {
    workflowVersionId: T80_WORKFLOW_VERSION_ID,
    agentConfigVersionId: T80_AGENT_CONFIG_VERSION_ID,
    workflowCount: STANDARD_WORKFLOW_DEFINITIONS_V1.length,
    agentCount: DEFAULT_AGENT_CONFIGURATIONS_V1.length
  }, initializedAt);
  return projectConfiguration(store, id, tenants[id]);
}

export function readT80ServiceReadiness(store, context) {
  const organizationId = String(context?.organizationId || '').trim();
  if (!organizationId) return {};
  const record = store.settings?.t80?.tenants?.[organizationId] || {
    platformWorkflowVersionId: T80_WORKFLOW_VERSION_ID,
    platformAgentConfigVersionId: T80_AGENT_CONFIG_VERSION_ID,
    workflowOverrides: {}, agentOverrides: {}, releaseHistory: [], version: 1
  };
  const configuration = projectConfiguration(store, organizationId, record, {
    includeDraft: false, enterpriseId: context.enterpriseId
  });
  return Object.fromEntries(configuration.agents.map((agent) => [agent.capabilityId, agent.readiness]));
}

export function listT80TenantConfiguration(store, context) {
  const organizationId = trustedOrganizationId(context);
  const tenants = tenantConfigurationMap(store, true);
  if (!tenants[organizationId]) {
    initializeT80TenantConfiguration(store, organizationId, context.actorUserId);
  }
  return projectConfiguration(store, organizationId, tenants[organizationId]);
}

export function saveT80TenantConfigurationDraft(store, context, input = {}) {
  const organizationId = trustedOrganizationId(context);
  const record = tenantRecord(store, context);
  assertExpectedVersion(record, input.expectedVersion);
  const base = record.draft || record.activeRelease || {
    platformWorkflowVersionId: record.platformWorkflowVersionId,
    platformAgentConfigVersionId: record.platformAgentConfigVersionId,
    workflowOverrides: record.workflowOverrides || {},
    agentOverrides: record.agentOverrides || {}
  };
  const platformBase = resolvePlatformBaseVersions(base);
  const workflowOverrides = mergeWorkflowOverrides(
    base.workflowOverrides || {},
    input.workflowOverrides || {},
    platformBase.workflowVersionId
  );
  const agentOverrides = mergeAgentOverrides(
    store,
    organizationId,
    base.agentOverrides || {},
    input.agentOverrides || {},
    platformBase.agentConfigVersionId
  );
  record.version += 1;
  record.status = 'draft';
  record.draft = {
    platformWorkflowVersionId: platformBase.workflowVersionId,
    platformAgentConfigVersionId: platformBase.agentConfigVersionId,
    workflowOverrides,
    agentOverrides,
    basedOnVersionId: record.activeRelease?.configurationVersionId || null,
    savedAt: now(),
    savedBy: context.actorUserId
  };
  record.updatedAt = record.draft.savedAt;
  appendAudit(store, context, 't80:tenant_configuration:draft_saved', 't80_tenant_configuration', organizationId, {
    version: record.version,
    basedOnVersionId: record.draft.basedOnVersionId
  });
  return { ok: true, configuration: projectConfiguration(store, organizationId, record) };
}

export function publishT80TenantConfiguration(store, context, input = {}) {
  const organizationId = trustedOrganizationId(context);
  const record = tenantRecord(store, context);
  assertExpectedVersion(record, input.expectedVersion);
  if (!record.draft) throw coded('T80_CONFIGURATION_DRAFT_REQUIRED');
  const platformBase = resolvePlatformBaseVersions(record.draft);
  const releaseNumber = record.releaseHistory.length + 1;
  const publishedAt = now();
  const release = deepFreeze({
    configurationVersionId: `t80:${organizationId}:v${releaseNumber}`,
    releaseNumber,
    platformWorkflowVersionId: platformBase.workflowVersionId,
    platformAgentConfigVersionId: platformBase.agentConfigVersionId,
    workflowOverrides: clone(record.draft.workflowOverrides),
    agentOverrides: clone(record.draft.agentOverrides),
    basedOnVersionId: record.draft.basedOnVersionId,
    reason: requiredText(input.reason, 'T80_CONFIGURATION_PUBLISH_REASON_REQUIRED', 500),
    publishedAt,
    publishedBy: context.actorUserId,
    rolledBackFromVersionId: null,
    rolledBackToVersionId: null
  });
  record.releaseHistory.push(release);
  record.activeRelease = release;
  record.workflowOverrides = clone(release.workflowOverrides);
  record.agentOverrides = clone(release.agentOverrides);
  record.draft = null;
  record.status = 'published';
  record.version += 1;
  record.updatedAt = publishedAt;
  appendAudit(store, context, 't80:tenant_configuration:published', 't80_tenant_configuration', organizationId, {
    configurationVersionId: release.configurationVersionId,
    basedOnVersionId: release.basedOnVersionId
  });
  return { ok: true, configuration: projectConfiguration(store, organizationId, record) };
}

export function rollbackT80TenantConfiguration(store, context, input = {}) {
  const organizationId = trustedOrganizationId(context);
  const record = tenantRecord(store, context);
  assertExpectedVersion(record, input.expectedVersion);
  const targetVersionId = requiredText(
    input.targetVersionId,
    'T80_CONFIGURATION_ROLLBACK_TARGET_REQUIRED',
    160
  );
  const target = record.releaseHistory.find(
    (item) => item.configurationVersionId === targetVersionId
  );
  if (!target) throw coded('T80_CONFIGURATION_ROLLBACK_TARGET_NOT_FOUND');
  const platformBase = resolvePlatformBaseVersions(target);
  const currentVersionId = record.activeRelease?.configurationVersionId || null;
  if (currentVersionId === targetVersionId) throw coded('T80_CONFIGURATION_ROLLBACK_TARGET_ACTIVE');
  const releaseNumber = record.releaseHistory.length + 1;
  const publishedAt = now();
  const release = deepFreeze({
    configurationVersionId: `t80:${organizationId}:v${releaseNumber}`,
    releaseNumber,
    platformWorkflowVersionId: platformBase.workflowVersionId,
    platformAgentConfigVersionId: platformBase.agentConfigVersionId,
    workflowOverrides: clone(target.workflowOverrides),
    agentOverrides: clone(target.agentOverrides),
    basedOnVersionId: currentVersionId,
    reason: requiredText(input.reason, 'T80_CONFIGURATION_ROLLBACK_REASON_REQUIRED', 500),
    publishedAt,
    publishedBy: context.actorUserId,
    rolledBackFromVersionId: currentVersionId,
    rolledBackToVersionId: targetVersionId
  });
  record.releaseHistory.push(release);
  record.activeRelease = release;
  record.workflowOverrides = clone(release.workflowOverrides);
  record.agentOverrides = clone(release.agentOverrides);
  record.draft = null;
  record.status = 'published';
  record.version += 1;
  record.updatedAt = publishedAt;
  appendAudit(store, context, 't80:tenant_configuration:rolled_back', 't80_tenant_configuration', organizationId, {
    configurationVersionId: release.configurationVersionId,
    rolledBackFromVersionId: currentVersionId,
    rolledBackToVersionId: targetVersionId
  });
  return { ok: true, configuration: projectConfiguration(store, organizationId, record) };
}

export function attachT80TaskConfigurationSnapshot(store, context, task, input = {}) {
  const organizationId = trustedOrganizationId(context);
  if (!task || task.organizationId !== organizationId) throw coded('T80_TASK_NOT_FOUND');
  if (task.enterpriseId
    && Array.isArray(context.allowedEnterpriseIds)
    && !context.allowedEnterpriseIds.includes(task.enterpriseId)) {
    throw coded('T80_ENTERPRISE_ACCESS_DENIED');
  }
  const requestedWorkflowId = input.workflowId
    || task.configurationSnapshot?.workflowId
    || workflowIdForTask(task);
  const requestedAgentId = input.agentId || task.configurationSnapshot?.agentId;
  if (task.configurationSnapshot) {
    requirePinnedSnapshotDefinitions(task.configurationSnapshot, {
      workflowId: requestedWorkflowId,
      agentId: requestedAgentId
    });
    return task;
  }
  const configurationRecord = tenantRecord(store, context);
  const capturedAt = input.now || task.createdAt || now();
  const configuration = projectConfiguration(
    store,
    organizationId,
    configurationRecord,
    {
      includeDraft: false,
      at: capturedAt,
      enterpriseId: task.enterpriseId
    }
  );
  const workflowDefinition = requireWorkflow(
    requestedWorkflowId,
    configuration.workflowVersionId
  );
  const agentDefinition = requireAgent(
    requestedAgentId || workflowDefinition.defaultAgentId,
    configuration.agentConfigVersionId
  );
  assertAgentWorkflowAllowed(agentDefinition, workflowDefinition);
  const effectiveWorkflow = configuration.workflows.find(
    (item) => item.id === workflowDefinition.id
  );
  const effectiveAgent = configuration.agents.find(
    (item) => item.id === agentDefinition.id
  );
  const knowledgeVersionIds = usableKnowledgeVersionIds(
    store,
    organizationId,
    task.enterpriseId,
    agentDefinition.capabilityId,
    capturedAt,
    effectiveAgent.organizationKnowledgeIds
  );
  task.configurationSnapshot = deepFreeze({
    capturedAt,
    workflowId: workflowDefinition.id,
    workflowVersionId: configuration.workflowVersionId,
    agentId: agentDefinition.id,
    agentConfigVersionId: configuration.agentConfigVersionId,
    tenantConfigurationVersionId: configuration.configurationVersionId,
    responsibilityRoles: clone(effectiveWorkflow.responsibilityRoles),
    organizationKnowledgeIds: clone(effectiveAgent.organizationKnowledgeIds),
    agentReadiness: effectiveAgent.readiness,
    callQuota: effectiveAgent.callQuota,
    supplierBudgetCents: effectiveAgent.supplierBudgetCents,
    confidenceThresholdBasisPoints: effectiveAgent.confidenceThresholdBasisPoints,
    toolPermissions: clone(effectiveAgent.toolPermissions),
    knowledgeVersionIds,
    knowledgeResolution: knowledgeVersionIds.length
      ? 'published_versions_bound'
      : 'no_published_version_manual_handoff_required'
  });
  return task;
}

export function attachT80TaskWorkflowExecution(store, context, task, input = {}) {
  if (!task || typeof task !== 'object') throw coded('T80_TAX_TASK_REQUIRED');
  if (task.t80Execution) {
    assertTaskExecutionSnapshotConsistency(task, task.t80Execution);
    bindTrustedT80ExecutionStore(task.t80Execution, store);
    return task;
  }
  const workflowId = input.workflowId || task.configurationSnapshot?.workflowId
    || workflowIdForTask(task);
  attachT80TaskConfigurationSnapshot(store, context, task, {
    workflowId,
    agentId: input.agentId || task.configurationSnapshot?.agentId,
    now: input.now || task.createdAt
  });
  const pinned = requirePinnedSnapshotDefinitions(task.configurationSnapshot, {
    workflowId,
    agentId: input.agentId || task.configurationSnapshot.agentId
  });
  const agentId = pinned.agentDefinition.id;
  const createdAt = input.now || task.createdAt || now();
  const execution = createT80WorkflowExecution(store, context, {
    id: `t80_execution_${requiredText(task.id, 'T80_TAX_TASK_ID_REQUIRED', 180)}`,
    taxTaskId: task.id,
    workflowId,
    agentId,
    enterpriseId: task.enterpriseId,
    businessPeriod: normalizedBusinessPeriodForTask(task, input.businessPeriod, createdAt),
    idempotencyKey: task.idempotencyKey,
    idempotencyPayload: taskExecutionIdempotencyPayload(task),
    createdBy: input.createdBy || {
      actorType: 'human',
      userId: context.actorUserId,
      role: context.roles?.[0] || 'enterprise_user'
    },
    now: createdAt
  });
  if (execution.taxTaskId && execution.taxTaskId !== task.id) {
    throw coded('T80_TAX_TASK_EXECUTION_REPLAY_REQUIRED', 409);
  }
  execution.configurationSnapshot = deepFreeze(clone(task.configurationSnapshot));
  task.t80Execution = execution;
  return task;
}

export function createT80WorkflowExecution(store, context, input = {}) {
  const organizationId = trustedOrganizationId(context);
  const enterpriseId = requiredText(input.enterpriseId, 'T80_ENTERPRISE_ID_REQUIRED', 120);
  if (Array.isArray(context.allowedEnterpriseIds)
    && !context.allowedEnterpriseIds.includes(enterpriseId)) {
    throw coded('T80_ENTERPRISE_ACCESS_DENIED');
  }
  const timestamp = input.now || now();
  const configuration = projectConfiguration(
    store,
    organizationId,
    tenantRecord(store, context),
    {
      includeDraft: false,
      at: timestamp,
      enterpriseId
    }
  );
  const definition = requireWorkflow(
    input.workflowId,
    configuration.workflowVersionId
  );
  const agentDefinition = requireAgent(
    input.agentId || definition.defaultAgentId,
    configuration.agentConfigVersionId
  );
  assertAgentWorkflowAllowed(agentDefinition, definition);
  const businessPeriod = cleanText(input.businessPeriod || timestamp.slice(0, 7), 7);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(businessPeriod)) {
    throw coded('T80_BUSINESS_PERIOD_INVALID');
  }
  const requestedExecutionId = cleanText(input.id, 180);
  const idempotencyKey = requiredText(
    input.idempotencyKey,
    'T80_IDEMPOTENCY_KEY_REQUIRED',
    240
  );
  const createdBy = normalizeTimelineActor(input.createdBy || {
    actorType: 'human',
    userId: context.actorUserId,
    role: context.roles?.[0] || 'organization_admin'
  });
  const idempotencyFingerprint = fingerprintT80WorkflowExecutionIdentity({
    organizationId,
    enterpriseId,
    workflowId: definition.id,
    agentId: agentDefinition.id,
    businessPeriod,
    createdBy,
    idempotencyPayload: input.idempotencyPayload ?? null
  });
  store.t80WorkflowExecutions = Array.isArray(store.t80WorkflowExecutions)
    ? store.t80WorkflowExecutions
    : [];
  const existing = store.t80WorkflowExecutions.find(
    (item) => item.organizationId === organizationId
      && item.enterpriseId === enterpriseId
      && item.workflowId === definition.id
      && item.businessPeriod === businessPeriod
      && item.idempotencyKey === idempotencyKey
  );
  if (existing) {
    if (existing.idempotencyFingerprint === idempotencyFingerprint) {
      requirePinnedSnapshotDefinitions(existing.configurationSnapshot, {
        workflowId: existing.workflowId,
        agentId: existing.agentId
      });
      bindTrustedT80ExecutionStore(existing, store);
      return existing;
    }
    throw coded('T80_IDEMPOTENCY_KEY_REUSE_CONFLICT', 409);
  }
  const execution = {
    id: requiredText(
      requestedExecutionId || `t80_execution_${crypto.randomUUID()}`,
      'T80_EXECUTION_ID_REQUIRED',
      180
    ),
    taxTaskId: cleanText(input.taxTaskId || '', 180) || null,
    organizationId,
    enterpriseId,
    workflowId: definition.id,
    agentId: agentDefinition.id,
    businessPeriod,
    idempotencyKey,
    idempotencyFingerprint,
    configurationSnapshot: null,
    state: {
      ...createTaskStateV2({
        lifecycleType: definition.lifecycleType,
        businessStage: definition.initialBusinessStage,
        mainStatus: 'created',
        authorizationStatus: definition.runtimeRequirements.externalAuthorizationRequired
          ? 'pending'
          : 'not_required',
        executionMode: 'ai_preparation'
      }),
      exceptionTags: [],
      timeline: [],
      attempt: 1,
      reopenCount: 0,
      restoreCount: 0,
      responsibilityChain: [],
      externalAuthorizationId: null,
      receiptId: null,
      accountingServiceWriteId: null,
      receiptAuthorization: null,
      authorizationHistory: [],
      protectedEvidenceCycles: []
    },
    createdAt: timestamp,
    updatedAt: timestamp
  };
  attachT80TaskConfigurationSnapshot(store, context, execution, {
    workflowId: definition.id,
    agentId: agentDefinition.id,
    now: timestamp
  });
  execution.state.timeline.push({
    action: 'created',
    actor: createdBy,
    reason: '标准工作流任务创建',
    at: timestamp,
    beforeMainStatus: null,
    afterMainStatus: 'created'
  });
  store.t80WorkflowExecutions.push(execution);
  bindTrustedT80ExecutionStore(execution, store);
  return execution;
}

export function matchesT80WorkflowExecutionIdempotencyPayload(
  execution,
  idempotencyPayload
) {
  const createdBy = execution?.state?.timeline?.find(
    (item) => item?.action === 'created' && item.actor
  )?.actor;
  if (!createdBy || !execution?.idempotencyFingerprint) return false;
  return execution.idempotencyFingerprint === fingerprintT80WorkflowExecutionIdentity({
    organizationId: execution.organizationId,
    enterpriseId: execution.enterpriseId,
    workflowId: execution.workflowId,
    agentId: execution.agentId,
    businessPeriod: execution.businessPeriod,
    createdBy,
    idempotencyPayload
  });
}

export function transitionT80WorkflowExecution(execution, input = {}) {
  if (!execution?.state) throw coded('T80_WORKFLOW_EXECUTION_INVALID');
  const { workflowDefinition: definition } = requirePinnedSnapshotDefinitions(
    execution.configurationSnapshot,
    {
      workflowId: execution.workflowId,
      agentId: execution.agentId
    }
  );
  const action = requiredText(input.action, 'T80_WORKFLOW_ACTION_REQUIRED', 80);
  const timestamp = input.now || now();
  const reason = requiredText(input.reason, 'T80_WORKFLOW_ACTION_REASON_REQUIRED', 500);
  const beforeStatus = execution.state.mainStatus;
  const actor = input.actor;

  if (action === 'assign') {
    const party = requireConfiguredOwnerRole(execution, definition, actor);
    applyStateTransition(execution, {
      eventType: 'assigned',
      actor: party,
      reason,
      now: timestamp,
      patch: {
        mainStatus: 'assigned',
        owner: party,
        executionMode: 'human_operation'
      }
    });
    execution.state.responsibilityChain = [
      ...execution.state.responsibilityChain,
      { userId: party.userId, role: party.role, action: 'assigned', at: timestamp }
    ];
  } else if (action === 'start') {
    const party = requireHuman(actor);
    requireOwner(execution, party);
    applyStateTransition(execution, {
      eventType: 'updated',
      actor: party,
      reason,
      now: timestamp,
      patch: { mainStatus: 'processing', waitingReason: null }
    });
  } else if (action === 'submit_review') {
    const party = requireHuman(actor);
    requireOwner(execution, party);
    const materialEvidence = evidence('material_verification', `${execution.id}:materials`);
    applyStateTransition(execution, {
      eventType: 'updated',
      actor: party,
      reason,
      now: timestamp,
      evidenceRefs: [materialEvidence],
      patch: {
        mainStatus: 'reviewing',
        businessStage: reviewStageFor(definition, execution.state.businessStage),
        waitingReason: 'waiting_review',
        reviewStatus: 'pending',
        review: {
          submittedBy: party,
          reviewedBy: null,
          reviewedAt: null,
          comment: ''
        },
        evidence: mergeEvidence(execution.state.evidence, [materialEvidence])
      }
    });
  } else if (action === 'return_for_correction') {
    const party = requireHuman(actor);
    assertStatus(execution, 'reviewing', 'T80_REVIEW_NOT_PENDING');
    requireIndependentReviewRole(execution, definition, party);
    applyStateTransition(execution, {
      eventType: 'review_returned',
      actor: party,
      reason,
      now: timestamp,
      patch: {
        mainStatus: 'processing',
        businessStage: definition.initialBusinessStage,
        waitingReason: 'waiting_customer_material',
        reviewStatus: 'returned'
      }
    });
    execution.state.exceptionTags = unique([
      ...execution.state.exceptionTags,
      'review_returned'
    ]);
  } else if (action === 'approve_review') {
    const party = requireHuman(actor);
    assertStatus(execution, 'reviewing', 'T80_REVIEW_NOT_PENDING');
    requireIndependentReviewRole(execution, definition, party);
    const reviewEvidence = evidence('review_record', `${execution.id}:review:${execution.state.version}`);
    applyStateTransition(execution, {
      eventType: 'reviewed',
      actor: party,
      reason,
      now: timestamp,
      evidenceRefs: [reviewEvidence],
      patch: {
        mainStatus: 'processing',
        waitingReason: null,
        reviewStatus: 'approved',
        review: {
          submittedBy: execution.state.review?.submittedBy || execution.state.owner,
          reviewedBy: party,
          reviewedAt: timestamp,
          comment: reason
        },
        evidence: mergeEvidence(execution.state.evidence, [reviewEvidence])
      }
    });
  } else if (action === 'authorize_external') {
    const party = requireHuman(actor);
    if (!definition.runtimeRequirements.externalAuthorizationRequired) {
      throw coded('T80_EXTERNAL_AUTHORIZATION_NOT_REQUIRED');
    }
    requireWorkflowRole(definition, party);
    const authorizationId = requiredText(
      input.authorizationId,
      'T80_EXTERNAL_AUTHORIZATION_ID_REQUIRED',
      180
    );
    const existingAuthorizationId = execution.state.externalAuthorizationId || '';
    let expiredAuthorization = null;
    if (existingAuthorizationId) {
      if (
        existingAuthorizationId === authorizationId
        && sameRecordedActor(execution.state.authorization?.authorizedBy, party)
      ) return execution;
      if (existingAuthorizationId === authorizationId) {
        throw coded('T80_EXTERNAL_AUTHORIZATION_CONFLICT', 409);
      }
      if (
        !isAuthorizationExpiredAt(execution.state, timestamp)
        || execution.state.receiptId
      ) {
        throw coded('T80_EXTERNAL_AUTHORIZATION_CONFLICT', 409);
      }
      expiredAuthorization = authorizationHistoryRecord(
        execution.state,
        timestamp,
        'expired_reauthorization'
      );
    }
    if (isArchivedProtectedIdentifier(
      execution.state,
      'externalAuthorizationId',
      authorizationId
    )) {
      throw coded('T80_EXTERNAL_AUTHORIZATION_CONFLICT', 409);
    }
    assertProtectedWriteStatus(execution);
    requireApprovedReview(execution);
    const authorizationEvidence = evidence('authorization_record', authorizationId);
    applyStateTransition(execution, {
      eventType: 'authorized',
      actor: party,
      reason,
      now: timestamp,
      evidenceRefs: [authorizationEvidence],
      referenceTime: timestamp,
      patch: {
        authorizationStatus: 'approved',
        authorization: {
          authorizedBy: party,
          authorizedAt: timestamp,
          validUntil: new Date(Date.parse(timestamp) + 24 * 60 * 60 * 1000).toISOString(),
          scope: [definition.id]
        },
        evidence: mergeEvidence(execution.state.evidence, [authorizationEvidence])
      }
    });
    if (expiredAuthorization) {
      execution.state.authorizationHistory = [
        ...execution.state.authorizationHistory,
        expiredAuthorization
      ];
    }
    execution.state.externalAuthorizationId = authorizationId;
  } else if (action === 'record_accounting_service_write') {
    if (!definition.runtimeRequirements.accountingServiceWriteRequired) {
      throw coded('T80_ACCOUNTING_SERVICE_WRITE_NOT_ALLOWED');
    }
    if (actor?.actorType !== 'service'
      || actor.userId !== 'accounting-service'
      || actor.role !== 'accounting_service') {
      throw coded('T80_ACCOUNTING_SERVICE_ACTOR_REQUIRED');
    }
    const writeId = requiredText(
      input.accountingServiceWriteId,
      'T80_ACCOUNTING_SERVICE_WRITE_ID_REQUIRED',
      180
    );
    const existingWriteId = execution.state.accountingServiceWriteId
      || execution.state.execution?.accountingServiceWriteId
      || '';
    if (existingWriteId) {
      if (existingWriteId === writeId) return execution;
      throw coded('T80_ACCOUNTING_SERVICE_WRITE_CONFLICT', 409);
    }
    assertProtectedWriteStatus(execution);
    requireApprovedReview(execution);
    const accountingEvidence = evidence('accounting_service_write', writeId);
    applyStateTransition(execution, {
      eventType: 'updated',
      actor: { actorType: 'system', userId: actor.userId, role: actor.role },
      reason,
      now: timestamp,
      evidenceRefs: [accountingEvidence],
      patch: {
        businessStage: 'formal_posting',
        execution: {
          executedBy: null,
          receiptReviewedBy: null,
          providerId: '',
          providerValidated: false,
          accountingServiceWriteId: writeId
        },
        evidence: mergeEvidence(execution.state.evidence, [accountingEvidence])
      }
    });
    execution.state.accountingServiceWriteId = writeId;
  } else if (action === 'record_receipt') {
    const party = requireHuman(actor);
    if (!definition.runtimeRequirements.receiptRequired) throw coded('T80_RECEIPT_NOT_REQUIRED');
    const receiptId = requiredText(input.receiptId, 'T80_RECEIPT_ID_REQUIRED', 180);
    const existingReceiptId = execution.state.receiptId || '';
    if (existingReceiptId) {
      if (
        existingReceiptId === receiptId
        && sameRecordedActor(execution.state.execution?.executedBy, party)
      ) {
        requireTrustedT80ReceiptEvidence(execution, receiptId, party, {
          action: 'record_receipt',
          timestamp,
          replay: true
        });
        return execution;
      }
      throw coded('T80_RECEIPT_CONFLICT', 409);
    }
    if (isArchivedProtectedIdentifier(execution.state, 'receiptId', receiptId)) {
      throw coded('T80_RECEIPT_CONFLICT', 409);
    }
    assertProtectedWriteStatus(execution);
    requireApprovedReview(execution);
    requireOwner(execution, party);
    if (definition.runtimeRequirements.accountingServiceWriteRequired
      && !execution.state.accountingServiceWriteId) {
      throw coded('T80_ACCOUNTING_SERVICE_WRITE_REQUIRED');
    }
    if (definition.runtimeRequirements.externalAuthorizationRequired
      && execution.state.authorizationStatus !== 'approved') {
      throw coded('T80_EXTERNAL_AUTHORIZATION_REQUIRED');
    }
    if (definition.runtimeRequirements.externalAuthorizationRequired
      && !execution.state.externalAuthorizationId) {
      throw coded('T80_EXTERNAL_AUTHORIZATION_REQUIRED');
    }
    if (definition.runtimeRequirements.externalAuthorizationRequired
      && isAuthorizationExpiredAt(execution.state, timestamp)) {
      throw coded('T80_EXTERNAL_AUTHORIZATION_EXPIRED', 409);
    }
    const receiptRecord = requireTrustedT80ReceiptEvidence(
      execution,
      receiptId,
      party,
      { action: 'record_receipt', timestamp }
    );
    const receiptAuthorization = definition.runtimeRequirements.externalAuthorizationRequired
      ? {
          authorizationId: execution.state.externalAuthorizationId,
          authorizedAt: execution.state.authorization?.authorizedAt || null,
          validUntil: execution.state.authorization?.validUntil || null,
          recordedAt: timestamp
        }
      : null;
    const receiptEvidence = evidence(
      definition.runtimeRequirements.externalAuthorizationRequired
        ? 'manual_receipt'
        : 'execution_receipt',
      receiptId,
      Number(receiptRecord.version)
    );
    applyStateTransition(execution, {
      eventType: 'updated',
      actor: party,
      reason,
      now: timestamp,
      referenceTime: timestamp,
      evidenceRefs: [receiptEvidence],
      patch: {
        waitingReason: 'waiting_review',
        executionMode: 'manual_external',
        execution: {
          executedBy: party,
          receiptReviewedBy: null,
          providerId: '',
          providerValidated: false,
          accountingServiceWriteId: execution.state.accountingServiceWriteId || ''
        },
        evidence: mergeEvidence(execution.state.evidence, [receiptEvidence])
      }
    });
    execution.state.receiptId = receiptId;
    execution.state.receiptAuthorization = receiptAuthorization;
  } else if (action === 'review_receipt') {
    const party = requireHuman(actor);
    if (!execution.state.receiptId || !execution.state.execution?.executedBy) {
      throw coded('T80_RECEIPT_REQUIRED');
    }
    const existingReviewer = execution.state.execution.receiptReviewedBy;
    if (existingReviewer) {
      if (sameRecordedActor(existingReviewer, party)) {
        requireTrustedT80ReceiptEvidence(
          execution,
          execution.state.receiptId,
          party,
          { action: 'review_receipt', timestamp, replay: true }
        );
        return execution;
      }
      throw coded('T80_RECEIPT_REVIEW_CONFLICT', 409);
    }
    assertProtectedWriteStatus(execution);
    requireIndependentReviewRole(execution, definition, party);
    const receiptRecord = requireTrustedT80ReceiptEvidence(
      execution,
      execution.state.receiptId,
      party,
      { action: 'review_receipt', timestamp }
    );
    const receiptReviewEvidence = evidence(
      'review_record',
      receiptRecord.id,
      Number(receiptRecord.version) + 1
    );
    applyStateTransition(execution, {
      eventType: 'reviewed',
      actor: party,
      reason,
      now: timestamp,
      evidenceRefs: [receiptReviewEvidence],
      referenceTime: protectedEvidenceReferenceTime(execution.state, timestamp),
      patch: {
        waitingReason: null,
        execution: {
          ...execution.state.execution,
          receiptReviewedBy: party
        },
        evidence: mergeEvidence(execution.state.evidence, [receiptReviewEvidence])
      }
    });
    approveTrustedT80ReceiptEvidence(receiptRecord, party, timestamp);
  } else if (action === 'complete') {
    const party = requireHuman(actor);
    if (execution.state.mainStatus !== 'processing') {
      throw coded('T80_COMPLETION_STATUS_CONFLICT', 409);
    }
    requireApprovedReview(execution);
    requireIndependentReviewRole(execution, definition, party);
    assertCompletionEvidence(execution, definition);
    applyStateTransition(execution, {
      eventType: 'updated',
      actor: party,
      reason,
      now: timestamp,
      referenceTime: protectedEvidenceReferenceTime(execution.state, timestamp),
      patch: {
        mainStatus: 'completed',
        waitingReason: null,
        exceptionStatus: 'none'
      }
    });
    execution.state.exceptionTags = [];
  } else if (action === 'fail') {
    const party = requireHuman(actor);
    assertActive(execution);
    requireOwner(execution, party);
    const expiredAuthorization = expiredAuthorizationForInterruption(
      execution.state,
      timestamp,
      'failed_after_authorization_expired'
    );
    applyStateTransition(execution, {
      eventType: 'updated',
      actor: party,
      reason,
      now: timestamp,
      referenceTime: protectedEvidenceReferenceTime(execution.state, timestamp),
      patch: {
        mainStatus: 'paused',
        waitingReason: 'waiting_manual_operation',
        exceptionStatus: 'failed',
        executionMode: 'manual_intervention',
        ...(expiredAuthorization
          ? { authorizationStatus: 'expired', authorization: null }
          : {})
      }
    });
    finalizeExpiredAuthorization(execution.state, expiredAuthorization);
    execution.state.exceptionTags = unique([
      ...execution.state.exceptionTags,
      'execution_failed'
    ]);
  } else if (action === 'retry') {
    const party = requireHuman(actor);
    assertStatus(execution, 'paused', 'T80_RETRY_NOT_ALLOWED');
    requireOwner(execution, party);
    if (!execution.state.exceptionTags.includes('execution_failed')) {
      throw coded('T80_RETRY_NOT_ALLOWED');
    }
    if (execution.state.attempt >= definition.retryPolicy.maxAttempts) {
      throw coded('T80_RETRY_LIMIT_EXCEEDED', 409);
    }
    const protectedCycle = protectedEvidenceCycleRecord(
      execution.state,
      timestamp,
      'retry'
    );
    applyStateTransition(execution, {
      eventType: 'retried',
      actor: party,
      reason,
      now: timestamp,
      patch: {
        mainStatus: 'processing',
        waitingReason: null,
        exceptionStatus: 'warning',
        ...protectedCycleResetPatch(execution.state, definition)
      }
    });
    finalizeProtectedCycleReset(execution.state, definition, protectedCycle);
    execution.state.attempt += 1;
  } else if (action === 'manual_takeover') {
    const party = requireHuman(actor);
    assertNotTerminal(execution);
    requireWorkflowRole(definition, party);
    const expiredAuthorization = expiredAuthorizationForInterruption(
      execution.state,
      timestamp,
      'manual_takeover_after_authorization_expired'
    );
    applyStateTransition(execution, {
      eventType: execution.state.owner ? 'reassigned' : 'assigned',
      actor: party,
      reason,
      now: timestamp,
      referenceTime: protectedEvidenceReferenceTime(execution.state, timestamp),
      patch: {
        mainStatus: execution.state.mainStatus === 'created'
          ? 'assigned'
          : execution.state.mainStatus,
        owner: party,
        executionMode: 'manual_intervention',
        ...(expiredAuthorization
          ? { authorizationStatus: 'expired', authorization: null }
          : {})
      }
    });
    finalizeExpiredAuthorization(execution.state, expiredAuthorization);
    execution.state.responsibilityChain = [
      ...execution.state.responsibilityChain,
      { userId: party.userId, role: party.role, action: 'manual_takeover', at: timestamp }
    ];
  } else if (action === 'terminate') {
    const party = requireHuman(actor);
    assertNotTerminal(execution);
    requireWorkflowRole(definition, party);
    const expiredAuthorization = expiredAuthorizationForInterruption(
      execution.state,
      timestamp,
      'terminated_after_authorization_expired'
    );
    applyStateTransition(execution, {
      eventType: 'updated',
      actor: party,
      reason,
      now: timestamp,
      referenceTime: protectedEvidenceReferenceTime(execution.state, timestamp),
      patch: {
        mainStatus: 'terminated',
        waitingReason: null,
        ...(expiredAuthorization
          ? { authorizationStatus: 'expired', authorization: null }
          : {})
      }
    });
    finalizeExpiredAuthorization(execution.state, expiredAuthorization);
  } else if (action === 'restore') {
    const party = requireHuman(actor);
    assertStatus(execution, 'terminated', 'T80_RESTORE_NOT_ALLOWED');
    requireWorkflowRole(definition, party);
    const prior = execution.state;
    const expiredAuthorization = expiredAuthorizationForInterruption(
      prior,
      timestamp,
      'restored_after_authorization_expired'
    );
    const restored = createTaskStateV2({
      ...prior,
      mainStatus: 'processing',
      owner: party,
      waitingReason: null,
      exceptionStatus: prior.exceptionStatus === 'failed' ? 'warning' : prior.exceptionStatus,
      executionMode: 'manual_intervention',
      ...(expiredAuthorization
        ? { authorizationStatus: 'expired', authorization: null }
        : {}),
      version: prior.version + 1,
      referenceTime: protectedEvidenceReferenceTime(prior, timestamp)
    });
    execution.state = preserveRuntimeState(prior, restored);
    finalizeExpiredAuthorization(execution.state, expiredAuthorization);
    execution.state.restoreCount += 1;
    execution.state.responsibilityChain = [
      ...execution.state.responsibilityChain,
      { userId: party.userId, role: party.role, action: 'restored', at: timestamp }
    ];
  } else if (action === 'reopen') {
    const party = requireHuman(actor);
    if (!['completed', 'archived'].includes(execution.state.mainStatus)) {
      throw coded('T80_REOPEN_NOT_ALLOWED');
    }
    requireWorkflowRole(definition, party);
    const protectedCycle = protectedEvidenceCycleRecord(
      execution.state,
      timestamp,
      'reopen'
    );
    applyStateTransition(execution, {
      eventType: 'reopened',
      actor: party,
      reason,
      now: timestamp,
      patch: {
        mainStatus: 'processing',
        owner: execution.state.owner || party,
        exceptionStatus: 'warning',
        ...protectedCycleResetPatch(execution.state, definition)
      }
    });
    finalizeProtectedCycleReset(execution.state, definition, protectedCycle);
    execution.state.reopenCount += 1;
  } else {
    throw coded('T80_WORKFLOW_ACTION_UNSUPPORTED');
  }

  appendTimeline(execution, {
    action,
    actor,
    reason,
    at: timestamp,
    beforeMainStatus: beforeStatus,
    afterMainStatus: execution.state.mainStatus
  });
  execution.updatedAt = timestamp;
  return execution;
}

export function transitionT80TaxTaskWorkflow(
  store,
  context,
  input = {},
  { now: trustedNow } = {}
) {
  const organizationId = trustedOrganizationId(context);
  const taskId = requiredText(input.taskId, 'T80_TAX_TASK_ID_REQUIRED', 180);
  const task = (store.taxTasks || []).find(
    (item) => item.id === taskId
      && item.organizationId === organizationId
      && (!Array.isArray(context.allowedEnterpriseIds)
        || context.allowedEnterpriseIds.includes(item.enterpriseId))
  );
  if (!task?.t80Execution) throw coded('T80_WORKFLOW_EXECUTION_NOT_FOUND');
  if (Number(input.expectedVersion) !== Number(task.version)) {
    throw coded('T80_WORKFLOW_EXECUTION_VERSION_CONFLICT', 409);
  }
  const execution = task.t80Execution;
  bindTrustedT80ExecutionStore(execution, store);
  assertTaskExecutionSnapshotConsistency(task, execution);
  const beforeState = clone(execution.state);
  const beforeExecutionVersion = Number(execution.state.version || 0);
  const actor = trustedT80RuntimeActor(context, execution, input);
  const serviceActor = actor.actorType === 'service'
    ? {
        actorType: 'service',
        serviceIdentity: requiredText(
          context.serviceIdentity,
          'T80_ACCOUNTING_SERVICE_ACTOR_REQUIRED',
          120
        ),
        userId: actor.userId,
        role: actor.role
      }
    : null;
  const eventActorUserId = serviceActor
    ? requiredText(
        context.initiatedByUserId
          || (context.actorUserId !== actor.userId ? context.actorUserId : ''),
        'T80_ACCOUNTING_SERVICE_INITIATOR_REQUIRED',
        120
      )
    : actor.userId;
  const transitionTime = trustedNow || now();
  transitionT80WorkflowExecution(execution, {
    ...input,
    actor,
    now: transitionTime
  });
  const changed = Number(execution.state.version || 0) !== beforeExecutionVersion;
  if (!changed) return { ok: true, task, execution, replayed: true };

  task.version = Number(task.version || 1) + 1;
  task.updatedAt = execution.updatedAt;
  store.t80WorkflowExecutions = Array.isArray(store.t80WorkflowExecutions)
    ? store.t80WorkflowExecutions
    : [];
  const registryIndex = store.t80WorkflowExecutions.findIndex(
    (item) => item.id === execution.id
  );
  if (registryIndex === -1) store.t80WorkflowExecutions.unshift(execution);
  else store.t80WorkflowExecutions[registryIndex] = execution;
  store.taxTaskEvents = Array.isArray(store.taxTaskEvents) ? store.taxTaskEvents : [];
  store.taxTaskEvents.unshift({
    id: `tax_task_event_${crypto.randomUUID()}`,
    taxTaskId: task.id,
    organizationId: task.organizationId,
    enterpriseId: task.enterpriseId,
    actorUserId: eventActorUserId,
    action: 'updated',
    before: {
      t80Action: input.action,
      taskVersion: Number(input.expectedVersion),
      workflowStateVersion: beforeExecutionVersion,
      mainStatus: beforeState.mainStatus,
      ...(serviceActor ? { serviceActor: clone(serviceActor) } : {})
    },
    after: {
      t80Action: input.action,
      taskVersion: task.version,
      workflowStateVersion: execution.state.version,
      mainStatus: execution.state.mainStatus,
      ...(serviceActor ? { serviceActor: clone(serviceActor) } : {})
    },
    createdAt: execution.updatedAt
  });
  appendAudit(store, {
    ...context,
    actorUserId: serviceActor ? actor.userId : context.actorUserId,
    enterpriseId: task.enterpriseId
  }, 't80:workflow_execution:transitioned', 'tax_task', task.id, {
    workflowId: execution.workflowId,
    workflowVersionId: execution.configurationSnapshot?.workflowVersionId,
    agentConfigVersionId: execution.configurationSnapshot?.agentConfigVersionId,
    knowledgeVersionIds: execution.configurationSnapshot?.knowledgeVersionIds || [],
    idempotencyKey: execution.idempotencyKey,
    actorRole: actor.role,
    action: input.action,
    ...(serviceActor
      ? {
          serviceIdentity: serviceActor.serviceIdentity,
          initiatedByUserId: eventActorUserId
        }
      : {}),
    beforeState: t80AuditState(beforeState),
    afterState: t80AuditState(execution.state)
  }, execution.updatedAt);
  return { ok: true, task, execution, replayed: false };
}

export function getT80WorkflowExecutionForContext(executions, context, executionId) {
  const organizationId = trustedOrganizationId(context);
  const execution = (executions || []).find(
    (item) => item.id === executionId && item.organizationId === organizationId
  );
  if (!execution) throw coded('T80_WORKFLOW_EXECUTION_NOT_FOUND');
  if (Array.isArray(context.allowedEnterpriseIds)
    && !context.allowedEnterpriseIds.includes(execution.enterpriseId)) {
    throw coded('T80_WORKFLOW_EXECUTION_NOT_FOUND');
  }
  return execution;
}

function projectConfiguration(store, organizationId, record, {
  includeDraft = true,
  at = now(),
  enterpriseId
} = {}) {
  const content = (includeDraft ? record.draft : null) || record.activeRelease || {
    platformWorkflowVersionId: record.platformWorkflowVersionId,
    platformAgentConfigVersionId: record.platformAgentConfigVersionId,
    workflowOverrides: record.workflowOverrides || {},
    agentOverrides: record.agentOverrides || {}
  };
  const platformBase = resolvePlatformBaseVersions(content);
  const workflows = platformBase.workflowDefinitions.map((definition) => {
    const override = content.workflowOverrides?.[definition.id] || {};
    return {
      ...clone(definition),
      tenantAdjustments: clone(override),
      allowedResponsibilityRoles: clone(definition.responsibilityRoles),
      responsibilityRoles: override.responsibilityRoles || {
        ownerRole: definition.responsibilityRoles[0],
        independentReviewRole: definition.responsibilityRoles.includes('reviewer')
          ? 'reviewer'
          : 'organization_admin'
      },
      reminderFrequency: override.reminderFrequency || 'weekly',
      serviceDeadlineDays: override.serviceDeadlineDays || 7,
      notificationChannels: override.notificationChannels || ['in_app'],
      lowRiskNodes: override.lowRiskNodes || []
    };
  });
  const agents = platformBase.agentDefinitions.map((definition) => {
    const override = content.agentOverrides?.[definition.id] || {};
    const knowledgeVersionIds = usableKnowledgeVersionIds(
      store,
      organizationId,
      enterpriseId,
      definition.capabilityId,
      at,
      override.organizationKnowledgeIds || []
    );
    const callQuota = override.callQuota ?? definition.defaultCallQuota;
    return {
      ...clone(definition),
      organizationKnowledgeIds: clone(override.organizationKnowledgeIds || []),
      callQuota,
      readiness: deriveT80AgentReadiness({
        knowledgeVersionIds,
        callQuota,
        supplierBudgetCents: definition.supplierBudgetCents
      }),
      knowledgeVersionIds
    };
  });
  const active = record.activeRelease;
  return {
    organizationId,
    source: active ? 'tenant_published' : 'platform_inherited',
    status: record.draft ? 'draft' : active ? 'published' : 'inherited',
    version: record.version,
    configurationVersionId: active?.configurationVersionId || `t80:${organizationId}:inherited`,
    workflowVersionId: platformBase.workflowVersionId,
    agentConfigVersionId: platformBase.agentConfigVersionId,
    workflowOverrides: clone(content.workflowOverrides || {}),
    agentOverrides: clone(content.agentOverrides || {}),
    workflows,
    agents,
    editableFields: [
      'responsibilityRoles',
      'reminderFrequency',
      'serviceDeadlineDays',
      'notificationChannels',
      'lowRiskNodes',
      'organizationKnowledgeIds',
      'callQuota'
    ],
    protectedFields: [
      'protectedControls',
      'humanReviewPoints',
      'independentReviewPoints',
      'externalAuthorization',
      'receiptRequirements',
      'auditFields',
      'accountingServiceOnly',
      'noSelfReview',
      'tenantIsolation'
    ],
    releaseHistory: record.releaseHistory.map((item) => ({
      configurationVersionId: item.configurationVersionId,
      releaseNumber: item.releaseNumber,
      platformWorkflowVersionId: item.platformWorkflowVersionId,
      platformAgentConfigVersionId: item.platformAgentConfigVersionId,
      reason: item.reason,
      publishedAt: item.publishedAt,
      publishedBy: item.publishedBy,
      rolledBackFromVersionId: item.rolledBackFromVersionId,
      rolledBackToVersionId: item.rolledBackToVersionId
    })),
    rolledBackFromVersionId: active?.rolledBackFromVersionId || null,
    rolledBackToVersionId: active?.rolledBackToVersionId || null,
    initializedAt: record.initializedAt,
    updatedAt: record.updatedAt
  };
}

function mergeWorkflowOverrides(current, incoming, workflowVersionId) {
  const result = clone(current || {});
  for (const [workflowId, raw] of Object.entries(incoming || {})) {
    const definition = requireWorkflow(workflowId, workflowVersionId);
    const value = raw && typeof raw === 'object' ? raw : {};
    assertWhitelistedFields(value, WORKFLOW_OVERRIDE_FIELDS);
    const next = { ...(result[workflowId] || {}) };
    if (value.responsibilityRoles !== undefined) {
      const roles = value.responsibilityRoles;
      const ownerRole = requiredText(roles?.ownerRole, 'T80_OWNER_ROLE_REQUIRED', 120);
      const independentReviewRole = requiredText(
        roles?.independentReviewRole,
        'T80_INDEPENDENT_REVIEW_ROLE_REQUIRED',
        120
      );
      const ownerAllowed = definition.responsibilityRoles.includes(ownerRole)
        || ownerRole === 'organization_admin';
      const confirmerAllowed = definition.responsibilityRoles.includes(independentReviewRole)
        || independentReviewRole === 'organization_admin';
      if (!ownerAllowed || !confirmerAllowed) {
        throw coded('T80_RESPONSIBILITY_ROLE_NOT_ALLOWED');
      }
      next.responsibilityRoles = { ownerRole, independentReviewRole };
    }
    if (value.reminderFrequency !== undefined) {
      const frequency = String(value.reminderFrequency || '');
      if (!REMINDER_FREQUENCIES.has(frequency)) throw coded('T80_REMINDER_FREQUENCY_INVALID');
      next.reminderFrequency = frequency;
    }
    if (value.serviceDeadlineDays !== undefined) {
      const days = Number(value.serviceDeadlineDays);
      if (!Number.isInteger(days) || days < 1 || days > 90) {
        throw coded('T80_SERVICE_DEADLINE_INVALID');
      }
      next.serviceDeadlineDays = days;
    }
    if (value.notificationChannels !== undefined) {
      const channels = normalizedStringList(value.notificationChannels, 5);
      if (!channels.length || channels.some((item) => !NOTIFICATION_CHANNELS.has(item))) {
        throw coded('T80_NOTIFICATION_CHANNEL_INVALID');
      }
      next.notificationChannels = channels;
    }
    if (value.lowRiskNodes !== undefined) {
      const nodes = normalizedStringList(value.lowRiskNodes, 20);
      if (nodes.some((item) => !definition.configurableLowRiskNodes.includes(item))) {
        throw coded('T80_LOW_RISK_NODE_NOT_ALLOWED');
      }
      next.lowRiskNodes = nodes;
    }
    result[workflowId] = next;
  }
  return result;
}

function mergeAgentOverrides(
  store,
  organizationId,
  current,
  incoming,
  agentConfigVersionId
) {
  const result = clone(current || {});
  for (const [agentId, raw] of Object.entries(incoming || {})) {
    const definition = requireAgent(agentId, agentConfigVersionId);
    const value = raw && typeof raw === 'object' ? raw : {};
    assertWhitelistedFields(value, AGENT_OVERRIDE_FIELDS);
    const next = { ...(result[agentId] || {}) };
    if (value.organizationKnowledgeIds !== undefined) {
      const organizationKnowledgeIds = normalizedStringList(
        value.organizationKnowledgeIds,
        100
      );
      assertUsableOrganizationKnowledge(
        store,
        organizationId,
        definition.capabilityId,
        organizationKnowledgeIds
      );
      next.organizationKnowledgeIds = organizationKnowledgeIds;
    }
    if (value.callQuota !== undefined) {
      const quota = Number(value.callQuota);
      if (!Number.isInteger(quota) || quota < 0) throw coded('T80_AGENT_QUOTA_INVALID');
      if (quota > definition.platformCallQuotaUpperLimit) {
        throw coded('T80_AGENT_QUOTA_EXCEEDS_PLATFORM_LIMIT');
      }
      next.callQuota = quota;
    }
    result[agentId] = next;
  }
  return result;
}

function assertWhitelistedFields(value, allowed) {
  const disallowed = Object.keys(value).filter((key) => !allowed.has(key));
  if (disallowed.length) {
    const error = coded('T80_PROTECTED_CONFIGURATION_FIELD');
    error.details = { fields: disallowed };
    throw error;
  }
}

function tenantRecord(store, context) {
  const organizationId = trustedOrganizationId(context);
  const tenants = tenantConfigurationMap(store, true);
  if (!tenants[organizationId]) {
    initializeT80TenantConfiguration(store, organizationId, context.actorUserId);
  }
  return tenants[organizationId];
}

function tenantConfigurationMap(store, create = false) {
  store.settings = store.settings && typeof store.settings === 'object'
    ? store.settings
    : {};
  store.settings.t80 = store.settings.t80 && typeof store.settings.t80 === 'object'
    ? store.settings.t80
    : {};
  if (create && !store.settings.t80.tenants) store.settings.t80.tenants = {};
  return store.settings.t80.tenants || {};
}

function assertExpectedVersion(record, expectedVersion) {
  if (Number(expectedVersion) !== Number(record.version)) {
    throw coded('T80_CONFIGURATION_VERSION_CONFLICT', 409);
  }
}

function assertUsableOrganizationKnowledge(
  store,
  organizationId,
  capabilityId,
  organizationKnowledgeIds
) {
  const entries = resolveTrustedKnowledgeVersionsForContext(store, {
    organizationId,
    capabilityId,
    asOf: now(),
    selectedKnowledgeIds: organizationKnowledgeIds
  }).filter((item) => item.scope !== 'global');
  const matched = new Set(entries.flatMap((item) => [
    item.knowledgeSourceId,
    item.knowledgeVersionId
  ]));
  const unavailable = organizationKnowledgeIds.filter((id) => !matched.has(id));
  if (unavailable.length) {
    const error = coded('T80_AGENT_KNOWLEDGE_NOT_AVAILABLE');
    error.details = { knowledgeIds: unavailable };
    throw error;
  }
}

function usableKnowledgeVersionIds(
  store,
  organizationId,
  enterpriseId,
  capabilityId,
  at,
  organizationKnowledgeIds = []
) {
  return unique(resolveTrustedKnowledgeVersionsForContext(store, {
    organizationId,
    enterpriseId,
    capabilityId,
    asOf: at,
    selectedKnowledgeIds: organizationKnowledgeIds
  })
    .map((item) => item.knowledgeVersionId)
    .filter(Boolean)).sort();
}

function workflowIdForTask(task) {
  return {
    consultation: 'customer_acceptance_handover',
    material: 'monthly_service_materials',
    collection: 'monthly_service_materials',
    invoice: 'invoice_application_review',
    bookkeeping: 'bookkeeping_review_posting',
    tax: 'filing_authorization_receipt',
    tax_filing: 'filing_authorization_receipt',
    risk: 'exception_resolution_recheck',
    responsibility_transfer: 'employee_departure_transfer',
    customer_pause: 'customer_pause_termination_archive',
    customer_termination: 'customer_pause_termination_archive'
  }[String(task.type || '')] || 'customer_acceptance_handover';
}

function normalizedBusinessPeriodForTask(task, requestedPeriod, createdAt) {
  const candidates = [
    requestedPeriod,
    task?.entities?.businessPeriod,
    task?.entities?.period,
    task?.payload?.businessPeriod,
    String(createdAt || '').slice(0, 7)
  ];
  return candidates
    .map((value) => String(value || '').trim())
    .find((value) => /^\d{4}-(0[1-9]|1[0-2])$/.test(value))
    || String(createdAt || now()).slice(0, 7);
}

function taskExecutionIdempotencyPayload(task) {
  return {
    type: String(task?.type || ''),
    title: String(task?.title || ''),
    summary: String(task?.summary || ''),
    source: String(task?.source || ''),
    sourceMessage: String(task?.sourceMessage || ''),
    recognizedIntent: String(task?.recognizedIntent || ''),
    entities: clone(task?.entities || {}),
    entryPayloadFingerprint: String(
      task?.payload?.entryPayloadFingerprint || ''
    )
  };
}

function stableJson(value) {
  return JSON.stringify(stableValue(value));
}

function fingerprintT80WorkflowExecutionIdentity(identity) {
  return crypto.createHash('sha256')
    .update(stableJson(identity))
    .digest('hex');
}

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, stableValue(value[key])])
  );
}

function t80AuditState(state) {
  return {
    version: Number(state?.version || 0),
    mainStatus: state?.mainStatus || null,
    businessStage: state?.businessStage || null,
    waitingReason: state?.waitingReason || null,
    exceptionStatus: state?.exceptionStatus || null,
    exceptionTags: clone(state?.exceptionTags || []),
    owner: state?.owner
      ? { userId: state.owner.userId, role: state.owner.role }
      : null,
    reviewStatus: state?.reviewStatus || null,
    authorizationStatus: state?.authorizationStatus || null,
    attempt: Number(state?.attempt || 1),
    reopenCount: Number(state?.reopenCount || 0),
    restoreCount: Number(state?.restoreCount || 0),
    accountingServiceWriteId: state?.accountingServiceWriteId || null,
    receiptId: state?.receiptId || null
  };
}

function trustedT80RuntimeActor(context, execution, input) {
  const { workflowDefinition: definition } = requirePinnedSnapshotDefinitions(
    execution.configurationSnapshot,
    {
      workflowId: execution.workflowId,
      agentId: execution.agentId
    }
  );
  if (input.action === 'record_accounting_service_write') {
    if (context.serviceIdentity !== 'accounting-service') {
      throw coded('T80_ACCOUNTING_SERVICE_ACTOR_REQUIRED', 403);
    }
    return {
      actorType: 'service',
      userId: 'accounting-service',
      role: 'accounting_service'
    };
  }
  const actorRole = requiredText(input.actorRole, 'T80_HUMAN_ROLE_REQUIRED', 120);
  const allowedRoles = new Set();
  for (const role of context.roles || []) {
    if ([
      'client_service',
      'accounting_operator',
      'invoice_operator',
      'finance_operator',
      'reviewer'
    ].includes(role)) {
      allowedRoles.add(role);
    }
    if (role === 'organization_admin' || role === 'organization_owner') {
      allowedRoles.add('organization_admin');
      for (const responsibilityRole of definition.responsibilityRoles) {
        allowedRoles.add(responsibilityRole);
      }
    }
    if (role === 'enterprise_user') allowedRoles.add('enterprise_user');
    if (role === 'finance_operator') {
      allowedRoles.add('client_service');
      allowedRoles.add('accounting_operator');
      allowedRoles.add('invoice_operator');
      allowedRoles.add('finance_operator');
    }
  }
  if (!allowedRoles.has(actorRole)
    || (!definition.responsibilityRoles.includes(actorRole)
      && !['enterprise_user', 'organization_admin'].includes(actorRole))) {
    throw coded('T80_WORKFLOW_ACTOR_ROLE_FORBIDDEN', 403);
  }
  return {
    actorType: 'human',
    userId: requiredText(
      context.actorUserId || context.actorId,
      'T80_HUMAN_USER_ID_REQUIRED',
      120
    ),
    role: actorRole,
    organizationId: trustedOrganizationId(context)
  };
}

function applyStateTransition(execution, input) {
  const runtime = runtimeFields(execution.state);
  const result = transitionTaskStateV2(execution.state, input);
  execution.state = preserveRuntimeState(runtime, result.state);
}

function preserveRuntimeState(source, coreState) {
  return {
    ...coreState,
    exceptionTags: clone(source.exceptionTags || []),
    timeline: clone(source.timeline || []),
    attempt: Number(source.attempt || 1),
    reopenCount: Number(source.reopenCount || 0),
    restoreCount: Number(source.restoreCount || 0),
    responsibilityChain: clone(source.responsibilityChain || []),
    externalAuthorizationId: source.externalAuthorizationId || null,
    receiptId: source.receiptId || null,
    accountingServiceWriteId: source.accountingServiceWriteId || null,
    receiptAuthorization: clone(source.receiptAuthorization || null),
    authorizationHistory: clone(source.authorizationHistory || []),
    protectedEvidenceCycles: clone(source.protectedEvidenceCycles || []),
    ...(source.entryPayloadFingerprint
      ? { entryPayloadFingerprint: source.entryPayloadFingerprint }
      : {})
  };
}

function runtimeFields(state) {
  return {
    exceptionTags: state.exceptionTags,
    timeline: state.timeline,
    attempt: state.attempt,
    reopenCount: state.reopenCount,
    restoreCount: state.restoreCount,
    responsibilityChain: state.responsibilityChain,
    externalAuthorizationId: state.externalAuthorizationId,
    receiptId: state.receiptId,
    accountingServiceWriteId: state.accountingServiceWriteId,
    receiptAuthorization: state.receiptAuthorization,
    authorizationHistory: state.authorizationHistory,
    protectedEvidenceCycles: state.protectedEvidenceCycles,
    entryPayloadFingerprint: state.entryPayloadFingerprint
  };
}

function appendTimeline(execution, event) {
  execution.state.timeline = [
    ...execution.state.timeline,
    {
      ...event,
      actor: normalizeTimelineActor(event.actor)
    }
  ];
}

function assertCompletionEvidence(execution, definition) {
  if (definition.runtimeRequirements.externalAuthorizationRequired
    && execution.state.authorizationStatus !== 'approved') {
    throw coded('T80_EXTERNAL_AUTHORIZATION_REQUIRED');
  }
  if (definition.runtimeRequirements.accountingServiceWriteRequired
    && !execution.state.accountingServiceWriteId) {
    throw coded('T80_ACCOUNTING_SERVICE_WRITE_REQUIRED');
  }
  if (definition.runtimeRequirements.receiptRequired) {
    if (!execution.state.receiptId) throw coded('T80_RECEIPT_REQUIRED');
    if (!execution.state.execution?.receiptReviewedBy) {
      throw coded('T80_RECEIPT_REVIEW_REQUIRED');
    }
    if (definition.runtimeRequirements.externalAuthorizationRequired
      && (
        !execution.state.receiptAuthorization?.authorizationId
        || execution.state.receiptAuthorization.authorizationId
          !== execution.state.externalAuthorizationId
      )) {
      throw coded('T80_RECEIPT_AUTHORIZATION_MISMATCH');
    }
  }
}

function reviewStageFor(definition, currentStage) {
  if (definition.lifecycleType === 'periodic_service') return 'independent_review';
  if (definition.lifecycleType === 'exception') return 'rechecking';
  return currentStage;
}

function requireApprovedReview(execution) {
  if (execution.state.reviewStatus !== 'approved') throw coded('T80_REVIEW_REQUIRED');
}

function requireOwner(execution, actor) {
  if (!execution.state.owner || execution.state.owner.userId !== actor.userId) {
    throw coded('T80_OWNER_REQUIRED');
  }
}

function requireConfiguredOwnerRole(execution, definition, actor) {
  const party = requireHuman(actor);
  const roles = effectiveResponsibilityRoles(execution, definition);
  if (party.role !== roles.ownerRole) throw coded('T80_WORKFLOW_ROLE_NOT_ALLOWED');
  return party;
}

function requireIndependentReviewRole(execution, definition, actor) {
  if (actor.role === 'organization_admin') return;
  const roles = effectiveResponsibilityRoles(execution, definition);
  if (actor.role !== roles.independentReviewRole) {
    throw coded('T80_INDEPENDENT_REVIEW_ROLE_REQUIRED');
  }
}

function requireWorkflowRole(definition, actor) {
  if (actor.role === 'organization_admin') return;
  if (!definition.responsibilityRoles.includes(actor.role)) {
    throw coded('T80_WORKFLOW_ROLE_NOT_ALLOWED');
  }
}

function effectiveResponsibilityRoles(execution, definition) {
  const configured = execution.configurationSnapshot?.responsibilityRoles || {};
  return {
    ownerRole: configured.ownerRole || definition.responsibilityRoles[0],
    independentReviewRole: configured.independentReviewRole
      || (definition.responsibilityRoles.includes('reviewer')
        ? 'reviewer'
        : 'organization_admin')
  };
}

function assertStatus(execution, expected, code) {
  if (execution.state.mainStatus !== expected) throw coded(code);
}

function assertActive(execution) {
  if (['completed', 'archived', 'terminated'].includes(execution.state.mainStatus)) {
    throw coded('T80_WORKFLOW_TERMINAL');
  }
}

function assertNotTerminal(execution) {
  if (['completed', 'archived', 'terminated'].includes(execution.state.mainStatus)) {
    throw coded('T80_WORKFLOW_TERMINAL');
  }
}

function protectedCycleResetPatch(state, definition) {
  const accountingServiceWriteId = immutableAccountingServiceWriteId(state);
  return {
    businessStage: definition.initialBusinessStage,
    reviewStatus: 'not_started',
    review: null,
    authorizationStatus: definition.runtimeRequirements.externalAuthorizationRequired
      ? 'pending'
      : 'not_required',
    authorization: null,
    executionMode: 'human_operation',
    execution: definition.runtimeRequirements.accountingServiceWriteRequired
      && accountingServiceWriteId
      ? {
          executedBy: null,
          receiptReviewedBy: null,
          providerId: '',
          providerValidated: false,
          accountingServiceWriteId
        }
      : null
  };
}

function protectedEvidenceCycleRecord(state, archivedAt, trigger) {
  return {
    cycleNumber: Number(state.protectedEvidenceCycles?.length || 0) + 1,
    attempt: Number(state.attempt || 1),
    trigger,
    archivedAt,
    priorMainStatus: state.mainStatus,
    reviewStatus: state.reviewStatus,
    review: clone(state.review || null),
    authorizationStatus: state.authorizationStatus,
    authorization: clone(state.authorization || null),
    execution: clone(state.execution || null),
    externalAuthorizationId: state.externalAuthorizationId || null,
    receiptId: state.receiptId || null,
    accountingServiceWriteId: immutableAccountingServiceWriteId(state) || null,
    receiptAuthorization: clone(state.receiptAuthorization || null),
    evidence: clone(state.evidence || [])
  };
}

function finalizeProtectedCycleReset(state, definition, archivedCycle) {
  const accountingServiceWriteId = definition.runtimeRequirements.accountingServiceWriteRequired
    ? archivedCycle.accountingServiceWriteId || null
    : null;
  state.protectedEvidenceCycles = [
    ...(state.protectedEvidenceCycles || []),
    archivedCycle
  ];
  state.externalAuthorizationId = null;
  state.receiptId = null;
  state.receiptAuthorization = null;
  state.accountingServiceWriteId = accountingServiceWriteId;
}

function immutableAccountingServiceWriteId(state) {
  return state.accountingServiceWriteId
    || state.execution?.accountingServiceWriteId
    || '';
}

function isArchivedProtectedIdentifier(state, field, identifier) {
  if (!identifier) return false;
  if ((state.protectedEvidenceCycles || []).some(
    (cycle) => cycle?.[field] === identifier
  )) return true;
  return field === 'externalAuthorizationId'
    && (state.authorizationHistory || []).some(
      (entry) => entry?.externalAuthorizationId === identifier
    );
}

function isAuthorizationExpiredAt(state, timestamp) {
  if (state.authorizationStatus !== 'approved') return false;
  const validUntil = Date.parse(state.authorization?.validUntil || '');
  const instant = Date.parse(timestamp || '');
  return Number.isFinite(validUntil)
    && Number.isFinite(instant)
    && validUntil <= instant;
}

function authorizationHistoryRecord(state, archivedAt, reason) {
  return {
    externalAuthorizationId: state.externalAuthorizationId || null,
    previousAuthorizationStatus: state.authorizationStatus,
    authorizationStatus: 'expired',
    authorization: clone(state.authorization || null),
    archivedAt,
    reason
  };
}

function expiredAuthorizationForInterruption(state, timestamp, reason) {
  if (state.receiptId || !isAuthorizationExpiredAt(state, timestamp)) return null;
  return authorizationHistoryRecord(state, timestamp, reason);
}

function finalizeExpiredAuthorization(state, expiredAuthorization) {
  if (!expiredAuthorization) return;
  state.authorizationHistory = [
    ...(state.authorizationHistory || []),
    expiredAuthorization
  ];
  state.externalAuthorizationId = null;
  state.receiptAuthorization = null;
}

function protectedEvidenceReferenceTime(state, timestamp) {
  const recordedAt = state.receiptAuthorization?.recordedAt;
  return Number.isFinite(Date.parse(recordedAt || '')) ? recordedAt : timestamp;
}

function assertProtectedWriteStatus(execution) {
  if (execution.state.mainStatus !== 'processing') {
    throw coded('T80_PROTECTED_ACTION_STATUS_CONFLICT', 409);
  }
}

function sameRecordedActor(recorded, actor) {
  return Boolean(
    recorded
    && actor
    && recorded.actorType === actor.actorType
    && recorded.userId === actor.userId
    && recorded.role === actor.role
  );
}

function requireHuman(actor) {
  if (!actor || actor.actorType !== 'human') throw coded('T80_HUMAN_ACTOR_REQUIRED');
  return {
    actorType: 'human',
    userId: requiredText(actor.userId, 'T80_HUMAN_USER_ID_REQUIRED', 120),
    role: requiredText(actor.role, 'T80_HUMAN_ROLE_REQUIRED', 120),
    organizationId: cleanText(actor.organizationId || '', 120)
  };
}

function normalizeTimelineActor(actor) {
  if (!actor || !['human', 'system', 'service'].includes(actor.actorType)) {
    throw coded('T80_TIMELINE_ACTOR_REQUIRED');
  }
  return {
    actorType: actor.actorType,
    userId: requiredText(actor.userId, 'T80_TIMELINE_ACTOR_ID_REQUIRED', 120),
    role: requiredText(actor.role, 'T80_TIMELINE_ACTOR_ROLE_REQUIRED', 120)
  };
}

function evidence(resourceType, resourceId, version = 1) {
  return { resourceType, resourceId, version };
}

function bindTrustedT80ExecutionStore(execution, store) {
  if (execution && typeof execution === 'object' && store && typeof store === 'object') {
    TRUSTED_T80_EXECUTION_STORES.set(execution, store);
  }
  return execution;
}

function requireTrustedT80ReceiptEvidence(execution, receiptId, actor, {
  action,
  timestamp,
  replay = false
} = {}) {
  const store = TRUSTED_T80_EXECUTION_STORES.get(execution);
  const records = Array.isArray(store?.executionEvidenceRecords)
    ? store.executionEvidenceRecords
    : [];
  const matchingIds = records.filter((item) => item?.id === receiptId);
  if (matchingIds.length !== 1) {
    throw coded(
      matchingIds.length > 1
        ? 'T80_RECEIPT_EVIDENCE_CONFLICT'
        : 'T80_RECEIPT_EVIDENCE_NOT_FOUND',
      409
    );
  }
  const evidenceRecord = matchingIds[0];
  const taskScopeId = execution.taxTaskId || execution.id;
  if (evidenceRecord.organizationId !== execution.organizationId
    || evidenceRecord.enterpriseId !== execution.enterpriseId
    || evidenceRecord.taskId !== taskScopeId
    || (evidenceRecord.businessId && evidenceRecord.businessId !== taskScopeId)) {
    throw coded('T80_RECEIPT_EVIDENCE_NOT_FOUND', 409);
  }
  const expectedOperatorUserId = action === 'review_receipt'
    ? execution.state.execution?.executedBy?.userId
    : actor.userId;
  if (!expectedOperatorUserId
    || evidenceRecord.operatorUserId !== expectedOperatorUserId
    || evidenceRecord.businessResult !== 'succeeded'
    || evidenceRecord.legalEffect !== true
    || (evidenceRecord.manualAttested !== true && evidenceRecord.providerVerified !== true)
    || !Number.isInteger(Number(evidenceRecord.version))
    || Number(evidenceRecord.version) < 1) {
    throw coded('T80_RECEIPT_EVIDENCE_INVALID', 409);
  }
  const receiptFileRefs = Array.isArray(evidenceRecord.receiptFileRefs)
    ? evidenceRecord.receiptFileRefs.filter((item) => cleanText(item, 500))
    : [];
  const hasProviderProof = evidenceRecord.providerVerified === true
    && Boolean(cleanText(
      evidenceRecord.providerResponseHash
        || evidenceRecord.providerRequestId
        || evidenceRecord.providerCallbackId,
      500
    ));
  if (!receiptFileRefs.length && !hasProviderProof) {
    throw coded('T80_RECEIPT_EVIDENCE_INVALID', 409);
  }

  const executedAt = Date.parse(evidenceRecord.executedAt || '');
  const createdAt = Date.parse(evidenceRecord.createdAt || '');
  const updatedAt = Date.parse(evidenceRecord.updatedAt || '');
  const actionAt = Date.parse(timestamp || '');
  if (!Number.isFinite(executedAt)
    || !Number.isFinite(createdAt)
    || !Number.isFinite(updatedAt)
    || !Number.isFinite(actionAt)
    || executedAt > actionAt
    || createdAt > actionAt
    || updatedAt > actionAt
    || createdAt > updatedAt
    || executedAt > updatedAt) {
    throw coded('T80_RECEIPT_EVIDENCE_TIME_INVALID', 409);
  }
  const businessType = normalizeReceiptBusinessType(evidenceRecord.businessType);
  if (!allowedT80ReceiptBusinessTypes(execution.workflowId).includes(businessType)
    || !EXECUTION_EVIDENCE_RECEIPT_RULES[businessType]) {
    throw coded('T80_RECEIPT_EVIDENCE_INVALID', 409);
  }
  try {
    assertExecutionEvidenceReceipt(evidenceRecord, { requireComplete: true });
  } catch {
    throw coded('T80_RECEIPT_EVIDENCE_INVALID', 409);
  }
  const evidencePeriod = cleanText(
    evidenceRecord.receiptSummary?.period
      || evidenceRecord.receipt_summary?.period,
    7
  );
  if (['bookkeeping', 'tax_filing'].includes(businessType)
    && evidencePeriod !== execution.businessPeriod) {
    throw coded('T80_RECEIPT_EVIDENCE_PERIOD_MISMATCH', 409);
  }

  if (execution.state.authorizationStatus === 'approved'
    || execution.state.externalAuthorizationId) {
    const authorizationId = cleanText(
      evidenceRecord.receiptSummary?.authorizationId
        || evidenceRecord.receiptSummary?.authorization_id
        || evidenceRecord.receipt_summary?.authorizationId
        || evidenceRecord.receipt_summary?.authorization_id,
      180
    );
    if (!authorizationId || authorizationId !== execution.state.externalAuthorizationId) {
      throw coded('T80_RECEIPT_AUTHORIZATION_MISMATCH', 409);
    }
    const authorizedAt = Date.parse(execution.state.authorization?.authorizedAt || '');
    const validUntil = Date.parse(execution.state.authorization?.validUntil || '');
    if (!Number.isFinite(authorizedAt)
      || !Number.isFinite(validUntil)
      || executedAt < authorizedAt
      || executedAt > validUntil) {
      throw coded('T80_RECEIPT_AUTHORIZATION_MISMATCH', 409);
    }
  }

  const reviewStatus = cleanText(evidenceRecord.reviewStatus, 40);
  if (action === 'record_receipt') {
    const approvedReplay = replay
      && reviewStatus === 'approved'
      && evidenceRecord.reviewerUserId
      && execution.state.execution?.receiptReviewedBy?.userId
        === evidenceRecord.reviewerUserId;
    if (!['uploaded', 'reviewing'].includes(reviewStatus) && !approvedReplay) {
      throw coded('T80_RECEIPT_EVIDENCE_STATUS_CONFLICT', 409);
    }
  } else if (action === 'review_receipt') {
    const approvedReplay = replay
      && reviewStatus === 'approved'
      && evidenceRecord.reviewerUserId === actor.userId;
    if (!['uploaded', 'reviewing'].includes(reviewStatus) && !approvedReplay) {
      throw coded('T80_RECEIPT_EVIDENCE_STATUS_CONFLICT', 409);
    }
  }
  return evidenceRecord;
}

function allowedT80ReceiptBusinessTypes(workflowId) {
  return ({
    customer_acceptance_handover: ['customer_handover'],
    invoice_application_review: ['invoice', 'invoice_verification'],
    bookkeeping_review_posting: ['bookkeeping'],
    filing_authorization_receipt: ['tax_filing'],
    employee_departure_transfer: ['responsibility_transfer'],
    customer_pause_termination_archive: ['service_archive']
  })[workflowId] || [];
}

function approveTrustedT80ReceiptEvidence(evidenceRecord, reviewer, timestamp) {
  evidenceRecord.reviewerUserId = reviewer.userId;
  evidenceRecord.reviewedAt = timestamp;
  evidenceRecord.reviewStatus = 'approved';
  evidenceRecord.failureReason = '';
  evidenceRecord.version = Number(evidenceRecord.version) + 1;
  evidenceRecord.updatedAt = timestamp;
}

function mergeEvidence(current, additions) {
  const values = [...(current || []), ...(additions || [])];
  return values.filter((item, index) => values.findIndex(
    (candidate) => candidate.resourceType === item.resourceType
      && candidate.resourceId === item.resourceId
      && candidate.version === item.version
  ) === index);
}

function resolvePlatformBaseVersions(content) {
  const workflowVersionId = cleanText(content?.platformWorkflowVersionId, 160);
  const agentConfigVersionId = cleanText(content?.platformAgentConfigVersionId, 160);
  const pair = requirePlatformTemplateVersionPair(
    workflowVersionId,
    agentConfigVersionId
  );
  return {
    workflowVersionId,
    agentConfigVersionId,
    workflowDefinitions: pair.workflowVersion.definitions,
    agentDefinitions: pair.agentConfigVersion.definitions
  };
}

function requirePinnedSnapshotDefinitions(snapshot, {
  workflowId,
  agentId
} = {}) {
  if (!snapshot || typeof snapshot !== 'object') {
    throw coded('T80_CONFIGURATION_SNAPSHOT_REQUIRED', 409);
  }
  const workflowVersionId = cleanText(snapshot.workflowVersionId, 160);
  const agentConfigVersionId = cleanText(snapshot.agentConfigVersionId, 160);
  const pair = requirePlatformTemplateVersionPair(
    workflowVersionId,
    agentConfigVersionId
  );
  const pinnedWorkflowId = cleanText(snapshot.workflowId, 180);
  const expectedWorkflowId = cleanText(workflowId, 180);
  if (!pinnedWorkflowId
    || (expectedWorkflowId && pinnedWorkflowId !== expectedWorkflowId)) {
    throw coded('T80_WORKFLOW_VERSION_MISMATCH', 409);
  }
  const workflowDefinition = pair.workflowVersion.byId[pinnedWorkflowId];
  if (!workflowDefinition) throw coded('T80_STANDARD_WORKFLOW_NOT_FOUND');

  const pinnedAgentId = cleanText(snapshot.agentId, 180);
  const expectedAgentId = cleanText(agentId, 180);
  if (!pinnedAgentId || (expectedAgentId && pinnedAgentId !== expectedAgentId)) {
    throw coded('T80_AGENT_CONFIG_VERSION_MISMATCH', 409);
  }
  const agentDefinition = pair.agentConfigVersion.byId[pinnedAgentId];
  if (!agentDefinition) throw coded('T80_DEFAULT_AGENT_NOT_FOUND');
  assertAgentWorkflowAllowed(agentDefinition, workflowDefinition);
  return { workflowDefinition, agentDefinition };
}

function assertTaskExecutionSnapshotConsistency(task, execution) {
  if (execution.taxTaskId && execution.taxTaskId !== task.id) {
    throw coded('T80_TASK_EXECUTION_SNAPSHOT_MISMATCH', 409);
  }
  if (execution.organizationId !== task.organizationId
    || execution.enterpriseId !== task.enterpriseId) {
    throw coded('T80_TASK_EXECUTION_SNAPSHOT_MISMATCH', 409);
  }
  requirePinnedSnapshotDefinitions(task.configurationSnapshot, {
    workflowId: execution.workflowId,
    agentId: execution.agentId
  });
  requirePinnedSnapshotDefinitions(execution.configurationSnapshot, {
    workflowId: execution.workflowId,
    agentId: execution.agentId
  });
  if (stableJson(task.configurationSnapshot)
    !== stableJson(execution.configurationSnapshot)) {
    throw coded('T80_TASK_EXECUTION_SNAPSHOT_MISMATCH', 409);
  }
}

function requireWorkflowVersion(versionId) {
  const resolved = WORKFLOW_VERSION_REGISTRY[cleanText(versionId, 160)];
  if (!resolved) throw coded('T80_WORKFLOW_VERSION_NOT_SUPPORTED', 409);
  return resolved;
}

function requireAgentConfigVersion(versionId) {
  const resolved = AGENT_CONFIG_VERSION_REGISTRY[cleanText(versionId, 160)];
  if (!resolved) throw coded('T80_AGENT_CONFIG_VERSION_NOT_SUPPORTED', 409);
  return resolved;
}

function requirePlatformTemplateVersionPair(workflowVersionId, agentConfigVersionId) {
  requireWorkflowVersion(workflowVersionId);
  requireAgentConfigVersion(agentConfigVersionId);
  const resolved = PLATFORM_TEMPLATE_VERSION_PAIR_REGISTRY[
    `${workflowVersionId}::${agentConfigVersionId}`
  ];
  if (!resolved) throw coded('T80_PLATFORM_TEMPLATE_VERSION_NOT_SUPPORTED', 409);
  return resolved;
}

function requireWorkflow(id, versionId) {
  const definition = requireWorkflowVersion(versionId).byId[String(id || '')];
  if (!definition) throw coded('T80_STANDARD_WORKFLOW_NOT_FOUND');
  return definition;
}

function requireAgent(id, versionId) {
  const definition = requireAgentConfigVersion(versionId).byId[String(id || '')];
  if (!definition) throw coded('T80_DEFAULT_AGENT_NOT_FOUND');
  return definition;
}

function assertAgentWorkflowAllowed(agentDefinition, workflowDefinition) {
  if (!agentDefinition.workflowIds.includes(workflowDefinition.id)) {
    throw coded('T80_AGENT_WORKFLOW_NOT_ALLOWED');
  }
}

function trustedOrganizationId(context) {
  return requiredText(
    context?.organizationId,
    'T80_TRUSTED_ORGANIZATION_REQUIRED',
    120
  );
}

function normalizedStringList(value, limit) {
  if (!Array.isArray(value)) throw coded('T80_LIST_VALUE_REQUIRED');
  return unique(value.map((item) => requiredText(item, 'T80_LIST_ITEM_REQUIRED', 180)))
    .slice(0, limit);
}

function appendAudit(store, context, action, resourceType, resourceId, details, createdAt = now()) {
  store.auditLogs = Array.isArray(store.auditLogs) ? store.auditLogs : [];
  store.auditLogs.unshift({
    id: `audit_${crypto.randomUUID()}`,
    organizationId: context.organizationId,
    tenantId: context.organizationId,
    enterpriseId: context.enterpriseId || null,
    actorUserId: context.actorUserId,
    actorId: context.actorUserId,
    action,
    resourceType,
    resourceId,
    result: 'success',
    requestId: context.requestId || '',
    details: clone(details || {}),
    createdAt
  });
}

function cleanText(value, maxLength) {
  const text = String(value || '').trim();
  if (text.length > maxLength) throw coded('T80_FIELD_TOO_LONG');
  return text;
}

function requiredText(value, code, maxLength) {
  const text = cleanText(value, maxLength);
  if (!text) throw coded(code);
  return text;
}

function unique(values) {
  return [...new Set(values)];
}

function clone(value) {
  return structuredClone(value);
}

function now() {
  return new Date().toISOString();
}

function coded(code, httpStatus = 400) {
  const error = new Error(code);
  error.code = code;
  error.httpStatus = httpStatus;
  return error;
}

function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const child of Object.values(value)) deepFreeze(child);
  return value;
}
