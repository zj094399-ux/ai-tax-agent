import crypto from 'node:crypto';
import {
  normalizeTrustedPolicySources,
  sanitizeExternalSearchQuery
} from '../ai/customer-intelligent-answer.js';
import { appendAuthorizationAudit } from '../security/access-context.js';
import {
  buildSearchIntegrationStatus,
  normalizeSearchProviderItems,
  resolveSearchProvider,
  sanitizeSearchIntegrationError,
  validateSearchTestQuery
} from './search-governance.js';

export async function runGovernedWebSearch(query, {
  settings = {},
  env = process.env,
  fetchImpl = globalThis.fetch,
  allowUnverified = false
} = {}) {
  const text = sanitizeExternalSearchQuery(query);
  const provider = resolveSearchProvider(settings, env);
  const status = buildSearchIntegrationStatus(settings, env);
  const result = {
    query: text,
    provider: provider.name,
    items: [],
    notice: '互联网检索结果来自配置的搜索 API，仅供内部试用参考。'
  };
  let providerInvocation = null;

  try {
    if (!text) {
      result.error = 'SEARCH_QUERY_REJECTED';
    } else if (!provider.ready) {
      result.error = provider.error;
    } else if (!allowUnverified && status.state !== 'verified') {
      result.error = '搜索服务尚未通过人工验证。';
    } else if (provider.type === 'custom') {
      result.items = normalizeTrustedPolicySources(
        await searchWithCustomApi(text, provider, fetchImpl)
      );
    } else if (provider.type === 'brave') {
      result.items = normalizeTrustedPolicySources(
        await searchWithBrave(text, provider, fetchImpl)
      );
    } else if (provider.type === 'bocha') {
      providerInvocation = startSearchInvocation(provider, env);
      try {
        result.items = normalizeTrustedPolicySources(
          await searchWithBocha(text, provider, fetchImpl)
        );
        providerInvocation.outcome = 'succeeded';
      } catch (error) {
        providerInvocation.outcome = 'failed';
        providerInvocation.fallbackResult = sanitizeSearchIntegrationError(
          error instanceof Error ? error.message : 'SEARCH_PROVIDER_FAILED'
        ).code || 'SEARCH_PROVIDER_FAILED';
        throw error;
      }
    } else if (provider.type === 'official') {
      result.items = normalizeTrustedPolicySources(
        await searchOfficialPolicySites(text, fetchImpl)
      );
    }
  } catch (error) {
    result.error = error instanceof Error ? error.message : 'SEARCH_PROVIDER_FAILED';
  }

  if (providerInvocation) {
    Object.defineProperty(result, 'providerInvocations', {
      value: [providerInvocation],
      enumerable: false,
      configurable: false,
      writable: false
    });
  }

  return result;
}

function startSearchInvocation(provider, env) {
  return {
    invocationId: `provider_invocation_${crypto.randomUUID()}`,
    provider: provider.type,
    capability: 'web_search',
    outcome: 'unknown',
    units: 1,
    costMicros: pricePerThousandToCallMicros(
      env.BOCHA_PRICE_PER_1000_CNY ?? env.SEARCH_PRICE_PER_1000_CNY
    ),
    fallbackResult: '',
    occurredAt: new Date().toISOString(),
    externalApiCalled: true
  };
}

function pricePerThousandToCallMicros(value) {
  if (value === undefined || value === null || String(value).trim() === '') return 0;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return 0;
  return Math.max(0, Math.round(number * 1_000));
}

export function getSearchStatus(settings = {}, {
  env = process.env,
  currentTime = Date.now()
} = {}) {
  return buildSearchIntegrationStatus(settings, env, currentTime);
}

export async function testSearchForContext(store, context, payload = {}, options = {}) {
  ensureSearchSettings(store);
  const validation = validateSearchTestQuery(payload.query);
  if (!validation.ok) {
    appendAuthorizationAudit(store, {
      context,
      action: 'integration:search_test_rejected',
      resourceType: 'integration',
      resourceId: 'search',
      result: 'denied',
      details: { reason: validation.error }
    });
    return {
      ok: false,
      error: validation.error,
      message: validation.message,
      status: getSearchStatus(store.settings, options)
    };
  }

  const searchResult = await runGovernedWebSearch(validation.query, {
    settings: store.settings,
    env: options.env || process.env,
    fetchImpl: options.fetchImpl || globalThis.fetch,
    allowUnverified: true
  });
  const ok = searchResult.items.length > 0;
  const safeError = sanitizeSearchIntegrationError(searchResult.error);
  store.settings.integrations.searchApi.lastTest = {
    ok,
    testedAt: new Date().toISOString(),
    provider: searchResult.provider,
    resultCount: searchResult.items.length,
    error: safeError.message
  };
  appendAuthorizationAudit(store, {
    context,
    action: 'integration:search_test',
    resourceType: 'integration',
    resourceId: 'search',
    result: ok ? 'success' : 'failed',
    details: {
      provider: searchResult.provider,
      resultCount: searchResult.items.length,
      errorCode: safeError.code || null
    }
  });

  return {
    ok,
    error: ok ? undefined : safeError.code || 'SEARCH_PROVIDER_NO_OFFICIAL_RESULTS',
    message: ok
      ? `验证通过，返回 ${searchResult.items.length} 条政府官网来源。`
      : safeError.message || '未找到可用的政府官网来源。',
    result: {
      provider: searchResult.provider,
      items: searchResult.items,
      sourceCount: searchResult.items.length,
      officialSourcesOnly: true,
      errorCode: safeError.code,
      errorMessage: safeError.message
    },
    status: getSearchStatus(store.settings, options)
  };
}

