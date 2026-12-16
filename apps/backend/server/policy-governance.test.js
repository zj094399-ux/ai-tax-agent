import test from 'node:test';
import assert from 'node:assert/strict';
import { PERMISSIONS } from './db/statuses.js';
import {
  collectPolicyCandidate,
  listPolicyGovernance,
  reviewPolicyCandidate
} from './policy-governance/service.js';

const organizationId = 'org_policy_a';
const editor = context('editor', [PERMISSIONS.KNOWLEDGE_EDIT]);
const reviewer = context('reviewer', [PERMISSIONS.KNOWLEDGE_PUBLISH]);

test('policy candidate requires verified governed search and preserves failed state without publishing knowledge', async () => {
  const store = fixture();
  const listed = listPolicyGovernance(store, editor);
  assert.deepEqual(listed.capabilities, { canCollect: true, canPublish: false });
  const task = listed.tasks[0];
  const result = await collectPolicyCandidate(store, editor, {
    taskId: task.id,
    version: task.version
  }, {
    env: { SEARCH_EXECUTION_ENABLED: 'false' }
  });
  assert.equal(result.ok, false);
  assert.equal(result.task.status, 'collection_failed');
  assert.equal(store.knowledgeBase.length, 0);
});

test('policy task list normalizes legacy status labels without changing lifecycle state', () => {
  const store = fixture();
  store.policyUpdateTasks = [{
    id: 'policy_org_a_2026-07_social_security_housing',
    organizationId,
    tenantId: organizationId,
    month: '2026-07',
    topic: 'social_security_housing',
    title: '社保与公积金政策',
    query: '2026-07 社保政策',
    category: '政策-社保公积金',
    region: '全国',
    taxTypes: [],
    status: 'pending_collection',
    statusLabel: '待联网采集',
    evidence: [],
    version: 1,
    createdAt: '2026-07-01T00:00:00.000Z',
    updatedAt: '2026-07-01T00:00:00.000Z'
  }];

  const result = listPolicyGovernance(store, editor);

  const legacy = result.tasks.find((item) => item.id === 'policy_org_a_2026-07_social_security_housing');
  assert.equal(legacy.status, 'pending_collection');
  assert.equal(legacy.statusLabel, '待采集');
  assert.deepEqual(legacy.taxTypes, ['社保', '住房公积金']);
});

test('policy candidate requires structured confirmation and supports a single-person agency', async () => {
  const store = fixture({ verified: true });
  const task = listPolicyGovernance(store, editor).tasks[0];
  const collected = await collectPolicyCandidate(store, editor, {
    taskId: task.id,
    version: task.version
  }, {
    env: searchEnv(),
    fetchImpl: officialSearch
  });
  assert.equal(collected.ok, true);
  assert.equal(collected.task.status, 'pending_review');
  assert.equal(collected.task.evidence.length, 1);

  assert.throws(() => reviewPolicyCandidate(store, reviewer, {
    ...publishInput(collected.task),
    region: ''
  }), /POLICY_REGION_REQUIRED/);

  const published = reviewPolicyCandidate(store, {
    ...reviewer,
    actorUserId: editor.actorUserId
  }, publishInput(collected.task));
  assert.equal(published.task.status, 'published');
  assert.equal(published.knowledgeEntry.scope, 'tenant');
  assert.equal(published.knowledgeEntry.governance.formalRule, false);
  assert.equal(published.knowledgeEntry.governance.accountingWriteAllowed, false);
  assert.equal(published.knowledgeEntry.governance.region, '浙江省');
  assert.equal(published.task.reviewedBy, editor.actorUserId);
  assert.equal(store.auditLogs.some((item) => item.action === 'policy_update:published'), true);
});

test('policy tasks are tenant isolated, version checked, rejectable and deprecatable', async () => {
  const store = fixture({ verified: true });
  const first = listPolicyGovernance(store, editor).tasks[0];
  const other = listPolicyGovernance(store, context('other', [PERMISSIONS.KNOWLEDGE_EDIT], 'org_policy_b'));
  assert.equal(other.tasks.every((item) => item.organizationId === 'org_policy_b'), true);
  assert.throws(() => reviewPolicyCandidate(store, reviewer, {
    taskId: first.id,
    version: 99,
    action: 'reject',
    reviewNote: '来源不完整'
  }), /POLICY_VERSION_CONFLICT/);

  const collected = await collectPolicyCandidate(store, editor, {
    taskId: first.id,
    version: first.version
  }, { env: searchEnv(), fetchImpl: officialSearch });
  const rejected = reviewPolicyCandidate(store, reviewer, {
    taskId: first.id,
    version: collected.task.version,
    action: 'reject',
    reviewNote: '适用期间仍需补充'
  });
  assert.equal(rejected.task.status, 'rejected');

  const recollected = await collectPolicyCandidate(store, editor, {
    taskId: first.id,
    version: rejected.task.version
  }, { env: searchEnv(), fetchImpl: officialSearch });
  const published = reviewPolicyCandidate(store, reviewer, publishInput(recollected.task));
  const deprecated = reviewPolicyCandidate(store, reviewer, {
    taskId: first.id,
    version: published.task.version,
    action: 'deprecate',
    reviewNote: '政策已被新文件替代'
  });
  assert.equal(deprecated.task.status, 'deprecated');
  assert.equal(store.knowledgeBase[0].status, 'deprecated');
});

