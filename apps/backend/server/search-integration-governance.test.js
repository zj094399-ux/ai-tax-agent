import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildSearchIntegrationStatus,
  normalizeSearchProviderItems,
  resolveSearchProvider,
  validateSearchTestQuery
} from './integrations/search-governance.js';
import { runGovernedWebSearch } from './integrations/search-service.js';

test('search status distinguishes disabled, unconfigured, unverified, verified and failed without exposing credentials', () => {
  const secret = 'search-secret-must-not-leak';
  const configuredSettings = {
    integrations: {
      searchApi: {
        provider: 'custom',
        customUrl: 'https://search.example.cn/private/path?token=hidden',
        method: 'POST',
        apiKey: secret,
        keyHeader: 'Authorization'
      }
    }
  };

  const disabled = buildSearchIntegrationStatus(configuredSettings, {
    SEARCH_EXECUTION_ENABLED: 'false'
  });
  assert.equal(disabled.state, 'disabled');
  assert.equal(disabled.configured, true);
  assert.equal(disabled.endpointHost, 'search.example.cn');
  assert.equal(JSON.stringify(disabled).includes(secret), false);
  assert.equal(JSON.stringify(disabled).includes('/private/path'), false);

  const unconfigured = buildSearchIntegrationStatus({
    integrations: { searchApi: { provider: 'none' } }
  }, {
    SEARCH_EXECUTION_ENABLED: 'true'
  });
  assert.equal(unconfigured.state, 'not_configured');

  const unverified = buildSearchIntegrationStatus(configuredSettings, {
    SEARCH_EXECUTION_ENABLED: 'true'
  });
  assert.equal(unverified.state, 'unverified');

  const verified = buildSearchIntegrationStatus({
    integrations: {
      searchApi: {
        ...configuredSettings.integrations.searchApi,
        lastTest: {
          ok: true,
          testedAt: new Date().toISOString(),
          provider: '自建搜索服务',
          resultCount: 3
        }
      }
    }
  }, {
    SEARCH_EXECUTION_ENABLED: 'true'
  });
  assert.equal(verified.state, 'verified');
  assert.equal(verified.lastTest.resultCount, 3);

  const failed = buildSearchIntegrationStatus({
    integrations: {
      searchApi: {
        ...configuredSettings.integrations.searchApi,
        lastTest: {
          ok: false,
          testedAt: new Date().toISOString(),
          provider: '自建搜索服务',
          resultCount: 0,
          error: `fetch failed ${secret}`
        }
      }
    }
  }, {
    SEARCH_EXECUTION_ENABLED: 'true'
  });
  assert.equal(failed.state, 'error');
  assert.equal(failed.lastTest.errorCode, 'SEARCH_PROVIDER_FAILED');
  assert.equal(JSON.stringify(failed).includes(secret), false);
});

test('environment custom search configuration overrides the default official provider safely', () => {
  const provider = resolveSearchProvider({
    integrations: { searchApi: { provider: 'official' } }
  }, {
    SEARCH_EXECUTION_ENABLED: 'true',
    SEARCH_API_URL: 'https://api.bochaai.com/v1/web-search',
    SEARCH_API_METHOD: 'POST',
    SEARCH_API_KEY: 'server-only-secret',
    SEARCH_API_KEY_HEADER: 'Authorization'
  });

  assert.equal(provider.type, 'custom');
  assert.equal(provider.ready, true);
  assert.equal(provider.url, 'https://api.bochaai.com/v1/web-search');
  assert.equal(provider.key, 'server-only-secret');
});

test('Bocha environment configuration resolves to the named production adapter', () => {
  const provider = resolveSearchProvider({}, {
    SEARCH_EXECUTION_ENABLED: 'true',
    BOCHA_SEARCH_API_KEY: 'server-only-secret',
    BOCHA_SEARCH_API_URL: 'https://api.bochaai.com/v1/web-search'
  });

  assert.equal(provider.type, 'bocha');
  assert.equal(provider.name, '博查搜索');
  assert.equal(provider.ready, true);
  assert.equal(provider.url, 'https://api.bochaai.com/v1/web-search');
  assert.equal(provider.key, 'server-only-secret');
});

test('Bocha search uses its documented non-streaming request and normalizes sources', async () => {
  let request;
  const result = await runGovernedWebSearch('2026年小微企业增值税优惠政策', {
    settings: {
      integrations: {
        searchApi: {
          lastTest: {
            ok: true,
            testedAt: new Date().toISOString(),
            provider: '博查搜索',
            resultCount: 1
          }
        }
      }
    },
    env: {
      SEARCH_EXECUTION_ENABLED: 'true',
      BOCHA_SEARCH_API_KEY: 'server-only-secret',
      BOCHA_SEARCH_API_URL: 'https://api.bochaai.com/v1/web-search'
    },
    fetchImpl: async (url, options) => {
      request = { url: String(url), options };
      return new Response(JSON.stringify({
        data: {
          webPages: {
            value: [{
              name: '国家税务总局政策',
              snippet: '公开政策摘要',
              url: 'https://www.chinatax.gov.cn/chinatax/n810341/index.html',
              siteName: '国家税务总局',
              datePublished: '2026-07-01'
            }]
          }
        }
      }), { status: 200 });
    }
  });

  assert.equal(request.url, 'https://api.bochaai.com/v1/web-search');
  assert.equal(request.options.method, 'POST');
  assert.equal(request.options.headers.Authorization, 'Bearer server-only-secret');
  assert.deepEqual(JSON.parse(request.options.body), {
    query: '2026年小微企业增值税优惠政策',
    freshness: 'oneYear',
    summary: true,
    count: 8
  });
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].source, '国家税务总局');
});

