import { AgencyApiError } from './agency-api';
import { fetchWithCapacityRetry } from './capacity-fetch';

export type WorkRule = {
  agentId: string;
  agentName: string;
  status: 'draft' | 'published';
  roleDefinition: string;
  triggerIntents: string[];
  workflowSteps: string[];
  reviewRules: string[];
  outputTemplate: string;
  fallbackPolicy: string;
  requiresHumanReview: boolean;
  draftVersion?: number;
  publishedVersion?: number;
  previousPublished?: WorkRule | null;
};

export type KnowledgeEntry = {
  id: string;
  seedKey?: string | null;
  topicCode?: string | null;
  organizationId?: string;
  tenantId?: string;
  enterpriseId?: string | null;
  title: string;
  summary?: string;
  answer: string;
  source: string;
  sourceTitle?: string;
  sourceType?: 'official_law' | 'official_regulation' | 'official_guidance' | 'professional_standard' | 'platform_safety_policy' | 'platform_sop';
  sourceUri?: string;
  sourceLocator?: string;
  keywords: string[];
  category: string;
  knowledgeType?: string;
  questionPatterns?: string[];
  domain?: string;
  regions?: string[];
  taxTypes?: string[];
  industries?: string[];
  enterpriseTypes?: string[];
  accountingFrameworks?: string[];
  effectiveFrom?: string;
  expiresAt?: string | null;
  allowedCapabilityIds?: string[];
  humanConfirmationRequired?: true;
  humanConfirmationScenarios?: string[];
  requiredMaterials?: string[];
  allowedOutputs?: string[];
  prohibitedActions?: string[];
  riskLevel?: string;
  responsibleRole?: string;
  handoffRole?: string;
  sourceStatus?: string;
  sourceCheckedAt?: string | null;
  reviewDueAt?: string | null;
  conflictPriority?: string;
  missingFactResponse?: string;
  changeSummary?: string;
  scope: 'global' | 'tenant' | 'enterprise';
  status: 'draft' | 'pending_review' | 'pending_professional_review' | 'pending_independent_review' | 'approved' | 'published';
  version: number;
  contentVersion?: number;
  knowledgeVersionId?: string;
  previousVersionId?: string | null;
  activePublishedVersionId?: string | null;
  professionalReview?: KnowledgeReview | null;
  independentReview?: KnowledgeReview | null;
  publishedVersions?: PublishedKnowledgeVersion[];
  createdBy?: string;
  submittedBy?: string;
  publishedBy?: string;
  updatedAt: string;
};

export type KnowledgeReview = {
  reviewerUserId: string;
  approved: boolean;
  comment: string;
  reviewedAt: string;
};

export type PublishedKnowledgeVersion = Omit<KnowledgeEntry, 'publishedVersions'> & {
  publishedAt?: string;
};

export type ServiceTemplate = {
  id: string;
  name: string;
  serviceType: string;
  objective: string;
  objectiveVersion: string;
  triggerConditions: string[];
  steps: string[];
  reviewRules: string[];
  outputRequirements: string[];
  fallbackPolicy: string;
  humanReviewRequired: true;
  status: 'draft' | 'published';
  draftVersion?: number;
  publishedVersion?: number;
  previousPublished?: ServiceTemplate | null;
  custom?: boolean;
  baseTemplateId?: string | null;
};

export function listWorkRules() {
  return request<{ ok: true; workflows: WorkRule[] }>('/api/agent-workflows/list', {});
}

export function saveWorkRuleDraft(agentId: string, workflow: Partial<WorkRule>) {
  return request<{ ok: true; workflow: WorkRule }>('/api/agent-workflows/save-draft', { agentId, workflow });
}

export function validateWorkRule(agentId: string, workflow: Partial<WorkRule>) {
  return request<{ ok: boolean; workflow: WorkRule; issues: string[] }>('/api/agent-workflows/validate', { agentId, workflow });
}

export function testWorkRule(agentId: string, workflow: Partial<WorkRule>) {
  return request<{ ok: boolean; workflow: WorkRule; issues?: string[]; result?: { status: string; nextStep: string }; productionCall: false }>(
    '/api/agent-workflows/test',
    { agentId, workflow }
  );
}

export function publishWorkRule(agentId: string, workflow: Partial<WorkRule>) {
  return request<{ ok: boolean; workflow: WorkRule; issues?: string[] }>('/api/agent-workflows/publish', { agentId, workflow });
}

export function rollbackWorkRule(agentId: string) {
  return request<{ ok: boolean; workflow?: WorkRule; error?: string; message?: string }>('/api/agent-workflows/rollback', { agentId });
}

export function listKnowledge(input: { status?: string; scope?: string; enterpriseId?: string } = {}) {
  return request<{ ok: true; items: KnowledgeEntry[]; total: number }>('/api/knowledge-workflow/list', {
    page: 1,
    pageSize: 100,
    ...input
  });
}

