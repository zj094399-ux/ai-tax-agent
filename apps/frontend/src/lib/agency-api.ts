import type {
  TaskAuthorizationStatus,
  TaskBusinessStage,
  TaskExceptionStatus,
  TaskExecutionMode,
  TaskLifecycleType,
  TaskMainStatus,
  TaskReviewStatus,
  TaskStateSchemaVersion,
  TaskWaitingReason
} from '@zhangling/api-contract/task-state-v2';
import { capacityErrorMessage, fetchWithCapacityRetry } from './capacity-fetch';
import type { CustomerImportRow } from './customer-import-csv';

export type BackendUser = {
  id: string;
  username: string;
  name: string;
  company?: string;
  role: 'admin' | 'service' | 'customer';
  roleLabel?: string;
  position?: string;
  positionLabel?: string;
  tenantId: string;
  organizationId?: string;
  enterpriseId?: string;
  roles?: string[];
  status?: string;
  mustChangePassword?: boolean;
  mfaEnabled?: boolean;
  mfaEnrollmentRequired?: boolean;
  mfaRequired?: boolean;
  mfaChallengeToken?: string;
  mfaChallengeExpiresAt?: string;
  createdAt?: string;
  updatedAt?: string;
};

export type BackendOrganization = {
  id: string;
  name: string;
  shortName?: string;
  status?: string;
};

export type GovernedMemory = {
  userId: string;
  enterpriseId: string;
  profile: Partial<Record<'city' | 'taxpayerType' | 'industry', string>>;
  items: Array<{ id: string; key: string; value: string; source: string; createdAt: string }>;
  version: number;
  updatedAt: string | null;
};

export type GovernedMemoryAccount = {
  userId: string;
  displayName: string;
  enterpriseId: string;
  enterpriseName: string;
  status: string;
  memory: GovernedMemory;
};

export type UnifiedApprovalItem = {
  id: string;
  sourceType: 'business_approval' | 'accounting_execution';
  enterpriseId: string;
  businessType: string;
  businessId: string;
  title: string;
  status: string;
  submittedBy: string;
  reviewedBy: string;
  version: number;
  createdAt: string;
  canReview: boolean;
  destination: { workspace: 'customers' | 'data'; enterpriseId: string; section: string; resourceId: string };
};

export type BackendEnterprise = {
  id: string;
  organizationId: string;
  tenantId?: string;
  name: string;
  company?: string;
  contactName?: string;
  assignedTeamId?: string;
  responsibleUserId?: string | null;
  collaboratorUserIds?: string[];
  assignmentEffectiveAt?: string | null;
  operationVersion?: number;
  servicePeriod?: { period: string; startAt: string; endAt: string } | null;
  materialChecklist?: Array<{
    code: string;
    label: string;
    status: 'missing' | 'received' | 'rejected' | 'not_required';
    dueAt?: string | null;
    updatedAt?: string;
  }>;
  dueAt?: string | null;
  servicePlan?: string;
  status?: string;
  approvalStatus?: string;
  createdAt?: string;
  updatedAt?: string;
};

export type BackendAgent = {
  id: string;
  name: string;
  type: string;
  enabled: boolean;
  allowedByPlan: boolean;
  permission: 'auto' | 'manual_review';
};

export type BackendChatAttachment = {
  id: string;
  name: string;
  mimeType?: string;
  size?: number;
  ocrStatus?: string;
  invoiceId?: string;
  supplementCycle?: number;
  reviewStatus?: 'pending' | 'accepted' | 'rejected';
  reviewVersion?: number;
  replacesAttachmentId?: string;
  createdAt?: string;
};

export type CustomerAnswerSource = {
  title: string;
  url?: string;
  source?: string;
  publishedAt?: string | null;
};

export type BackendChatMessage = {
  id: string;
  role: 'assistant' | 'user';
  content: string;
  createdAt: string;
  attachment?: BackendChatAttachment;
  context?: {
    requestId?: string;
    intent?: string;
    workflowState?: string;
    sources?: CustomerAnswerSource[];
    requiresHumanReview?: boolean;
    ticketId?: string;
  };
};

export type BackendChatSession = {
  id: string;
  organizationId: string;
  enterpriseId: string;
  customerUserId: string;
  workflowState?: string;
  messages: BackendChatMessage[];
  createdAt: string;
  updatedAt: string;
};

