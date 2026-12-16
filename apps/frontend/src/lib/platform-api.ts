import { AgencyApiError } from './agency-api';
import { capacityErrorMessage, fetchWithCapacityRetry } from './capacity-fetch';
import { loadExternalGovernance, type ExternalGovernanceSnapshot } from './external-governance-api';

const IDEMPOTENT_PLATFORM_PATHS = new Set([
  '/api/platform/tenants/list',
  '/api/platform/plans/list',
  '/api/platform/policies/get',
  '/api/platform/billing/summary',
  '/api/platform/model-cost/summary',
  '/api/platform/agent-configs/list',
  '/api/platform/agents/quality',
  '/api/platform/entry-mappings/list',
  '/api/platform/imports/connectors',
  '/api/platform/imports/list',
  '/api/platform/audit/list',
  '/api/platform/inspections/get',
  '/api/platform/suppliers/list',
  '/api/platform/announcements/list',
  '/api/platform/rollouts/list',
  '/api/platform/rollouts/validate',
  '/api/platform/operations/pending',
  '/api/platform/external-governance/list',
  '/api/platform/task-state-pilot/report',
  '/api/alerts/list',
  '/api/readiness',
  '/api/metrics'
]);

export type PlatformInspectionTarget = 'org_admin' | 'operator' | 'customer' | 'knowledge';

export type PlatformPlan = {
  id: string;
  name: string;
  target?: string;
  enabledAgentIds: string[];
  workflowIds?: string[];
  knowledgeCollectionIds?: string[];
  customerLimit: number;
  monthlyPriceCents: number;
  aiCallQuotaMonthly: number;
  cycleCredits: number;
  cycleRollover: false;
  staffLimit: number;
  enterpriseLimit: number;
  status: string;
};

export type PlatformBranding = {
  organizationId: string;
  botName: string;
  hasLogo: boolean;
  logoAssetUrl?: string;
  themeColor: string;
  welcomeMessage: string;
  updatedAt?: string | null;
};

export type PlatformBillingInvoice = {
  id: string;
  organizationId: string;
  organizationName: string;
  planId: string;
  planName: string;
  periodMonth: string;
  amountCents: number;
  currency: string;
  status: 'pending' | 'paid' | 'overdue' | 'void' | 'free';
  dueDate?: string | null;
  paidAt?: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
};

export type PlatformRenewalWarning = {
  organizationId: string;
  organizationName: string;
  planId: string;
  renewalAt: string;
};

export type PlatformBillingInput = {
  invoiceId?: string;
  organizationId: string;
  periodMonth: string;
  amountCents: number;
  status: PlatformBillingInvoice['status'];
};

export type PlatformCostRule = {
  id: string;
  ruleKey: string;
  capabilityType: 'model' | 'search';
  serviceKey: string;
  model: string;
  currency: 'CNY' | 'USD';
  pricingUnit: 'per_million_tokens' | 'per_1000_searches';
  inputPricePerMillionTokenCents: number;
  outputPricePerMillionTokenCents: number;
  unitPriceCents: number;
  effectiveFrom: string;
  effectiveTo: string | null;
  sourceReference: string;
  version: number;
  status: 'draft' | 'pending_review' | 'published' | 'rejected' | 'superseded';
  rollbackOfVersion?: number | null;
  createdBy: string;
  submittedBy: string;
  reviewedBy: string;
  reviewComment: string;
  updatedAt: string;
};

export type PlatformTenant = {
  id: string;
  organizationId: string;
  name: string;
  status: string;
  lifecycleState?: 'active' | 'disabled' | 'frozen' | 'pending_deletion' | 'deleted';
  createdAt?: string;
  updatedAt?: string;
  plan: PlatformPlan | null;
  planBinding?: { status?: string; renewalAt?: string | null } | null;
  usage: {
    customers: number;
    accountants: number;
    aiEvents: number;
    aiCostCents: number;
  };
  enterprises: Array<{
    id: string;
    organizationId: string;
    name: string;
    status: string;
    sessionId?: string | null;
    customerUserId?: string | null;
  }>;
};

export type PlatformTenantCreationInput = {
  name: string;
  adminName: string;
  adminUsername: string;
  adminInitialPassword: string;
  planId?: string;
};

