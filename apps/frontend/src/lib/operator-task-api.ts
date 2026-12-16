import type { BackendTaxTask } from './agency-api';
import { capacityErrorMessage, fetchWithCapacityRetry } from './capacity-fetch';
import type { OperatorHumanRevision, OperatorResultLayer } from './result-layer-types';

export type OperatorAiArtifact = {
  artifactId: string;
  organizationId?: string;
  enterpriseId: string;
  accountBookId?: string;
  agentType: string;
  businessCapabilityId?: string;
  taskId?: string;
  contentVersion?: number;
  outputType: string;
  status: string;
  title: string;
  summary: string;
  sourceRefs: Array<{ resourceType: string; resourceId: string; version?: number }>;
  targetRef?: { resourceType: string; resourceId: string } | null;
  outputPayload: Record<string, unknown>;
  humanReviewedPayload?: Record<string, unknown> | null;
  humanRevision?: OperatorHumanRevision | null;
  resultLayer?: OperatorResultLayer;
  resultLayers?: OperatorResultLayer[];
  confidenceBasisPoints: number;
  riskLevel: 'L1' | 'L2' | 'L3';
  reviewStatus: 'not_required' | 'pending_review' | 'approved' | 'rejected' | 'manual_handoff';
  reviewerId?: string;
  reviewedAt?: string | null;
  reviewComment?: string;
  linkedBusinessCommandId?: string;
  linkedApprovalRequestId?: string;
  linkedExecutionRecordId?: string;
  createdBy?: string;
  createdAt: string;
  updatedAt: string;
};

export type OperatorQueueMetrics = {
  depth: number;
  queued: number;
  running: number;
  succeeded: number;
  failed: number;
};

export type OperatorServerSnapshot = {
  artifacts: OperatorAiArtifact[];
  artifactTotal: number;
  tasks: BackendTaxTask[];
  taskTotal: number;
  queueMetrics: OperatorQueueMetrics | null;
  nativeTaskApisAvailable: boolean;
  artifactLoadFailed: boolean;
  taskLoadFailed: boolean;
  queueMetricsLoadFailed: boolean;
};

class OperatorTaskApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string
  ) {
    super(message);
  }
}

async function loadOperatorAiArtifacts(input: {
  page?: number;
  pageSize?: number;
  reviewStatus?: OperatorAiArtifact['reviewStatus'];
} = {}) {
  return request<{
    ok: boolean;
    artifacts: OperatorAiArtifact[];
    total: number;
    page: number;
    pageSize: number;
  }>('/api/ai-artifacts/list', {
    method: 'POST',
    body: { page: input.page || 1, pageSize: input.pageSize || 100, reviewStatus: input.reviewStatus }
  }, true);
}

export async function reviewOperatorAiArtifact(input: {
  artifactId: string;
  decision: 'approve' | 'reject' | 'handoff';
  comment?: string;
  modifiedOutputPayload?: Record<string, unknown>;
  modificationReason?: string;
}) {
  return request<{ ok: boolean; artifact: OperatorAiArtifact }>('/api/ai-artifacts/review', {
    method: 'POST',
    body: input
  }, false);
}

async function loadOperatorTasks(input: {
  page?: number;
  pageSize?: number;
  status?: string;
} = {}) {
  return request<{
    ok: boolean;
    tasks: BackendTaxTask[];
    total: number;
    page: number;
    pageSize: number;
  }>('/api/task-os/tasks/list', {
    method: 'POST',
    body: { page: input.page || 1, pageSize: input.pageSize || 100, status: input.status }
  }, true);
}

async function loadOperatorQueueMetrics() {
  return request<{ ok: boolean; metrics: OperatorQueueMetrics }>('/api/task-os/queue/metrics', {
    method: 'GET'
  }, true);
}

export function cancelOperatorExecution(executionAttemptId: string) {
  return request<{ ok: boolean; attempt: Record<string, unknown> }>('/api/executions/cancel', {
    method: 'POST',
    body: { executionAttemptId }
  }, false);
}

export function requireOperatorExecutionReconciliation(executionAttemptId: string, reason: string) {
  return request<{ ok: boolean; attempt: Record<string, unknown> }>('/api/executions/manual-reconciliation', {
    method: 'POST',
    body: { executionAttemptId, reason }
  }, false);
}

export function reconcileOperatorExecution(input: {
  executionAttemptId: string;
  outcome: 'succeeded' | 'failed';
  providerEvidenceReference: string;
  comment: string;
}) {
  return request<{
    ok: boolean;
    attempt: Record<string, unknown>;
    record: Record<string, unknown>;
  }>('/api/executions/reconcile', {
    method: 'POST',
    body: input
  }, false);
}

