import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { PostgresTicketService } from './tickets/postgres-service.js';

test('postgres ticket service derives list scope from authenticated actor', async () => {
  const repository = { calls: [], async listTickets(context, options) { this.calls.push({ context, options }); return { items: [], total: 0, page: 1, pageSize: 50 }; } };
  const actor = { id: 'operator_a', organizationId: 'org_a', roles: ['finance_operator'], permissions: ['conversation.read'] };
  const service = new PostgresTicketService(repository, { async authenticate() { return { actor, session: { authenticationLevel: 'full' } }; } });

  const result = await service.list('token', { organizationId: 'forged_org', page: 1 });

  assert.equal(result.ok, true);
  assert.equal(repository.calls[0].context.organizationId, 'org_a');
  assert.equal(repository.calls[0].options.organizationId, 'forged_org');
});

test('postgres ticket list rejects actors without conversation read permission', async () => {
  const repository = { calls: [], async listTickets() { this.calls.push(true); } };
  const actor = { id: 'user_a', organizationId: 'org_a', roles: [], permissions: [] };
  const service = new PostgresTicketService(repository, { async authenticate() { return { actor, session: { authenticationLevel: 'full' } }; } });

  await assert.rejects(() => service.list('token', {}), (error) => error.code === 'PERMISSION_DENIED');
  assert.equal(repository.calls.length, 0);
});

test('postgres ticket list route runs before aggregate store loading', () => {
  const source = fs.readFileSync(new URL('./index.js', import.meta.url), 'utf8');
  const nativeTickets = source.indexOf('await handlePostgresTicketApi(req, res, url, body)');
  const aggregateRead = source.indexOf('const store = await readStore();', source.indexOf('const body = await readBody(req)'));
  assert.notEqual(nativeTickets, -1);
  assert.equal(nativeTickets < aggregateRead, true);
});

test('postgres ticket reply persists message event and audit in one mutation', async () => {
  const store = ticketMutationStore();
  const repository = {
    persisted: [],
    async loadTicketMutationStore() { return structuredClone(store); },
    async persistTicketMutation(value) { this.persisted.push(value); }
  };
  const actor = store.users.find((user) => user.id === 'operator_a');
  const service = new PostgresTicketService(repository, { async authenticate() { return { actor, session: { id: 'auth_a', authenticationLevel: 'full' } }; } });

  const result = await service.reply('token', { ticketId: 'ticket_a', version: 1, message: '资料已收到，正在处理。' });

  assert.equal(result.ok, true);
  assert.equal(repository.persisted[0].conversation.messages.length, 1);
  assert.equal(repository.persisted[0].ticketEvents[0].eventType, 'ticket_replied');
  assert.equal(repository.persisted[0].auditRows[0].action, 'ticket:replied');
});

test('postgres ticket mutation maps stale versions to stable 409', async () => {
  const store = ticketMutationStore();
  store.tickets[0].version = 2;
  const repository = { async loadTicketMutationStore() { return structuredClone(store); }, async persistTicketMutation() {} };
  const actor = store.users.find((user) => user.id === 'operator_a');
  const service = new PostgresTicketService(repository, { async authenticate() { return { actor, session: { id: 'auth_a', authenticationLevel: 'full' } }; } });

  await assert.rejects(() => service.transition('token', { ticketId: 'ticket_a', version: 1, toStatus: 'in_progress' }),
    (error) => error.code === 'STORE_VERSION_CONFLICT' && error.httpStatus === 409);
});

function ticketMutationStore() {
  return {
    organizations: [{ id: 'org_a', status: 'active' }],
    enterprises: [{ id: 'enterprise_a', organizationId: 'org_a', status: 'active' }],
    users: [{
      id: 'operator_a', organizationId: 'org_a', status: 'active', roles: ['finance_operator'],
      permissions: ['ticket.assign', 'ticket.update', 'conversation.write', 'conversation.read']
    }],
    userEnterpriseAccess: [{ id: 'access_a', organizationId: 'org_a', enterpriseId: 'enterprise_a', userId: 'operator_a', accessLevel: 'write' }],
    sessions: [{ id: 'conversation_a', organizationId: 'org_a', enterpriseId: 'enterprise_a', customerUserId: 'customer_a', messages: [], workflowState: '' }],
    tickets: [{ id: 'ticket_a', organizationId: 'org_a', enterpriseId: 'enterprise_a', sessionId: 'conversation_a', customerUserId: 'customer_a', assignedTo: 'operator_a', status: 'open', statusLabel: '待处理', version: 1 }],
    ticketEvents: [], auditLogs: []
  };
}
