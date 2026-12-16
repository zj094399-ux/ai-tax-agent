const SEARCH_TEST_MAX_LENGTH = 80;
const SEARCH_TEST_FRESH_MS = 30 * 24 * 60 * 60 * 1000;

export function resolveSearchProvider(settings = {}, env = process.env) {
  const config = settings?.integrations?.searchApi || {};
  const executionEnabled = String(env.SEARCH_EXECUTION_ENABLED || '').toLowerCase() === 'true';
  const configuredProvider = configuredSearchProvider(config, env);

  if (!configuredProvider) {
    return {
      type: 'none',
      name: '搜索服务',
      configured: false,
      ready: false,
      executionEnabled,
      source: 'none',
      error: executionEnabled
        ? '稳定搜索服务尚未配置。'
        : '真实外部调用已安全停用。'
    };
  }

  if (!executionEnabled) {
    return {
      ...configuredProvider,
      configured: true,
      ready: false,
      executionEnabled: false,
      error: '真实外部调用已安全停用。完成服务验证后才能启用。'
    };
  }

  return {
    ...configuredProvider,
    configured: true,
    ready: true,
    executionEnabled: true
  };
}

export function buildSearchIntegrationStatus(settings = {}, env = process.env, currentTime = Date.now()) {
  const provider = resolveSearchProvider(settings, env);
  const lastTest = safeLastTest(settings?.integrations?.searchApi?.lastTest, currentTime);
  const productionReleaseValidated = hasImmutableProductionValidation(provider, env);
  let state = 'unverified';

  if (!provider.executionEnabled) state = 'disabled';
  else if (!provider.configured) state = 'not_configured';
  else if (productionReleaseValidated) state = 'verified';
  else if (!lastTest) state = 'unverified';
  else if (!lastTest.ok) state = 'error';
  else if (!lastTest.fresh) state = 'unverified';
  else state = 'verified';

  return {
    ok: true,
    state,
    configured: provider.configured,
    executionEnabled: provider.executionEnabled,
    provider: {
      type: provider.type,
      name: provider.name,
      source: provider.source,
      method: provider.method || null,
    requiresCredential: provider.type === 'brave'
      || provider.type === 'bocha'
      || Boolean(provider.key)
    },
    endpointHost: safeEndpointHost(provider.url),
    timeoutMs: provider.timeoutMs || null,
    officialSourcesOnly: true,
    validationSource: productionReleaseValidated
      ? 'production_release'
      : state === 'verified'
        ? 'administrator_test'
        : null,
    lastTest
  };
}

function hasImmutableProductionValidation(provider, env) {
  if (provider?.source !== 'server_environment' || !provider?.configured || !provider?.executionEnabled) {
    return false;
  }
  const validated = String(env.SEARCH_PROVIDER_PRODUCTION_VALIDATED || '').trim().toLowerCase() === 'true';
  const evidenceId = String(env.SEARCH_PROVIDER_VALIDATION_EVIDENCE_ID || '').trim();
  return validated && evidenceId.length > 0;
}

export function validateSearchTestQuery(value) {
  const query = String(value || '').replace(/\s+/g, ' ').trim();
  if (!query) {
    return {
      ok: false,
      error: 'SEARCH_TEST_QUERY_REQUIRED',
      message: '请输入需要验证的公开政策问题。'
    };
  }
  if (query.length > SEARCH_TEST_MAX_LENGTH) {
    return {
      ok: false,
      error: 'SEARCH_TEST_QUERY_TOO_LONG',
      message: `测试问题不能超过 ${SEARCH_TEST_MAX_LENGTH} 个字符。`
    };
  }
  if (containsSensitiveIdentifier(query)) {
    return {
      ok: false,
      error: 'SEARCH_TEST_QUERY_SENSITIVE',
      message: '测试问题疑似包含个人或企业敏感标识，请仅使用不含客户信息的公开政策问题。'
    };
  }
  return { ok: true, query };
}

export function sanitizeSearchIntegrationError(value) {
  const text = String(value || '').trim();
  if (!text) return { code: '', message: '' };
  if (/暂停|停用|API_EXECUTION_ENABLED/i.test(text)) {
    return { code: 'SEARCH_EXECUTION_DISABLED', message: '真实外部调用当前处于安全停用状态。' };
  }
  if (/未配置|not configured/i.test(text)) {
    return { code: 'SEARCH_PROVIDER_NOT_CONFIGURED', message: '搜索服务尚未配置。' };
  }
  if (/未验证|人工验证/i.test(text)) {
    return { code: 'SEARCH_PROVIDER_UNVERIFIED', message: '搜索服务尚未通过人工验证。' };
  }
  if (/401|403|凭据|credential|unauthorized/i.test(text)) {
    return { code: 'SEARCH_PROVIDER_CREDENTIALS_INVALID', message: '搜索服务凭据无效。' };
  }
  if (/402|余额|欠费|quota|insufficient/i.test(text)) {
    return { code: 'SEARCH_PROVIDER_QUOTA_EXHAUSTED', message: '搜索服务额度不足。' };
  }
  if (/429|rate.?limit|限流/i.test(text)) {
    return { code: 'SEARCH_PROVIDER_RATE_LIMITED', message: '搜索服务请求过于频繁。' };
  }
  if (/timeout|timed out|abort|超时/i.test(text)) {
    return { code: 'SEARCH_PROVIDER_TIMEOUT', message: '搜索服务响应超时。' };
  }
  if (/HTTP\s*\d{3}|返回\s*\d{3}/i.test(text)) {
    return { code: 'SEARCH_PROVIDER_HTTP_ERROR', message: '搜索服务返回异常状态。' };
  }
  return { code: 'SEARCH_PROVIDER_FAILED', message: '搜索服务验证失败。' };
}