export type PlatformAgent = {
  id?: string | null;
  organizationId: string;
  agentId: string;
  name: string;
  type: string;
  allowedByPlan: boolean;
  enabled: boolean;
  model: string;
  updatedAt?: string | null;
};

export type PlatformAgentTenant = {
  organizationId: string;
  organizationName: string;
  agents: PlatformAgent[];
};

export type PlatformEntryMapping = {
  id: string;
  platform: string;
  organizationId: string;
  enterpriseId: string;
  status: string;
  note?: string;
  updatedAt?: string | null;
  connectionStatus: string;
  lastSuccessfulCallbackAt?: string | null;
  lastError?: string;
  mappingCompleteness: number;
  attachmentStatus: 'pending_download' | 'archived' | 'none';
  pendingAttachmentCount: number;
};

export type PlatformAgentQuality = {
  agentId: string;
  agentType: string;
  name: string;
  totalRuns: number;
  succeeded: number;
  failed: number;
  adopted: number;
  modified: number;
  rejected: number;
  handoff: number;
  successRateBasisPoints: number;
  failureRateBasisPoints: number;
  adoptionRateBasisPoints: number;
  modificationRateBasisPoints: number;
  rejectionRateBasisPoints: number;
  handoffRateBasisPoints: number;
  averageDurationMs: number;
  p95DurationMs: number;
};

export type PlatformOrganizationQuality = {
  organizationId: string;
  organizationName: string;
  totalRuns: number;
  failed: number;
  successRateBasisPoints: number;
};

export type PlatformModelProbe = {
  ok: boolean;
  provider: string;
  model: string;
  error?: string;
  latencyMs: number;
  checkedAt: string;
};

export type PlatformAuditItem = {
  id: string;
  createdAt: string;
  actorUserId: string;
  organizationId: string;
  enterpriseId?: string;
  action: string;
  actionType: string;
  resourceType: string;
  resourceId: string;
  result: string;
  detailSummary?: string;
};

export type PlatformAuditHistory = {
  ok: true;
  items: PlatformAuditItem[];
  total: number;
  loaded: number;
  truncated: boolean;
};

export type OperationalAlertStatus = 'open' | 'acknowledged' | 'closed';
export type OperationalAlertSeverity = 'critical' | 'warning' | 'info';
export type OperationalAlertAction = 'created' | 'repeated' | 'acknowledged' | 'claimed' | 'transferred' | 'closed' | 'reopened';

export type OperationalAlertEvent = {
  id: string;
  alertId: string;
  actorUserId: string;
  action: OperationalAlertAction;
  details: {
    comment?: string;
    previousAssigneeUserId?: string | null;
    assigneeUserId?: string | null;
  };
  createdAt: string;
};

export type OperationalAlert = {
  id: string;
  organizationId: string;
  enterpriseId?: string | null;
  ruleCode: string;
  severity: OperationalAlertSeverity;
  status: OperationalAlertStatus;
  summary: string;
  occurrenceCount: number;
  firstSeenAt: string;
  lastSeenAt: string;
  acknowledgedBy?: string | null;
  acknowledgedAt?: string | null;
  closedBy?: string | null;
  closedAt?: string | null;
  events: OperationalAlertEvent[];
};

export type OperationalAlertAssignee = {
  id: string;
  organizationId: string;
  name: string;
  roles: string[];
};

export type OperationalAlertList = {
  ok: true;
  alerts: OperationalAlert[];
  assignees: OperationalAlertAssignee[];
};

export type PlatformPolicy = {
  key: string;
  title: string;
  description: string;
  enabled: boolean;
  locked: boolean;
  updatedAt?: string | null;
};

export type PlatformPolicies = {
  globalPolicies: Record<string, PlatformPolicy>;
  aiConstitutionRules?: Array<Record<string, unknown>>;
};

export type PlatformReadinessDependency = {
  id: string;
  classification: 'critical' | 'optional';
  state: 'available' | 'disabled' | 'degraded' | 'unavailable';
  reason: string;
};

export type PlatformReadiness = {
  ok: boolean;
  status: string;
  checkedAt: string;
  summary: Record<string, number | string>;
  checks: Array<Record<string, unknown>>;
  dependencies: {
    critical: PlatformReadinessDependency[];
    optional: PlatformReadinessDependency[];
  };
};

