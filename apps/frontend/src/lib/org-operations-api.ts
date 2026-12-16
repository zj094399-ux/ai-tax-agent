import { capacityErrorMessage, fetchWithCapacityRetry } from './capacity-fetch';

const IDEMPOTENT_ORG_PATHS = new Set([
  '/api/org/operations/overview',
  '/api/agent-evaluation/metrics'
]);

export type MaterialItem = {
  code: string;
  label: string;
  status: 'missing' | 'received' | 'pending_verification' | 'rejected' | 'archived' | 'not_required';
  dueAt?: string | null;
  updatedAt?: string;
};

export type HandoverItem = {
  code: string;
  label: string;
  status: 'pending' | 'received' | 'verified' | 'rejected' | 'not_required';
  required: boolean;
  evidenceRefs: string[];
  updatedAt?: string;
};

export type CustomerLifecycleStage =
  | 'acceptance_assessment'
  | 'accepted'
  | 'profile_ready'
  | 'handover_pending'
  | 'service_ready'
  | 'service_active'
  | 'paused'
  | 'terminated'
  | 'archived';

export type CustomerLifecycle = {
  stage: CustomerLifecycleStage;
  riskLevel: 'low' | 'medium' | 'high';
  riskReason: string;
  confirmations: {
    contractConfirmed: boolean;
    feeConfirmed: boolean;
    taxProfileConfirmed: boolean;
    authorizationConfirmed: boolean;
    responsibleUserConfirmed: boolean;
  };
  handoverChecklist: HandoverItem[];
  history: Array<Record<string, unknown>>;
  updatedAt: string | null;
};

export type ServiceException = {
  id: string;
  sourceType: 'customer' | 'material' | 'task' | 'accounting' | 'filing' | 'external';
  sourceId: string;
  title: string;
  severity: 'low' | 'medium' | 'high' | 'critical';
  status: 'open' | 'assigned' | 'waiting_customer' | 'waiting_manual' | 'resolved' | 'reviewed' | 'closed';
  responsibleUserId: string | null;
  evidenceRefs: string[];
  reviewRequired: boolean;
  reviewedBy?: string;
  closedBy?: string;
  history: Array<Record<string, unknown>>;
  updatedAt?: string;
};

export type ServiceContract = {
  contractId: string;
  startAt: string;
  endAt: string;
  billingCycle: 'monthly' | 'quarterly' | 'annual';
  amountCents: number;
  status: 'draft' | 'active' | 'expired' | 'terminated';
  renewalDueAt?: string | null;
};

export type Receivable = {
  receivableId: string;
  period: string;
  amountCents: number;
  paidCents: number;
  dueAt: string;
  status: 'pending' | 'partial' | 'paid' | 'overdue' | 'void';
};

export type Payment = {
  paymentId: string;
  receivableId: string;
  amountCents: number;
  paidAt: string;
  method?: string;
  reference?: string;
};

export type OperationCustomer = {
  enterpriseId: string;
  name: string;
  status: string;
  responsibleUserId: string | null;
  responsibleUserName: string | null;
  collaboratorUserIds: string[];
  collaboratorNames: string[];
  assignmentEffectiveAt: string | null;
  operationVersion: number;
  servicePeriod: { period: string; startAt: string; endAt: string } | null;
  materialChecklist: MaterialItem[];
  materialSummary: { total: number; received: number; missing: number; rejected: number };
  serviceCadence: 'monthly' | 'quarterly' | 'annual' | 'ad_hoc';
  planStatus: 'draft' | 'collecting_materials' | 'ready' | 'processing' | 'completed' | 'archived';
  filingRequired: boolean;
  customerLifecycle: CustomerLifecycle | null;
  serviceExceptions: ServiceException[];
  dueAt: string | null;
  currentStage: string;
  blockedBy: string[];
  nextAction: string;
  openTaskCount: number;
  overdueTaskCount: number;
  riskCount: number;
  serviceContract: ServiceContract | null;
  receivable: Receivable | null;
  payments: Payment[];
  assignmentHistory: Array<Record<string, unknown>>;
};