export type BackendTicket = {
  id: string;
  sessionId?: string;
  organizationId: string;
  enterpriseId: string;
  customerUserId?: string;
  type: string;
  typeLabel?: string;
  reason: string;
  priority: string;
  priorityLabel?: string;
  status: string;
  statusLabel?: string;
  assignedTo?: string | null;
  version?: number;
  createdAt: string;
  updatedAt: string;
  lastReplyAt?: string;
  lastReplyBy?: string;
};

export type BackendInvoiceIssue = {
  type?: string;
  field?: string;
  message?: string;
  severity?: string;
};

export type BackendInvoice = {
  id: string;
  organizationId: string;
  enterpriseId: string;
  sessionId?: string;
  title?: string;
  status: string;
  statusLabel?: string;
  failureReason?: string;
  supplementCycle?: number;
  supplementRequestedAt?: string;
  supplementSubmittedAt?: string;
  supplementAttachmentReviews?: Record<string, BackendInvoiceSupplementReview>;
  version?: number;
  complianceResult?: {
    status?: string;
    summary?: string;
    issues?: BackendInvoiceIssue[];
  };
  createdAt: string;
  updatedAt: string;
};

export type BackendInvoiceSupplementReview = {
  attachmentId: string;
  status: 'accepted' | 'rejected';
  reason?: string;
  reviewedBy?: string;
  reviewedAt: string;
  version: number;
};

export type BackendT80WorkflowId =
  | 'customer_acceptance_handover'
  | 'monthly_service_materials'
  | 'invoice_application_review'
  | 'bookkeeping_review_posting'
  | 'filing_authorization_receipt'
  | 'exception_resolution_recheck'
  | 'employee_departure_transfer'
  | 'customer_pause_termination_archive';

export type BackendT80ConfigurationSnapshot = {
  workflowId: BackendT80WorkflowId;
  workflowVersionId?: string;
  agentId?: string;
  agentConfigVersionId?: string;
  responsibilityRoles?: Record<string, unknown>;
};

export type BackendT80WorkflowExecution = {
  id?: string;
  taxTaskId?: string | null;
  workflowId: BackendT80WorkflowId;
  businessPeriod?: string;
  configurationSnapshot?: BackendT80ConfigurationSnapshot | null;
  state: {
    mainStatus: TaskMainStatus | string;
    reviewStatus: TaskReviewStatus | string;
    authorizationStatus?: TaskAuthorizationStatus | string;
    authorization?: { validUntil?: string | null } | null;
    externalAuthorizationId?: string | null;
    accountingServiceWriteId?: string | null;
    owner?: BackendTaskStateParty | null;
    receiptId?: string | null;
    execution?: {
      executedBy?: BackendTaskStateParty | null;
      receiptReviewedBy?: BackendTaskStateParty | null;
      accountingServiceWriteId?: string | null;
    } | null;
  };
};

export type BackendTaxTask = {
  id: string;
  organizationId: string;
  enterpriseId: string;
  type: string;
  title?: string;
  summary?: string;
  source?: string;
  status: string;
  statusLabel?: string;
  requiresHumanReview?: boolean;
  requiredData?: string[];
  sourceMessage?: string;
  reviewedBy?: string | null;
  sessionId?: string;
  stateModelVersion?: 'legacy' | 'v2' | string;
  stateProjectionStatus?: 'v2_active' | 'legacy_unverified' | 'comparison_mismatch' | 'manual_verification_required' | string;
  stateProjectionErrors?: string[];
  stateV2?: BackendTaskStateV2 | Record<string, unknown>;
  stateV2FallbackProjection?: BackendTaskStateV2;
  configurationSnapshot?: BackendT80ConfigurationSnapshot | null;
  t80Execution?: BackendT80WorkflowExecution | null;
  version?: number;
  createdAt: string;
  updatedAt: string;
};

export type BackendTaskStateParty = {
  actorType: 'human';
  userId: string;
  role: string;
  organizationId?: string;
};

export type BackendTaskStateEvidence = {
  resourceType: string;
  resourceId: string;
  version: number;
};

