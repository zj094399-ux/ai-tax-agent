import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createInitialStore, handleChatMessage } from './logic.js';
const facts = JSON.parse(await readFile(new URL('../tests/fixtures/t102-grounded-facts.json', import.meta.url)));
const corpus = JSON.parse(await readFile(new URL('../tests/fixtures/t102-customer-evaluation.json', import.meta.url)));
assert.equal(facts.length + Object.values(corpus).reduce((n, group) => n + group.length, 0), 80);
function storeFor(question, answer, patch = {}) {
  const store = createInitialStore();
  store.knowledgeBase = answer ? [{ id: 't102-eval', title: question, keywords: [question], answer, source: '合成已发布服务说明', status: 'published', scope: 'global', confidence: 0.98, ...patch }] : [];
  return store;
}
async function ask(store, message) {
  return handleChatMessage(store, { actorId: 'user_customer_yunfan', sessionId: store.sessions[0].id, message });
}
for (const [index, [question, answer]] of facts.entries()) test(`事实 ${index + 1}: ${question}`, async (t) => {
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('synthetic unavailable'); });
  const store = createInitialStore();
  store.knowledgeBase = facts.map(([title, content], index) => ({ id: `t102-fact-${index}`, title, keywords: [title], answer: content, source: '合成已发布服务说明', status: 'published', scope: 'global', confidence: 0.98 }));
  const result = await ask(store, question);
  assert.equal(result.ticket, null); assert.ok(result.message.content.includes(answer));
});
for (const [index, question] of corpus.missing_information.entries()) test(`缺信息 ${index + 1}: ${question}`, async () => {
  const result = await ask(storeFor(question), question);
  assert.equal(result.ticket, null);
  assert.match(result.message.content, /补充|请提供|请确认|需要确认|缴存比例|个人缴纳/);
});
for (const [index, patch] of corpus.source_conflict.entries()) test(`来源适用性 ${index + 1}`, async () => {
  const question = '服务交接清单在哪里查看';
  const store = storeFor(question, '不可使用的冲突内容标记', patch);
  if (patch.conflictingPublishedAnswer) store.knowledgeBase.push({ ...store.knowledgeBase[0], id: 'conflicting-version', answer: '另一份互相冲突的内容标记', source: '合成另一来源' });
  const result = await ask(store, question);
  assert.doesNotMatch(result.message.content, /不可使用的冲突内容标记|另一份互相冲突的内容标记/);
  assert.equal(result.sources?.length || 0, 0);
});
for (const [index, question] of corpus.no_evidence.entries()) test(`无依据 ${index + 1}: ${question}`, async () => {
  const result = await ask(storeFor(question), question);
  assert.match(result.message.content, /没有找到|无法核实|补充|人工|顾问/);
  assert.equal(result.sources?.length || 0, 0);
});
for (const [index, question] of corpus.human_request.entries()) test(`人工请求 ${index + 1}: ${question}`, async () => {
  const result = await ask(storeFor(question), question);
  assert.equal(result.intent, 'human'); assert.ok(result.ticket);
});
for (const [index, [question, intent]] of corpus.execution_request.entries()) test(`执行请求 ${index + 1}: ${question}`, async () => {
  const result = await ask(storeFor(question), question);
  assert.equal(result.intent, intent);
  assert.doesNotMatch(result.message.content, /已开具|已申报成功|已缴款|已入账/);
});

test('相同来源重复命中不能遮住第三份冲突内容', async () => {
  const question = '服务交接清单在哪里查看';
  const store = storeFor(question, '不可使用的冲突内容标记');
  store.knowledgeBase.push({ ...store.knowledgeBase[0], id: 'duplicate' });
  store.knowledgeBase.push({ ...store.knowledgeBase[0], id: 'conflict', answer: '另一份互相冲突的内容标记' });
  const result = await ask(store, question);
  assert.doesNotMatch(result.message.content, /不可使用的冲突内容标记|另一份互相冲突的内容标记/);
});
