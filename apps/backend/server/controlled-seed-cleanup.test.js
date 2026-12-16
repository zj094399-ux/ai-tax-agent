import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import { runControlledSeedCleanup } from '../scripts/controlled-seed-cleanup.mjs';

test('controlled seed cleanup defaults to a read-only exact inventory', async () => {
  const fixture = createFixture();
  const result = await runControlledSeedCleanup({
    pool: fixture.pool,
    mode: 'dry-run',
    now: new Date('2026-07-27T00:00:00.000Z')
  });
  assert.equal(result.ok, true);
  assert.equal(result.expectedUsers, 3);
  assert.equal(result.expectedEnterprises, 3);
  assert.equal(result.formalFactsPresent, false);
  assert.equal(result.states.activeUsers, 3);
  assert.equal(fixture.statements.some((item) => item.sql === 'COMMIT'), false);
  assert.equal(fixture.statements.at(-1).sql, 'ROLLBACK');
});

test('controlled seed cleanup refuses execute without an approval record', async () => {
  const fixture = createFixture();
  await assert.rejects(
    () => runControlledSeedCleanup({
      pool: fixture.pool,
      mode: 'stage',
      execute: true
    }),
    /CONTROLLED_SEED_CLEANUP_APPROVAL_REQUIRED/
  );
  assert.equal(fixture.statements.length, 0);
});

test('controlled seed cleanup requires one protected system admin', async () => {
  const fixture = createFixture({
    users: defaultUsers().map((item) => item.id === 'user_admin'
      ? { ...item, roles: ['system_admin'] }
      : item)
  });
  await assert.rejects(
    () => runControlledSeedCleanup({ pool: fixture.pool, mode: 'dry-run' }),
    /CONTROLLED_SEED_SYSTEM_ADMIN_UNAVAILABLE/
  );
  assert.equal(fixture.statements.at(-1).sql, 'ROLLBACK');
});

test('controlled seed cleanup blocks an unexpected fourth non-admin account', async () => {
  const fixture = createFixture({
    users: [
      ...defaultUsers(),
      { ...defaultUsers()[2], id: 'user_unexpected' }
    ]
  });
  await assert.rejects(
    () => runControlledSeedCleanup({ pool: fixture.pool, mode: 'dry-run' }),
    /CONTROLLED_SEED_USER_COUNT_MISMATCH/
  );
  assert.equal(fixture.statements.at(-1).sql, 'ROLLBACK');
});

test('controlled seed cleanup blocks formal service facts', async () => {
  const fixture = createFixture({
    enterprises: defaultEnterprises().map((item, index) => (
      index === 0 ? { ...item, formal_service_record_count: 1 } : item
    ))
  });
  await assert.rejects(
    () => runControlledSeedCleanup({ pool: fixture.pool, mode: 'dry-run' }),
    /CONTROLLED_SEED_FORMAL_FACTS_PRESENT/
  );
  assert.equal(fixture.statements.at(-1).sql, 'ROLLBACK');
});

test('controlled seed cleanup stages only fixed users and enterprises with seven-day retention', async () => {
  const fixture = createFixture();
  const result = await runControlledSeedCleanup({
    pool: fixture.pool,
    mode: 'stage',
    execute: true,
    approvalRecord: 'user-confirmed-2026-07-27',
    now: new Date('2026-07-27T00:00:00.000Z')
  });
  assert.equal(result.states.stagedUsers, 3);
  assert.equal(result.states.stagedEnterprises, 3);
  assert.equal(result.deleteAfter, '2026-08-03T00:00:00.000Z');
  assert.equal(fixture.statements.some((item) => item.sql === 'COMMIT'), true);
  assert.equal(
    fixture.statements.filter((item) => item.sql.includes("UPDATE users\n      SET status='disabled'")).length,
    3
  );
});

test('controlled seed cleanup finalization refuses an unexpired window', async () => {
  const deleteAfter = '2026-08-03T00:00:00.000Z';
  const fixture = createFixture({
    users: defaultUsers().map((item) => ({
      ...item,
      status: 'disabled',
      lifecycle_state: 'pending_deletion',
      delete_after: deleteAfter
    })),
    enterprises: defaultEnterprises().map((item) => ({
      ...item,
      status: 'disabled',
      deleted_at: '2026-07-27T00:00:00.000Z',
      metadata: JSON.stringify({
        controlledSeedCleanup: {
          cleanupId: 'platform-seed-cleanup-v2.0.18',
          state: 'pending_deletion',
          requestedAt: '2026-07-27T00:00:00.000Z',
          deleteAfter,
          originalNameDigest: digest(item.name)
        }
      })
    }))
  });
  await assert.rejects(
    () => runControlledSeedCleanup({
      pool: fixture.pool,
      mode: 'finalize-due',
      execute: true,
      approvalRecord: 'approved',
      now: new Date('2026-07-28T00:00:00.000Z')
    }),
    /CONTROLLED_SEED_RETENTION_NOT_EXPIRED/
  );
  assert.equal(fixture.statements.at(-1).sql, 'ROLLBACK');
});

