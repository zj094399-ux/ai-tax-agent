import { AgencyApiError } from './agency-api';
import { fetchWithCapacityRetry } from './capacity-fetch';

export type KnowledgeSourceType =
  | 'tax_policy'
  | 'organization_sop'
  | 'customer_profile'
  | 'historical_voucher'
  | 'risk_case'
  | 'historical_communication'
  | 'service_pricing'
  | 'contract_template'
  | 'service_process'
  | 'service_knowledge';

export type KnowledgeLayer =
  | 'customer_service'
  | 'tax_professional'
  | 'agency_operations'
  | 'organization_policy'
  | 'enterprise_private';

export type KnowledgeSensitivity = 'internal' | 'sensitive' | 'highly_sensitive';

export type KnowledgeCapabilityId =
  | 'customer_service'
  | 'material_management'
  | 'bookkeeping_preparation'
  | 'invoice_processing'
  | 'filing_preparation'
  | 'review_center'
  | 'risk_monitoring'
  | 'service_coordination'
  | 'fee_management';

export type GovernedKnowledgeVersion = {
  knowledgeVersionId: string;
  knowledgeSourceId: string;
  sourceType: KnowledgeSourceType;
  scope: 'tenant' | 'enterprise';
  knowledgeLayer: KnowledgeLayer;
  region: string;
  taxTypes: string[];
  industries: string[];
  enterpriseTypes: string[];
  responsibleUserId: string;
  reviewerUserId: string;
  sensitivity: KnowledgeSensitivity;
  allowedCapabilityIds: KnowledgeCapabilityId[];
  humanConfirmationRequired: string[];
  category: string;
  title: string;
  summary: string;
  sourceUri: string;
  versionNo: number;
  versionLabel: string;
  status: 'draft' | 'published' | 'superseded' | 'deprecated';
  effectiveFrom: string | null;
  expiresAt: string | null;
  createdBy: string;
  createdAt: string;
  publishedBy: string;
  publishedAt: string | null;
};

export type GovernedKnowledgeSource = {
  knowledgeSourceId: string;
  organizationId: string;
  enterpriseId: string;
  accountBookId: string;
  sourceType: KnowledgeSourceType;
  scope: 'tenant' | 'enterprise';
  knowledgeLayer: KnowledgeLayer;
  region: string;
  taxTypes: string[];
  industries: string[];
  enterpriseTypes: string[];
  responsibleUserId: string;
  reviewerUserId: string;
  sensitivity: KnowledgeSensitivity;
  allowedCapabilityIds: KnowledgeCapabilityId[];
  humanConfirmationRequired: string[];
  category: string;
  title: string;
  status: 'draft' | 'published' | 'deprecated';
  latestVersionNo: number;
  draftVersionId: string;
  publishedVersionId: string;
  currentVersionId: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  versions: GovernedKnowledgeVersion[];
};

export type KnowledgeGovernanceInput = {
  sourceType: KnowledgeSourceType;
  scope: 'tenant' | 'enterprise';
  enterpriseId?: string;
  knowledgeLayer: KnowledgeLayer;
  region: string;
  taxTypes: string[];
  industries: string[];
  enterpriseTypes: string[];
  responsibleUserId: string;
  reviewerUserId: string;
  sensitivity: KnowledgeSensitivity;
  allowedCapabilityIds: KnowledgeCapabilityId[];
  humanConfirmationRequired: string[];
  category: string;
  title: string;
  summary: string;
  sourceUri: string;
  versionLabel?: string;
  effectiveFrom?: string;
  expiresAt?: string;
};

export function listGovernedKnowledge(input: { status?: string; enterpriseId?: string } = {}) {
  return request<{ ok: true; sources: GovernedKnowledgeSource[]; total: number }>(
    '/api/knowledge-governance/list',
    input
  );
}

export function createGovernedKnowledge(input: KnowledgeGovernanceInput) {
  return request<{ ok: true; source: GovernedKnowledgeSource; version: GovernedKnowledgeVersion }>(
    '/api/knowledge-governance/sources',
    input
  );
}

