import { capacityErrorMessage, fetchWithCapacityRetry } from './capacity-fetch';

export type SearchIntegrationState = 'disabled' | 'not_configured' | 'unverified' | 'verified' | 'error';

export type SearchIntegrationStatus = {
  ok: true;
  state: SearchIntegrationState;
  configured: boolean;
  executionEnabled: boolean;
  provider: {
    type: 'none' | 'official' | 'custom' | 'brave' | 'bocha';
    name: string;
    source: string;
    method: string | null;
    requiresCredential: boolean;
  };
  endpointHost: string | null;
  timeoutMs: number | null;
  officialSourcesOnly: true;
  lastTest: {
    ok: boolean;
    testedAt: string;
    provider: string;
    resultCount: number;
    fresh: boolean;
    errorCode: string;
    errorMessage: string;
  } | null;
};

export type SearchIntegrationTestResponse = {
  ok: boolean;
  error?: 'SEARCH_TEST_QUERY_REQUIRED'
    | 'SEARCH_TEST_QUERY_TOO_LONG'
    | 'SEARCH_TEST_QUERY_SENSITIVE'
    | 'SEARCH_EXECUTION_DISABLED'
    | 'SEARCH_PROVIDER_NOT_CONFIGURED'
    | 'SEARCH_PROVIDER_CREDENTIALS_INVALID'
    | 'SEARCH_PROVIDER_QUOTA_EXHAUSTED'
    | 'SEARCH_PROVIDER_RATE_LIMITED'
    | 'SEARCH_PROVIDER_TIMEOUT'
    | 'SEARCH_PROVIDER_HTTP_ERROR'
    | 'SEARCH_PROVIDER_FAILED'
    | 'SEARCH_PROVIDER_NO_OFFICIAL_RESULTS';
  message: string;
  result?: {
    provider: string;
    sourceCount: number;
    officialSourcesOnly: true;
    errorCode?: string;
    errorMessage?: string;
    items: Array<{
      title: string;
      snippet?: string;
      url: string;
      source?: string;
      publishedAt?: string | null;
    }>;
  };
  status: SearchIntegrationStatus;
};

export async function loadSearchIntegrationStatus(): Promise<SearchIntegrationStatus> {
  return request<SearchIntegrationStatus>('/api/integrations/search/status', {}, true);
}

export async function testSearchIntegration(query: string): Promise<SearchIntegrationTestResponse> {
  return request<SearchIntegrationTestResponse>('/api/integrations/search/test', { query }, false);
}

async function request<T>(path: string, body: Record<string, unknown>, idempotent: boolean): Promise<T> {
  const response = await fetchWithCapacityRetry(path, {
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      'content-type': 'application/json',
      'x-request-id': globalThis.crypto?.randomUUID?.() || `search-${Date.now()}`
    },
    body: JSON.stringify(body)
  }, { idempotent });
  const payload = await response.json().catch(() => ({})) as T & { error?: string; message?: string };
  if (!response.ok) {
    throw new Error(searchErrorMessage(payload.error || 'REQUEST_FAILED', payload.message));
  }
  return payload;
}

function searchErrorMessage(code: string, fallback?: string) {
  const messages: Record<string, string> = {
    PERMISSION_DENIED: '当前账号没有管理联网检索的权限。',
    SEARCH_TEST_QUERY_REQUIRED: '请输入需要验证的公开政策问题。',
    SEARCH_TEST_QUERY_TOO_LONG: '测试问题不能超过 80 个字符。',
    SEARCH_TEST_QUERY_SENSITIVE: '测试问题不能包含客户、企业或个人敏感标识。'
  };
  return messages[code] || capacityErrorMessage(code, fallback || '联网检索服务请求失败。');
}
