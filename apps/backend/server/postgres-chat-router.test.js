import test from 'node:test';
import assert from 'node:assert/strict';

import { runPostgresChatMessage } from './chat/postgres-router.js';

test('postgres chat routes explicit business intent directly to agent orchestration', async () => {
  const calls = [];
  const result = await runPostgresChatMessage({
    token: 'token',
    input: { message: '我要开票' },
    detectIntent: () => 'invoice',
    consultationService: service('consultation', calls),
    agentService: service('agent', calls, { ok: true, taskId: 'task_a' })
  });

  assert.equal(result.taskId, 'task_a');
  assert.deepEqual(calls, ['agent']);
});

test('postgres chat switches to agent orchestration when model reclassifies an ambiguous consultation', async () => {
  const calls = [];
  const result = await runPostgresChatMessage({
    token: 'token',
    input: { message: '帮我处理一下' },
    detectIntent: () => 'consultation',
    consultationService: service('consultation', calls, null, 'AGGREGATE_CHAT_FALLBACK_REQUIRED'),
    agentService: service('agent', calls, { ok: true, taskId: 'task_b' })
  });

  assert.equal(result.taskId, 'task_b');
  assert.deepEqual(calls, ['consultation', 'agent']);
});

test('postgres chat does not hide unrelated service failures behind a fallback', async () => {
  const calls = [];
  await assert.rejects(() => runPostgresChatMessage({
    token: 'token',
    input: { message: '我要开票' },
    detectIntent: () => 'invoice',
    consultationService: service('consultation', calls),
    agentService: service('agent', calls, null, 'DATABASE_UNAVAILABLE')
  }), (error) => error.code === 'DATABASE_UNAVAILABLE');

  assert.deepEqual(calls, ['agent']);
});

function service(name, calls, result = { ok: true }, errorCode = '') {
  return {
    async run() {
      calls.push(name);
      if (errorCode) throw Object.assign(new Error(errorCode), { code: errorCode });
      return result;
    }
  };
}
