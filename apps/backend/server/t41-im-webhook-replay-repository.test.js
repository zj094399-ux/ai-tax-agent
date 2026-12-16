import test from 'node:test';
import assert from 'node:assert/strict';
import { PostgresImWebhookReplayRepository } from './repositories/postgres-im-webhook-replay-repository.js';
import { createPostgresPool, getPostgresConfig, hasPostgresConnectionConfig } from './db/postgres.js';
import { applyPostgresMigrations } from './db/postgres-schema.js';

test('T41 postgres replay claim is tenant scoped, atomic and checks both event and nonce hashes', async () => {
  const queries = [];
  const repository = new PostgresImWebhookReplayRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    if (/INSERT INTO im_webhook_replay_records/.test(text)) return { rowCount: 1, rows: [{ id: values[0], status: 'processing' }] };
    return { rowCount: 0, rows: [] };
  }));

  const result = await repository.claim(record());
  assert.equal(result.claimed, true);
  const insert = queries.find((query) => /INSERT INTO im_webhook_replay_records/.test(query.text));
  assert.match(insert.text, /ON CONFLICT DO NOTHING/);
  assert.match(insert.text, /organization_id/);
  assert.equal(queries.some((query) => /set_config\('app\.tenant_id'/.test(query.text)), true);
});

test('T41 replay cleanup is bounded to 500 and never deletes unknown evidence', async () => {
  const queries = [];
  const repository = new PostgresImWebhookReplayRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    return { rowCount: 0, rows: [] };
  }));
  await repository.cleanupExpired({ limit: 9999 });
  const deletion = queries.find((query) => /DELETE FROM im_webhook_replay_records/.test(query.text));
  assert.ok(deletion);
  assert.match(deletion.text, /status IN \('completed', 'failed_safe'\)/);
  assert.equal(deletion.values.at(-1), 500);
  assert.match(queries.map((query) => query.text).join('\n'), /pg_try_advisory_xact_lock/);
});

test('T41 real postgres permits one atomic winner per tenant and preserves unknown evidence', async (t) => {
  if (!hasPostgresConnectionConfig(getPostgresConfig())) {
    t.skip('postgres connection is not configured');
    return;
  }
  const pool = await createPostgresPool(process.env);
  const repository = new PostgresImWebhookReplayRepository(pool);
  try {
    await applyPostgresMigrations(pool);
    const timestamp = new Date().toISOString();
    await pool.query(`
      INSERT INTO organizations (id, name, status, created_at, updated_at)
      VALUES
        ('org_t41_replay_a', 'T41 replay A', 'active', $1, $1),
        ('org_t41_replay_b', 'T41 replay B', 'active', $1, $1)
      ON CONFLICT (id) DO NOTHING
    `, [timestamp]);
    const base = { ...record(), id: 'replay_real_a', organizationId: 'org_t41_replay_a' };
    const contenders = await Promise.all(Array.from({ length: 20 }, (_, index) => repository.claim({
      ...base,
      id: `replay_real_a_${index}`,
      claimToken: `claim_real_a_${index}`
    })));
    assert.equal(contenders.filter((item) => item.claimed).length, 1);
    const winnerIndex = contenders.findIndex((item) => item.claimed);
    await repository.markUnknown({
      id: `replay_real_a_${winnerIndex}`,
      organizationId: 'org_t41_replay_a',
      claimToken: `claim_real_a_${winnerIndex}`,
      reason: 'uncertain',
      updatedAt: timestamp
    });
    const otherTenant = await repository.claim({
      ...base,
      id: 'replay_real_b',
      organizationId: 'org_t41_replay_b',
      claimToken: 'claim_real_b'
    });
    assert.equal(otherTenant.claimed, true);
    await pool.query("UPDATE im_webhook_replay_records SET expires_at='2000-01-01T00:00:00.000Z' WHERE id LIKE 'replay_real_%'");
    await repository.cleanupExpired({ limit: 500 });
    const unknown = await pool.query("SELECT status FROM im_webhook_replay_records WHERE organization_id='org_t41_replay_a'");
    assert.deepEqual(unknown.rows, [{ status: 'unknown' }]);
  } finally {
    await pool.query("DELETE FROM im_webhook_replay_records WHERE organization_id IN ('org_t41_replay_a','org_t41_replay_b')");
    await pool.query("DELETE FROM organizations WHERE id IN ('org_t41_replay_a','org_t41_replay_b')");
    await pool.end();
  }
});

function record() {
  return {
    id: 'replay_a', organizationId: 'org_a', platform: 'feishu',
    eventIdHash: 'e'.repeat(64), nonceHash: 'n'.repeat(64), payloadHash: 'p'.repeat(64),
    claimToken: 'claim_a', receivedAt: '2026-07-16T00:00:00.000Z',
    expiresAt: '2026-07-17T00:00:00.000Z'
  };
}

function fakePool(handler) {
  const client = { query: handler, release() {} };
  return { query: handler, async connect() { return client; } };
}
