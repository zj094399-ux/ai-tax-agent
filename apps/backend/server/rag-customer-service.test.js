import test from 'node:test';
import assert from 'node:assert/strict';
import { generateGroundedAnswer } from './ai/rag-customer-service.js';

const MATCHES = [
  { id: 'kb1', title: '开票指南', answer: '开票需提供抬头与税号。', source: '本所 SOP', scope: 'tenant' }
];
const DEEPSEEK_ENV = {
  MODEL_PROVIDER: 'deepseek',
  DEEPSEEK_API_KEY: 'test-secret',
  DEEPSEEK_V3_MODEL: 'deepseek-v4-flash'
};

test('RAG:基于检索片段生成回答,prompt 含知识(grounding)', async () => {
  const calls = [];
  const result = await generateGroundedAnswer({
    message: '怎么开票',
    matches: MATCHES,
    env: DEEPSEEK_ENV,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          choices: [{ message: { content: '{"answer":"开票需要提供抬头和税号。","handoff":false}' } }]
        })
      };
    }
  });
  assert.equal(result.ok, true);
  assert.equal(result.answered, true);
  assert.match(result.answer, /抬头/);
  assert.ok(result.sources.includes('本所 SOP'));
  assert.match(JSON.stringify(JSON.parse(calls[0].options.body).messages), /开票需提供抬头与税号/);
});

test('RAG:知识不足时模型转人工(handoff),不硬答', async () => {
  const result = await generateGroundedAnswer({
    message: '复杂跨境并购涉税争议',
    matches: MATCHES,
    env: DEEPSEEK_ENV,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ choices: [{ message: { content: '{"answer":"","handoff":true}' } }] })
    })
  });
  assert.equal(result.ok, true);
  assert.equal(result.answered, false);
  assert.equal(result.handoff, true);
});

test('RAG:无命中直接转人工,不调用模型', async () => {
  let called = false;
  const result = await generateGroundedAnswer({
    message: '随便问问',
    matches: [],
    fetchImpl: async () => { called = true; return { ok: true, status: 200, text: async () => '{}' }; }
  });
  assert.equal(result.answered, false);
  assert.equal(result.handoff, true);
  assert.equal(called, false);
});

test('RAG:模型不可用时 ok:false,交调用方降级(不擅自转人工)', async () => {
  const result = await generateGroundedAnswer({
    message: '怎么开票',
    matches: MATCHES,
    env: {},
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => '{}' })
  });
  assert.equal(result.ok, false);
  assert.equal(result.answered, false);
  assert.equal(result.handoff, false);
});