function ensureSearchSettings(store) {
  store.settings = store.settings && typeof store.settings === 'object'
    ? store.settings
    : {};
  store.settings.integrations = store.settings.integrations
    && typeof store.settings.integrations === 'object'
    ? store.settings.integrations
    : {};
  store.settings.integrations.searchApi = store.settings.integrations.searchApi
    && typeof store.settings.integrations.searchApi === 'object'
    ? store.settings.integrations.searchApi
    : {};
}

async function searchWithCustomApi(query, provider, fetchImpl) {
  const headers = { 'content-type': 'application/json' };
  if (provider.key) {
    headers[provider.keyHeader] = provider.keyHeader.toLowerCase() === 'authorization'
      ? `Bearer ${provider.key}`
      : provider.key;
  }
  const requestUrl = new URL(provider.url);
  const options = {
    method: provider.method,
    headers,
    signal: AbortSignal.timeout(provider.timeoutMs || 8000)
  };
  if (provider.method === 'GET') {
    requestUrl.searchParams.set('q', query);
  } else {
    options.body = JSON.stringify({
      query,
      q: query,
      limit: 5,
      count: 5,
      summary: true
    });
  }
  const response = await fetchImpl(requestUrl, options);
  if (!response.ok) throw new Error(`搜索服务返回 ${response.status}`);
  return normalizeSearchProviderItems(await response.json());
}

async function searchWithBrave(query, provider, fetchImpl) {
  const url = new URL('https://api.search.brave.com/res/v1/web/search');
  url.searchParams.set('q', query);
  url.searchParams.set('count', '5');
  url.searchParams.set('country', 'cn');
  url.searchParams.set('search_lang', 'zh-hans');
  const response = await fetchImpl(url, {
    headers: {
      'X-Subscription-Token': provider.key,
      Accept: 'application/json'
    },
    signal: AbortSignal.timeout(provider.timeoutMs || 8000)
  });
  if (!response.ok) throw new Error(`Brave Search API 返回 ${response.status}`);
  return normalizeSearchProviderItems(await response.json());
}

async function searchWithBocha(query, provider, fetchImpl) {
  const response = await fetchImpl(new URL(provider.url), {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${provider.key}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      query,
      freshness: provider.freshness || 'oneYear',
      summary: true,
      count: 8
    }),
    signal: AbortSignal.timeout(provider.timeoutMs || 8000)
  });
  if (!response.ok) throw new Error(`博查搜索返回 ${response.status}`);
  return normalizeSearchProviderItems(await response.json());
}

async function searchOfficialPolicySites(query, fetchImpl) {
  const searches = await Promise.allSettled([
    fetchOfficialRss(`site:chinatax.gov.cn ${query}`, fetchImpl),
    fetchOfficialRss(`site:gov.cn ${query}`, fetchImpl)
  ]);
  const items = searches.flatMap((result) => result.status === 'fulfilled' ? result.value : []);
  return Array.from(new Map(items.map((item) => [item.url, item])).values()).slice(0, 8);
}

async function fetchOfficialRss(query, fetchImpl) {
  const url = `https://www.bing.com/search?format=rss&q=${encodeURIComponent(query)}`;
  const response = await fetchImpl(url, {
    headers: {
      Accept: 'application/rss+xml, application/xml, text/xml',
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0 Safari/537.36'
    },
    signal: AbortSignal.timeout(12000)
  });
  if (!response.ok) throw new Error(`官方站点检索返回 ${response.status}`);
  const xml = await response.text();
  return [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)]
    .map((match) => {
      const item = match[1];
      return {
        title: decodeXmlValue(item.match(/<title>([\s\S]*?)<\/title>/)?.[1]),
        url: decodeXmlValue(item.match(/<link>([\s\S]*?)<\/link>/)?.[1]),
        snippet: decodeXmlValue(item.match(/<description>([\s\S]*?)<\/description>/)?.[1]),
        publishedAt: decodeXmlValue(item.match(/<pubDate>([\s\S]*?)<\/pubDate>/)?.[1])
      };
    })
    .filter((item) => isOfficialPolicyUrl(item.url));
}

function decodeXmlValue(value = '') {
  return String(value)
    .replace(/^<!\[CDATA\[|\]\]>$/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/<[^>]+>/g, '')
    .trim();
}

function isOfficialPolicyUrl(value) {
  try {
    const hostname = new URL(value).hostname.toLowerCase();
    return hostname === 'gov.cn' || hostname.endsWith('.gov.cn');
  } catch {
    return false;
  }
}
