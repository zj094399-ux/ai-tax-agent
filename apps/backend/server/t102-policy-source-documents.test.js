import test from 'node:test';
import assert from 'node:assert/strict';

import {
  fetchOfficialPolicyDocuments,
  comparePolicyDocuments
} from './policy-governance/source-documents.js';

const source = [{
  title: '国家税务总局政策公告',
  url: 'https://www.chinatax.gov.cn/policy/notice.html',
  snippet: '搜索摘要',
  source: '国家税务总局',
  publishedAt: '2026-09-01'
}];

test('T102 fetches bounded official HTML and ignores navigation or layout changes', async () => {
  const first = await fetchOfficialPolicyDocuments(source, {
    fetchImpl: htmlResponse('<html><nav>旧导航</nav><article><h1>缴费政策</h1><p>适用于浙江省小规模纳税人，自2026年9月1日起执行。</p><p>申报期限为15日。</p></article></html>')
  });
  const reformatted = await fetchOfficialPolicyDocuments(source, {
    fetchImpl: htmlResponse('<html><header>新导航和广告位</header><main><h1>缴费政策</h1>\n<p>适用于浙江省小规模纳税人，自 2026 年 9 月 1 日起执行。</p><p>申报期限为 15 日。</p></main></html>')
  });

  assert.equal(first[0].status, 'fetched');
  assert.equal(first[0].excerpt.includes('旧导航'), false);
  assert.equal(first[0].contentHash, reformatted[0].contentHash);
  assert.equal(comparePolicyDocuments(first, reformatted).classification, 'unchanged');
  assert.deepEqual(first[0].extractedFacts.dates, ['2026年9月1日']);
  assert.deepEqual(first[0].extractedFacts.deadlines, ['15日']);
  assert.deepEqual(first[0].extractedFacts.scopeTerms, ['小规模纳税人', '浙江省']);
});

test('T102 marks amount, deadline or scope changes as substantive evidence', async () => {
  const previous = await fetchOfficialPolicyDocuments(source, {
    fetchImpl: htmlResponse('<article><p>适用于浙江省小规模纳税人，自2026年9月1日起，申报期限为15日，减免金额10000元。</p></article>')
  });
  const current = await fetchOfficialPolicyDocuments(source, {
    fetchImpl: htmlResponse('<article><p>适用于浙江省一般纳税人，自2026年10月1日起，申报期限为20日，减免金额8000元。</p></article>')
  });
  const difference = comparePolicyDocuments(previous, current);

  assert.equal(difference.classification, 'substantive_change');
  assert.deepEqual(difference.changedSignals.sort(), ['amounts', 'dates', 'deadlines', 'scopeTerms'].sort());
});

test('T102 preserves percentage and negative-sign meaning in the content hash', async () => {
  const percent = await fetchOfficialPolicyDocuments(source, {
    fetchImpl: htmlResponse('<article><p>附加税率为5%，调整额为-100元。</p></article>')
  });
  const withoutSymbols = await fetchOfficialPolicyDocuments(source, {
    fetchImpl: htmlResponse('<article><p>附加税率为5，调整额为100元。</p></article>')
  });
  assert.equal(comparePolicyDocuments(percent, withoutSymbols).classification, 'substantive_change');
});

test('T102 refuses non-government source and cross-domain redirect', async () => {
  const invalid = await fetchOfficialPolicyDocuments([{ ...source[0], url: 'https://example.com/policy' }], {
    fetchImpl: htmlResponse('<article>不应读取</article>')
  });
  assert.equal(invalid[0].status, 'rejected');
  assert.equal(invalid[0].errorCode, 'POLICY_SOURCE_NOT_OFFICIAL');

  const redirected = await fetchOfficialPolicyDocuments(source, {
    fetchImpl: htmlResponse('<article>伪造正文</article>', 'https://example.com/landing')
  });
  assert.equal(redirected[0].status, 'rejected');
  assert.equal(redirected[0].errorCode, 'POLICY_SOURCE_REDIRECT_NOT_OFFICIAL');
});

function htmlResponse(html, url = source[0].url) {
  return async () => {
    const response = new Response(html, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
    Object.defineProperty(response, 'url', { value: url });
    return response;
  };
}