function fixture({ verified = false } = {}) {
  return {
    organizations: [{ id: organizationId, status: 'active' }, { id: 'org_policy_b', status: 'active' }],
    settings: {
      integrations: {
        searchApi: {
          provider: 'custom',
          customUrl: 'https://search.example.test/v1/web-search',
          method: 'POST',
          apiKey: 'fictional-test-key',
          keyHeader: 'Authorization',
          lastTest: verified ? {
            ok: true,
            testedAt: new Date().toISOString(),
            provider: '服务端搜索 API',
            resultCount: 1,
            error: ''
          } : null
        }
      }
    },
    knowledgeBase: [],
    auditLogs: []
  };
}
function context(actorUserId, permissions, org = organizationId) {
  return { actorUserId, organizationId: org, roles: [], permissions, allowedEnterpriseIds: [], sessionId: `session_${actorUserId}` };
}
function searchEnv() {
  return {
    SEARCH_EXECUTION_ENABLED: 'true',
    SEARCH_API_URL: 'https://search.example.test/v1/web-search',
    SEARCH_API_METHOD: 'POST',
    SEARCH_API_KEY: 'fictional-test-key',
    SEARCH_API_KEY_HEADER: 'Authorization',
    SEARCH_API_TIMEOUT_MS: '1000'
  };
}
async function officialSearch() {
  return new Response(JSON.stringify({
    data: {
      webPages: {
        value: [{
          name: '国家税务总局公开政策',
          snippet: '公开政策内容，仅供测试。',
          url: 'https://www.chinatax.gov.cn/chinatax/n810341/index.html',
          siteName: '国家税务总局',
          datePublished: '2026-07-01'
        }]
      }
    }
  }), { status: 200, headers: { 'content-type': 'application/json' } });
}
function publishInput(task) {
  return {
    taskId: task.id,
    version: task.version,
    action: 'publish',
    reviewNote: '已对照政府官网原文复核',
    region: '浙江省',
    taxTypes: ['社保', '住房公积金'],
    effectiveFrom: '2026-07-01',
    expiresAt: '2026-12-31',
    sourcePublishedAt: '2026-07-01',
    differenceSummary: '与上期相比调整缴费基数范围。',
    candidateSummary: '本条仅作为浙江地区办理参考，具体执行仍由财税人员确认。'
  };
}

test('重复已知检索证据不再产生确认待办，也不重写历史发布', async () => {
  const store = fixture({ verified: true });
  const task = listPolicyGovernance(store, editor).tasks[0];
  const first = await collectPolicyCandidate(store, editor, { taskId: task.id, version: task.version }, { env: searchEnv(), fetchImpl: officialSearch });
  const prior = { ...structuredClone(first.task), id: `${task.id}_prior`, month: '2000-01', status: 'published', publishedAt: '2000-01-01T00:00:00Z' };
  store.settings.policyGovernance.tasks.push(prior);
  const priorBefore = JSON.stringify(prior);
  store.settings.policyGovernance.tasks.find((item) => item.id === task.id).status = 'pending_collection';
  const repeat = await collectPolicyCandidate(store, editor, { taskId: task.id, version: first.task.version }, { env: searchEnv(), fetchImpl: officialSearch });
  assert.equal(repeat.task.status, 'no_new_evidence');
  assert.equal(repeat.task.comparedWithTaskId, prior.id);
  assert.equal(JSON.stringify(prior), priorBefore);
  assert.equal(store.knowledgeBase.length, 0);
});

async function priorEvidenceFixture(overrides = {}) {
  const store = fixture({ verified: true });
  const task = listPolicyGovernance(store, editor).tasks[0];
  const first = await collectPolicyCandidate(store, editor, { taskId: task.id, version: task.version }, { env: searchEnv(), fetchImpl: officialSearch });
  const prior = { ...structuredClone(first.task), id: `${task.id}_baseline`, month: '2000-01', status: 'published', ...overrides };
  store.settings.policyGovernance.tasks.push(prior);
  const current = store.settings.policyGovernance.tasks.find((item) => item.id === task.id);
  current.status = 'pending_collection';
  return { store, current, prior };
}

