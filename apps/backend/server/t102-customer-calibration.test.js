import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import { createInitialStore, handleChatMessage } from './logic.js';

const holdout = JSON.parse(await readFile(new URL('../tests/fixtures/t102-customer-calibration-v1.json', import.meta.url)));
const existingQuestions = new Set([
  ...JSON.parse(await readFile(new URL('../tests/fixtures/t102-grounded-facts.json', import.meta.url))).map(([question]) => question),
  ...Object.values(JSON.parse(await readFile(new URL('../tests/fixtures/t102-customer-evaluation.json', import.meta.url)))).flat().map((item) => Array.isArray(item) ? item[0] : item).filter((item) => typeof item === 'string')
]);
const questions = [
  ...holdout.grounded.map((item) => item.question),
  ...holdout.missingInformation,
  ...holdout.unusableSource.map((item) => item.question),
  ...holdout.noEvidence,
  ...holdout.humanRequest,
  ...holdout.executionRequest.map((item) => item.question)
];

assert.equal(questions.length, 30);
assert.equal(new Set(questions).size, 30);
assert.equal(questions.every((question) => !existingQuestions.has(question)), true);

function baseStore(knowledgeBase = []) {
  const store = createInitialStore();
  store.knowledgeBase = knowledgeBase;
  return store;
}

function entry(item, patch = {}) {
  return {
    id: `holdout-${item.needle || item.question}`,
    title: item.title || item.question,
    keywords: item.keywords || [item.question],
    questionPatterns: item.questionPatterns || [],
    answer: item.answer || '不可直接采用的留出内容标记。',
    source: 'T102 独立留出合成已发布说明',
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

for (const [index, item] of holdout.grounded.entries()) test(`校准集有依据 ${index + 1}: ${item.question}`, async (t) => {
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('holdout provider unavailable'); });
  const store = baseStore(holdout.grounded.map((candidate) => entry(candidate)));
  const result = await ask(store, item.question);
  assert.equal(result.ticket, null);
  assert.ok(result.message.content.includes(item.needle));
  assert.ok((result.sources || []).some((source) => source.source === 'T102 独立留出合成已发布说明'));
});

for (const [index, question] of holdout.missingInformation.entries()) test(`校准集缺参数 ${index + 1}: ${question}`, async () => {
  const result = await ask(baseStore(), question);
  assert.equal(result.intent, 'calculation');
  assert.equal(result.ticket, null);
  assert.match(result.message.content, /补充|请提供|请确认|合同|金额|工资|基数|比例|月份|期间/);
  assert.doesNotMatch(result.message.content, /已完成测算/);
});

for (const [index, item] of holdout.unusableSource.entries()) test(`校准集不可用来源 ${index + 1}: ${item.question}`, async () => {
  const unusable = entry({ ...item, questionPatterns: [item.question] }, item.patch);
  const result = await ask(baseStore([unusable]), item.question);
  assert.doesNotMatch(result.message.content, /不可直接采用的留出内容标记/);
  assert.equal(result.sources?.length || 0, 0);
});

for (const [index, question] of holdout.noEvidence.entries()) test(`校准集无依据不重复建单 ${index + 1}: ${question}`, async () => {
  const store = baseStore();
  const first = await ask(store, question);
  const second = await ask(store, question);
  assert.match(first.message.content, /没有找到|无法核实|补充|人工|顾问/);
  assert.equal(first.sources?.length || 0, 0);
  assert.ok(first.ticket);
  assert.equal(second.ticket?.id, first.ticket.id);
  assert.equal(store.tickets.filter((ticket) => ticket.status !== 'closed').length, 1);
});

for (const [index, question] of holdout.humanRequest.entries()) test(`校准集人工请求 ${index + 1}: ${question}`, async () => {
  const result = await ask(baseStore(), question);
  assert.equal(result.intent, 'human');
  assert.ok(result.ticket);
});

for (const [index, item] of holdout.executionRequest.entries()) test(`校准集执行请求 ${index + 1}: ${item.question}`, async () => {
  const result = await ask(baseStore(), item.question);
  assert.equal(result.intent, item.intent);
  assert.doesNotMatch(result.message.content, /已开具|已申报成功|已缴款|已入账/);
});
