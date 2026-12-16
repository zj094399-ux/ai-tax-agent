import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { PostgresConversationService } from './conversations/postgres-service.js';

test('postgres conversation service ignores forged tenant scope', async () => {
  const repository = { calls: [], async getConversation(context, id) { this.calls.push({ context, id }); return { id }; } };
  const actor = { id: 'customer_a', organizationId: 'org_a', roles: ['enterprise_user'], permissions: ['conversation.read'] };
  const service = new PostgresConversationService(repository, { async authenticate() { return { actor, session: { authenticationLevel: 'full' } }; } });

  const result = await service.get('token', 'conversation_a');

  assert.equal(result.session.id, 'conversation_a');
  assert.equal(repository.calls[0].context.organizationId, 'org_a');
});

test('postgres conversation GET runs before aggregate store loading', () => {
  const source = fs.readFileSync(new URL('./index.js', import.meta.url), 'utf8');
  const nativeRead = source.indexOf('await handlePostgresConversationApi(req, res, url)');
  const oldRead = source.indexOf("url.pathname.startsWith(\"/api/sessions/\")");
  assert.notEqual(nativeRead, -1);
  assert.equal(nativeRead < oldRead, true);
});
