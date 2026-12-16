import { capacityErrorMessage, fetchWithCapacityRetry } from './capacity-fetch';

export type AccountLifecycleState = 'active' | 'disabled' | 'pending_deletion' | 'anonymized';
export type OrganizationLifecycleState = 'active' | 'disabled' | 'frozen' | 'pending_deletion' | 'deleted';

export type LifecycleAccount = {
  id: string;
  organizationId: string;
  username: string;
  name: string;
  status: string;
  role: 'admin' | 'service' | 'customer';
  roleLabel?: string;
  enterpriseId?: string;
  roles: string[];
  lifecycle: {
    state: AccountLifecycleState;
    reason: string;
    deleteAfter: string | null;
    version: number;
  };
  responsibilities: {
    customers: number;
    tickets: number;
    businessCases: number;
    pendingApprovals: number;
  };
  updatedAt?: string;
};

export type ResponsibilityTransfer = {
  id: string;
  organizationId: string;
  sourceUserId: string;
  sourceName?: string;
  targetUserId: string;
  targetName?: string;
  status: 'pending_receiver' | 'pending_review' | 'approved' | 'applied' | 'partially_failed' | 'rejected' | 'cancelled';
  riskLevel: 'normal' | 'high';
  customerCount: number;
  openItemCount: number;
  riskReasons: string[];
  reason: string;
  initiatedBy: string;
  receiverConfirmedBy?: string | null;
  reviewedBy?: string | null;
  reviewComment?: string;
  version: number;
  createdAt: string;
  updatedAt: string;
  items: Array<{
    id: string;
    type: string;
    itemId: string;
    status: 'pending' | 'applied' | 'failed' | 'skipped';
    failureCode?: string;
  }>;
};

export type OrganizationLifecycle = {
  organizationId: string;
  name: string;
  state: OrganizationLifecycleState;
  reason: string;
  deleteAfter: string | null;
  version: number;
  protected: boolean;
  impact: {
    customers: number;
    members: number;
    openTasks: number;
  };
  updatedAt?: string;
};

export type DataExportRequest = {
  id: string;
  organizationId: string;
  requestedBy?: string;
  purpose?: string;
  scope?: string[];
  status: 'pending_approval' | 'generating' | 'ready' | 'failed' | 'expired' | 'cancelled';
  sensitivity: 'standard' | 'high';
  approvalRequired: boolean;
  reviewedBy?: string | null;
  reviewedAt?: string | null;
  reviewComment?: string;
  failureCode?: string;
  expiresAt?: string | null;
  contentSha256?: string;
  byteSize?: number;
  downloadedAt?: string | null;
  destroyedAt?: string | null;
  version?: number;
  createdAt?: string;
  updatedAt?: string;
};

export type CleanupJob = {
  id: string;
  organizationId: string;
  targetType: 'account' | 'organization' | 'export_artifact';
  targetId: string;
  status: 'pending' | 'running' | 'completed' | 'failed';
  attemptCount: number;
  itemTotal: number;
  itemCompleted: number;
  itemFailed: number;
  evidenceDigest?: string;
  failureCode?: string;
  startedAt?: string | null;
  completedAt?: string | null;
  createdAt?: string;
  updatedAt?: string;
};

export function loadLifecycleAccounts(): Promise<LifecycleAccount[]> {
  return postLifecycle<{ accounts: LifecycleAccount[] }>('/api/lifecycle/accounts/list', {})
    .then((result) => result.accounts || []);
}

export function transitionLifecycleAccount(input: {
  userId: string;
  action: 'disable' | 'restore' | 'request_deletion' | 'cancel_deletion';
  reason: string;
  version?: number;
}) {
  return postLifecycle<{ accountLifecycle: LifecycleAccount['lifecycle'] & { userId: string } }>(
    '/api/lifecycle/accounts/transition',
    input
  );
}

export function loadResponsibilityTransfers(): Promise<ResponsibilityTransfer[]> {
  return postLifecycle<{ transfers: ResponsibilityTransfer[] }>('/api/lifecycle/responsibilities/list', {})
    .then((result) => result.transfers || []);
}

export function createResponsibilityTransfer(input: {
  sourceUserId: string;
  targetUserId: string;
  reason: string;
  idempotencyKey: string;
  reverseOfBatchId?: string;
}) {
  return postLifecycle<{ transfer: ResponsibilityTransfer }>('/api/lifecycle/responsibilities/create', input);
}

export function actOnResponsibilityTransfer(input: {
  batchId: string;
  action: 'receiver_confirm' | 'review' | 'retry';
  approved?: boolean;
  comment?: string;
  version: number;
}) {
  return postLifecycle<{ transfer: ResponsibilityTransfer }>('/api/lifecycle/responsibilities/action', input);
}

export function loadOrganizationLifecycle(organizationId?: string): Promise<OrganizationLifecycle> {
  return postLifecycle<{ organizationLifecycle: OrganizationLifecycle }>(
    '/api/lifecycle/organizations/get',
    organizationId ? { organizationId } : {}
  ).then((result) => result.organizationLifecycle);
}