export type BackendTaskStateV2 = {
  schemaVersion: TaskStateSchemaVersion;
  lifecycleType: TaskLifecycleType;
  businessStage: TaskBusinessStage;
  mainStatus: TaskMainStatus;
  waitingReason?: TaskWaitingReason | null;
  reviewStatus: TaskReviewStatus;
  authorizationStatus: TaskAuthorizationStatus;
  exceptionStatus: TaskExceptionStatus;
  executionMode: TaskExecutionMode;
  owner?: BackendTaskStateParty | null;
  evidence?: BackendTaskStateEvidence[];
  isFormalResult: boolean;
  legacy?: {
    sourceFamily?: string;
    sourceStatus?: string;
    verificationRequired?: boolean;
    projectionReason?: string;
  } | null;
  version: number;
};

export type BackendBusinessCase = {
  id: string;
  organizationId: string;
  enterpriseId: string;
  businessType: string;
  status: string;
  materialStatus?: string;
  draftStatus?: string;
  reviewStatus?: string;
  executionStatus?: string;
  customerConfirmationStatus?: string;
  currentOwnerUserId?: string | null;
  currentOwnerName?: string | null;
  sourceTaskId: string;
  businessObjectId?: string | null;
  payload?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
};

export type BackendBusinessObject = {
  id: string;
  organizationId: string;
  enterpriseId: string;
  type: string;
  status: string;
  sourceTaskId: string;
  payload?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
};

export type BackendExecutionEvidence = {
  id: string;
  organizationId: string;
  enterpriseId: string;
  taskId: string;
  reviewStatus: string;
  businessType?: string;
  externalSystem?: string;
  externalTaskId?: string;
  executedAt?: string;
  receiptFileRefs?: string[];
  operatorUserId?: string;
  reviewerUserId?: string | null;
  version?: number;
  receiptSummary?: Record<string, unknown>;
  createdAt?: string;
  reviewedAt?: string;
};

export type BackendExecutionAttempt = {
  id: string;
  organizationId: string;
  enterpriseId: string;
  approvalId?: string | null;
  businessType: string;
  businessId: string;
  attemptNumber?: number;
  mode?: string;
  operation: string;
  status: string;
  externalApiCalled: boolean;
  reconciliationRequired?: boolean;
  providerRequestId?: string;
  inputSummary?: Record<string, unknown>;
  outputSummary?: Record<string, unknown> | null;
  errorCode?: string | null;
  errorMessage?: string;
  actorUserId?: string;
  version?: number;
  startedAt?: string;
  finishedAt?: string | null;
};

export type BackendExecutionAttemptEvent = {
  id: string;
  executionAttemptId: string;
  organizationId: string;
  enterpriseId: string;
  fromState?: string | null;
  toState: string;
  actorUserId?: string;
  externalApiCalled?: boolean;
  details?: { reason?: string };
  createdAt?: string;
};

export type BackendReconciliationRecord = {
  id: string;
  executionAttemptId: string;
  organizationId: string;
  enterpriseId: string;
  outcome: 'succeeded' | 'failed';
  providerEvidenceReference?: string;
  comment?: string;
  actorUserId?: string;
  createdAt?: string;
};

export type BackendBookkeepingDocument = {
  id: string;
  organizationId: string;
  enterpriseId: string;
  sessionId?: string | null;
  attachmentId: string;
  fileName: string;
  mimeType?: string;
  documentType?: string;
  status: string;
  ocrResultId?: string | null;
  voucherDraftId?: string | null;
  createdBy?: string;
  createdAt: string;
  updatedAt: string;
};

export type BackendBookkeepingOcrResult = {
  id: string;
  organizationId: string;
  enterpriseId: string;
  documentId: string;
  provider?: string;
  status: string;
  confidenceBasisPoints?: number;
  extractedFields?: Record<string, unknown>;
  lineItems?: Array<Record<string, unknown>>;
  createdAt: string;
};

export type BackendBookkeepingVoucherDraft = {
  id: string;
  organizationId: string;
  enterpriseId: string;
  documentId: string;
  ocrResultId?: string;
  status: string;
  title: string;
  summary: string;
  debitAccount: string;
  creditAccount: string;
  amountCents: number;
  taxAmountCents: number;
  occurredAt?: string | null;
  reviewedBy?: string | null;
  reviewedAt?: string | null;
  reviewComment?: string;
  version: number;
  createdBy?: string;
  createdAt: string;
  updatedAt: string;
};

export type BackendVoucherDraftEvent = {
  id: string;
  voucherDraftId: string;
  organizationId: string;
  enterpriseId: string;
  actorUserId: string;
  action: string;
  before?: Record<string, unknown> | null;
  after?: Record<string, unknown> | null;
  createdAt: string;
};

