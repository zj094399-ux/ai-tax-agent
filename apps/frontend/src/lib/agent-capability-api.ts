import { capacityErrorMessage, fetchWithCapacityRetry } from './capacity-fetch';
import type { BackendAgent } from './agency-api';

export type BusinessCapabilityAvailability =
  | 'manual_available'
  | 'restricted_trial'
  | 'safely_disabled'
  | 'not_open';

export type BusinessCapability = {
  id: string;
  name: string;
  description: string;
  riskLevel: 'low' | 'medium' | 'high';
  defaultAvailability: BusinessCapabilityAvailability;
  responsibleRoles: string[];
  allowedAiOutputs: string[];
  allowedDataDomains: string[];
  linkedAgentIds: string[];
  responsibilityMode: 'human_accountable';
  aiCanBeResponsibleParty: false;
  formalActionRequiresHuman: true;
  allowedByPlan: boolean;
  aiEnabled: boolean;
  aiReadiness?: 'available_for_safe_preparation' | 'safely_disabled_pending_published_knowledge' | 'safely_disabled_pending_call_quota' | 'safely_disabled_pending_supplier_budget' | 'unknown' | 'manual_only';
  hasResponsibleHuman: boolean;
  availability: BusinessCapabilityAvailability;
  unavailableReasons: string[];
};

export type AgentCapabilityCatalog = {
  ok: true;
  agents: BackendAgent[];
  businessCapabilities: BusinessCapability[];
};

export async function loadAgentCapabilityCatalog(): Promise<AgentCapabilityCatalog> {
  const response = await fetchWithCapacityRetry('/api/agents/list', {
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      'content-type': 'application/json',
      'x-request-id': createRequestId()
    },
    body: '{}'
  }, { idempotent: true });
  const payload = await response.json().catch(() => ({})) as Partial<AgentCapabilityCatalog> & {
    error?: string;
    message?: string;
  };
  if (!response.ok) {
    throw new Error(capacityErrorMessage(payload.error, payload.message || '业务服务加载失败，请稍后重试。'));
  }
  if (!Array.isArray(payload.businessCapabilities)) {
    throw new Error('业务服务数据不完整，请刷新后重试。');
  }
  return {
    ok: true,
    agents: Array.isArray(payload.agents) ? payload.agents : [],
    businessCapabilities: payload.businessCapabilities
  };
}

function createRequestId() {
  return globalThis.crypto?.randomUUID?.() || `web-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}
