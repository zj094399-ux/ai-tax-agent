import type {
  BackendTaskStateV2,
  BackendTaxTask
} from '@/lib/agency-api';
import type {
  TaskAuthorizationStatus,
  TaskBusinessStage,
  TaskExceptionStatus,
  TaskExecutionMode,
  TaskLifecycleType,
  TaskMainStatus,
  TaskReviewStatus,
  TaskWaitingReason
} from '@zhangling/api-contract/task-state-v2';

export type TaskStateTone = 'neutral' | 'current' | 'complete' | 'warning' | 'risk';

export type TaskStatePresentation = {
  projectionStatus: string;
  projectionLabel: string;
  projectionTone: TaskStateTone;
  stage: string;
  main: string;
  waiting: string;
  reviewAndAuthorization: string;
  exception: string;
  execution: string;
  owner: string;
  evidence: string;
  result: string;
  resultTone: TaskStateTone;
  primaryAction: string;
  progress: {
    steps: string[];
    currentIndex: number;
  };
};

const businessStageLabel = {
  opportunity: '商机',
  contracted: '已签约',
  acceptance_assessment: '承接评估',
  customer_profile: '客户建档',
  material_handover: '资料交接',
  in_service: '服务中',
  renewal_or_pause: '续费或暂停',
  service_terminated: '终止服务',
  handover_archived: '移交归档',
  period_plan: '当期计划',
  material_collection: '资料收集',
  material_verification: '资料核对',
  accounting_processing: '会计处理',
  independent_review: '办理前确认',
  formal_posting: '正式入账',
  filing_preparation: '申报准备',
  authorization: '办理授权',
  external_result: '等待办理结果',
  receipt_upload: '上传回执',
  receipt_review: '回执复核',
  customer_notification: '通知客户',
  archived: '归档',
  detected: '发现异常',
  assigned: '已分配',
  evidence_collection: '补充证据',
  waiting_intervention: '等待介入',
  handling: '异常处理中',
  rechecking: '复查',
  closed: '已关闭',
  reopened: '重新打开'
} satisfies Record<TaskBusinessStage, string>;

const mainStatusLabel = {
  created: '待分配',
  assigned: '已分配',
  processing: '处理中',
  reviewing: '审核中',
  completed: '事项已完成',
  archived: '已归档',
  paused: '已暂停',
  terminated: '已终止'
} satisfies Record<TaskMainStatus, string>;

const waitingReasonLabel = {
  waiting_customer_material: '等待客户补资料',
  waiting_customer_confirm: '等待客户确认',
  waiting_authorization: '等待办理授权',
  waiting_external_result: '等待外部办理结果',
  waiting_receipt: '等待上传回执',
  waiting_review: '等待客户确认',
  waiting_manual_operation: '等待人工处理'
} satisfies Record<TaskWaitingReason, string>;

const reviewStatusLabel = {
  not_started: '审核未开始',
  pending: '待客户确认',
  approved: '审核已通过',
  returned: '已退回修改',
  rejected: '审核未通过'
} satisfies Record<TaskReviewStatus, string>;

const authorizationStatusLabel = {
  not_required: '无需授权',
  pending: '待授权',
  approved: '授权有效',
  rejected: '授权未通过',
  expired: '授权已过期',
  revoked: '授权已撤销'
} satisfies Record<TaskAuthorizationStatus, string>;

const exceptionStatusLabel = {
  none: '无异常',
  warning: '存在风险提示',
  blocked: '已阻断，需人工处理',
  failed: '办理失败，需人工处理'
} satisfies Record<TaskExceptionStatus, string>;

const executionModeLabel = {
  ai_preparation: 'AI 整理准备',
  human_operation: '人工处理',
  manual_external: '人工外部办理',
  provider_sandbox: '沙箱验证',
  provider_production: '已授权外部办理',
  manual_intervention: '人工接管'
} satisfies Record<TaskExecutionMode, string>;

const waitingPrimaryAction = {
  waiting_customer_material: '通知客户补充资料',
  waiting_customer_confirm: '请客户确认办理结果',
  waiting_authorization: '发起授权确认',
  waiting_external_result: '核对外部办理结果',
  waiting_receipt: '上传办理回执',
  waiting_review: '审核本次任务',
  waiting_manual_operation: '转人工处理'
} satisfies Record<TaskWaitingReason, string>;

const stagePrimaryAction: Partial<Record<TaskBusinessStage, string>> = {
  acceptance_assessment: '完成承接评估',
  customer_profile: '核对客户档案',
  material_handover: '完成资料交接',
  material_collection: '核对资料清单',
  material_verification: '核对本期资料',
  accounting_processing: '核对会计处理内容',
  independent_review: '审核本次建议',
  formal_posting: '发起入账审批',
  filing_preparation: '核对申报准备资料',
  authorization: '发起授权确认',
  external_result: '核对外部办理结果',
  receipt_upload: '上传办理回执',
  receipt_review: '提交回执复核',
  customer_notification: '通知客户办理结果',
  evidence_collection: '补充异常依据',
  waiting_intervention: '转人工处理',
  handling: '处理当前异常',
  rechecking: '复查异常处理结果',
  reopened: '重新处理异常'
};