for (const [label, overrides] of [
  ['其他机构', { organizationId: 'org_policy_b' }],
  ['其他主题', { topic: 'unrelated_topic' }],
  ['未来月份', { month: '9999-01' }],
  ['已驳回', { status: 'rejected' }],
  ['已停用', { status: 'deprecated' }]
]) {
  test(`${label}的历史证据不能消除当前确认待办`, async () => {
    const { store, current } = await priorEvidenceFixture(overrides);
    const result = await collectPolicyCandidate(store, editor, { taskId: current.id, version: current.version }, { env: searchEnv(), fetchImpl: officialSearch });
    assert.equal(result.task.status, 'pending_review');
    assert.equal(result.task.comparedWithTaskId, null);
  });
}

test('摘要变化必须确认，不能匹配更早的相同结果跳过最近变化', async () => {
  const { store, current, prior } = await priorEvidenceFixture();
  const recent = { ...structuredClone(prior), id: 'recent', month: '2001-01' };
  recent.evidence[0].snippet = '更新后的政策摘要';
  store.settings.policyGovernance.tasks.push(recent);
  const result = await collectPolicyCandidate(store, editor, { taskId: current.id, version: current.version }, { env: searchEnv(), fetchImpl: officialSearch });
  assert.equal(result.task.status, 'pending_review');
});

test('重复状态可以重新采集，失败不续期且不能发布', async () => {
  const { store, current } = await priorEvidenceFixture();
  store.knowledgeBase.push({ id: 'existing', expiresAt: '2000-01-31', version: 7 });
  const before = JSON.stringify(store.knowledgeBase);
  const repeat = await collectPolicyCandidate(store, editor, { taskId: current.id, version: current.version }, { env: searchEnv(), fetchImpl: officialSearch });
  assert.equal(repeat.task.status, 'no_new_evidence');
  assert.throws(() => reviewPolicyCandidate(store, reviewer, { taskId: current.id, version: current.version, action: 'publish' }), { code: 'POLICY_REVIEW_NOT_ALLOWED' });
  const failed = await collectPolicyCandidate(store, editor, { taskId: current.id, version: current.version }, { env: { SEARCH_EXECUTION_ENABLED: 'false' } });
  assert.equal(failed.task.status, 'collection_failed');
  assert.equal(failed.task.comparedWithTaskId, null);
  assert.equal(JSON.stringify(store.knowledgeBase), before);
});

for (const field of ['title', 'url', 'snippet', 'source', 'publishedAt']) {
  test(`检索证据的 ${field} 变化需要重新确认`, async () => {
    const { store, current, prior } = await priorEvidenceFixture();
    prior.evidence[0][field] = field === 'url' ? 'https://www.chinatax.gov.cn/previous.html' : '此前的值';
    const result = await collectPolicyCandidate(store, editor, { taskId: current.id, version: current.version }, { env: searchEnv(), fetchImpl: officialSearch });
    assert.equal(result.task.status, 'pending_review');
  });
}

test('同一结果重复出现不产生虚假的新增证据', async () => {
  const { store, current, prior } = await priorEvidenceFixture();
  prior.evidence.push(structuredClone(prior.evidence[0]));
  const result = await collectPolicyCandidate(store, editor, { taskId: current.id, version: current.version }, { env: searchEnv(), fetchImpl: officialSearch });
  assert.equal(result.task.status, 'no_new_evidence');
  assert.equal(listPolicyGovernance(store, editor).tasks.find((item) => item.id === current.id).statusLabel, '未发现新增检索结果');
});

test('此前重复记录指向的候选后来被驳回时，必须重新确认', async () => {
  const { store, current, prior } = await priorEvidenceFixture();
  const duplicate = { ...structuredClone(prior), id: 'prior_duplicate', month: '2001-01', status: 'no_new_evidence', comparedWithTaskId: prior.id };
  store.settings.policyGovernance.tasks.push(duplicate);
  prior.status = 'rejected';
  const result = await collectPolicyCandidate(store, editor, { taskId: current.id, version: current.version }, { env: searchEnv(), fetchImpl: officialSearch });
  assert.equal(result.task.status, 'pending_review');
});