export type PlatformSupplierStage =
  | 'candidate_evaluation'
  | 'contract_negotiation'
  | 'test_integration'
  | 'production_validation'
  | 'active'
  | 'paused'
  | 'terminated';

export type PlatformSupplierCost = {
  id: string;
  periodMonth: string;
  amountCents: number;
  currency: 'CNY';
  source: string;
  note?: string;
  accountingConfirmed: false;
  disclaimer: string;
  recordedAt: string;
  recordedBy: string;
};

export type PlatformSupplier = {
  id: string;
  capabilityId: string;
  capabilityState: PlatformReadinessDependency['state'];
  name: string;
  stage: PlatformSupplierStage;
  owner: string;
  nextAction: string;
  note?: string;
  costs: PlatformSupplierCost[];
  updatedAt: string;
  updatedBy: string;
};

export type PlatformAnnouncement = {
  id: string;
  title: string;
  content: string;
  category: 'service' | 'maintenance' | 'version';
  audienceType: 'all' | 'whitelist';
  organizationIds: string[];
  status: 'draft' | 'pending_review' | 'published' | 'withdrawn';
  version: number;
  createdBy: string;
  submittedBy?: string;
  updatedAt: string;
  publishedBy?: string;
};

export type PlatformRolloutFeature = {
  key: string;
  name: string;
  description: string;
  taskStateV2CapabilityId?: PlatformTaskStatePilotCapability | null;
};

export type PlatformRollout = {
  id: string;
  featureKey: string;
  featureName: string;
  featureDescription: string;
  taskStateV2CapabilityId?: PlatformTaskStatePilotCapability | null;
  name: string;
  reason: string;
  audienceType: 'all' | 'whitelist';
  organizationIds: string[];
  status: 'draft' | 'pending_review' | 'published' | 'rolled_back';
  version: number;
  createdBy: string;
  submittedBy?: string;
  updatedAt: string;
  enablesExternalCapability: false;
  changesAccountingFacts: false;
  humanReviewRequired: true;
};

export type PlatformOperationsPending = {
  ok: true;
  summary: {
    announcementsPendingReview: number;
    rolloutsPendingReview: number;
    suppliersNeedFollowUp: number;
    total: number;
  };
};

export type PlatformTaskStatePilotCapability =
  | 'customer_service'
  | 'material_management'
  | 'bookkeeping_preparation'
  | 'invoice_processing'
  | 'filing_preparation'
  | 'review_center'
  | 'risk_monitoring'
  | 'service_coordination'
  | 'fee_management';

export type PlatformTaskStatePilotReport = {
  ok: true;
  mode: 'internal_rehearsal';
  generatedAt: string;
  scope: {
    organizationId: string;
    organizationName: string;
    capabilityId: PlatformTaskStatePilotCapability;
    dataPolicy: 'aggregate_only';
  };
  summary: {
    total: number;
    v2Active: number;
    legacyUnverified: number;
    comparisonMismatch: number;
    manualVerificationRequired: number;
    completedWithoutFormalResult: number;
    formalResults: number;
    blockedOrFailed: number;
  };
  blockers: Array<{ code: string; message: string }>;
  readyForInternalRehearsal: boolean;
  productionEnablementAllowed: false;
  externalExecutionEnabled: false;
  accountingWriteEnabled: false;
  internalPilotEnrollment: 'active' | 'inactive';
  capabilityWhitelist: 'empty' | 'must_be_cleared' | 'internal_pilot';
  dataDisclosure: 'organization_capability_aggregate_only';
};

export type PlatformTaskStatePilotRehearsal = {
  ok: boolean;
  mode: 'dry_run';
  capabilityId: PlatformTaskStatePilotCapability;
  rehearsedAt: string;
  checks: Array<{
    name: string;
    passed: boolean;
    expectedCode?: string;
    observedCode?: string;
  }>;
  persisted: false;
  externalApiCalled: false;
  accountingWritePerformed: false;
  productionEnablementAllowed: false;
  disclaimer: string;
  scope: PlatformTaskStatePilotReport['scope'];
  comparisonReady: boolean;
};

export type InspectionSnapshotRecord = Record<string, unknown> & {
  id?: string;
  organizationId?: string;
  enterpriseId?: string;
  name?: string;
  title?: string;
  status?: string;
  createdAt?: string;
  updatedAt?: string;
};