export type BackendApproval = {
  id: string;
  organizationId: string;
  enterpriseId: string;
  type?: string;
  title?: string;
  status: string;
  createdBy?: string;
  reviewedBy?: string | null;
  version?: number;
  createdAt?: string;
  updatedAt?: string;
};

export type AgencyBootstrap = {
  currentUser: BackendUser;
  organization: BackendOrganization;
  enterprises: BackendEnterprise[];
  users: BackendUser[];
  sessions: BackendChatSession[];
  invoices: BackendInvoice[];
  tickets: BackendTicket[];
  taxTasks: BackendTaxTask[];
  businessCases: BackendBusinessCase[];
  businessObjects: BackendBusinessObject[];
  businessExecutionAttempts: BackendExecutionAttempt[];
  executionAttemptEvents: BackendExecutionAttemptEvent[];
  executionEvidenceRecords: BackendExecutionEvidence[];
  reconciliationRecords: BackendReconciliationRecord[];
  bookkeepingDocuments: BackendBookkeepingDocument[];
  bookkeepingOcrResults: BackendBookkeepingOcrResult[];
  voucherDrafts: BackendBookkeepingVoucherDraft[];
  voucherDraftEvents: BackendVoucherDraftEvent[];
  approvals: BackendApproval[];
  fixedAgents: BackendAgent[];
  auditLogs: Array<Record<string, unknown>>;
  [key: string]: unknown;
};

export type AgencySessionContext = {
  ok: true;
  currentUser: BackendUser;
  organization: BackendOrganization;
  allowedWorkspaces: Array<'platform' | 'admin' | 'workbench' | 'customer'>;
};

export type LoginCaptcha = {
  captchaId: string;
  image: string;
  expiresInSeconds: number;
};

export type ManagedAccount = {
  id: string;
  organizationId: string;
  username: string;
  name: string;
  displayName?: string;
  status: string;
  role: BackendUser['role'];
  roleLabel?: string;
  company?: string;
  enterpriseId?: string;
  roles: string[];
  passwordChangedAt?: string;
  createdAt?: string;
  updatedAt?: string;
};

export type ManagedPasswordResetResult = {
  ok: true;
  account: ManagedAccount;
  revokedSessionCount: number;
  initialPassword: string;
};

export type AccountCredentialDelivery = {
  username: string;
  initialPassword: string;
  subjectName: string;
  enterpriseName?: string;
  displayOnce: true;
};

export type AgencyWecomConnection = {
  id: string;
  organizationId: string;
  name: string;
  connectionMode: 'self_built_app' | 'intelligent_bot';
  status: string;
  externalOrganizationIdMasked?: string;
  connectedAt?: string;
  lastVerifiedAt?: string;
  version: number;
};

export type AgencyWecomCallbackDelivery = {
  url: string;
  token: string;
  encodingAesKey: string;
  displayOnce: true;
};

export type CustomerImportPreflightError = {
  rowNumber: number;
  field: string;
  code: string;
  message: string;
};

export type CustomerImportPreflight = {
  ok: boolean;
  preflightHash: string;
  summary: {
    totalRows: number;
    validRows: number;
    errorRows: number;
  };
  preview: Array<Pick<CustomerImportRow, 'company' | 'contactName' | 'username'>>;
  errors: CustomerImportPreflightError[];
};

export type CustomerImportAccount = {
  id: string;
  enterpriseId: string;
  company: string;
  contactName: string;
  username: string;
  initialPassword: string;
};

export type CustomerImportJob = {
  id: string;
  organizationId: string;
  importType: 'customers';
  connectorId: string;
  status: 'completed';
  source: string;
  payloadSummary: {
    totalRows: number;
    importedRows: number;
    errorRows: number;
    preflightHash: string;
  };
  createdAt: string;
  updatedAt: string;
};

export class AgencyApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string
  ) {
    super(message);
  }
}

export async function loadLoginCaptcha(): Promise<LoginCaptcha> {
  const result = await request<LoginCaptcha & { ok: boolean }>('/api/auth/captcha', { method: 'GET' });
  if (!result.ok || !result.captchaId || !result.image) {
    throw new AgencyApiError('验证码加载失败', 502, 'CAPTCHA_LOAD_FAILED');
  }
  return result;
}