export function normalizeSearchProviderItems(data) {
  const rawItems = Array.isArray(data)
    ? data
    : Array.isArray(data?.items)
      ? data.items
      : Array.isArray(data?.results)
        ? data.results
        : Array.isArray(data?.web?.results)
          ? data.web.results
          : Array.isArray(data?.webPages?.value)
            ? data.webPages.value
            : Array.isArray(data?.data?.webPages?.value)
              ? data.data.webPages.value
              : [];
  return rawItems.slice(0, 8).map((item) => ({
    title: String(item?.title || item?.name || '').trim(),
    snippet: String(item?.snippet || item?.description || item?.summary || '').trim(),
    url: String(item?.url || item?.link || '').trim(),
    source: String(item?.source || item?.publisher || item?.siteName || '').trim(),
    publishedAt: item?.publishedAt
      || item?.published_at
      || item?.publishDate
      || item?.datePublished
      || item?.date
      || item?.pubDate
      || null
  })).filter((item) => item.title && item.url);
}

function configuredSearchProvider(config, env) {
  if (config.provider === 'custom' && config.customUrl) {
    return {
      type: 'custom',
      name: '自建或国内搜索服务',
      source: 'organization_settings',
      url: String(config.customUrl),
      method: String(config.method || 'GET').toUpperCase(),
      key: String(config.apiKey || ''),
      keyHeader: String(config.keyHeader || 'Authorization'),
      timeoutMs: searchTimeoutMs(config.timeoutMs)
    };
  }
  if (config.provider === 'brave' && config.braveApiKey) {
    return {
      type: 'brave',
      name: 'Brave Search API',
      source: 'organization_settings',
      key: String(config.braveApiKey),
      timeoutMs: searchTimeoutMs(config.timeoutMs)
    };
  }
  if (env.BOCHA_SEARCH_API_KEY) {
    return {
      type: 'bocha',
      name: '博查搜索',
      source: 'server_environment',
      url: String(env.BOCHA_SEARCH_API_URL || 'https://api.bochaai.com/v1/web-search'),
      key: String(env.BOCHA_SEARCH_API_KEY),
      freshness: String(env.BOCHA_SEARCH_FRESHNESS || 'oneYear'),
      timeoutMs: searchTimeoutMs(env.SEARCH_API_TIMEOUT_MS)
    };
  }
  if (env.SEARCH_API_URL) {
    return {
      type: 'custom',
      name: '服务端搜索 API',
      source: 'server_environment',
      url: String(env.SEARCH_API_URL),
      method: String(env.SEARCH_API_METHOD || 'GET').toUpperCase(),
      key: String(env.SEARCH_API_KEY || ''),
      keyHeader: String(env.SEARCH_API_KEY_HEADER || 'Authorization'),
      timeoutMs: searchTimeoutMs(env.SEARCH_API_TIMEOUT_MS)
    };
  }
  if (env.BRAVE_SEARCH_API_KEY) {
    return {
      type: 'brave',
      name: 'Brave Search API',
      source: 'server_environment',
      key: String(env.BRAVE_SEARCH_API_KEY),
      timeoutMs: searchTimeoutMs(env.SEARCH_API_TIMEOUT_MS)
    };
  }
  if (config.provider === 'official') {
    return {
      type: 'official',
      name: '政府官网检索',
      source: 'built_in',
      timeoutMs: searchTimeoutMs(config.timeoutMs)
    };
  }
  return null;
}

function safeLastTest(value, currentTime) {
  if (!value?.testedAt) return null;
  const testedAt = new Date(value.testedAt);
  const testedAtMs = testedAt.getTime();
  if (!Number.isFinite(testedAtMs)) return null;
  const error = sanitizeSearchIntegrationError(value.error);
  return {
    ok: Boolean(value.ok),
    testedAt: testedAt.toISOString(),
    provider: String(value.provider || ''),
    resultCount: Math.max(0, Number(value.resultCount) || 0),
    fresh: currentTime - testedAtMs >= 0 && currentTime - testedAtMs < SEARCH_TEST_FRESH_MS,
    errorCode: error.code,
    errorMessage: error.message
  };
}

function safeEndpointHost(value) {
  if (!value) return null;
  try {
    return new URL(String(value)).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function containsSensitiveIdentifier(query) {
  return [
    /\b1[3-9]\d{9}\b/,
    /\b\d{17}[\dXx]\b/,
    /\b\d{16,19}\b/,
    /\b[0-9A-HJ-NPQRTUWXY]{18}\b/i,
    /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i
  ].some((pattern) => pattern.test(query));
}

function searchTimeoutMs(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return 8000;
  return Math.max(1000, Math.min(20000, Math.trunc(number)));
}