export type PlatformInspection = {
  id: string;
  organization: { id: string; name: string; shortName: string; status: string };
  enterprise: { id: string; organizationId: string; name: string; status: string } | null;
  targetProjection: PlatformInspectionTarget;
  reason: string;
  readOnly: true;
  startedAt: string;
  expiresAt: string;
  snapshot: {
    enterprises: InspectionSnapshotRecord[];
    users: InspectionSnapshotRecord[];
    sessions: InspectionSnapshotRecord[];
    taxTasks: InspectionSnapshotRecord[];
    businessObjects: InspectionSnapshotRecord[];
    businessAlerts: InspectionSnapshotRecord[];
    tickets: InspectionSnapshotRecord[];
    invoices: InspectionSnapshotRecord[];
    agentConfigs: InspectionSnapshotRecord[];
    auditLogs: InspectionSnapshotRecord[];
    knowledgeRecords: InspectionSnapshotRecord[];
  };
};

export type PlatformResource<T> =
  | { status: 'ready'; data: T }
  | { status: 'error'; message: string };

export type PlatformWorkspaceData = {
  tenants: PlatformResource<{ ok: true; tenants: PlatformTenant[]; usage?: Record<string, unknown> }>;
  plans: PlatformResource<{ ok: true; plans: PlatformPlan[] }>;
  policies: PlatformResource<{ ok: true; policies: PlatformPolicies }>;
  billing: PlatformResource<{
    ok: true;
    periodMonth: string;
    summary: {
      mrrCents: number;
      billedCents: number;
      paidCents: number;
      collectionRate: number;
      renewalWarnings: number;
    };
    invoices: PlatformBillingInvoice[];
    renewalWarnings: PlatformRenewalWarning[];
  }>;
  modelCost: PlatformResource<{ ok: true; periodMonth: string; summary: Record<string, number>; tenants: Array<Record<string, unknown>>; models: Array<Record<string, unknown>>; configuredModels: string[]; costRules: PlatformCostRule[] }>;
  agents: PlatformResource<{ ok: true; tenants: PlatformAgentTenant[] }>;
  agentQuality: PlatformResource<{ ok: true; totalRuns: number; agents: PlatformAgentQuality[]; organizations: PlatformOrganizationQuality[] }>;
  mappings: PlatformResource<{ ok: true; mappings: PlatformEntryMapping[] }>;
  connectors: PlatformResource<{ ok: true; connectors: Array<Record<string, unknown>> }>;
  imports: PlatformResource<{ ok: true; jobs: Array<Record<string, unknown>>; total: number }>;
  audit: PlatformResource<{ ok: true; items: PlatformAuditItem[]; total: number }>;
  readiness: PlatformResource<PlatformReadiness>;
  metrics: PlatformResource<{ ok: true; metrics: Record<string, unknown> }>;
  suppliers: PlatformResource<{ ok: true; suppliers: PlatformSupplier[]; total: number; stages: PlatformSupplierStage[] }>;
  announcements: PlatformResource<{ ok: true; announcements: PlatformAnnouncement[]; total: number }>;
  rollouts: PlatformResource<{ ok: true; rollouts: PlatformRollout[]; total: number; features: PlatformRolloutFeature[] }>;
  operationsPending: PlatformResource<PlatformOperationsPending>;
  externalGovernance: PlatformResource<ExternalGovernanceSnapshot>;
  operationalAlerts: PlatformResource<OperationalAlertList>;
};

export type PlatformWorkspaceScope =
  | 'all'
  | 'overview'
  | 'tenants'
  | 'billing'
  | 'ai'
  | 'channels'
  | 'pilot'
  | 'imports'
  | 'tenant_config'
  | 'templates'
  | 'knowledge'
  | 'lifecycle'
  | 'health'
  | 'audit';

type PlatformWorkspaceResourceKey = keyof PlatformWorkspaceData;