export async function loginWithPassword(
  username: string,
  password: string,
  captchaId: string,
  captchaCode: string
): Promise<BackendUser> {
  const result = await request<{ ok: boolean; user?: BackendUser; error?: string; message?: string }>('/api/auth/login', {
    method: 'POST',
    body: { username, password, captchaId, captchaCode }
  });
  if (!result.ok || !result.user) throw new AgencyApiError(result.message || result.error || '账号或密码不正确', 401, result.error || 'LOGIN_FAILED');
  const { token: _token, tokenExpiresAt: _tokenExpiresAt, ...safeUser } = result.user as BackendUser & {
    token?: string;
    tokenExpiresAt?: string;
  };
  return safeUser;
}

export async function changeCurrentPassword(newPassword: string, confirmPassword: string): Promise<BackendUser> {
  const result = await request<{ ok: boolean; user?: BackendUser; error?: string }>('/api/auth/change-password', {
    method: 'POST',
    body: { newPassword, confirmPassword }
  });
  if (!result.ok || !result.user) throw new AgencyApiError(result.error || '密码修改失败', 400, 'PASSWORD_CHANGE_FAILED');
  return result.user;
}

export function loadAgencyBootstrap(): Promise<AgencyBootstrap> {
  return request<AgencyBootstrap>('/api/bootstrap', { method: 'GET' });
}

export function loadAgencySessionContext(): Promise<AgencySessionContext> {
  return request<AgencySessionContext>('/api/session/context', { method: 'GET' });
}

export function createMinimalAgencyBootstrap(session: AgencySessionContext): AgencyBootstrap {
  return {
    currentUser: session.currentUser,
    organization: session.organization,
    enterprises: [],
    users: [],
    sessions: [],
    invoices: [],
    tickets: [],
    taxTasks: [],
    businessCases: [],
    businessObjects: [],
    businessExecutionAttempts: [],
    executionAttemptEvents: [],
    executionEvidenceRecords: [],
    reconciliationRecords: [],
    bookkeepingDocuments: [],
    bookkeepingOcrResults: [],
    voucherDrafts: [],
    voucherDraftEvents: [],
    approvals: [],
    fixedAgents: [],
    auditLogs: []
  };
}

export function loadAgencyRuntimeInfo(): Promise<{ ok: boolean; storage: string }> {
  return request<{ ok: boolean; storage: string }>('/api/health', { method: 'GET' });
}

export function loadOrganizationMemories(input: { page?: number; pageSize?: number; query?: string } = {}) {
  return request<{ ok: true; items: GovernedMemoryAccount[]; total: number; page: number; pageSize: number }>(
    '/api/memory/list',
    { method: 'POST', body: { scope: 'organization', page: input.page || 1, pageSize: input.pageSize || 20, query: input.query || '' } }
  );
}

export function updateGovernedMemory(input: {
  userId: string;
  enterpriseId: string;
  key: 'city' | 'taxpayerType' | 'industry';
  value: string;
  version: number;
}) {
  return request<{ ok: true; memory: GovernedMemory }>('/api/memory/update', {
    method: 'POST',
    body: input
  });
}

export function deleteGovernedMemory(input: {
  userId: string;
  enterpriseId: string;
  key: 'city' | 'taxpayerType' | 'industry';
  version: number;
  confirmationText: '确认删除记忆';
}) {
  return request<{ ok: true; deleted: boolean; memory: GovernedMemory }>('/api/memory/delete', {
    method: 'POST',
    body: input
  });
}

export function loadUnifiedApprovals(input: { page?: number; pageSize?: number } = {}) {
  return request<{ ok: true; items: UnifiedApprovalItem[]; total: number; page?: number; pageSize?: number }>(
    '/api/approvals/list',
    { method: 'POST', body: { page: input.page || 1, pageSize: input.pageSize || 50 } }
  );
}

export async function logoutCurrentSession(): Promise<void> {
  await request('/api/auth/logout', { method: 'POST', body: {} });
}

export async function loadManagedAccounts(organizationId?: string): Promise<ManagedAccount[]> {
  const result = await request<{ ok: boolean; accounts?: ManagedAccount[]; error?: string }>(
    '/api/managed-accounts/list',
    {
      method: 'POST',
      body: organizationId ? { organizationId } : {}
    }
  );
  if (!result.ok || !result.accounts) {
    throw new AgencyApiError(result.error || '账号列表加载失败', 400, result.error || 'MANAGED_ACCOUNTS_LOAD_FAILED');
  }
  return result.accounts;
}

