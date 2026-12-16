import { AgencyApiError } from './agency-api';
import { capacityErrorMessage, fetchWithCapacityRetry } from './capacity-fetch';

export type ExternalEvidenceKey =
  | 'security'
  | 'privacy'
  | 'cost'
  | 'capacity'
  | 'healthCheck'
  | 'degradation'
  | 'rollback'
  | 'manualHandoff';

export type ExternalEvidence = Record<ExternalEvidenceKey, {
  status: 'missing' | 'reviewing' | 'verified';
  reference: string;
  verifiedBy?: string;
  verifiedAt?: string | null;
}>;

export type ExternalAdmission = {
  id: string;
  supplierId: string;
  supplierName: string;
  capabilityId: string;
  capabilityState: 'available' | 'degraded' | 'disabled' | 'unavailable';
  owner: string;
  reviewer: string;
  evidence: ExternalEvidence;
  realProviderVerified: boolean;
  organizationIds: string[];
  expiresAt: string;
  stopConditions: string[];
  manualHandoff: string;
  status: 'draft' | 'pending_review' | 'active' | 'paused' | 'terminated';
  version: number;
  createdBy: string;
  submittedBy?: string;
  approvedBy?: string;
  transitionReason?: string;
  credentialsStored: false;
  externalCallsExecuted: false;
  accountingWriteAllowed: false;
  updatedAt: string;
};

export type ExternalPilot = {
  id: string;
  admissionId: string;
  capabilityId: string;
  name: string;
  organizationIds: string[];
  owner: string;
  reviewer: string;
  expiresAt: string;
  stopConditions: string[];
  manualHandoff: string;
  rollbackPlan: string;
  status: 'draft' | 'pending_review' | 'published' | 'rolled_back';
  version: number;
  createdBy: string;
  submittedBy?: string;
  publishedBy?: string;
  rollbackReason?: string;
  changesAccountingFacts: false;
  updatedAt: string;
};

export type RegionalPolicyPackage = {
  id: string;
  name: string;
  source: string;
  region: string;
  taxTypes: string[];
  industries: string[];
  effectiveFrom: string;
  expiresAt: string;
  versionLabel: string;
  impactAnalysis: string;
  eligibleOrganizationIds: string[];
  contentSummary: string;
  status: 'draft' | 'pending_review' | 'published' | 'deprecated';
  version: number;
  createdBy: string;
  submittedBy?: string;
  publishedBy?: string;
  customerAccountingIncluded: false;
  institutionSopOverwriteAllowed: false;
  updatedAt: string;
};

export type PolicyDistribution = {
  id: string;
  idempotencyKey: string;
  policyId: string;
  policyVersion: number;
  organizationIds: string[];
  batchSize: number;
  retryLimit: number;
  attempt: number;
  status: 'completed' | 'partial_failure' | 'failed' | 'rolled_back';
  results: Array<{ organizationId: string; status: 'applied' | 'failed' | 'rolled_back'; reason: string; updatedAt: string }>;
  externalCallsExecuted: false;
  institutionSopOverwriteAllowed: false;
  rollbackReason?: string;
  updatedAt: string;
};

export type ExternalGovernanceSnapshot = {
  ok: true;
  admissions: ExternalAdmission[];
  pilots: ExternalPilot[];
  policyPackages: RegionalPolicyPackage[];
  distributions: PolicyDistribution[];
  admissionStatuses: ExternalAdmission['status'][];
  policyStatuses: RegionalPolicyPackage['status'][];
  safety: {
    credentialsStored: false;
    externalCallsExecuted: false;
    accountingFactsAccessible: false;
    institutionSopOverwriteAllowed: false;
  };
};

export function loadExternalGovernance() {
  return request<ExternalGovernanceSnapshot>('/api/platform/external-governance/list', {});
}

export function saveExternalAdmissionDraft(input: Record<string, unknown>) {
  return request<{ ok: true; admission: ExternalAdmission }>('/api/platform/external-governance/admissions/save-draft', input);
}
export function validateExternalAdmission(admissionId: string) {
  return request<{ ok: boolean; admission: ExternalAdmission; issues: string[] }>('/api/platform/external-governance/admissions/validate', { admissionId });
}
export function submitExternalAdmission(admissionId: string, version: number) {
  return request<{ ok: boolean; admission: ExternalAdmission; issues?: string[] }>('/api/platform/external-governance/admissions/submit', { admissionId, version });
}
export function publishExternalAdmission(admissionId: string, version: number) {
  return request<{ ok: boolean; admission: ExternalAdmission; issues?: string[] }>('/api/platform/external-governance/admissions/publish', { admissionId, version });
}
export function transitionExternalAdmission(admissionId: string, version: number, status: 'paused' | 'terminated', reason: string) {
  return request<{ ok: true; admission: ExternalAdmission }>('/api/platform/external-governance/admissions/transition', { admissionId, version, status, reason });
}