export function createKnowledgeDraft(input: Pick<KnowledgeEntry, 'title' | 'answer' | 'source' | 'category' | 'scope'> & {
  keywords: string[];
  enterpriseId?: string;
}) {
  return request<{ ok: true; entry: KnowledgeEntry }>('/api/knowledge-workflow/drafts', input);
}

export function updateKnowledgeDraft(input: Partial<KnowledgeEntry> & { entryId: string; version: number }) {
  return request<{ ok: true; entry: KnowledgeEntry }>('/api/knowledge-workflow/update', input);
}

export function publishKnowledge(entryId: string, version: number) {
  return request<{ ok: true; entry: KnowledgeEntry }>('/api/knowledge-workflow/publish', { entryId, version });
}

export function listServiceTemplates() {
  return request<{ ok: true; templates: ServiceTemplate[] }>('/api/platform/service-templates/list', {});
}

export function createServiceTemplate(baseTemplateId: string, name: string) {
  return request<{ ok: true; template: ServiceTemplate }>('/api/platform/service-templates/create', {
    baseTemplateId,
    name
  });
}

export function importServiceTemplates(items: Array<{ baseTemplateId: string; name: string }>) {
  return request<{ ok: true; created: ServiceTemplate[]; createdCount: number }>(
    '/api/platform/service-templates/import',
    { items }
  );
}

export function saveServiceTemplateDraft(templateId: string, template: Partial<ServiceTemplate>) {
  return request<{ ok: true; template: ServiceTemplate }>('/api/platform/service-templates/save-draft', { templateId, template });
}

export function validateServiceTemplate(templateId: string, template: Partial<ServiceTemplate>) {
  return request<{ ok: boolean; template: ServiceTemplate; issues: string[] }>('/api/platform/service-templates/validate', { templateId, template });
}

export function testServiceTemplate(templateId: string, template: Partial<ServiceTemplate>) {
  return request<{ ok: boolean; template: ServiceTemplate; issues?: string[]; result?: { status: string; nextStep: string }; productionCall: false }>(
    '/api/platform/service-templates/test',
    { templateId, template }
  );
}

export function publishServiceTemplate(templateId: string, template: Partial<ServiceTemplate>) {
  return request<{ ok: boolean; template: ServiceTemplate; issues?: string[] }>('/api/platform/service-templates/publish', { templateId, template });
}

export function rollbackServiceTemplate(templateId: string) {
  return request<{ ok: boolean; template?: ServiceTemplate; error?: string; message?: string }>(
    '/api/platform/service-templates/rollback',
    { templateId }
  );
}

export function listGlobalKnowledge() {
  return request<{ ok: true; items: KnowledgeEntry[]; total: number }>('/api/platform/global-knowledge/list', {});
}

export function createGlobalKnowledgeDraft(input: GlobalKnowledgeDraftInput) {
  return request<{ ok: true; entry: KnowledgeEntry }>('/api/platform/global-knowledge/drafts', input);
}

export function initializeGlobalKnowledgeV1() {
  return request<{
    ok: true;
    created: KnowledgeEntry[];
    createdCount: number;
    totalEntryCount: number;
    totalDomainCount: number;
    allDomainsPresent: boolean;
    publicationRequired: true;
  }>('/api/platform/global-knowledge/initialize-v1', {});
}

export function updateGlobalKnowledgeDraft(input: Partial<GlobalKnowledgeDraftInput> & { entryId: string; version: number }) {
  return request<{ ok: true; entry: KnowledgeEntry }>('/api/platform/global-knowledge/update', input);
}

export function startGlobalKnowledgeNewVersion(entryId: string, version: number, changeSummary: string) {
  return request<{ ok: true; entry: KnowledgeEntry }>('/api/platform/global-knowledge/new-version', {
    entryId,
    version,
    changeSummary
  });
}

export function submitGlobalKnowledge(entryId: string, version: number) {
  return request<{ ok: true; entry: KnowledgeEntry }>('/api/platform/global-knowledge/submit', { entryId, version });
}

export function professionallyReviewGlobalKnowledge(entryId: string, version: number, approved: boolean, comment: string) {
  return request<{ ok: true; entry: KnowledgeEntry }>('/api/platform/global-knowledge/professional-review', {
    entryId,
    version,
    approved,
    comment
  });
}

export function independentlyReviewGlobalKnowledge(entryId: string, version: number, approved: boolean, comment: string) {
  return request<{ ok: true; entry: KnowledgeEntry }>('/api/platform/global-knowledge/independent-review', {
    entryId,
    version,
    approved,
    comment
  });
}

export function publishGlobalKnowledge(entryId: string, version: number) {
  return request<{ ok: true; entry: KnowledgeEntry }>('/api/platform/global-knowledge/publish', { entryId, version });
}

export function rollbackGlobalKnowledge(entryId: string, version: number, targetVersionId: string, reason: string) {
  return request<{ ok: true; entry: KnowledgeEntry }>('/api/platform/global-knowledge/rollback', {
    entryId,
    version,
    targetVersionId,
    reason
  });
}