export async function resetManagedAccountPassword(input: {
  userId: string;
  organizationId?: string;
  newPassword?: string;
}): Promise<ManagedPasswordResetResult> {
  const result = await request<ManagedPasswordResetResult & { error?: string }>(
    '/api/managed-accounts/reset-password',
    {
      method: 'POST',
      body: {
        userId: input.userId,
        ...(input.organizationId ? { organizationId: input.organizationId } : {}),
        ...(input.newPassword?.trim() ? { newPassword: input.newPassword.trim() } : {})
      }
    }
  );
  if (!result.ok || !result.initialPassword || !result.account) {
    throw new AgencyApiError(result.error || '密码重置失败', 400, result.error || 'PASSWORD_RESET_FAILED');
  }
  return result;
}

export async function createAgencyMember(input: {
  username: string;
  name: string;
  initialPassword?: string;
  position: string;
  positionLabel: string;
}) {
  return request<{ ok: boolean; operator?: BackendUser; credentialDelivery?: AccountCredentialDelivery; initialPassword?: string; error?: string; message?: string }>('/api/operators', {
    method: 'POST',
    body: input
  });
}

export async function createAgencyCustomer(input: {
  username: string;
  name: string;
  company: string;
  initialPassword?: string;
  assignedTeamId: string;
  servicePlan: string;
  responsibleUserId: string;
}) {
  return request<{ ok: boolean; customer?: BackendUser; enterprise?: BackendEnterprise; credentialDelivery?: AccountCredentialDelivery; initialPassword?: string; error?: string; message?: string }>('/api/customers', {
    method: 'POST',
    body: { ...input, approvalMode: 'active' }
  });
}

export function listAgencyWecomConnections() {
  return request<{ ok: boolean; connections: AgencyWecomConnection[] }>('/api/agency/wecom/connections/list', { method: 'POST', body: {} });
}

export function createAgencyWecomConnection(input: { name: string; connectionMode: 'self_built_app'; corpId: string; agentId: string; secret: string }) {
  return request<{ ok: boolean; connection: AgencyWecomConnection; callback: AgencyWecomCallbackDelivery }>('/api/agency/wecom/connections/create', { method: 'POST', body: input });
}

export function testAgencyWecomConnection(connectionId: string) {
  return request<{ ok: boolean; connection: AgencyWecomConnection }>('/api/agency/wecom/connections/test', { method: 'POST', body: { connectionId } });
}

export function upsertAgencyWecomRoute(input: { connectionId: string; enterpriseId: string; customerUserId: string; externalChannelType: 'direct_user' | 'internal_group'; externalChannelId: string }) {
  return request<{ ok: boolean; route: { id: string; status: string; sessionId: null } }>('/api/agency/wecom/routes/upsert', { method: 'POST', body: input });
}

export function preflightAgencyCustomerImport(input: {
  responsibleUserId: string;
  rows: CustomerImportRow[];
  fileName: string;
}) {
  return request<CustomerImportPreflight>('/api/org/imports/preflight', {
    method: 'POST',
    body: {
      importType: 'customers',
      responsibleUserId: input.responsibleUserId,
      rows: input.rows,
      fileName: input.fileName
    }
  });
}

export async function commitAgencyCustomerImport(input: {
  responsibleUserId: string;
  rows: CustomerImportRow[];
  fileName: string;
  confirmationText: string;
  idempotencyKey: string;
  preflightHash: string;
}) {
  const result = await request<{
    ok: boolean;
    replayed?: boolean;
    job?: CustomerImportJob;
    accounts?: CustomerImportAccount[];
    error?: string;
    message?: string;
  }>('/api/org/imports/commit', {
    method: 'POST',
    body: {
      importType: 'customers',
      ...input
    }
  });
  if (!result.ok || !result.job || !result.accounts) {
    const code = result.error || 'ORGANIZATION_IMPORT_FAILED';
    throw new AgencyApiError(agencyErrorMessage(code, result.message), 400, code);
  }
  return {
    ok: true as const,
    replayed: Boolean(result.replayed),
    job: result.job,
    accounts: result.accounts
  };
}