const platformWorkspaceResources: Record<PlatformWorkspaceScope, readonly PlatformWorkspaceResourceKey[]> = {
  all: ['tenants', 'plans', 'policies', 'billing', 'modelCost', 'agents', 'agentQuality', 'mappings', 'connectors', 'imports', 'audit', 'readiness', 'metrics', 'suppliers', 'announcements', 'rollouts', 'operationsPending', 'externalGovernance', 'operationalAlerts'],
  overview: ['tenants', 'operationsPending'],
  tenants: ['tenants', 'plans'],
  billing: ['tenants', 'plans', 'billing'],
  ai: ['agentQuality'],
  channels: ['tenants', 'operationalAlerts', 'readiness'],
  pilot: ['tenants', 'rollouts'],
  imports: ['tenants', 'externalGovernance', 'readiness', 'modelCost', 'suppliers'],
  tenant_config: ['tenants', 'mappings'],
  templates: [],
  knowledge: [],
  lifecycle: ['tenants'],
  health: ['tenants', 'announcements'],
  audit: ['tenants', 'policies', 'audit']
};

/** Load only the resources needed by the page the operator actually opened. */
export async function loadPlatformWorkspaceData(
  scope: PlatformWorkspaceScope = 'overview'
): Promise<Partial<PlatformWorkspaceData>> {
  const loaders: Record<PlatformWorkspaceResourceKey, () => Promise<PlatformResource<unknown>>> = {
    tenants: () => loadResource(() => platformRequest('/api/platform/tenants/list', {})),
    plans: () => loadResource(() => platformRequest('/api/platform/plans/list', {})),
    policies: () => loadResource(() => platformRequest('/api/platform/policies/get', {})),
    billing: () => loadResource(() => platformRequest('/api/platform/billing/summary', {})),
    modelCost: () => loadResource(() => platformRequest('/api/platform/model-cost/summary', {})),
    agents: () => loadResource(() => platformRequest('/api/platform/agent-configs/list', {})),
    agentQuality: () => loadResource(() => platformRequest('/api/platform/agents/quality', {})),
    mappings: () => loadResource(() => platformRequest('/api/platform/entry-mappings/list', {})),
    connectors: () => loadResource(() => platformRequest('/api/platform/imports/connectors', {})),
    imports: () => loadResource(() => platformRequest('/api/platform/imports/list', { page: 1, pageSize: 100 })),
    audit: () => loadResource(() => platformRequest('/api/platform/audit/list', { page: 1, pageSize: 100 })),
    readiness: () => loadResource(() => platformRequest('/api/readiness', undefined, 'GET')),
    metrics: () => loadResource(() => platformRequest('/api/metrics', undefined, 'GET')),
    suppliers: () => loadResource(() => platformRequest('/api/platform/suppliers/list', {})),
    announcements: () => loadResource(() => platformRequest('/api/platform/announcements/list', {})),
    rollouts: () => loadResource(() => platformRequest('/api/platform/rollouts/list', {})),
    operationsPending: () => loadResource(() => platformRequest('/api/platform/operations/pending', {})),
    externalGovernance: () => loadResource(() => loadExternalGovernance()),
    operationalAlerts: () => loadResource(() => loadOperationalAlerts())
  };
  const keys = platformWorkspaceResources[scope];
  const values = await Promise.all(keys.map((key) => loaders[key]()));
  return Object.fromEntries(keys.map((key, index) => [key, values[index]])) as Partial<PlatformWorkspaceData>;
}

export function createLoadingPlatformWorkspaceData(): PlatformWorkspaceData {
  const preparing = { status: 'error', message: '正在准备当前页面数据…' } as const;
  return {
    tenants: preparing,
    plans: preparing,
    policies: preparing,
    billing: preparing,
    modelCost: preparing,
    agents: preparing,
    agentQuality: preparing,
    mappings: preparing,
    connectors: preparing,
    imports: preparing,
    audit: preparing,
    readiness: preparing,
    metrics: preparing,
    suppliers: preparing,
    announcements: preparing,
    rollouts: preparing,
    operationsPending: preparing,
    externalGovernance: preparing,
    operationalAlerts: preparing
  };
}

export function savePlatformCostRule(input: Partial<PlatformCostRule> & {
  capabilityType: 'model' | 'search';
  serviceKey: string;
  currency: 'CNY' | 'USD';
  effectiveFrom: string;
  sourceReference: string;
}) {
  return platformRequest<{ ok: true; saved: PlatformCostRule[]; rules: PlatformCostRule[] }>(
    '/api/platform/model-cost/rules/upsert',
    { rule: input }
  );
}