export type OperationTeamMember = {
  userId: string;
  name: string;
  positionLabel: string;
  assignedCustomerCount: number;
  openTaskCount: number;
  overdueTaskCount: number;
  riskCount: number;
  assignedEnterpriseIds: string[];
};

export type OrganizationOperationsSnapshot = {
  organizationId: string;
  generatedAt: string;
  customers: OperationCustomer[];
  team: OperationTeamMember[];
  approvals: Array<Record<string, unknown>>;
  agentMetrics: {
    totals: { totalRuns: number; humanReviewed: number; actualCostCents: number; adopted: number; modified: number; rejected: number; handoff: number; failed: number };
    rates: { adoptionRateBasisPoints: number; modificationRateBasisPoints: number; rejectionRateBasisPoints: number; handoffRateBasisPoints: number };
    averages: { averageDurationMs: number };
    byAgentType: Record<string, number>;
  };
  metrics: {
    serviceCustomerCount: number;
    pendingTaskCount: number;
    riskCustomerCount: number;
    overdueCustomerCount: number;
    unassignedCustomerCount: number;
    pendingApprovalCount: number;
    trace: {
      customerIds: string[];
      riskCustomerIds: string[];
      overdueCustomerIds: string[];
      unassignedCustomerIds: string[];
      approvalIds: string[];
    };
  };
};

export async function loadOrganizationOperations() {
  const snapshot = await postOrgApi<Omit<OrganizationOperationsSnapshot, 'agentMetrics'>>(
    '/api/org/operations/overview',
    {}
  );
  const agentMetrics = await postOrgApi<OrganizationOperationsSnapshot['agentMetrics']>(
    '/api/agent-evaluation/metrics',
    {}
  );
  return { ...snapshot, agentMetrics };
}

export function updateEnterpriseAssignment(input: {
  enterpriseId: string;
  responsibleUserId: string;
  collaboratorUserIds: string[];
  effectiveAt: string;
  reason: string;
  version: number;
}) {
  return postOrgApi<{ enterprise: Record<string, unknown>; assignmentEvent: Record<string, unknown> }>(
    '/api/org/customers/assignment/update',
    input
  );
}

export function updateEnterpriseServiceProfile(input: {
  enterpriseId: string;
  version: number;
  servicePeriod: { period: string; startAt: string; endAt: string };
  dueAt?: string | null;
  serviceCadence: OperationCustomer['serviceCadence'];
  planStatus: OperationCustomer['planStatus'];
  filingRequired: boolean;
  materialChecklist: MaterialItem[];
}) {
  return postOrgApi<{ enterprise: Record<string, unknown> }>('/api/org/customers/service/update', input);
}

export function transitionEnterpriseCustomerLifecycle(input: {
  enterpriseId: string;
  version: number;
  nextStage: CustomerLifecycleStage;
  reason: string;
  riskLevel?: CustomerLifecycle['riskLevel'];
  riskReason?: string;
  contractConfirmed?: boolean;
  feeConfirmed?: boolean;
  taxProfileConfirmed?: boolean;
  authorizationConfirmed?: boolean;
  responsibleUserConfirmed?: boolean;
  handoverChecklist?: HandoverItem[];
}) {
  return postOrgApi<{ enterprise: Record<string, unknown>; lifecycleEvent: Record<string, unknown> }>(
    '/api/org/customers/lifecycle/transition',
    input
  );
}