export function saveExternalPilotDraft(input: Record<string, unknown>) {
  return request<{ ok: true; pilot: ExternalPilot }>('/api/platform/external-governance/pilots/save-draft', input);
}
export function submitExternalPilot(pilotId: string, version: number) {
  return request<{ ok: boolean; pilot: ExternalPilot; issues?: string[] }>('/api/platform/external-governance/pilots/submit', { pilotId, version });
}
export function publishExternalPilot(pilotId: string, version: number) {
  return request<{ ok: boolean; pilot: ExternalPilot; issues?: string[] }>('/api/platform/external-governance/pilots/publish', { pilotId, version });
}
export function rollbackExternalPilot(pilotId: string, version: number, reason: string) {
  return request<{ ok: true; pilot: ExternalPilot }>('/api/platform/external-governance/pilots/rollback', { pilotId, version, reason });
}

export function saveRegionalPolicyDraft(input: Record<string, unknown>) {
  return request<{ ok: true; policy: RegionalPolicyPackage }>('/api/platform/external-governance/policies/save-draft', input);
}
export function submitRegionalPolicy(policyId: string, version: number) {
  return request<{ ok: true; policy: RegionalPolicyPackage }>('/api/platform/external-governance/policies/submit', { policyId, version });
}
export function publishRegionalPolicy(policyId: string, version: number) {
  return request<{ ok: true; policy: RegionalPolicyPackage }>('/api/platform/external-governance/policies/publish', { policyId, version });
}

export function startPolicyDistribution(input: Record<string, unknown>) {
  return request<{ ok: true; distribution: PolicyDistribution; idempotentReplay: boolean }>('/api/platform/external-governance/distributions/start', input);
}
export function retryPolicyDistribution(distributionId: string) {
  return request<{ ok: true; distribution: PolicyDistribution }>('/api/platform/external-governance/distributions/retry', { distributionId });
}
export function rollbackPolicyDistribution(distributionId: string, reason: string) {
  return request<{ ok: true; distribution: PolicyDistribution; idempotentReplay: boolean }>('/api/platform/external-governance/distributions/rollback', { distributionId, reason });
}

async function request<T>(path: string, body: Record<string, unknown>): Promise<T> {
  const response = await fetchWithCapacityRetry(path, {
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      'content-type': 'application/json',
      'x-request-id': globalThis.crypto?.randomUUID?.() || `external-governance-web-${Date.now()}`
    },
    body: JSON.stringify(body)
  }, { idempotent: path.endsWith('/list') || path.endsWith('/validate') });
  const payload = await response.json().catch(() => ({})) as T & { error?: string; message?: string };
  if (!response.ok) {
    throw new AgencyApiError(
      governanceMessage(payload.error) || capacityErrorMessage(payload.error, payload.message || '外部服务管理请求失败'),
      response.status,
      payload.error || 'EXTERNAL_GOVERNANCE_REQUEST_FAILED'
    );
  }
  return payload;
}

function governanceMessage(code?: string) {
  const messages: Record<string, string> = {
    EXTERNAL_SECRET_FIELD_FORBIDDEN: '不能在服务管理页面保存密钥、令牌、密码或访问凭据。',
    EXTERNAL_ADMISSION_SELF_APPROVAL_FORBIDDEN: '准入创建人或提交人不能审批自己的准入申请。',
    EXTERNAL_PILOT_SELF_APPROVAL_FORBIDDEN: '限定开放创建人或提交人不能审批自己的申请。',
    POLICY_PACKAGE_SELF_APPROVAL_FORBIDDEN: '政策包创建人或提交人不能发布自己的政策包。',
    EXTERNAL_ADMISSION_VERSION_CONFLICT: '准入资料已被其他人更新，请刷新后重试。',
    EXTERNAL_PILOT_VERSION_CONFLICT: '限定开放计划已被其他人更新，请刷新后重试。',
    POLICY_PACKAGE_VERSION_CONFLICT: '政策包已被其他人更新，请刷新后重试。',
    POLICY_DISTRIBUTION_RETRY_LIMIT_REACHED: '已达到允许的重试次数，请转人工核查。',
    PERMISSION_DENIED: '当前账号无权使用该功能。'
  };
  return code ? messages[code] || '' : '';
}