export async function loadOperatorServerSnapshot(): Promise<OperatorServerSnapshot> {
  const runtime = await loadOperatorRuntimeCapabilities().catch(() => null);
  if (runtime && !runtime.storage.toLowerCase().startsWith('postgres')) {
    return {
      artifacts: [],
      artifactTotal: 0,
      tasks: [],
      taskTotal: 0,
      queueMetrics: null,
      nativeTaskApisAvailable: false,
      artifactLoadFailed: false,
      taskLoadFailed: false,
      queueMetricsLoadFailed: false
    };
  }
  const [artifactResult, taskResult, metricsResult] = await Promise.allSettled([
    loadOperatorAiArtifacts(),
    loadOperatorTasks(),
    loadOperatorQueueMetrics()
  ]);
  return {
    artifacts: artifactResult.status === 'fulfilled' ? artifactResult.value.artifacts || [] : [],
    artifactTotal: artifactResult.status === 'fulfilled' ? Number(artifactResult.value.total || 0) : 0,
    tasks: taskResult.status === 'fulfilled' ? taskResult.value.tasks || [] : [],
    taskTotal: taskResult.status === 'fulfilled' ? Number(taskResult.value.total || 0) : 0,
    queueMetrics: metricsResult.status === 'fulfilled' ? metricsResult.value.metrics : null,
    nativeTaskApisAvailable: true,
    artifactLoadFailed: artifactResult.status === 'rejected',
    taskLoadFailed: taskResult.status === 'rejected',
    queueMetricsLoadFailed: metricsResult.status === 'rejected'
  };
}

async function loadOperatorRuntimeCapabilities() {
  return request<{ ok: boolean; storage: string }>('/api/health', { method: 'GET' }, true);
}

type RequestOptions = {
  method: 'GET' | 'POST';
  body?: Record<string, unknown>;
};

async function request<T>(path: string, options: RequestOptions, idempotent: boolean): Promise<T> {
  const response = await fetchWithCapacityRetry(path, {
    method: options.method,
    credentials: 'same-origin',
    headers: options.body
      ? { 'content-type': 'application/json', 'x-request-id': createRequestId() }
      : { 'x-request-id': createRequestId() },
    body: options.body ? JSON.stringify(removeUndefined(options.body)) : undefined
  }, { idempotent });
  const payload = await response.json().catch(() => ({})) as T & { error?: string; message?: string };
  if (!response.ok) {
    const code = payload.error || 'OPERATOR_TASK_REQUEST_FAILED';
    throw new OperatorTaskApiError(
      capacityErrorMessage(code, payload.message || operatorTaskErrorMessage(code)),
      response.status,
      code
    );
  }
  return payload;
}

function removeUndefined(input: Record<string, unknown>) {
  return Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined));
}

function createRequestId() {
  return globalThis.crypto?.randomUUID?.() || `operator-task-web-${Date.now()}`;
}

function operatorTaskErrorMessage(code: string) {
  const messages: Record<string, string> = {
    UNAUTHORIZED: '登录已失效，请重新登录。',
    PASSWORD_CHANGE_REQUIRED: '首次登录必须修改密码后才能继续。',
    PERMISSION_DENIED: '当前账号没有处理该事项的权限。',
    AI_ARTIFACT_NOT_FOUND: 'AI 建议已不存在或无权访问。',
    AI_ARTIFACT_REVIEW_NOT_ALLOWED: '当前状态不能继续审核，请刷新后查看。',
    AI_ARTIFACT_SELF_REVIEW_FORBIDDEN: '当前账号没有确认这条 AI 建议的权限。',
    STORE_VERSION_CONFLICT: '该建议已被其他人更新，请刷新后重试。',
    EXECUTION_NOT_FOUND: '执行事项已不存在或无权访问。',
    ILLEGAL_EXECUTION_TRANSITION: '当前办理状态不能执行该操作，请刷新后查看。',
    EXECUTION_CANCEL_AFTER_CALL_FORBIDDEN: '外部办理已经发起，不能直接撤销，请转人工核对。',
    RECONCILIATION_STATE_INVALID: '该事项当前不需要人工核对，请刷新后查看。',
    RECONCILIATION_OUTCOME_INVALID: '核对结果无效，请重新选择。'
  };
  return messages[code] || '事项加载失败，请刷新后重试。';
}