export type GlobalKnowledgeDraftInput = {
  seedKey?: string | null;
  topicCode?: string | null;
  domain: string;
  title: string;
  summary: string;
  answer: string;
  source: string;
  sourceTitle: string;
  sourceType: NonNullable<KnowledgeEntry['sourceType']>;
  sourceUri: string;
  sourceLocator: string;
  category: string;
  knowledgeType?: string;
  questionPatterns: string[];
  keywords: string[];
  requiredMaterials: string[];
  allowedOutputs: string[];
  prohibitedActions: string[];
  regions: string[];
  taxTypes: string[];
  industries: string[];
  enterpriseTypes: string[];
  accountingFrameworks: string[];
  effectiveFrom: string;
  expiresAt: string | null;
  allowedCapabilityIds: string[];
  humanConfirmationScenarios: string[];
  riskLevel: 'low' | 'medium' | 'high';
  responsibleRole: string;
  handoffRole: string;
  sourceStatus: 'current_pending_human_verification' | 'verified_current';
  sourceCheckedAt: string | null;
  reviewDueAt: string | null;
  conflictPriority: string;
  missingFactResponse: string;
  changeSummary: string;
};

async function request<T>(path: string, body: Record<string, unknown>): Promise<T> {
  const response = await fetchWithCapacityRetry(path, {
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      'content-type': 'application/json',
      'x-request-id': globalThis.crypto?.randomUUID?.() || `configuration-web-${Date.now()}`
    },
    body: JSON.stringify(body)
  }, { idempotent: path.endsWith('/list') || path.endsWith('/validate') || path.endsWith('/test') });
  const payload = await response.json().catch(() => ({})) as T & { error?: string; message?: string };
  if (!response.ok) {
    throw new AgencyApiError(message(payload.error, payload.message), response.status, payload.error || 'CONFIGURATION_REQUEST_FAILED');
  }
  return payload;
}

function message(code?: string, fallback?: string) {
  const messages: Record<string, string> = {
    PERMISSION_DENIED: '当前账号无权执行该操作',
    PLATFORM_PERMISSION_DENIED: '当前账号无权访问平台标准知识',
    KNOWLEDGE_SELF_PUBLISH_FORBIDDEN: '当前账号没有发布权限',
    KNOWLEDGE_SELF_REVIEW_FORBIDDEN: '编写人不能审核自己的知识版本',
    KNOWLEDGE_REVIEWER_NOT_INDEPENDENT: '当前账号没有确认权限',
    KNOWLEDGE_REVIEWS_INCOMPLETE: '必要的内容确认尚未完成',
    KNOWLEDGE_NOT_CURRENTLY_EFFECTIVE: '知识尚未生效或已经失效，不能发布',
    KNOWLEDGE_SOURCE_NOT_VERIFIED: '来源尚未完成核验，不能发布',
    KNOWLEDGE_SOURCE_CHECK_REQUIRED: '请填写有效的来源核验日期',
    KNOWLEDGE_SOURCE_REVIEW_DUE_REQUIRED: '请设置下次来源复核日期',
    KNOWLEDGE_SOURCE_REVIEW_OVERDUE: '来源已经超过复核日期，请重新核验后再发布',
    KNOWLEDGE_SEED_KEY_CONFLICT: '稳定标识已被其他知识使用',
    KNOWLEDGE_SEED_KEY_IMMUTABLE: '稳定标识建立后不可修改',
    KNOWLEDGE_SEED_KEY_MISMATCH: '稳定标识必须与知识领域和主题编码保持一致',
    REQUIRED_SEED_KEY: '请填写稳定标识',
    REQUIRED_TOPIC_CODE: '请填写主题编码',
    INVALID_SEED_KEY: '稳定标识格式应为 t79-v1:知识领域:主题编码',
    INVALID_TOPIC_CODE: '主题编码仅可使用小写英文、数字和下划线',
    REQUIRED_QUESTION_PATTERNS: '至少填写两条典型问法',
    REQUIRED_KEYWORDS: '至少填写三个检索关键词',
    REQUIRED_REQUIRED_MATERIALS: '请填写办理前必须核对的资料',
    REQUIRED_ALLOWED_OUTPUTS: '请填写允许系统输出的内容',
    REQUIRED_PROHIBITED_ACTIONS: '请填写系统禁止执行的动作',
    KNOWLEDGE_VERSION_CONFLICT: '内容已被其他人员更新，请刷新后重试',
    STORE_VERSION_CONFLICT: '配置已被其他人员更新，请刷新后重试',
    SERVICE_TEMPLATE_NAME_REQUIRED: '请填写服务流程名称',
    SERVICE_TEMPLATE_IMPORT_INVALID: '导入文件中没有可用的服务流程',
    PLATFORM_SERVICE_TEMPLATE_NOT_FOUND: '参照的服务流程不存在，请重新选择',
    NO_PREVIOUS_VERSION: '暂无可回滚的已发布版本'
  };
  return messages[code || ''] || fallback || '操作未完成，请稍后重试';
}
