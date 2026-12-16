import { AgencyApiError } from './agency-api';
import { fetchWithCapacityRetry } from './capacity-fetch';

export type PolicyTaskStatus =
  | 'pending_collection'
  | 'collection_failed'
  | 'pending_review'
  | 'no_new_evidence'
  | 'rejected'
  | 'published'
  | 'deprecated';

export type PolicyEvidence = {
  title: string;
  url: string;
  snippet: string;
  source: string;
  publishedAt?: string | null;
};

export type PolicySourceDocument = {
  sourceUrl: string;
  finalUrl: string;
  status: 'fetched' | 'failed' | 'rejected' | 'unsupported';
  errorCode: string;
  contentType: string;
  contentHash: string;
  excerpt: string;
  extractedFacts: {
    dates: string[];
    amounts: string[];
    deadlines: string[];
    scopeTerms: string[];
  };
  fetchedAt: string;
};

export type PolicyUpdateTask = {
  id: string;
  month: string;
  topic: string;
  title: string;
  query: string;
  category: string;
  region: string;
  taxTypes: string[];
  evidence: PolicyEvidence[];
  sourceDocuments?: PolicySourceDocument[];
  sourceDifference?: {
    classification: 'unchanged' | 'substantive_change' | 'unavailable';
    changedSignals: string[];
    comparedDocumentCount: number;
  };
  status: PolicyTaskStatus;
  statusLabel: string;
  version: number;
  provider?: string;
  errorCode?: string;
  collectedAt?: string;
  comparedWithTaskId?: string | null;
  reviewedAt?: string;
  reviewNote?: string;
  effectiveFrom?: string;
  expiresAt?: string;
  sourcePublishedAt?: string;
  differenceSummary?: string;
  candidateSummary?: string;
  updatedAt?: string;
  isCurrentUserCollector: boolean;
};

export type PolicyGovernanceSnapshot = {
  ok: true;
  capabilities: {
    canCollect: boolean;
    canPublish: boolean;
  };
  tasks: PolicyUpdateTask[];
};

export type PolicyReviewInput = {
  taskId: string;
  version: number;
  action: 'publish' | 'reject' | 'deprecate';
  reviewNote: string;
  region?: string;
  taxTypes?: string[];
  effectiveFrom?: string;
  expiresAt?: string;
  sourcePublishedAt?: string;
  differenceSummary?: string;
  candidateSummary?: string;
};

export function listPolicyUpdates() {
  return request<PolicyGovernanceSnapshot>('/api/policy-updates/list', {}, true);
}

export function listPlatformPolicyUpdates() {
  return request<PolicyGovernanceSnapshot>('/api/platform/policy-updates/list', {}, true);
}

export function collectPolicyUpdate(taskId: string, version: number) {
  return request<{ ok: boolean; error?: string; task: PolicyUpdateTask }>(
    '/api/policy-updates/run',
    { taskId, version },
    false
  );
}

export function reviewPolicyUpdate(input: PolicyReviewInput) {
  return request<{ ok: true; task: PolicyUpdateTask }>(
    '/api/policy-updates/review',
    input,
    false
  );
}

async function request<T>(
  path: string,
  body: Record<string, unknown>,
  idempotent: boolean
): Promise<T> {
  const response = await fetchWithCapacityRetry(path, {
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      'content-type': 'application/json',
      'x-request-id': globalThis.crypto?.randomUUID?.() || `policy-governance-${Date.now()}`
    },
    body: JSON.stringify(body)
  }, { idempotent });
  const payload = await response.json().catch(() => ({})) as T & {
    error?: string;
    message?: string;
  };
  if (!response.ok) {
    throw new AgencyApiError(
      policyErrorMessage(payload.error, payload.message),
      response.status,
      payload.error || 'POLICY_REQUEST_FAILED'
    );
  }
  return payload;
}

function policyErrorMessage(code?: string, fallback?: string) {
  const messages: Record<string, string> = {
    UNAUTHORIZED: '登录已失效，请重新登录。',
    PERMISSION_DENIED: '当前账号没有管理政策候选的权限。',
    POLICY_TASK_NOT_FOUND: '政策候选不存在或不属于当前机构。',
    POLICY_VERSION_CONFLICT: '政策候选已被其他人员更新，请刷新后重试。',
    POLICY_COLLECTION_NOT_ALLOWED: '当前状态不能重新采集，请先完成复核。',
    POLICY_REVIEW_NOT_ALLOWED: '当前政策候选不在待复核状态。',
    POLICY_SELF_REVIEW_FORBIDDEN: '当前账号没有确认发布权限。',
    POLICY_REVIEW_NOTE_REQUIRED: '请填写复核意见或停用原因。',
    POLICY_REGION_REQUIRED: '请填写政策适用地区。',
    POLICY_TAX_TYPES_REQUIRED: '请填写适用税种或业务领域。',
    POLICY_EFFECTIVE_FROM_REQUIRED: '请填写政策生效日期。',
    POLICY_DATE_INVALID: '日期格式不正确。',
    POLICY_EFFECTIVE_RANGE_INVALID: '失效日期不能早于生效日期。',
    POLICY_DIFFERENCE_REQUIRED: '请说明本次政策变化。',
    POLICY_SUMMARY_REQUIRED: '请填写经人工整理的政策摘要。',
    POLICY_OFFICIAL_SOURCE_REQUIRED: '没有找到可核验的政府官网来源，不能提交发布。',
    POLICY_SOURCE_NOT_OFFICIAL: '检索结果不是 HTTPS 政府官网，未读取原文。',
    POLICY_SOURCE_REDIRECT_NOT_OFFICIAL: '政府网页跳转到非政府域名，已停止读取。',
    POLICY_SOURCE_FETCH_FAILED: '政府官网原文读取失败，请稍后重试。',
    POLICY_SOURCE_TIMEOUT: '政府官网原文读取超时，请稍后重试。',
    POLICY_SOURCE_TOO_LARGE: '政府官网原文超过读取上限，请人工打开来源核对。',
    POLICY_SOURCE_CONTENT_TYPE_UNSUPPORTED: '政府官网来源格式暂不支持自动提取，请人工打开来源核对。',
    POLICY_SOURCE_TEXT_EMPTY: '政府官网页面没有提取到可核验正文，请人工打开来源核对。',
    SEARCH_EXECUTION_DISABLED: '联网检索尚未启用，政策候选未生成。',
    SEARCH_PROVIDER_NOT_CONFIGURED: '联网检索服务尚未配置，政策候选未生成。',
    SEARCH_PROVIDER_UNVERIFIED: '联网检索尚未通过人工验证，政策候选未生成。',
    SEARCH_PROVIDER_TIMEOUT: '联网检索超时，未生成政策候选。',
    SEARCH_PROVIDER_NO_OFFICIAL_RESULTS: '没有找到政府官网来源，政策候选未生成。'
  };
  return messages[code || ''] || fallback || '政策管理操作未完成，请检查内容后重试。';
}
