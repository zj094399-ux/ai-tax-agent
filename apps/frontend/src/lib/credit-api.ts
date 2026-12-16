import { AgencyApiError } from './agency-api';
import { capacityErrorMessage, fetchWithCapacityRetry } from './capacity-fetch';

export type CreditBillingStatus = 'active' | 'disabled';

export type CreditUserLimit = {
  userId: string;
  name?: string;
  status: 'active' | 'released' | 'not_configured' | string;
  limit: number | null;
  used: number;
  remaining: number | null;
};

export type CreditSummary = {
  ok: true;
  organizationId: string;
  billingStatus: CreditBillingStatus;
  billingEffectiveAt: string | null;
  planId?: string | null;
  planName?: string | null;
  cycleCredits?: number | null;
  periodStartAt?: string | null;
  periodEndAt?: string | null;
  availableCredits: number;
  reservedCredits: number;
  consumedCredits: number;
  unknownCredits: number;
  userLimits?: CreditUserLimit[];
};

export type PlatformCreditSummary = CreditSummary & {
  providerCostMicros: number;
};

export type WorkbenchCreditSummary = {
  ok: true;
  organizationId: string;
  userId: string;
  status: CreditUserLimit['status'];
  limit: number | null;
  used: number;
  remaining: number | null;
};

export type CreditLedgerItem = {
  id: string;
  organizationId: string;
  enterpriseId?: string | null;
  periodId?: string | null;
  batchId?: string | null;
  reservationId?: string | null;
  rootTaskId?: string | null;
  action: string;
  credits: number;
  actorUserId: string;
  resourceType: string;
  resourceId: string;
  reason: string;
  createdAt: string;
};

export type ProviderCostItem = {
  id: string;
  organizationId: string;
  enterpriseId: string;
  taskId: string;
  provider: string;
  capability: string;
  outcome: string;
  units: number;
  costMicros: number;
  createdAt: string;
};

type CreditLedgerResponse = {
  ok: true;
  organizationId: string;
  items: CreditLedgerItem[];
};

export function loadPlatformCreditSummary(organizationId: string): Promise<PlatformCreditSummary> {
  return creditRequest('/api/platform/credits/summary', { organizationId }, true);
}

export function loadPlatformCreditLedger(organizationId: string): Promise<CreditLedgerResponse> {
  return creditRequest('/api/platform/credits/ledger', { organizationId }, true);
}

export function loadPlatformProviderCosts(organizationId: string) {
  return creditRequest<{ ok: true; organizationId: string; items: ProviderCostItem[] }>(
    '/api/platform/provider-costs/list',
    { organizationId },
    true
  );
}

export function activatePlatformCredits(input: {
  organizationId: string;
  planId: string;
  billingEffectiveAt: string;
  timeZone: string;
}) {
  return creditRequest<{ ok: true; binding: { billingStatus: CreditBillingStatus } }>(
    '/api/platform/credits/activate',
    input
  );
}

export function disablePlatformCredits(input: { organizationId: string; reason: string }) {
  return creditRequest<{ ok: true; binding: { billingStatus: CreditBillingStatus } }>(
    '/api/platform/credits/disable',
    input
  );
}

export function topUpPlatformCredits(input: {
  organizationId: string;
  credits: 100 | 500 | 1000;
  reason: string;
  idempotencyKey: string;
}) {
  return creditRequest<{ ok: true; batch: { id: string; grantedCredits: number; expiresAt: string }; replayed: boolean }>(
    '/api/platform/credits/top-up',
    input
  );
}

export function reversePlatformTopUpBatch(input: {
  organizationId: string;
  batchId: string;
  reason: string;
}) {
  return creditRequest<{
    ok: true;
    batch: { id: string; remainingCredits: number };
    reversedCredits: number;
    blockedReservedCredits: number;
    reversalMode: 'full' | 'available_only';
    replayed: boolean;
  }>('/api/platform/credits/top-up/reverse', input);
}

export function reversePlatformConsumedCredit(input: {
  organizationId: string;
  rootTaskId: string;
  reason: string;
}) {
  return creditRequest<{ ok: true; reservation: { rootTaskId: string; status: 'reversed' }; replayed: boolean }>(
    '/api/platform/credits/reverse',
    input
  );
}

export function loadOrganizationCreditSummary(): Promise<CreditSummary> {
  return creditRequest('/api/org/credits/summary', {}, true);
}

export function loadOrganizationCreditLedger(): Promise<CreditLedgerResponse> {
  return creditRequest('/api/org/credits/ledger', {}, true);
}

export function updateOrganizationUserCreditLimit(input: { userId: string; limit: number }) {
  return creditRequest<{ ok: true; userLimit: { userId: string; status: string; limit: number } }>(
    '/api/org/credits/user-limit',
    input
  );
}

export function loadWorkbenchCreditSummary(): Promise<WorkbenchCreditSummary> {
  return creditRequest('/api/workbench/credits/me', {}, true);
}

export function createCreditMutationId(prefix: string): string {
  const suffix = globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  return `${prefix}:${suffix}`;
}

async function creditRequest<T>(
  path: string,
  body: Record<string, unknown>,
  idempotent = false
): Promise<T> {
  const response = await fetchWithCapacityRetry(path, {
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      'content-type': 'application/json',
      'x-request-id': createCreditMutationId('credits-web')
    },
    body: JSON.stringify(body)
  }, { idempotent });
  const payload = await response.json().catch(() => ({})) as T & { error?: string; message?: string };
  if (!response.ok) {
    const code = payload.error || 'CREDIT_REQUEST_FAILED';
    throw new AgencyApiError(
      creditErrorMessage(code, payload.message),
      response.status,
      code
    );
  }
  return payload;
}

function creditErrorMessage(code: string, fallback?: string): string {
  if (code === 'T81_CREDITS_INSUFFICIENT') return '机构额度不足，请联系平台补充额度。';
  if (code === 'T81_USER_CREDIT_LIMIT_EXCEEDED') return '本周期本人任务额度不足，请联系机构管理员。';
  if (code === 'T81_BILLING_DISABLED') return '机构额度服务已停用，无法创建新任务。';
  if (code === 'T81_UNKNOWN_MANUAL_REVIEW_REQUIRED') return '该任务额度状态待人工核对，不能自动变更。';
  if (code === 'T81_TOP_UP_AMOUNT_INVALID') return '只能补充 100、500 或 1000 额度。';
  return capacityErrorMessage(code, fallback || '额度数据请求失败，请稍后重试。');
}
