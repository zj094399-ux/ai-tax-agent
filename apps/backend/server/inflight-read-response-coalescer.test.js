import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { InflightReadResponseCoalescer } from './http/inflight-read-response-coalescer.js';

test('identical concurrent read responses are generated and serialized once', async () => {
  let release;
  let loadCount = 0;
  const blocked = new Promise((resolve) => { release = resolve; });
  const coalescer = new InflightReadResponseCoalescer();
  const key = { credential: 'secret-token', route: '/api/tickets/list', input: { page: 1, pageSize: 20 } };
  const load = async () => {
    loadCount += 1;
    await blocked;
    return { ok: true, items: [{ id: 'ticket_a' }] };
  };

  const first = coalescer.serialize(key, load);
  const second = coalescer.serialize(key, load);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(loadCount, 1);
  assert.equal(coalescer.inflight.has('secret-token'), false);
  release();
  const [firstBody, secondBody] = await Promise.all([first, second]);
  assert.equal(firstBody, secondBody);
  assert.equal(JSON.parse(firstBody).items[0].id, 'ticket_a');

  await coalescer.serialize(key, load);
  assert.equal(loadCount, 2);
});

test('different credentials routes and inputs never share an in-flight response', async () => {
  let loadCount = 0;
  const coalescer = new InflightReadResponseCoalescer();
  const load = async () => ({ sequence: ++loadCount });
  const values = await Promise.all([
    coalescer.serialize({ credential: 'token-a', route: '/api/tickets/list', input: { page: 1 } }, load),
    coalescer.serialize({ credential: 'token-b', route: '/api/tickets/list', input: { page: 1 } }, load),
    coalescer.serialize({ credential: 'token-a', route: '/api/approvals/list', input: { page: 1 } }, load),
    coalescer.serialize({ credential: 'token-a', route: '/api/tickets/list', input: { page: 2 } }, load)
  ]);
  assert.equal(loadCount, 4);
  assert.deepEqual(values.map((value) => JSON.parse(value).sequence).sort(), [1, 2, 3, 4]);
});

test('a failed read is released and can be retried', async () => {
  let loadCount = 0;
  const coalescer = new InflightReadResponseCoalescer();
  const key = { credential: 'token-a', route: '/api/tickets/list', input: {} };
  await assert.rejects(coalescer.serialize(key, async () => {
    loadCount += 1;
    throw new Error('READ_FAILED');
  }), /READ_FAILED/);
  const body = await coalescer.serialize(key, async () => ({ ok: ++loadCount === 2 }));
  assert.deepEqual(JSON.parse(body), { ok: true });
  assert.equal(coalescer.inflight.size, 0);
});

test('only explicit postgres list routes use the in-flight response coalescer', () => {
  const source = fs.readFileSync(new URL('./index.js', import.meta.url), 'utf8');
  const ticket = section(source, 'async function handlePostgresTicketApi', 'function ticketErrorMessage');
  const approval = section(source, 'async function handlePostgresApprovalApi', 'async function getPostgresApprovalService');
  const accounting = section(source, 'async function handlePostgresAccountingApi', 'async function getPostgresAccountingService');
  assert.match(ticket, /action === "list"[\s\S]*sendCoalescedPostgresRead/);
  assert.match(ticket, /else[\s\S]*sendJson/);
  assert.match(approval, /action === "list"[\s\S]*sendCoalescedPostgresRead/);
  assert.match(approval, /else[\s\S]*sendJson/);
  assert.match(accounting, /POSTGRES_ACCOUNTING_READ_ROUTES\.has\(url\.pathname\)[\s\S]*sendCoalescedPostgresRead/);
  assert.match(accounting, /else[\s\S]*sendJson/);
});

function section(source, start, end) {
  return source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));
}