export function transitionOrganizationLifecycle(input: {
  organizationId: string;
  action: 'disable' | 'restore' | 'freeze' | 'request_deletion' | 'cancel_deletion';
  reason: string;
  version?: number;
}) {
  return postLifecycle<{ organizationLifecycle: OrganizationLifecycle }>(
    '/api/lifecycle/organizations/transition',
    input
  );
}

export function requestDataExport(input: {
  purpose: string;
  scope?: string[];
}) {
  return postLifecycle<{ exportRequest: DataExportRequest }>('/api/lifecycle/exports/request', input);
}

export function loadDataExports(organizationId?: string): Promise<DataExportRequest[]> {
  return postLifecycle<{ exports: DataExportRequest[] }>(
    '/api/lifecycle/exports/list',
    organizationId ? { organizationId } : {}
  ).then((result) => result.exports || []);
}

export function reviewDataExport(input: {
  requestId: string;
  approved: boolean;
  comment?: string;
}) {
  return postLifecycle<{ exportRequest: DataExportRequest }>('/api/lifecycle/exports/review', input);
}

export async function downloadDataExport(requestId: string) {
  const result = await postLifecycle<{
    fileName: string;
    mediaType: string;
    contentBase64: string;
    contentSha256: string;
    expiresAt: string;
  }>('/api/lifecycle/exports/download', { requestId });
  const binary = window.atob(result.contentBase64);
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  const url = URL.createObjectURL(new Blob([bytes], { type: result.mediaType }));
  const link = document.createElement('a');
  link.href = url;
  link.download = result.fileName;
  link.hidden = true;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
  return { contentSha256: result.contentSha256, expiresAt: result.expiresAt };
}

export function loadCleanupJobs(organizationId?: string): Promise<CleanupJob[]> {
  return postLifecycle<{ jobs: CleanupJob[] }>(
    '/api/lifecycle/cleanup/list',
    organizationId ? { organizationId } : {}
  ).then((result) => result.jobs || []);
}

export function runLifecycleCleanup(limit = 50) {
  return postLifecycle<{
    summary: { processed: number; completed: number; failed: number };
    jobs: CleanupJob[];
  }>('/api/lifecycle/cleanup/run', { limit });
}

export function retryLifecycleCleanup(organizationId: string, jobId: string) {
  return postLifecycle<{ job: CleanupJob }>('/api/lifecycle/cleanup/retry', {
    organizationId,
    jobId
  });
}

class LifecycleApiError extends Error {
  constructor(message: string, readonly status: number, readonly code: string) {
    super(message);
  }
}

async function postLifecycle<T>(path: string, body: Record<string, unknown>): Promise<T> {
  let response: Response;
  try {
    response = await fetchWithCapacityRetry(path, {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'content-type': 'application/json',
        'x-request-id': globalThis.crypto?.randomUUID?.() || `lifecycle-web-${Date.now()}`
      },
      body: JSON.stringify(body)
    }, { idempotent: false });
  } catch {
    throw new LifecycleApiError('网络连接失败，请重试。', 0, 'NETWORK_ERROR');
  }
  const payload = await response.json().catch(() => ({})) as T & {
    error?: string;
    message?: string;
  };
  if (!response.ok) {
    const code = payload.error || 'LIFECYCLE_REQUEST_FAILED';
    throw new LifecycleApiError(
      lifecycleErrorMessage(code, payload.message),
      response.status,
      code
    );
  }
  return payload;
}

function lifecycleErrorMessage(code: string, fallback?: string) {
  const messages: Record<string, string> = {
    UNAUTHORIZED: '登录已失效，请重新登录。',
    PERMISSION_DENIED: '当前账号没有执行该操作的权限。',
    ACCOUNT_RESPONSIBILITIES_REMAIN: '该账号仍有当前客户或待办，请先完成责任转移。',
    ACCOUNT_LIFECYCLE_VERSION_CONFLICT: '账号状态已变化，请刷新后重试。',
    TRANSFER_INDEPENDENT_REVIEW_REQUIRED: '高风险责任转移需要有权限的负责人再次确认。',
    TRANSFER_RECEIVER_REQUIRED: '需要由新的责任人本人确认接收。',
    TRANSFER_VERSION_CONFLICT: '责任转移状态已变化，请刷新后重试。',
    ORGANIZATION_LIFECYCLE_TRANSITION_INVALID: '机构状态不允许直接执行该操作。',
    ORGANIZATION_LIFECYCLE_VERSION_CONFLICT: '机构状态已变化，请刷新后重试。',
    PROTECTED_ORGANIZATION_LIFECYCLE: '平台超级管理员所属机构不能冻结或删除。',
    SENSITIVE_EXPORT_STORAGE_NOT_AVAILABLE: '敏感或大规模导出所需的安全存储尚未接入。',
    EXPORT_ENCRYPTION_KEY_REQUIRED: '导出加密能力尚未配置。',
    EXPORT_ARTIFACT_EXPIRED: '导出文件已过期，请重新申请。',
    CLEANUP_RETRY_NOT_ALLOWED: '只有失败的清理任务可以重试。'
  };
  return messages[code] || capacityErrorMessage(code, fallback);
}
