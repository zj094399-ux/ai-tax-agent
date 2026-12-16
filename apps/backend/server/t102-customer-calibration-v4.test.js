import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import { createInitialStore, detectIntent, handleChatMessage } from './logic.js';

const holdout = JSON.parse(await readFile(new URL('../tests/fixtures/t102-customer-calibration-v4.json', import.meta.url)));
const priorFixtures = await Promise.all([
  readFile(new URL('../tests/fixtures/t102-grounded-facts.json', import.meta.url)),
  readFile(new URL('../tests/fixtures/t102-customer-evaluation.json', import.meta.url)),
  readFile(new URL('../tests/fixtures/t102-customer-calibration-v1.json', import.meta.url)),
  readFile(new URL('../tests/fixtures/t102-customer-calibration-v2.json', import.meta.url)),
  readFile(new URL('../tests/fixtures/t102-customer-calibration-v3.json', import.meta.url))
]);
const priorQuestions = new Set(priorFixtures.flatMap((buffer) => {
  const parsed = JSON.parse(buffer);
  if (Array.isArray(parsed)) return parsed.map(([question]) => question);
  return Object.values(parsed).flat().map((item) => Array.isArray(item) ? item[0] : item?.question || item).filter((item) => typeof item === 'string');
}));
const questions = [
  ...holdout.grounded.map((item) => item.question),
  ...holdout.missingInformation,
  ...holdout.unusableSource.map((item) => item.question),
  ...holdout.noEvidence,
  ...holdout.humanRequest,
  ...holdout.executionRequest.map((item) => item.question)
];

assert.equal(holdout.purpose, 'calibration_after_initial_29_of_30_failure');
assert.equal(questions.length, 30);
assert.equal(new Set(questions).size, 30);
assert.equal(questions.every((question) => !priorQuestions.has(question)), true);

function baseStore(knowledgeBase = []) {
  const store = createInitialStore();
  store.knowledgeBase = knowledgeBase;
  return store;
}

function entry(item, patch = {}) {
  return {
    id: `holdout-v4-${item.needle || item.question}`,
    title: item.title || item.question,
    keywords: item.keywords || [item.question],
    questionPatterns: item.questionPatterns || [],
    answer: item.answer || '不应采用的 v4 留出内容。',
    source: 'T102 v4 独立合成发布说明',
    status: 'published',
    scope: 'global',
    confidence: 0.98,
    ...patch
  };
}

async function ask(store, message) {
  return handleChatMessage(store, {
    actorId: 'user_customer_yunfan',
    sessionId: store.sessions[0].id,
    message
  });
}

for (const [index, item] of holdout.grounded.entries()) test(`v4 校准集有依据 ${index + 1}: ${item.question}`, async (t) => {
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('holdout provider unavailable'); });
  const result = await ask(baseStore(holdout.grounded.map((candidate) => entry(candidate))), item.question);
  assert.equal(result.ticket, null);
  assert.ok(result.message.content.includes(item.needle));
  assert.ok((result.sources || []).some((source) => source.source === 'T102 v4 独立合成发布说明'));
});

for (const [index, question] of holdout.missingInformation.entries()) test(`v4 校准集缺参数 ${index + 1}: ${question}`, async () => {
  const result = await ask(baseStore(), question);
  assert.equal(result.intent, 'calculation');
  assert.equal(result.ticket, null);
  assert.match(result.message.content, /补充|请提供|请确认|合同|金额|工资|基数|比例|期间/);
  assert.doesNotMatch(result.message.content, /已完成测算/);
});

for (const [index, item] of holdout.unusableSource.entries()) test(`v4 校准集不可用来源 ${index + 1}: ${item.question}`, async () => {
  const result = await ask(baseStore([entry({ ...item, questionPatterns: [item.question] }, item.patch)]), item.question);
  assert.doesNotMatch(result.message.content, /不应采用的 v4 留出内容/);
  assert.equal(result.sources?.length || 0, 0);
});

for (const [index, question] of holdout.noEvidence.entries()) test(`v4 校准集无依据不重复建单 ${index + 1}: ${question}`, async () => {
  const store = baseStore();
  const first = await ask(store, question);
  const second = await ask(store, question);
  assert.match(first.message.content, /没有找到|无法核实|补充|人工|顾问/);
  assert.equal(first.sources?.length || 0, 0);
  assert.ok(first.ticket);
  assert.equal(second.ticket?.id, first.ticket.id);
  assert.equal(store.tickets.filter((ticket) => ticket.status !== 'closed').length, 1);
});

for (const [index, question] of holdout.humanRequest.entries()) test(`v4 校准集人工请求 ${index + 1}: ${question}`, async () => {
  const result = await ask(baseStore(), question);
  assert.equal(result.intent, 'human');
  assert.ok(result.ticket);
});

for (const [index, item] of holdout.executionRequest.entries()) test(`v4 校准集执行请求 ${index + 1}: ${item.question}`, async () => {
  const result = await ask(baseStore(), item.question);
  assert.equal(result.intent, item.intent);
  assert.doesNotMatch(result.message.content, /已开具|已申报成功|已缴款|已入账/);
});

test('礼貌疑问形式仍保留明确开票执行意图', () => {
  assert.equal(detectIntent('请帮我开票可以吗？'), 'invoice');
});