export function actOnEnterpriseServiceException(input: {
  enterpriseId: string;
  version: number;
  action: 'create' | 'assign' | 'wait' | 'resolve' | 'review' | 'close' | 'reopen';
  reason: string;
  exceptionId?: string;
  sourceType?: ServiceException['sourceType'];
  sourceId?: string;
  title?: string;
  severity?: ServiceException['severity'];
  responsibleUserId?: string;
  waitingFor?: 'waiting_customer' | 'waiting_manual';
  evidenceRefs?: string[];
}) {
  return postOrgApi<{ enterprise: Record<string, unknown>; exception: ServiceException; exceptionEvent: Record<string, unknown> }>(
    '/api/org/customers/exceptions/action',
    input
  );
}

export function updateEnterpriseBillingFacts(input: {
  enterpriseId: string;
  version: number;
  serviceContract?: ServiceContract;
  receivable?: Omit<Receivable, 'paidCents'>;
  payment?: Payment;
}) {
  return postOrgApi<{ enterprise: Record<string, unknown> }>('/api/org/customers/billing/update', input);
}

class OrgOperationsApiError extends Error {
  constructor(message: string, readonly status: number, readonly code: string) {
    super(message);
  }
}

async function postOrgApi<T>(path: string, body: Record<string, unknown>): Promise<T> {
  let response: Response;
  try {
    response = await fetchWithCapacityRetry(path, {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'content-type': 'application/json',
        'x-request-id': globalThis.crypto?.randomUUID?.() || `org-web-${Date.now()}`
      },
      body: JSON.stringify(body)
    }, { idempotent: IDEMPOTENT_ORG_PATHS.has(path) });
  } catch {
    throw new OrgOperationsApiError('网络连接失败，请重试。', 0, 'NETWORK_ERROR');
  }
  const payload = await response.json().catch(() => ({})) as { error?: string; message?: string };
  if (!response.ok) {
    const code = payload.error || 'ORG_OPERATIONS_REQUEST_FAILED';
    const labels: Record<string, string> = {
      UNAUTHORIZED: '登录已失效，请重新登录。',
      ORG_OPERATIONS_ADMIN_REQUIRED: '当前账号不是机构管理员。',
      STORE_VERSION_CONFLICT: '客户资料已被其他人更新，请刷新后重试。',
      ORG_OPERATION_VERSION_CONFLICT: '客户资料已被其他人更新，请刷新后重试。',
      SERVICE_OWNER_NOT_FOUND: '负责人不属于当前机构或账号不可用。',
      SERVICE_COLLABORATOR_NOT_FOUND: '协作人员不属于当前机构或账号不可用。',
      CUSTOMER_LIFECYCLE_TRANSITION_INVALID: '客户当前阶段不能进入所选阶段，请刷新后重试。',
      CUSTOMER_SERVICE_OWNER_REQUIRED: '服务启动前必须确认负责人。',
      CUSTOMER_CONFIRMATIONS_INCOMPLETE: '服务启动前请完成合同、收费、税务、授权和责任人确认。',
      CUSTOMER_HANDOVER_INCOMPLETE: '必需交接资料尚未核验完成。',
      SERVICE_EXCEPTION_TRANSITION_INVALID: '异常状态已变化，请刷新后重试。',
      SERVICE_EXCEPTION_ASSIGN_ROLE_REQUIRED: '只有机构管理员可以分配异常负责人。',
      SERVICE_EXCEPTION_OWNER_ACTION_REQUIRED: '只有异常负责人或机构管理员可以提交处理结果。',
      SERVICE_EXCEPTION_INDEPENDENT_REVIEW_REQUIRED: '异常经办人不能复查自己的处理结果。',
      SERVICE_EXCEPTION_REVIEW_ROLE_REQUIRED: '重大异常只能由复核人员或机构管理员复查。',
      SERVICE_EXCEPTION_REVIEW_REQUIRED: '重大异常必须确认处理结果后才能关闭。',
      SERVICE_EXCEPTION_EVIDENCE_REQUIRED: '请填写本次操作的证据编号。'
    };
    throw new OrgOperationsApiError(labels[code] || capacityErrorMessage(code, payload.message), response.status, code);
  }
  return payload as T;
}