const progressByLifecycle = {
  customer_relationship: ['签约', '建档交接', '服务中', '续费或暂停', '移交归档'],
  periodic_service: ['资料准备', '会计处理', '办理前确认', '授权办理', '结果确认', '归档'],
  exception: ['发现异常', '补充证据', '人工处理', '复查', '关闭']
} satisfies Record<TaskLifecycleType, string[]>;

const progressGroupByStage = {
  opportunity: 0,
  contracted: 0,
  acceptance_assessment: 1,
  customer_profile: 1,
  material_handover: 1,
  in_service: 2,
  renewal_or_pause: 3,
  service_terminated: 4,
  handover_archived: 4,
  period_plan: 0,
  material_collection: 0,
  material_verification: 0,
  accounting_processing: 1,
  independent_review: 2,
  formal_posting: 3,
  filing_preparation: 3,
  authorization: 3,
  external_result: 3,
  receipt_upload: 4,
  receipt_review: 4,
  customer_notification: 5,
  archived: 5,
  detected: 0,
  assigned: 0,
  evidence_collection: 1,
  waiting_intervention: 2,
  handling: 2,
  rechecking: 3,
  closed: 4,
  reopened: 0
} satisfies Record<TaskBusinessStage, number>;

export function taskStatePresentation(task: BackendTaxTask): TaskStatePresentation | null {
  const state = usableState(task);
  if (!state) return null;
  const projectionStatus = task.stateProjectionStatus || (
    task.stateModelVersion === 'v2' ? 'v2_active' : 'legacy_unverified'
  );
  const requiresVerification = projectionStatus !== 'v2_active';
  const projection = projectionMeta(projectionStatus);
  const steps = progressByLifecycle[state.lifecycleType] || progressByLifecycle.periodic_service;
  const currentIndex = clampIndex(progressGroupByStage[state.businessStage], steps.length);
  const reviewAndAuthorization = requiresVerification
    ? '历史审核与授权未核验'
    : `${label(reviewStatusLabel, state.reviewStatus)} · ${label(authorizationStatusLabel, state.authorizationStatus)}`;
  const result = state.isFormalResult
    ? '正式结果已形成'
    : state.mainStatus === 'completed'
      ? '事项已完成 · 非正式财税结果'
      : '尚未形成正式财税结果';
  const primaryAction = state.exceptionStatus === 'blocked' || state.exceptionStatus === 'failed'
    ? '转人工处理'
    : state.waitingReason
      ? waitingPrimaryAction[state.waitingReason]
      : stagePrimaryAction[state.businessStage] || `${label(businessStageLabel, state.businessStage)}继续办理`;
  return {
    projectionStatus,
    projectionLabel: projection.label,
    projectionTone: projection.tone,
    stage: label(businessStageLabel, state.businessStage),
    main: label(mainStatusLabel, state.mainStatus),
    waiting: state.waitingReason ? label(waitingReasonLabel, state.waitingReason) : '当前无需等待',
    reviewAndAuthorization,
    exception: label(exceptionStatusLabel, state.exceptionStatus),
    execution: label(executionModeLabel, state.executionMode),
    owner: state.owner?.userId || '待分配责任人',
    evidence: state.evidence?.length ? `${state.evidence.length} 项状态依据` : '暂无状态依据',
    result,
    resultTone: state.isFormalResult ? 'complete' : state.mainStatus === 'completed' ? 'warning' : 'neutral',
    primaryAction,
    progress: { steps, currentIndex }
  };
}

export function taskPrimaryActionFromState(state: TaskStatePresentation) {
  if (state.projectionStatus !== 'v2_active') return state.projectionLabel;
  return state.primaryAction;
}

export function taskProgressFromState(taskState: TaskStatePresentation | undefined) {
  return taskState?.progress || null;
}

function usableState(task: BackendTaxTask): BackendTaskStateV2 | null {
  const state = task.stateV2;
  if (!state || typeof state !== 'object') return task.stateV2FallbackProjection || null;
  const candidate = state as Partial<BackendTaskStateV2>;
  if (!candidate.lifecycleType || !candidate.businessStage || !candidate.mainStatus) {
    return task.stateV2FallbackProjection || null;
  }
  return candidate as BackendTaskStateV2;
}

function projectionMeta(status: string): { label: string; tone: TaskStateTone } {
  if (status === 'v2_active') return { label: '状态已核验', tone: 'complete' };
  if (status === 'comparison_mismatch') return { label: '状态对照不一致', tone: 'warning' };
  if (status === 'manual_verification_required') return { label: '状态需人工核验', tone: 'risk' };
  return { label: '历史状态 · 待核验', tone: 'warning' };
}

function label(labels: Record<string, string>, value: string | null | undefined) {
  return value && labels[value] ? labels[value] : '状态待确认';
}

function clampIndex(index: number | undefined, length: number) {
  if (!Number.isInteger(index)) return 0;
  return Math.max(0, Math.min(Number(index), length - 1));
}
