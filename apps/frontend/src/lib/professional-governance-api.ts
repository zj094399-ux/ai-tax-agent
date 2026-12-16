import { AgencyApiError } from './agency-api';
import { capacityErrorMessage, fetchWithCapacityRetry } from './capacity-fetch';

export type GovernanceStatus = 'draft' | 'pending_review' | 'published';

type GovernedRecord = {
  id: string;
  organizationId: string;
  name?: string;
  title?: string;
  status: GovernanceStatus;
  version: number;
  createdBy: string;
  submittedBy?: string;
  publishedBy?: string;
  updatedAt: string;
};

export type IndustryKnowledgePack = GovernedRecord & {
  name: string;
  industries: string[];
  region: string;
  taxTypes: string[];
  enterpriseTypes: string[];
  knowledgeSourceIds: string[];
};

export type AnnualTaskTemplate = GovernedRecord & {
  name: string;
  taskType: 'enterprise_income_tax_settlement' | 'annual_business_report' | 'annual_closing';
  responsibleRole: string;
  reviewerRole: string;
  applicableEnterpriseTypes: string[];
  industries: string[];
  materialChecklist: string[];
  executionMode: 'planning_only';
  externalExecutionAllowed: false;
  accountingWriteAllowed: false;
};

export type InstitutionSop = GovernedRecord & {
  name: string;
  materialChecklist: string[];
  reminderCadenceDays: number[];
  responsibleRole: string;
  reviewerRole: string;
  reviewThreshold: string;
  communicationTemplate: string;
  knowledgeSourceIds: string[];
  channelState: 'manual' | 'available' | 'disabled';
};

export type ProfessionalRiskCase = GovernedRecord & {
  title: string;
  industry: string;
  region: string;
  taxTypes: string[];
  summary: string;
  evidenceSummary: string;
  handlingGuidance: string;
  deidentificationAttested: true;
  containsCustomerRawData: false;
};

export type ProfessionalQuality = {
  dataAvailable: boolean;
  feedbackDataAvailable: boolean;
  message: string;
  knowledge: {
    total: number;
    current: number;
    expired: number;
    unpublished: number;
    sourceCoverageBasisPoints: number;
  };
  feedbackCount: number;
  outcomes: { adopted: number; modified: number; rejected: number; provenWrong: number };
  automaticRuleChanges: 0;
  serviceQuality: { dataAvailable: false; message: string };
};

export type ProfessionalGovernanceSnapshot = {
  ok: true;
  industryKnowledgePacks: IndustryKnowledgePack[];
  annualTaskTemplates: AnnualTaskTemplate[];
  institutionSops: InstitutionSop[];
  riskCases: ProfessionalRiskCase[];
  quality: ProfessionalQuality;
};

export type PlatformProfessionalQuality = {
  ok: true;
  dataAvailable: boolean;
  organizationCount: number;
  organizationsWithData: number;
  knowledge: { total: number; current: number; expired: number; unpublished: number };
  feedback: { total: number; adopted: number; modified: number; rejected: number; provenWrong: number };
  message: string;
  privacy: { aggregateOnly: true; customerAccountingIncluded: false; sensitiveIdentifiersIncluded: false; chatRawIncluded: false };
};

export function listProfessionalGovernance() {
  return request<ProfessionalGovernanceSnapshot>('/api/professional-governance/list', {});
}

export function saveIndustryPack(input: Record<string, unknown>) {
  return request<{ ok: true; pack: IndustryKnowledgePack }>('/api/professional-governance/industry-packs/save-draft', input);
}
export function submitIndustryPack(packId: string, version: number) {
  return request('/api/professional-governance/industry-packs/submit', { packId, version });
}
export function publishIndustryPack(packId: string, version: number) {
  return request('/api/professional-governance/industry-packs/publish', { packId, version });
}
export function saveAnnualTask(input: Record<string, unknown>) {
  return request<{ ok: true; template: AnnualTaskTemplate }>('/api/professional-governance/annual-tasks/save-draft', input);
}
export function submitAnnualTask(templateId: string, version: number) {
  return request('/api/professional-governance/annual-tasks/submit', { templateId, version });
}
export function publishAnnualTask(templateId: string, version: number) {
  return request('/api/professional-governance/annual-tasks/publish', { templateId, version });
}
export function saveInstitutionSop(input: Record<string, unknown>) {
  return request<{ ok: true; sop: InstitutionSop }>('/api/professional-governance/sops/save-draft', input);
}
export function validateInstitutionSop(sopId: string) {
  return request<{ ok: boolean; sop: InstitutionSop; issues: string[] }>('/api/professional-governance/sops/validate', { sopId });
}
export function submitInstitutionSop(sopId: string, version: number) {
  return request('/api/professional-governance/sops/submit', { sopId, version });
}
export function publishInstitutionSop(sopId: string, version: number) {
  return request('/api/professional-governance/sops/publish', { sopId, version });
}
export function saveRiskCase(input: Record<string, unknown>) {
  return request<{ ok: true; riskCase: ProfessionalRiskCase }>('/api/professional-governance/risk-cases/save-draft', input);
}
export function submitRiskCase(riskCaseId: string, version: number) {
  return request('/api/professional-governance/risk-cases/submit', { riskCaseId, version });
}
export function publishRiskCase(riskCaseId: string, version: number) {
  return request('/api/professional-governance/risk-cases/publish', { riskCaseId, version });
}
export function recordProfessionalFeedback(input: Record<string, unknown>) {
  return request('/api/professional-governance/feedback', input);
}
export function loadPlatformProfessionalQuality() {
  return request<PlatformProfessionalQuality>('/api/platform/professional-quality', {});
}

async function request<T = { ok: true }>(path: string, body: Record<string, unknown>): Promise<T> {
  const response = await fetchWithCapacityRetry(path, {
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      'content-type': 'application/json',
      'x-request-id': globalThis.crypto?.randomUUID?.() || `professional-web-${Date.now()}`
    },
    body: JSON.stringify(body)
  }, { idempotent: path.endsWith('/list') || path === '/api/platform/professional-quality' });
  const payload = await response.json().catch(() => ({})) as T & { error?: string; message?: string };
  if (!response.ok) {
    throw new AgencyApiError(
      professionalMessage(payload.error) || capacityErrorMessage(payload.error, payload.message || '专业知识请求失败'),
      response.status,
      payload.error || 'PROFESSIONAL_REQUEST_FAILED'
    );
  }
  return payload;
}

function professionalMessage(code?: string) {
  const messages: Record<string, string> = {
    PROFESSIONAL_VERSION_CONFLICT: '数据已被其他人更新，请刷新后重试。',
    PROFESSIONAL_SELF_PUBLISH_FORBIDDEN: '创建人或提交人不能审核发布自己的内容。',
    PROFESSIONAL_DEIDENTIFICATION_REQUIRED: '风险案例必须先完成脱敏确认。',
    PROFESSIONAL_SENSITIVE_DATA_FORBIDDEN: '内容中存在禁止保存的客户敏感信息。',
    PERMISSION_DENIED: '当前账号无权使用该功能。'
  };
  return code ? messages[code] || '' : '';
}
