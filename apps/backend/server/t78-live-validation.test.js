import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createT78FailureDiagnostic,
  parseT78ValidationArgs,
  runT78LiveValidation
} from '../scripts/validate-t78-live-providers.mjs';

test('T78 live validation refuses outbound calls without an explicit acknowledgement', async () => {
  await assert.rejects(runT78LiveValidation({
    env: {},
    ocrFile: '/tmp/example.jpg',
    readFile: async () => Buffer.from('invoice')
  }), /T78_LIVE_VALIDATION_NOT_ALLOWED/);
});

test('T78 live validation produces secret-free evidence for all three providers', async () => {
  const secret = 'must-never-appear';
  let searchQuery = '';
  const result = await runT78LiveValidation({
    env: {
      ALLOW_REAL_T78_VALIDATION: 'true',
      DEEPSEEK_API_KEY: secret,
      BOCHA_SEARCH_API_KEY: secret,
      TENCENT_OCR_SECRET_ID: secret,
      TENCENT_OCR_SECRET_KEY: secret
    },
    ocrFile: '/tmp/example.jpg',
    readFile: async () => Buffer.from('fictional-invoice'),
    now: () => new Date('2026-07-30T10:00:00.000Z'),
    randomUUID: () => '123e4567-e89b-42d3-a456-426614174000',
    modelProbe: async () => ({
      ok: true,
      provider: 'deepseek',
      model: 'deepseek-v4-flash',
      latencyMs: 120,
      usage: { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 }
    }),
    searchRunner: async (query) => {
      searchQuery = query;
      return {
        ok: true,
        provider: { type: 'bocha', name: '博查搜索' },
        items: [{
          title: '国家税务总局政策',
          url: 'https://www.chinatax.gov.cn/example',
          publishedAt: '2026-07-01'
        }]
      };
    },
    ocrFactory: () => ({
      async recognize() {
        return {
          ok: true,
          status: 'needs_review',
          provider: 'tencent_cloud_ocr',
          externalApiCalled: true,
          extractedFields: { invoiceNumber: 'example' },
          providerRequestId: 'request-id'
        };
      }
    })
  });

  assert.equal(result.ok, true);
  assert.equal(result.evidenceId, 't78-live-123e4567-e89b-42d3-a456-426614174000');
  assert.equal(result.providers.deepseek.ok, true);
  assert.equal(result.providers.search.sourceCount, 1);
  assert.equal(result.providers.ocr.reviewRequired, true);
  assert.equal(searchQuery, 'site:chinatax.gov.cn 小微企业 增值税 优惠政策');
  assert.equal(JSON.stringify(result).includes(secret), false);
  assert.equal(JSON.stringify(result).includes('fictional-invoice'), false);
});

test('T78 validation CLI accepts only a bounded OCR fixture argument', () => {
  assert.deepEqual(parseT78ValidationArgs(['--ocr-file', '/tmp/invoice.png']), {
    ocrFile: '/tmp/invoice.png'
  });
  assert.throws(
    () => parseT78ValidationArgs(['--ocr-file', '/tmp/invoice.exe']),
    /T78_LIVE_VALIDATION_INVALID_ARGUMENT/
  );
  assert.throws(
    () => parseT78ValidationArgs(['--unknown']),
    /T78_LIVE_VALIDATION_INVALID_ARGUMENT/
  );
});

test('T78 live validation reports each provider failure without leaking secrets', async () => {
  const secret = 'must-never-appear';
  const result = await runT78LiveValidation({
    env: {
      ALLOW_REAL_T78_VALIDATION: 'true',
      DEEPSEEK_API_KEY: secret,
      BOCHA_SEARCH_API_KEY: secret,
      TENCENT_OCR_SECRET_ID: secret,
      TENCENT_OCR_SECRET_KEY: secret,
      DEEPSEEK_MODEL: 'deepseek-chat'
    },
    ocrFile: '/tmp/example.jpg',
    readFile: async () => Buffer.from('fictional-invoice'),
    modelProbe: async () => {
      const error = new Error(secret);
      error.code = 'MODEL_CREDENTIALS_INVALID';
      throw error;
    },
    searchRunner: async () => {
      const error = new Error(secret);
      error.code = 'SEARCH_PROVIDER_RATE_LIMITED';
      throw error;
    },
    ocrFactory: () => ({
      async recognize() {
        const error = new Error(secret);
        error.code = 'OCR_PROVIDER_UNAVAILABLE';
        throw error;
      }
    })
  });
  const diagnostic = createT78FailureDiagnostic(result);

  assert.equal(result.ok, false);
  assert.equal(diagnostic.providers.deepseek.error, 'MODEL_CREDENTIALS_INVALID');
  assert.equal(diagnostic.providers.search.error, 'SEARCH_PROVIDER_RATE_LIMITED');
  assert.equal(diagnostic.providers.ocr.error, 'OCR_PROVIDER_UNAVAILABLE');
  assert.equal(JSON.stringify(result).includes(secret), false);
  assert.equal(JSON.stringify(diagnostic).includes(secret), false);
});

test('T78 live validation retries only bounded public official-domain searches', async () => {
  const queries = [];
  const result = await runT78LiveValidation({
    env: { ALLOW_REAL_T78_VALIDATION: 'true' },
    ocrFile: '/tmp/example.jpg',
    readFile: async () => Buffer.from('fictional-invoice'),
    modelProbe: async () => ({
      ok: true,
      provider: 'deepseek',
      model: 'deepseek-chat'
    }),
    searchRunner: async (query) => {
      queries.push(query);
      if (query.startsWith('site:gov.cn ')) {
        return {
          provider: '博查搜索',
          items: [{
            title: '政府公开政策',
            url: 'https://www.gov.cn/example',
            publishedAt: '2026-07-01'
          }]
        };
      }
      return { provider: '博查搜索', items: [] };
    },
    ocrFactory: () => ({
      async recognize() {
        return {
          ok: true,
          status: 'needs_review',
          provider: 'tencent_cloud_ocr'
        };
      }
    })
  });

  assert.equal(result.ok, true);
  assert.deepEqual(queries, [
    'site:chinatax.gov.cn 小微企业 增值税 优惠政策',
    'site:gov.cn 小微企业 税费 优惠政策'
  ]);
});