export function submitPlatformCostRule(ruleId: string, version: number) {
  return platformRequest<{ ok: true; rule: PlatformCostRule }>(
    '/api/platform/model-cost/rules/submit',
    { ruleId, version }
  );
}

export function reviewPlatformCostRule(ruleId: string, version: number, decision: 'approve' | 'reject', comment: string) {
  return platformRequest<{ ok: true; rule: PlatformCostRule }>(
    '/api/platform/model-cost/rules/review',
    { ruleId, version, decision, comment }
  );
}

export function rollbackPlatformCostRule(ruleId: string) {
  return platformRequest<{ ok: true; rule: PlatformCostRule }>(
    '/api/platform/model-cost/rules/rollback',
    { ruleId }
  );
}

export function loadOperationalAlerts(): Promise<OperationalAlertList> {
  return platformRequest('/api/alerts/list', {});
}

export function transitionOperationalAlert(input: {
  alertId: string;
  action: 'claimed' | 'transferred' | 'closed' | 'reopened';
  assigneeUserId?: string;
  comment?: string;
}): Promise<{ ok: true; alert: OperationalAlert }> {
  return platformRequest('/api/alerts/transition', input);
}

export function startPlatformInspection(input: {
  organizationId: string;
  enterpriseId?: string;
  targetProjection: PlatformInspectionTarget;
  reason: string;
}): Promise<{ ok: true; inspection: PlatformInspection }> {
  return platformRequest('/api/platform/inspections/start', input);
}

export function loadPlatformInspection(inspectionId: string): Promise<{ ok: true; inspection: PlatformInspection }> {
  return platformRequest('/api/platform/inspections/get', { inspectionId });
}

export function endPlatformInspection(inspectionId: string): Promise<{ ok: true; inspectionId: string; endedAt: string }> {
  return platformRequest('/api/platform/inspections/end', { inspectionId });
}

export function loadTaskStatePilotReport(input: {
  organizationId: string;
  capabilityId: PlatformTaskStatePilotCapability;
}): Promise<PlatformTaskStatePilotReport> {
  return platformRequest('/api/platform/task-state-pilot/report', input);
}

export function runTaskStatePilotRehearsal(input: {
  organizationId: string;
  capabilityId: PlatformTaskStatePilotCapability;
}): Promise<PlatformTaskStatePilotRehearsal> {
  return platformRequest('/api/platform/task-state-pilot/rehearse', input);
}

export async function createPlatformTenant(
  input: PlatformTenantCreationInput
): Promise<{ ok: true; tenant: PlatformTenant; adminUser: { id: string; username: string; name: string; organizationId: string; roles: string[]; mustChangePassword: boolean } }> {
  const result = await platformRequest<{
    ok: boolean;
    tenant?: PlatformTenant;
    adminUser?: { id: string; username: string; name: string; organizationId: string; roles: string[]; mustChangePassword: boolean };
    error?: string;
  }>('/api/platform/tenants/upsert', input);
  if (!result.ok || !result.tenant || !result.adminUser) {
    throw new AgencyApiError(result.error || '新增机构失败', 400, result.error || 'PLATFORM_TENANT_CREATE_FAILED');
  }
  return { ok: true, tenant: result.tenant, adminUser: result.adminUser };
}

export function updatePlatformAgentConfig(
  agent: PlatformAgent,
  enabled: boolean
): Promise<{ ok: true; agent: PlatformAgent }> {
  return platformRequest('/api/platform/agent-configs/update', {
    organizationId: agent.organizationId,
    agentId: agent.agentId,
    enabled,
    model: agent.model
  });
}

export function probePlatformModel(): Promise<{ ok: true; probe: PlatformModelProbe }> {
  return platformRequest('/api/platform/model-health/probe', {});
}

export function bindPlatformTenantPlan(
  organizationId: string,
  planId: string
): Promise<{ ok: true; tenant: PlatformTenant; binding?: { billingStatus: 'active' } }> {
  return platformRequest('/api/platform/tenants/bind-plan', {
    organizationId,
    planId,
    status: 'active',
    activateCredits: true
  });
}

