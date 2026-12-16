import test from 'node:test';
import assert from 'node:assert/strict';
import { createInitialStore, handleChatMessage, runKnowledgeSearch } from './logic.js';

function fixture() {
  const store = createInitialStore();
  store.knowledgeBase = [{ id: 't102-published-materials', title: '资料交接清单在哪里查看', keywords: ['资料交接清单', '在哪里查看'], answer: '在客户服务台打开资料清单，可以查看本期所需资料与已提交记录。', source: '合成机构服务指引', status: 'published', scope: 'global', confidence: 0.98 }];
  return store;
}
test('已发布普通知识命中且模型不可用时直接引用回答，不制造人工工单', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('synthetic model outage'); });
  const store = fixture();
  const message = '资料交接清单在哪里查看';
  assert.equal(runKnowledgeSearch(store, message).result.needsHuman, false);
  const before = store.tickets.length;
  const result = await handleChatMessage(store, { actorId: 'user_customer_yunfan', sessionId: store.sessions[0].id, message });
  assert.equal(result.intent, 'faq');
  assert.equal(result.ticket, null);
  assert.equal(store.tickets.length, before);
  assert.match(result.message.content, /在客户服务台打开资料清单/);
  assert.doesNotMatch(result.message.content, /已转交/);
});

test('资料与开票知识询问不等于执行请求', async () => {
  const { detectIntent } = await import('./logic.js');
  for (const question of ['资料交接清单在哪里查看', '怎么上传银行流水', '开票需要哪些资料', '发票抬头是什么', '如何补充附件']) assert.equal(detectIntent(question), 'faq', question);
  for (const request of ['我要上传银行流水', '请帮我上传附件']) assert.equal(detectIntent(request), 'upload', request);
  assert.equal(detectIntent('请帮我开发票'), 'invoice');
  assert.equal(detectIntent('请转人工顾问'), 'human');
});

test('30条已发布事实问答在模型故障时直接有效答复，不转人工', async (t) => {
  const { readFile } = await import('node:fs/promises');
  const cases = JSON.parse(await readFile(new URL('../tests/fixtures/t102-grounded-facts.json', import.meta.url), 'utf8'));
  assert.equal(cases.length, 30);
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('synthetic model outage'); });
  for (const [question, answer] of cases) {
    const store = createInitialStore();
    store.knowledgeBase = [{ id: 't102-fact', title: question, keywords: [question], answer, source: '合成已发布服务指引', status: 'published', scope: 'global', confidence: 0.98 }];
    const result = await handleChatMessage(store, { actorId: 'user_customer_yunfan', sessionId: store.sessions[0].id, message: question });
    assert.equal(result.ticket, null, question);
    assert.ok(result.message.content.includes(answer), question);
    assert.equal(result.requiresHumanReview, false, question);
  }
});

test('未发布、过期、未来生效和跨机构内容不能用于故障回退', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('synthetic outage'); });
  const cases = [
    { status: 'draft' }, { status: 'pending_review' }, { status: 'disabled' }, { status: 'rejected' },
    { status: 'expired' }, { status: 'deprecated' }, { enabled: false },
    { expiresAt: '2020-01-01T00:00:00Z' }, { effectiveFrom: '2099-01-01T00:00:00Z' },
    { scope: 'tenant', organizationId: 'other-synthetic-tenant' }
  ];
  for (const patch of cases) {
    const store = fixture();
    store.knowledgeBase[0] = { ...store.knowledgeBase[0], ...patch, answer: 'T102不可见内容标记' };
    const result = await handleChatMessage(store, { actorId: 'user_customer_yunfan', sessionId: store.sessions[0].id, message: '资料交接清单在哪里查看' });
    assert.doesNotMatch(result.message.content, /T102不可见内容标记/);
    assert.equal(result.sources?.length || 0, 0);
  }
});
test('明确要求人工仍保留转交，不被知识答复替代', async () => {
  const store = fixture();
  const result = await handleChatMessage(store, { actorId: 'user_customer_yunfan', sessionId: store.sessions[0].id, message: '资料交接清单在哪里查看，请转人工顾问' });
  assert.equal(result.intent, 'human');
  assert.ok(result.ticket);
});