export async function loadAgencyCustomerImports(): Promise<CustomerImportJob[]> {
  const result = await request<{
    ok: boolean;
    jobs?: CustomerImportJob[];
    error?: string;
    message?: string;
  }>('/api/org/imports/list', {
    method: 'POST',
    body: { limit: 20 }
  });
  if (!result.ok || !result.jobs) {
    const code = result.error || 'ORGANIZATION_IMPORT_FAILED';
    throw new AgencyApiError(agencyErrorMessage(code, result.message), 400, code);
  }
  return result.jobs;
}

export async function updateAgencyAgent(
  agentId: string,
  enabled: boolean,
  permission: 'auto' | 'manual_review'
) {
  return request<{ ok: boolean; agent?: BackendAgent; error?: string; message?: string }>('/api/agents/update', {
    method: 'POST',
    body: { agentId, enabled, permission }
  });
}

export function assignAgencyTicket(ticketId: string, assignedTo: string, version: number) {
  return request<{ ok: true; ticket: BackendTicket }>('/api/tickets/assign', {
    method: 'POST',
    body: { ticketId, assignedTo, version }
  });
}

export function transitionAgencyTicket(ticketId: string, toStatus: string, version: number, comment: string) {
  return request<{ ok: true; ticket: BackendTicket }>('/api/tickets/transition', {
    method: 'POST',
    body: { ticketId, toStatus, version, comment }
  });
}

export function replyAgencyTicket(ticketId: string, version: number, message: string) {
  return request<{ ok: true; ticket: BackendTicket; message: BackendChatMessage }>('/api/tickets/reply', {
    method: 'POST',
    body: { ticketId, version, message }
  });
}

export function returnAgencyInvoiceForSupplement(invoiceId: string, version: number, comment: string) {
  return request<{ ok: true; invoice: BackendInvoice }>('/api/invoice-workflow/return', {
    method: 'POST',
    body: { invoiceId, version, comment }
  });
}

export function submitAgencyInvoiceSupplement(invoiceId: string, version: number) {
  return request<{ ok: true; invoice: BackendInvoice }>('/api/invoice-workflow/supplement', {
    method: 'POST',
    body: { invoiceId, version }
  });
}

export function reviewAgencyInvoiceSupplementAttachment(input: {
  invoiceId: string;
  invoiceVersion: number;
  attachmentId: string;
  reviewVersion: number;
  decision: 'accept' | 'reject';
  reason?: string;
}) {
  return request<{
    ok: true;
    invoice: BackendInvoice;
    review: BackendInvoiceSupplementReview;
  }>('/api/invoice-workflow/supplement-attachments/review', {
    method: 'POST',
    body: input
  });
}

export function updateAgencyTaxTask(taskId: string, action: 'collect' | 'approve', comment: string, version?: number) {
  return request<{ ok: boolean; task?: BackendTaxTask; error?: string }>('/api/approval/action', {
    method: 'POST',
    body: { taskId, action, approvalType: 'finance', comment, version }
  });
}

export function sendAgencyMaterialReminder(taskId: string, idempotencyKey: string) {
  return request<{
    ok: true;
    message: BackendChatMessage;
    replayed: boolean;
    delivery: { channel: 'customer_portal'; status: 'delivered'; deliveredAt: string; conversationId: string };
  }>('/api/task-os/material-reminders/send', {
    method: 'POST',
    body: { taskId, idempotencyKey }
  });
}

export function startAgencyManualExecution(taskId: string, version: number) {
  return request<{ ok: boolean; task?: BackendTaxTask; error?: string }>('/api/manual-executions/start', {
    method: 'POST',
    body: {
      taskId,
      version,
      operation: 'manual_external_execution',
      idempotencyKey: `manual-start:${taskId}:${version}`
    }
  });
}

export function uploadAgencyManualReceipt(input: Record<string, unknown>) {
  return request<{ ok: boolean; task?: BackendTaxTask; evidence?: BackendExecutionEvidence; error?: string }>('/api/manual-executions/receipt', {
    method: 'POST',
    body: input
  });
}

export function reviewAgencyManualReceipt(input: Record<string, unknown>) {
  return request<{ ok: boolean; task?: BackendTaxTask; evidence?: BackendExecutionEvidence; error?: string }>('/api/manual-executions/review', {
    method: 'POST',
    body: input
  });
}

type RequestOptions = {
  method: 'GET' | 'POST';
  body?: Record<string, unknown>;
};

