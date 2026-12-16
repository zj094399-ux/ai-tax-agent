import { capacityErrorMessage, fetchWithCapacityRetry } from './capacity-fetch';

export type T80ResponsibilityRoles = {
  ownerRole: string;
  independentReviewRole: string;
};

export type T80WorkflowOverride = {
  responsibilityRoles?: T80ResponsibilityRoles;
  reminderFrequency?: 'none' | 'daily' | 'every_2_days' | 'weekly';
  serviceDeadlineDays?: number;
  notificationChannels?: Array<'in_app' | 'wecom' | 'dingtalk' | 'feishu' | 'email'>;
  lowRiskNodes?: string[];
};

export type T80AgentOverride = {
  organizationKnowledgeIds?: string[];
  callQuota?: number;
};

export type T80ProtectedControls = {
  independentReview: true;
  accountingServiceOnly: true;
  externalExecutionAuthorization: true;
  receiptReview: true;
  auditTrail: true;
  noSelfReview: true;
  highRiskHumanConfirmation: true;
  tenantIsolation: true;
};

export type T80WorkflowConfiguration = {
  id: string;
  name: string;
  objective: string;
  scope: string;
  workflowVersionId: string;
  lifecycleType: string;
  initialBusinessStage: string;
  defaultAgentId: string;
  initiatorRoles: string[];
  triggerConditions: string[];
  requiredMaterials: string[];
  completenessRules: string[];
  responsibilityRoles: T80ResponsibilityRoles;
  allowedResponsibilityRoles?: string[];
  mainStatuses: string[];
  waitingReasons: string[];
  exceptionTags: string[];
  humanReviewPoints: string[];
  independentReviewPoints: string[];
  externalAuthorization: {
    required: boolean;
    rule: string;
  };
  receiptRequirements: string[];
  configurableLowRiskNodes: string[];
  protectedControls: T80ProtectedControls;
  auditFields: string[];
  effectiveAt: string;
  rollbackPolicy: string;
  tenantAdjustments: T80WorkflowOverride;
  reminderFrequency: NonNullable<T80WorkflowOverride['reminderFrequency']>;
  serviceDeadlineDays: number;
  notificationChannels: NonNullable<T80WorkflowOverride['notificationChannels']>;
  lowRiskNodes: string[];
};

export type T80AgentReadiness =
  | 'available_for_safe_preparation'
  | 'safely_disabled_pending_published_knowledge'
  | 'safely_disabled_pending_call_quota'
  | 'safely_disabled_pending_supplier_budget';

export type T80AgentConfiguration = {
  id: string;
  name: string;
  capabilityId: string;
  configurationVersionId: string;
  responsibilityMode: 'human_accountable';
  aiCanBeResponsibleParty: false;
  organizationScope: 'authenticated_tenant_only';
  enterpriseScope: 'authorized_enterprises_only';
  knowledgeScope: string[];
  workflowIds: string[];
  toolPermissions: Array<{
    id: string;
    allowedRoles: string[];
    highRisk: boolean;
    requiresHumanConfirmation: boolean;
    auditRequired: true;
    failureMode: string;
  }>;
  confidenceThresholdBasisPoints: number;
  handoffConditions: string[];
  platformCallQuotaUpperLimit: number;
  defaultCallQuota: number;
  supplierBudgetCents: number;
  defaultResponsibleRole: string;
  independentReviewRole: string;
  allowedActions: string[];
  prohibitedActions: string[];
  organizationKnowledgeIds: string[];
  callQuota: number;
  readiness: T80AgentReadiness;
  knowledgeVersionIds: string[];
  rollbackPolicy: string;
};

export type T80ConfigurationRelease = {
  configurationVersionId: string;
  releaseNumber: number;
  platformWorkflowVersionId: string;
  platformAgentConfigVersionId: string;
  reason: string;
  publishedAt: string;
  publishedBy: string;
  rolledBackFromVersionId: string | null;
  rolledBackToVersionId: string | null;
};

export type T80EditableField =
  | keyof T80WorkflowOverride
  | keyof T80AgentOverride;

export type T80ProtectedField =
  | 'protectedControls'
  | 'humanReviewPoints'
  | 'independentReviewPoints'
  | 'externalAuthorization'
  | 'receiptRequirements'
  | 'auditFields'
  | 'accountingServiceOnly'
  | 'noSelfReview'
  | 'tenantIsolation';

export type T80TenantConfiguration = {
  organizationId: string;
  source: 'platform_inherited' | 'tenant_published';
  status: 'inherited' | 'draft' | 'published';
  version: number;
  configurationVersionId: string;
  workflowVersionId: string;
  agentConfigVersionId: string;
  workflowOverrides: Record<string, T80WorkflowOverride>;
  agentOverrides: Record<string, T80AgentOverride>;
  workflows: T80WorkflowConfiguration[];
  agents: T80AgentConfiguration[];
  editableFields: T80EditableField[];
  protectedFields: T80ProtectedField[];
  releaseHistory: T80ConfigurationRelease[];
  rolledBackFromVersionId: string | null;
  rolledBackToVersionId: string | null;
  initializedAt: string;
  updatedAt: string;
};