test('搜索摘要变化但政府原文正文未变时不产生新的确认待办', async () => {
  const store = fixture({ verified: true });
  const task = listPolicyGovernance(store, editor).tasks[0];
  const sourceFetchImpl = officialDocument('<article><p>适用于浙江省小规模纳税人，自2026年9月1日起，申报期限为15日。</p></article>');
  const first = await collectPolicyCandidate(store, editor, { taskId: task.id, version: task.version }, {
    env: searchEnv(), fetchImpl: officialSearch, sourceFetchImpl
  });
  const prior = { ...structuredClone(first.task), id: `${task.id}_document_baseline`, month: '2000-01', status: 'published' };
  store.settings.policyGovernance.tasks.push(prior);
  const current = store.settings.policyGovernance.tasks.find((item) => item.id === task.id);
  current.status = 'pending_collection';
  const result = await collectPolicyCandidate(store, editor, { taskId: current.id, version: current.version }, {
    env: searchEnv(), fetchImpl: officialSearchWithSnippet('仅修改搜索服务摘要和排版。'), sourceFetchImpl
  });

  assert.equal(result.task.status, 'no_new_evidence');
  assert.equal(result.task.sourceDifference.classification, 'unchanged');
  assert.equal(result.task.sourceDocuments[0].status, 'fetched');
});

test('搜索摘要未变但政府原文实质变化时必须进入确认', async () => {
  const store = fixture({ verified: true });
  const task = listPolicyGovernance(store, editor).tasks[0];
  const first = await collectPolicyCandidate(store, editor, { taskId: task.id, version: task.version }, {
    env: searchEnv(), fetchImpl: officialSearch,
    sourceFetchImpl: officialDocument('<article><p>适用于浙江省小规模纳税人，自2026年9月1日起，申报期限为15日，减免金额10000元。</p></article>')
  });
  const prior = { ...structuredClone(first.task), id: `${task.id}_document_baseline`, month: '2000-01', status: 'published' };
  store.settings.policyGovernance.tasks.push(prior);
  const current = store.settings.policyGovernance.tasks.find((item) => item.id === task.id);
  current.status = 'pending_collection';
  const result = await collectPolicyCandidate(store, editor, { taskId: current.id, version: current.version }, {
    env: searchEnv(), fetchImpl: officialSearch,
    sourceFetchImpl: officialDocument('<article><p>适用于浙江省一般纳税人，自2026年10月1日起，申报期限为20日，减免金额8000元。</p></article>')
  });

  assert.equal(result.task.status, 'pending_review');
  assert.equal(result.task.sourceDifference.classification, 'substantive_change');
  assert.deepEqual(result.task.sourceDifference.changedSignals.sort(), ['amounts', 'dates', 'deadlines', 'scopeTerms'].sort());
  const published = reviewPolicyCandidate(store, reviewer, publishInput(result.task));
  assert.equal(published.knowledgeEntry.governance.sourceDifference.classification, 'substantive_change');
  assert.equal(published.knowledgeEntry.governance.sourceDocuments.length, 1);
  assert.match(published.knowledgeEntry.governance.sourceDocuments[0].contentHash, /^[a-f0-9]{64}$/);
  assert.equal('excerpt' in published.knowledgeEntry.governance.sourceDocuments[0], false);
});

test('政府原文抓取失败保留失败事实且审计不写正文', async () => {
  const store = fixture({ verified: true });
  const task = listPolicyGovernance(store, editor).tasks[0];
  const result = await collectPolicyCandidate(store, editor, { taskId: task.id, version: task.version }, {
    env: searchEnv(), fetchImpl: officialSearch,
    sourceFetchImpl: officialDocument('<article>伪造页面</article>', 'https://example.com/redirect')
  });

  assert.equal(result.ok, false);
  assert.equal(result.error, 'POLICY_SOURCE_REDIRECT_NOT_OFFICIAL');
  assert.equal(result.task.status, 'collection_failed');
  assert.equal(result.task.sourceDocuments[0].status, 'rejected');
  const audit = store.auditLogs.find((item) => item.action === 'policy_update:collected');
  assert.equal(audit.result, 'failed');
  assert.equal(JSON.stringify(audit).includes('伪造页面'), false);
});

function officialSearchWithSnippet(snippet) {
  return async () => new Response(JSON.stringify({ data: { webPages: { value: [{
    name: '国家税务总局公开政策', snippet,
    url: 'https://www.chinatax.gov.cn/chinatax/n810341/index.html',
    siteName: '国家税务总局', datePublished: '2026-07-01'
  }] } } }), { status: 200, headers: { 'content-type': 'application/json' } });
}

function officialDocument(html, finalUrl) {
  return async (url) => {
    const response = new Response(html, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
    Object.defineProperty(response, 'url', { value: finalUrl || String(url) });
    return response;
  };
}
