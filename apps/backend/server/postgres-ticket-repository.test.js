import test from 'node:test';
import assert from 'node:assert/strict';
import { PostgresTicketRepository } from './repositories/postgres-ticket-repository.js';

test('ticket repository lists only trusted scope with server pagination', async () => {
  const queries = [];
  const repository = new PostgresTicketRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    if (/COUNT\(\*\)/.test(text)) return { rows: [{ total: 0 }] };
    return { rows: [] };
  }));

  const result = await repository.listTickets({
    actorId: 'operator_a', organizationId: 'org_a', roles: ['finance_operator']
  }, { status: 'open', sortBy: 'updatedAt', sortDirection: 'desc', page: 2, pageSize: 25 });

  const list = queries.find((query) => /FROM tickets ticket/.test(query.text) && /LIMIT/.test(query.text));
  assert.match(list.text, /ticket\.organization_id = \$1/);
  assert.match(list.text, /access\.user_id = \$2/);
  assert.match(list.text, /LIMIT \$4 OFFSET \$5/);
  assert.deepEqual(list.values, ['org_a', 'operator_a', 'open', 25, 25]);
  assert.deepEqual(result, { items: [], total: 0, page: 2, pageSize: 25 });
});

test('ticket repository rejects injected sort fields before querying', async () => {
  let queryCount = 0;
  const repository = new PostgresTicketRepository(fakePool(async () => { queryCount += 1; return { rows: [] }; }));

  await assert.rejects(() => repository.listTickets(
    { actorId: 'admin_a', organizationId: 'org_a', roles: ['organization_admin'] },
    { sortBy: 'created_at; DELETE FROM tickets' }
  ), (error) => error.code === 'INVALID_SORT_FIELD');
  assert.equal(queryCount, 0);
});

test('ticket repository does not bind unused actor parameter for administrators', async () => {
  const queries = [];
  const repository = new PostgresTicketRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    return { rows: /COUNT\(\*\)/.test(text) ? [{ total: 0 }] : [] };
  }));

  await repository.listTickets({ actorId: 'admin_a', organizationId: 'org_a', roles: ['organization_admin'] }, {});

  const count = queries.find((query) => /COUNT\(\*\)/.test(query.text));
  assert.deepEqual(count.values, ['org_a']);
});

test('ticket repository loads only target mutation scope with a row lock', async () => {
  const queries = [];
  const repository = new PostgresTicketRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    if (/FROM tickets ticket/.test(text)) return { rows: [ticketRow()] };
    return { rows: [] };
  }));

  const store = await repository.loadTicketMutationStore('org_a', 'ticket_a');

  assert.equal(store.tickets[0].id, 'ticket_a');
  const ticketQuery = queries.find((query) => /FROM tickets ticket/.test(query.text));
  assert.match(ticketQuery.text, /ticket\.organization_id = \$1 AND ticket\.id = \$2/);
  assert.match(ticketQuery.text, /FOR UPDATE OF ticket/);
  assert.deepEqual(ticketQuery.values, ['org_a', 'ticket_a']);
});

test('ticket repository persists ticket message event and audit incrementally', async () => {
  const queries = [];
  const repository = new PostgresTicketRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    return { rowCount: /UPDATE ticket_profiles/.test(text) ? 1 : 0, rows: [] };
  }));

  await repository.persistTicketMutation({
    organizationId: 'org_a', expectedVersion: 1,
    ticket: { ...mapTicketFixture(), version: 2 },
    conversation: { id: 'conversation_a', enterpriseId: 'enterprise_a', workflowState: '人工服务处理中', updatedAt: '2026-07-11T01:00:00.000Z', messages: [{ id: 'message_a', role: 'assistant', content: '已处理', createdAt: '2026-07-11T01:00:00.000Z', actorUserId: 'operator_a' }] },
    existingMessageIds: [], ticketEvents: [{ id: 'event_a', organizationId: 'org_a', enterpriseId: 'enterprise_a', ticketId: 'ticket_a', actorUserId: 'operator_a', eventType: 'ticket_replied', details: {}, createdAt: '2026-07-11T01:00:00.000Z' }],
    auditRows: [{ id: 'audit_a', organizationId: 'org_a', enterpriseId: 'enterprise_a', actorUserId: 'operator_a', action: 'ticket:replied', resourceType: 'ticket', resourceId: 'ticket_a', result: 'success', detail: '{}', createdAt: '2026-07-11T01:00:00.000Z' }]
  });

  const sql = queries.map((query) => query.text).join('\n');
  assert.match(sql, /UPDATE ticket_profiles/);
  assert.match(sql, /INSERT INTO messages/);
  assert.match(sql, /INSERT INTO ticket_events/);
  assert.match(sql, /INSERT INTO audit_logs/);
  assert.doesNotMatch(sql, /DELETE FROM (tickets|messages|ticket_events|audit_logs)/);
});

function ticketRow() {
  return {
    id: 'ticket_a', organization_id: 'org_a', enterprise_id: 'enterprise_a', conversation_id: 'conversation_a',
    created_by: 'customer_a', type: 'human_handoff', status: 'open', reason: '人工服务',
    created_at: '2026-07-11T00:00:00.000Z', updated_at: '2026-07-11T00:00:00.000Z', deleted_at: null,
    customer_user_id: 'customer_a', assigned_to: 'operator_a', status_label: '待处理', version: 1, metadata: '{}'
  };
}

function mapTicketFixture() {
  return {
    id: 'ticket_a', organizationId: 'org_a', enterpriseId: 'enterprise_a', sessionId: 'conversation_a',
    customerUserId: 'customer_a', createdBy: 'customer_a', assignedTo: 'operator_a', type: 'human_handoff',
    status: 'open', statusLabel: '待处理', reason: '人工服务', createdAt: '2026-07-11T00:00:00.000Z', updatedAt: '2026-07-11T01:00:00.000Z'
  };
}

function fakePool(handler) {
  return { async connect() { return { query: handler, release() {} }; } };
}
