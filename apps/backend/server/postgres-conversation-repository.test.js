import test from 'node:test';
import assert from 'node:assert/strict';
import { PostgresConversationRepository } from './repositories/postgres-conversation-repository.js';

test('conversation repository scopes customer session reads to the authenticated customer', async () => {
  const queries = [];
  const repository = new PostgresConversationRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    return { rows: [] };
  }));

  const result = await repository.getConversation({
    actorId: 'customer_a', organizationId: 'org_a', roles: ['enterprise_user']
  }, 'conversation_a');

  assert.equal(result, null);
  const query = queries.find((item) => /FROM conversations conversation/.test(item.text));
  assert.match(query.text, /profile\.customer_user_id = \$3/);
  assert.deepEqual(query.values, ['org_a', 'conversation_a', 'customer_a']);
});

test('conversation repository uses enterprise grants for finance operators', async () => {
  const queries = [];
  const repository = new PostgresConversationRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    return { rows: [] };
  }));

  await repository.getConversation({ actorId: 'operator_a', organizationId: 'org_a', roles: ['finance_operator'] }, 'conversation_a');

  const query = queries.find((item) => /FROM conversations conversation/.test(item.text));
  assert.match(query.text, /user_enterprise_access access/);
  assert.match(query.text, /access\.user_id = \$3/);
});

function fakePool(handler) {
  return { async connect() { return { query: handler, release() {} }; } };
}