test('controlled seed cleanup permits an explicitly approved immediate finalization', async () => {
  const deleteAfter = '2026-08-03T00:00:00.000Z';
  const fixture = createFixture({
    users: defaultUsers().map((item) => ({
      ...item,
      status: 'disabled',
      lifecycle_state: 'pending_deletion',
      delete_after: deleteAfter
    })),
    enterprises: defaultEnterprises().map((item) => ({
      ...item,
      status: 'disabled',
      deleted_at: '2026-07-27T00:00:00.000Z',
      metadata: JSON.stringify({
        controlledSeedCleanup: {
          cleanupId: 'platform-seed-cleanup-v2.0.18',
          state: 'pending_deletion',
          requestedAt: '2026-07-27T00:00:00.000Z',
          deleteAfter,
          originalNameDigest: digest(item.name)
        }
      })
    }))
  });
  const result = await runControlledSeedCleanup({
    pool: fixture.pool,
    mode: 'finalize-approved-now',
    execute: true,
    approvalRecord: 'user-approved-immediate-finalization',
    now: new Date('2026-07-28T00:00:00.000Z')
  });
  assert.equal(result.ok, true);
  assert.equal(result.mode, 'finalize-approved-now');
  assert.equal(fixture.statements.some((item) => item.sql === 'COMMIT'), true);
});

function createFixture(overrides = {}) {
  const state = {
    organization: overrides.organization || {
      id: 'tenant_hk_pilot',
      name: '帐灵平台',
      status: 'active',
      deleted_at: null
    },
    actor: overrides.actor || {
      id: 'user_platform_admin',
      status: 'active',
      deleted_at: null,
      roles: ['system_admin']
    },
    users: overrides.users || defaultUsers(),
    enterprises: overrides.enterprises || defaultEnterprises()
  };
  const statements = [];
  const client = {
    async query(sql, values = []) {
      const normalized = String(sql).trim();
      statements.push({ sql: normalized, values });
      if (normalized.startsWith('SELECT id,name,status,deleted_at')) {
        return { rows: [state.organization] };
      }
      if (normalized.includes('LEFT JOIN account_lifecycle_requests')) {
        return { rows: structuredClone([...state.users, state.actor]) };
      }
      if (normalized.includes('FROM enterprises enterprise')) {
        return { rows: structuredClone(state.enterprises) };
      }
      if (normalized.includes("UPDATE users\n      SET status='disabled'")) {
        const user = state.users.find((item) => item.id === values[1]);
        user.status = 'disabled';
        return { rowCount: 1, rows: [] };
      }
      if (normalized.startsWith('INSERT INTO account_lifecycle_requests')) {
        const user = state.users.find((item) => item.id === values[2]);
        user.lifecycle_state = 'pending_deletion';
        user.delete_after = values[7];
        return { rowCount: 1, rows: [] };
      }
      if (normalized.startsWith('UPDATE enterprises')) {
        const enterprise = state.enterprises.find((item) => item.id === values[1]);
        enterprise.status = 'disabled';
        enterprise.deleted_at ||= values.at(-1);
        return { rowCount: 1, rows: [] };
      }
      if (normalized.startsWith('INSERT INTO enterprise_profiles')) {
        const enterprise = state.enterprises.find((item) => item.id === values[0]);
        enterprise.metadata = values[2];
        return { rowCount: 1, rows: [] };
      }
      return { rowCount: 1, rows: [] };
    },
    release() {}
  };
  return {
    statements,
    state,
    pool: { async connect() { return client; } }
  };
}

function defaultUsers() {
  return [
    user('user_admin', ['organization_admin', 'organization_owner', 'reviewer']),
    user('user_customer', ['enterprise_user']),
    user('user_service', ['finance_operator', 'reviewer'])
  ];
}

function user(id, roles) {
  return {
    id,
    username: id,
    display_name: id,
    status: 'active',
    deleted_at: null,
    lifecycle_state: 'active',
    delete_after: null,
    roles
  };
}

function defaultEnterprises() {
  return [
    enterprise('enterprise_bootstrap_1', 'T37 Post Bootstrap Validation'),
    enterprise('enterprise_bootstrap_2', 'T37 Post Bootstrap Validation'),
    enterprise('enterprise_p5', 'T37 P5 首聊测试 20260703081824')
  ];
}

function enterprise(id, name) {
  return {
    id,
    name,
    status: 'active',
    deleted_at: null,
    metadata: '{}',
    formal_service_record_count: 0
  };
}

function digest(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}