export function createGovernedKnowledgeVersion(
  knowledgeSourceId: string,
  expectedLatestVersionNo: number,
  input: KnowledgeGovernanceInput
) {
  return request<{ ok: true; source: GovernedKnowledgeSource; version: GovernedKnowledgeVersion }>(
    '/api/knowledge-governance/versions',
    { knowledgeSourceId, expectedLatestVersionNo, ...input }
  );
}

export function publishGovernedKnowledge(
  knowledgeSourceId: string,
  knowledgeVersionId: string,
  expectedLatestVersionNo: number
) {
  return request<{ ok: true; source: GovernedKnowledgeSource; version: GovernedKnowledgeVersion }>(
    '/api/knowledge-governance/publish',
    { knowledgeSourceId, knowledgeVersionId, expectedLatestVersionNo }
  );
}

export function rollbackGovernedKnowledge(
  knowledgeSourceId: string,
  knowledgeVersionId: string,
  expectedLatestVersionNo: number
) {
  return request<{ ok: true; source: GovernedKnowledgeSource; version: GovernedKnowledgeVersion }>(
    '/api/knowledge-governance/rollback',
    { knowledgeSourceId, knowledgeVersionId, expectedLatestVersionNo }
  );
}

export function deprecateGovernedKnowledge(
  knowledgeSourceId: string,
  expectedLatestVersionNo: number,
  reason: string
) {
  return request<{ ok: true; source: GovernedKnowledgeSource }>(
    '/api/knowledge-governance/deprecate',
    { knowledgeSourceId, expectedLatestVersionNo, reason }
  );
}

async function request<T>(path: string, body: Record<string, unknown>): Promise<T> {
  const response = await fetchWithCapacityRetry(path, {
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      'content-type': 'application/json',
      'x-request-id': globalThis.crypto?.randomUUID?.() || `knowledge-governance-web-${Date.now()}`
    },
    body: JSON.stringify(body)
  }, { idempotent: path.endsWith('/list') });
  const payload = await response.json().catch(() => ({})) as T & { error?: string; message?: string };
  if (!response.ok) {
    throw new AgencyApiError(
      errorMessage(payload.error, payload.message),
      response.status,
      payload.error || 'KNOWLEDGE_GOVERNANCE_REQUEST_FAILED'
    );
  }
  return payload;
}

function errorMessage(code?: string, fallback?: string) {
  const messages: Record<string, string> = {
    UNAUTHORIZED: '登录已失效，请重新登录',
    PASSWORD_CHANGE_REQUIRED: '首次登录必须修改密码后才能继续',
    PERMISSION_DENIED: '当前账号无权管理知识库',
    ENTERPRISE_NOT_FOUND: '客户不存在或无权访问',
    KNOWLEDGE_SELF_PUBLISH_FORBIDDEN: '当前账号没有发布权限',
    KNOWLEDGE_CAPABILITY_BINDING_REQUIRED: '发布前必须指定允许使用该知识的业务能力',
    KNOWLEDGE_CAPABILITY_SOURCE_TYPE_MISMATCH: '所选知识来源不能提供给当前业务能力',
    KNOWLEDGE_GLOBAL_SCOPE_FORBIDDEN: '机构知识不能发布为跨机构全局知识',
    KNOWLEDGE_SOURCE_VERSION_CONFLICT: '知识内容已被其他人员更新，请刷新后重试',
    KNOWLEDGE_ROLLBACK_NOT_ALLOWED: '当前版本不能回滚，请选择较早的已发布版本',
    KNOWLEDGE_SOURCE_NOT_FOUND: '知识不存在或当前账号无权访问',
    KNOWLEDGE_VERSION_NOT_FOUND: '知识版本不存在或已不可用'
  };
  return messages[code || ''] || fallback || '知识管理操作未完成，请检查内容后重试';
}
