import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createPostgresPool, getPostgresConfig, hasPostgresConnectionConfig } from './db/postgres.js';
import { applyPostgresMigrations } from './db/postgres-schema.js';
import { PostgresTicketRepository } from './repositories/postgres-ticket-repository.js';
import { transitionTicket } from './tickets/workflow.js';

test('T102 PostgreSQL atomically persists claim, start and both audit events with optimistic conflict protection', async (t) => {
  if (!hasPostgresConnectionConfig(getPostgresConfig())) return t.skip('postgres connection is not configured');
  const pool = await createPostgresPool(process.env);
  const suffix = crypto.randomUUID().replaceAll('-', '');
  const org = `org_t102_${suffix}`;
  const enterprise = `enterprise_t102_${suffix}`;
  const actor = `actor_t102_${suffix}`;
  const ticketId = `ticket_t102_${suffix}`;
  const timestamp = new Date().toISOString();
  try {
    await applyPostgresMigrations(pool);
    await pool.query('INSERT INTO organizations (id,name,status,created_at,updated_at) VALUES ($1,$2,$3,$4,$4)', [org, 'T102 synthetic agency', 'active', timestamp]);
    await pool.query('INSERT INTO enterprises (id,organization_id,name,taxpayer_identifier,status,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$6)', [enterprise, org, 'T102 synthetic customer', suffix, 'active', timestamp]);
    await pool.query('INSERT INTO users (id,organization_id,username,password_hash,display_name,status,created_at,updated_at) VALUES ($1,$2,$1,$3,$4,$5,$6,$6)', [actor, org, 'not-a-login-secret', 'T102 synthetic operator', 'active', timestamp]);
    await pool.query('INSERT INTO tickets (id,organization_id,enterprise_id,created_by,type,status,reason,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8)', [ticketId, org, enterprise, actor, 'human_handoff', 'open', 'Synthetic request', timestamp]);
    await pool.query('INSERT INTO ticket_profiles (ticket_id,organization_id,enterprise_id,version) VALUES ($1,$2,$3,1)', [ticketId, org, enterprise]);
    const repository = new PostgresTicketRepository(pool);
    const store = await repository.loadTicketMutationStore(org, ticketId);
    store.users[0].roles = ['organization_admin'];
    const context = { organizationId: org, actorUserId: actor, roles: ['organization_admin'], permissions: ['ticket.assign', 'ticket.update'], allowedEnterpriseIds: [enterprise] };
    const result = transitionTicket(store, context, { ticketId, version: 1, toStatus: 'in_progress' });
    const mutation = { organizationId: org, expectedVersion: 1, ticket: result.ticket, ticketEvents: store.ticketEvents, auditRows: store.auditLogs };
    await repository.persistTicketMutation(mutation);
    const reloaded = await repository.loadTicketMutationStore(org, ticketId);
    assert.equal(reloaded.tickets[0].assignedTo, actor);
    assert.equal(reloaded.tickets[0].status, 'in_progress');
    await assert.rejects(() => repository.persistTicketMutation(mutation), (error) => error.code === 'STORE_VERSION_CONFLICT');
    const events = await pool.query('SELECT event_type FROM ticket_events WHERE ticket_id=$1 ORDER BY event_type', [ticketId]);
    assert.deepEqual(events.rows.map((row) => row.event_type), ['ticket_assigned', 'ticket_status_changed']);
    const audits = await pool.query('SELECT action FROM audit_logs WHERE resource_id=$1 ORDER BY action', [ticketId]);
    assert.deepEqual(audits.rows.map((row) => row.action), ['ticket:assigned', 'ticket:status_changed']);
  } finally {
    await pool.query('DELETE FROM audit_logs WHERE organization_id=$1', [org]);
    await pool.query('DELETE FROM ticket_events WHERE organization_id=$1', [org]);
    await pool.query('DELETE FROM ticket_profiles WHERE organization_id=$1', [org]);
    await pool.query('DELETE FROM tickets WHERE organization_id=$1', [org]);
    await pool.query('DELETE FROM users WHERE organization_id=$1', [org]);
    await pool.query('DELETE FROM enterprises WHERE organization_id=$1', [org]);
    await pool.query('DELETE FROM organizations WHERE id=$1', [org]);
    await pool.end();
  }
});