export function upsertPlatformPlan(input: {
  id?: string;
  organizationId: string;
  name: 'Plus' | 'Pro' | 'Pro Max';
  target: string;
  enabledAgentIds: string[];
  workflowIds?: string[];
  knowledgeCollectionIds?: string[];
  customerLimit: number;
  monthlyPriceCents: number;
  aiCallQuotaMonthly: number;
  cycleCredits: number;
  cycleRollover: false;
  staffLimit: number;
  enterpriseLimit: number;
  status: 'active' | 'disabled';
}): Promise<{ ok: true; plan: PlatformPlan; tenant?: PlatformTenant; binding?: { organizationId: string; planId: string; billingStatus: 'active' } }> {
  return platformRequest('/api/platform/plans/upsert', input);
}

export function loadPlatformBranding(organizationId: string): Promise<{ ok: true; branding: PlatformBranding }> {
  return platformRequest('/api/platform/branding/get', { organizationId });
}

export function upsertPlatformBranding(input: {
  organizationId: string;
  botName: string;
  themeColor: string;
  welcomeMessage: string;
}): Promise<{ ok: true; branding: PlatformBranding }> {
  return platformRequest('/api/platform/branding/upsert', input);
}

export function upsertPlatformBillingInvoice(
  input: PlatformBillingInput
): Promise<{ ok: true; invoice: PlatformBillingInvoice }> {
  return platformRequest('/api/platform/billing/invoices/upsert', input);
}

export function updatePlatformPolicies(
  globalPolicies: Record<string, { enabled: boolean }>
): Promise<{ ok: true; policies: PlatformPolicies }> {
  return platformRequest('/api/platform/policies/upsert', { globalPolicies });
}

export async function loadPlatformAuditHistory(): Promise<PlatformAuditHistory> {
  const pageSize = 500;
  const maxPages = 20;
  const itemsById = new Map<string, PlatformAuditItem>();
  let page = 1;
  let sourceTotal = 0;
  let rawItemCount = 0;

  do {
    const result = await platformRequest<{
      ok: true;
      items: PlatformAuditItem[];
      total: number;
    }>('/api/platform/audit/list', { page, pageSize });
    sourceTotal = result.total;
    rawItemCount += result.items.length;
    for (const item of result.items) itemsById.set(item.id, item);
    page += 1;
  } while (rawItemCount < sourceTotal && page <= maxPages);

  const items = [...itemsById.values()]
    .sort((left, right) => String(right.createdAt || '').localeCompare(String(left.createdAt || '')));
  return {
    ok: true,
    items,
    total: items.length,
    loaded: items.length,
    truncated: page > maxPages && rawItemCount < sourceTotal
  };
}

export function createPlatformImportJob(input: {
  organizationId: string;
  connectorId: string;
  importType: 'customers' | 'opening_balances' | 'accounts' | 'vouchers';
}): Promise<{ ok: true; job: Record<string, unknown> }> {
  return platformRequest('/api/platform/imports/create', { ...input, payload: {} });
}

export function upsertPlatformSupplier(input: {
  supplierId?: string;
  capabilityId: string;
  name: string;
  stage: PlatformSupplierStage;
  owner: string;
  nextAction?: string;
  note?: string;
}): Promise<{ ok: true; supplier: PlatformSupplier }> {
  return platformRequest('/api/platform/suppliers/upsert', input);
}

export function recordPlatformSupplierCost(input: {
  supplierId: string;
  periodMonth: string;
  amountCents: number;
  currency: 'CNY';
  source: string;
  note?: string;
}): Promise<{ ok: true; supplier: PlatformSupplier; record: PlatformSupplierCost }> {
  return platformRequest('/api/platform/suppliers/costs/record', input);
}

export function savePlatformAnnouncementDraft(input: {
  announcementId?: string;
  title: string;
  content: string;
  category: PlatformAnnouncement['category'];
  audienceType: PlatformAnnouncement['audienceType'];
  organizationIds: string[];
}): Promise<{ ok: true; announcement: PlatformAnnouncement }> {
  return platformRequest('/api/platform/announcements/save-draft', input);
}

export function submitPlatformAnnouncement(
  announcementId: string,
  version: number
): Promise<{ ok: true; announcement: PlatformAnnouncement }> {
  return platformRequest('/api/platform/announcements/submit', { announcementId, version });
}

export function publishPlatformAnnouncement(
  announcementId: string,
  version: number
): Promise<{ ok: true; announcement: PlatformAnnouncement }> {
  return platformRequest('/api/platform/announcements/publish', { announcementId, version });
}