test('search test query rejects sensitive identifiers before any provider call', () => {
  assert.deepEqual(validateSearchTestQuery('2026年小微企业增值税优惠政策'), {
    ok: true,
    query: '2026年小微企业增值税优惠政策'
  });
  assert.equal(validateSearchTestQuery('').error, 'SEARCH_TEST_QUERY_REQUIRED');
  assert.equal(validateSearchTestQuery('a'.repeat(81)).error, 'SEARCH_TEST_QUERY_TOO_LONG');
  assert.equal(validateSearchTestQuery('查询手机号 13800138000 的记录').error, 'SEARCH_TEST_QUERY_SENSITIVE');
  assert.equal(validateSearchTestQuery('身份证 11010519491231002X').error, 'SEARCH_TEST_QUERY_SENSITIVE');
  assert.equal(validateSearchTestQuery('银行卡 6222020200001234567').error, 'SEARCH_TEST_QUERY_SENSITIVE');
  assert.equal(validateSearchTestQuery('联系 test@example.com').error, 'SEARCH_TEST_QUERY_SENSITIVE');
});

test('Bocha-compatible nested results normalize to the common search contract', () => {
  const items = normalizeSearchProviderItems({
    data: {
      webPages: {
        value: [{
          name: '国家税务总局政策',
          snippet: '公开政策摘要',
          url: 'https://www.chinatax.gov.cn/chinatax/n810341/index.html',
          siteName: '国家税务总局',
          datePublished: '2026-07-01'
        }]
      }
    }
  });

  assert.deepEqual(items, [{
    title: '国家税务总局政策',
    snippet: '公开政策摘要',
    url: 'https://www.chinatax.gov.cn/chinatax/n810341/index.html',
    source: '国家税务总局',
    publishedAt: '2026-07-01'
  }]);
});

test('runtime search remains blocked until an explicit administrator test succeeds', async () => {
  let calls = 0;
  const result = await runGovernedWebSearch('小微企业增值税政策', {
    settings: {
      integrations: {
        searchApi: {
          provider: 'custom',
          customUrl: 'https://search.example.cn/v1/search',
          method: 'POST'
        }
      }
    },
    env: { SEARCH_EXECUTION_ENABLED: 'true' },
    fetchImpl: async () => {
      calls += 1;
      return new Response(JSON.stringify({ results: [] }), { status: 200 });
    }
  });

  assert.equal(calls, 0);
  assert.equal(result.items.length, 0);
  assert.match(result.error || '', /人工验证/);
});

test('immutable production provider validation admits the server search provider without tenant test state', async () => {
  let calls = 0;
  const env = {
    SEARCH_EXECUTION_ENABLED: 'true',
    SEARCH_PROVIDER_PRODUCTION_VALIDATED: 'true',
    SEARCH_PROVIDER_VALIDATION_EVIDENCE_ID: 'release-evidence-test',
    BOCHA_SEARCH_API_KEY: 'server-only-secret',
    BOCHA_SEARCH_API_URL: 'https://api.bochaai.com/v1/web-search'
  };
  const status = buildSearchIntegrationStatus({}, env);
  const result = await runGovernedWebSearch('杭州市社保最低缴纳基数是什么', {
    settings: {},
    env,
    fetchImpl: async () => {
      calls += 1;
      return new Response(JSON.stringify({
        data: {
          webPages: {
            value: [{
              name: '浙江省社会保险费缴费基数上下限标准',
              snippet: '2025年缴费基数下限为4986元/月。',
              url: 'https://zhejiang.chinatax.gov.cn/art/2025/12/11/policy.html',
              siteName: '国家税务总局浙江省税务局',
              datePublished: '2025-12-11'
            }]
          }
        }
      }), { status: 200 });
    }
  });

  assert.equal(status.state, 'verified');
  assert.equal(status.validationSource, 'production_release');
  assert.equal(calls, 1);
  assert.equal(result.items.length, 1);
});

test('production validation flag without immutable evidence does not admit runtime search', async () => {
  let calls = 0;
  const result = await runGovernedWebSearch('杭州市社保最低缴纳基数是什么', {
    settings: {},
    env: {
      SEARCH_EXECUTION_ENABLED: 'true',
      SEARCH_PROVIDER_PRODUCTION_VALIDATED: 'true',
      BOCHA_SEARCH_API_KEY: 'server-only-secret'
    },
    fetchImpl: async () => {
      calls += 1;
      return new Response('{}', { status: 200 });
    }
  });

  assert.equal(calls, 0);
  assert.match(result.error || '', /人工验证/);
});