async function request<T = { ok: boolean }>(path: string, options: RequestOptions): Promise<T> {
  const response = await fetchWithCapacityRetry(path, {
    method: options.method,
    credentials: 'same-origin',
    headers: options.body
      ? {
          'content-type': 'application/json',
          'x-request-id': createRequestId()
        }
      : { 'x-request-id': createRequestId() },
    body: options.body ? JSON.stringify(options.body) : undefined
  }, { idempotent: options.method === 'GET' });
  const payload = await response.json().catch(() => ({})) as T & { error?: string; message?: string };
  if (!response.ok) {
    const code = payload.error || 'REQUEST_FAILED';
    throw new AgencyApiError(agencyErrorMessage(code, payload.message), response.status, code);
  }
  return payload;
}

function agencyErrorMessage(code: string, fallback?: string) {
  const messages: Record<string, string> = {
    LAUNCH_CUSTOMER_LIMIT_REACHED: '每家机构首发最多开放 100 个企业客户账号。',
    LAUNCH_FINANCE_USER_LIMIT_REACHED: '每家机构首发最多开放 5 名财税人员，机构管理员也占一个名额。',
    TICKET_VERSION_CONFLICT: '工单已被其他人更新，请刷新后重试。',
    TICKET_ASSIGNEE_REQUIRED: '该工单已由其他负责人处理。',
    TICKET_NOT_REPLYABLE: '当前工单状态不能回复客户。',
    TICKET_REPLY_REQUIRED: '请输入回复内容。',
    TICKET_CONVERSATION_NOT_FOUND: '未找到该工单对应的客户会话。',
    ASSIGNEE_SCOPE_DENIED: '所选负责人没有该客户的服务权限。',
    ILLEGAL_TICKET_TRANSITION: '当前工单状态不能执行此操作。',
    INVOICE_RETURN_NOT_ALLOWED: '当前事项不能退回补充资料。',
    INVOICE_SUPPLEMENT_NOT_ALLOWED: '当前事项尚未进入待补资料状态。',
    INVOICE_VERSION_CONFLICT: '事项已被其他人更新，请刷新后重试。',
    INVOICE_INCOMPLETE: '资料仍不完整，请继续核对后再提交审核。',
    INVOICE_SUPPLEMENT_ATTACHMENT_NOT_FOUND: '该资料已不存在或不属于当前开票事项。',
    INVOICE_SUPPLEMENT_REVIEW_NOT_ALLOWED: '当前事项不需要核对补充资料。',
    INVOICE_SUPPLEMENT_REVIEW_VERSION_CONFLICT: '该资料已被其他人核对，请刷新后重试。',
    INVOICE_SUPPLEMENT_REJECTION_REASON_REQUIRED: '请填写退回原因。',
    INVOICE_SUPPLEMENT_ATTACHMENTS_REQUIRED: '客户尚未上传补充资料。',
    INVOICE_SUPPLEMENT_ATTACHMENTS_UNREVIEWED: '仍有资料未核对合格，不能提交审核。',
    PERMISSION_DENIED: '当前账号没有管理该成员的权限。',
    ORGANIZATION_REQUIRED: '请先选择机构。',
    PASSWORD_POLICY_INVALID: '密码不符合安全要求，请使用至少 10 位且包含字母和数字的密码。',
    IDENTITY_VERSION_CONFLICT: '账号信息已被更新，请刷新后重试。',
    IMPORT_TYPE_NOT_SUPPORTED: '当前仅支持批量导入企业客户。',
    IMPORT_CONFIRMATION_REQUIRED: '请输入“确认导入”后再提交。',
    IMPORT_IDEMPOTENCY_KEY_INVALID: '导入请求已失效，请重新选择文件。',
    IMPORT_PREFLIGHT_FAILED: '导入内容已变化或存在冲突，请重新检查。',
    IMPORT_PREFLIGHT_STALE: '导入内容已变化，请重新检查。',
    IMPORT_IDEMPOTENCY_CONFLICT: '本次导入请求与原内容不一致，请重新开始。',
    IMPORT_DUPLICATE_CONFLICT: '登录账号或企业名称已存在，请重新检查。',
    IMPORT_RESPONSIBLE_USER_INVALID: '负责人不存在、已停用或不在当前机构。',
    SERVICE_OWNER_NOT_FOUND: '负责人不存在、已停用或不在当前机构。'
  };
  return messages[code] || capacityErrorMessage(code, fallback);
}

function createRequestId() {
  return globalThis.crypto?.randomUUID?.() || `web-${Date.now()}`;
}