export function withdrawPlatformAnnouncement(
  announcementId: string,
  version: number,
  reason: string
): Promise<{ ok: true; announcement: PlatformAnnouncement }> {
  return platformRequest('/api/platform/announcements/withdraw', { announcementId, version, reason });
}

export function savePlatformRolloutDraft(input: {
  rolloutId?: string;
  featureKey: string;
  name: string;
  reason: string;
  audienceType: PlatformRollout['audienceType'];
  organizationIds: string[];
}): Promise<{ ok: true; rollout: PlatformRollout }> {
  return platformRequest('/api/platform/rollouts/save-draft', input);
}

export function validatePlatformRollout(
  rolloutId: string
): Promise<{ ok: boolean; rollout: PlatformRollout; issues: string[] }> {
  return platformRequest('/api/platform/rollouts/validate', { rolloutId });
}

export function submitPlatformRollout(
  rolloutId: string,
  version: number
): Promise<{ ok: true; rollout: PlatformRollout }> {
  return platformRequest('/api/platform/rollouts/submit', { rolloutId, version });
}

export function publishPlatformRollout(
  rolloutId: string,
  version: number
): Promise<{ ok: true; rollout: PlatformRollout }> {
  return platformRequest('/api/platform/rollouts/publish', { rolloutId, version });
}

export function rollbackPlatformRollout(
  rolloutId: string,
  version: number,
  reason: string
): Promise<{ ok: true; rollout: PlatformRollout }> {
  return platformRequest('/api/platform/rollouts/rollback', { rolloutId, version, reason });
}

async function loadResource<T>(loader: () => Promise<T>): Promise<PlatformResource<T>> {
  try {
    return { status: 'ready', data: await loader() };
  } catch (error) {
    return { status: 'error', message: error instanceof Error ? error.message : '数据加载失败' };
  }
}

async function platformRequest<T>(
  path: string,
  body?: Record<string, unknown>,
  method: 'GET' | 'POST' = 'POST'
): Promise<T> {
  const response = await fetchWithCapacityRetry(path, {
    method,
    credentials: 'same-origin',
    headers: {
      'x-request-id': createRequestId(),
      ...(body ? { 'content-type': 'application/json' } : {})
    },
    body: body ? JSON.stringify(body) : undefined
  }, { idempotent: method === 'GET' || IDEMPOTENT_PLATFORM_PATHS.has(path) });
  const payload = await response.json().catch(() => ({})) as T & { error?: string; message?: string };
  if (!response.ok) {
    throw new AgencyApiError(
      launchQuotaClientMessage(payload.error) || capacityErrorMessage(payload.error, payload.message || '平台数据请求失败'),
      response.status,
      payload.error || 'PLATFORM_REQUEST_FAILED'
    );
  }
  return payload;
}

function launchQuotaClientMessage(code?: string) {
  if (code === 'LAUNCH_ORGANIZATION_LIMIT_REACHED') {
    return '首发最多开放 5 家机构，请先停用闲置机构或完成扩容验收。';
  }
  if (code === 'TASK_STATE_PILOT_ORGANIZATION_REQUIRED') return '请选择试点机构。';
  if (code === 'TASK_STATE_PILOT_ORGANIZATION_NOT_FOUND') return '所选机构不存在或已删除，请刷新后重试。';
  if (code === 'TASK_STATE_PILOT_CAPABILITY_REQUIRED') return '请选择业务辅助能力。';
  if (code === 'TASK_STATE_PILOT_CAPABILITY_NOT_ALLOWED') return '所选业务辅助能力不在固定目录中。';
  if (code === 'ALERT_COMMENT_REQUIRED') return '请填写至少 2 个字的处置说明。';
  if (code === 'ALERT_ASSIGNEE_SCOPE_DENIED') return '所选处理人不在允许范围内，请刷新后重试。';
  if (code === 'ALERT_ASSIGNEE_UNCHANGED') return '请选择其他处理人。';
  if (code === 'ALERT_STATE_INVALID') return '告警状态已变化，请刷新后重试。';
  return '';
}

function createRequestId() {
  return globalThis.crypto?.randomUUID?.() || `platform-web-${Date.now()}`;
}