export type T80ConfigurationDraftInput = {
  expectedVersion: number;
  workflowOverrides: Record<string, T80WorkflowOverride>;
  agentOverrides: Record<string, T80AgentOverride>;
};

export class T80ConfigurationApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
    readonly details?: unknown
  ) {
    super(message);
    this.name = 'T80ConfigurationApiError';
  }
}

export function listT80Configuration() {
  return request<{ ok: true; configuration: T80TenantConfiguration }>(
    '/api/t80/configuration/list',
    {},
    true
  );
}

export function saveT80ConfigurationDraft(input: T80ConfigurationDraftInput) {
  return request<{ ok: true; configuration: T80TenantConfiguration }>(
    '/api/t80/configuration/save-draft',
    input
  );
}

export function publishT80Configuration(input: {
  expectedVersion: number;
  reason: string;
}) {
  return request<{ ok: true; configuration: T80TenantConfiguration }>(
    '/api/t80/configuration/publish',
    input
  );
}

export function rollbackT80Configuration(input: {
  expectedVersion: number;
  targetVersionId: string;
  reason: string;
}) {
  return request<{ ok: true; configuration: T80TenantConfiguration }>(
    '/api/t80/configuration/rollback',
    input
  );
}

export function isT80ConfigurationConflict(error: unknown): error is T80ConfigurationApiError {
  return error instanceof T80ConfigurationApiError
    && (error.status === 409 || error.code === 'T80_CONFIGURATION_VERSION_CONFLICT');
}

export function isT80ConfigurationForbidden(error: unknown): error is T80ConfigurationApiError {
  return error instanceof T80ConfigurationApiError
    && (error.status === 403
      || error.code === 'PERMISSION_DENIED'
      || error.code === 'T80_CONFIGURATION_PERMISSION_DENIED');
}

async function request<T>(
  path: string,
  body: object,
  idempotent = false
): Promise<T> {
  const response = await fetchWithCapacityRetry(path, {
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      'content-type': 'application/json',
      'x-request-id': globalThis.crypto?.randomUUID?.() || `t80-configuration-web-${Date.now()}`
    },
    body: JSON.stringify(body)
  }, { idempotent });
  const payload = await response.json().catch(() => ({})) as T & {
    error?: string;
    message?: string;
    details?: unknown;
  };
  if (!response.ok) {
    const code = payload.error || 'T80_CONFIGURATION_REQUEST_FAILED';
    throw new T80ConfigurationApiError(
      t80ConfigurationErrorMessage(code, payload.message),
      response.status,
      code,
      payload.details
    );
  }
  return payload;
}

function t80ConfigurationErrorMessage(code: string, fallback?: string) {
  const messages: Record<string, string> = {
    UNAUTHORIZED: '登录已失效，请重新登录。',
    PASSWORD_CHANGE_REQUIRED: '首次登录必须修改密码后才能继续。',
    PERMISSION_DENIED: '当前账号无权管理标准配置。',
    T80_CONFIGURATION_PERMISSION_DENIED: '当前账号无权管理标准配置。',
    T80_CONFIGURATION_VERSION_CONFLICT: '配置已被其他人员更新，将刷新到最新版本。',
    T80_PROTECTED_CONFIGURATION_FIELD: '提交内容包含平台受保护字段，已安全拒绝。',
    T80_SELF_REVIEW_CONFIGURATION_FORBIDDEN: '当前确认角色设置无效。',
    T80_RESPONSIBILITY_ROLE_NOT_ALLOWED: '所选责任角色不在该流程允许范围内。',
    T80_REMINDER_FREQUENCY_INVALID: '提醒频率不在允许范围内。',
    T80_SERVICE_DEADLINE_INVALID: '服务期限必须是 1 至 90 天的整数。',
    T80_NOTIFICATION_CHANNEL_INVALID: '至少选择一种允许的通知方式。',
    T80_LOW_RISK_NODE_NOT_ALLOWED: '所选内部提醒动作不在该服务允许范围内。',
    T80_AGENT_QUOTA_INVALID: '调用额度必须是大于或等于 0 的整数。',
    T80_AGENT_QUOTA_EXCEEDS_PLATFORM_LIMIT: '调用额度不能超过平台上限。',
    T80_AGENT_KNOWLEDGE_NOT_AVAILABLE: '所选机构知识未发布、已失效或不属于当前机构及能力范围。',
    T80_CONFIGURATION_DRAFT_REQUIRED: '请先保存草稿，再发布配置。',
    T80_CONFIGURATION_PUBLISH_REASON_REQUIRED: '请填写发布说明。',
    T80_CONFIGURATION_ROLLBACK_TARGET_REQUIRED: '请选择要恢复的历史版本。',
    T80_CONFIGURATION_ROLLBACK_TARGET_NOT_FOUND: '所选历史版本不存在，请刷新后重试。',
    T80_CONFIGURATION_ROLLBACK_TARGET_ACTIVE: '所选版本已经是当前发布版本。',
    T80_CONFIGURATION_ROLLBACK_REASON_REQUIRED: '请填写回滚说明。'
  };
  return messages[code] || capacityErrorMessage(code, fallback);
}
