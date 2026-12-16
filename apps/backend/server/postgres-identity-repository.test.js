import test from 'node:test';
import assert from 'node:assert/strict';
import { PostgresIdentityRepository } from './repositories/postgres-identity-repository.js';
import { applyPostgresMigrations } from './db/postgres-schema.js';
import { createPostgresPool, getPostgresConfig, hasPostgresConnectionConfig } from './db/postgres.js';

test('identity repository reads one login principal without loading unrelated business tables', async () => {
  const queries = [];
  const repository = new PostgresIdentityRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    return { rows: [principalRow()] };
  }));

  const principal = await repository.findLoginPrincipal('operator_a');

  assert.equal(principal.username, 'operator_a');
  assert.deepEqual(principal.roles, ['finance_operator']);
  assert.deepEqual(principal.permissions, ['conversation:read']);
  assert.match(queries.map((item) => item.text).join('\n'), /set_config\('app\.system_scope', 'auth', true\)/);
  const principalQuery = queries.find((item) => /WHERE u\.username = \$1/.test(item.text));
  assert.deepEqual(principalQuery.values, ['operator_a']);
  assert.doesNotMatch(principalQuery.text, /\b(conversations|tickets|invoices|formal_service_records)\b/i);
});

test('identity repository compares text session expiry as timestamptz', async () => {
  const queries = [];
  const repository = new PostgresIdentityRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    return { rows: [] };
  }));

  await repository.findSessionPrincipal('hash');

  assert.match(queries.find((item) => /FROM sessions s/.test(item.text)).text, /s\.expires_at::timestamptz > CURRENT_TIMESTAMP/);
});

test('identity repository inserts only the target session row', async () => {
  const queries = [];
  const repository = new PostgresIdentityRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    return { rowCount: /INSERT INTO sessions/.test(text) ? 1 : undefined, rows: [] };
  }));

  await repository.createSession({
    id: 'session_1',
    organizationId: 'org_a',
    actorId: 'user_a',
    tokenHash: 'hash',
    authenticationLevel: 'full',
    mfaAttemptCount: 0,
    expiresAt: '2026-07-12T00:00:00.000Z',
    createdAt: '2026-07-11T00:00:00.000Z'
  });

  const sql = queries.map((item) => item.text).join('\n');
  assert.match(sql, /INSERT INTO sessions/);
  assert.doesNotMatch(sql, /DELETE FROM (?!sessions)/i);
  assert.doesNotMatch(sql, /pg_advisory/i);
});

test('identity repository maps optimistic conflicts to stable STORE_VERSION_CONFLICT', async () => {
  const repository = new PostgresIdentityRepository(fakePool(async () => ({ rowCount: 0, rows: [] })));

  await assert.rejects(
    () => repository.updateUserSecurityState({
      userId: 'user_a',
      organizationId: 'org_a',
      expectedUpdatedAt: '2026-07-11T00:00:00.000Z',
      passwordHash: 'next-hash',
      updatedAt: '2026-07-11T00:01:00.000Z'
    }),
    (error) => error.code === 'STORE_VERSION_CONFLICT' && error.httpStatus === 409
  );
});

test('identity repository scopes mutable user state by organization', async () => {
  const queries = [];
  const repository = new PostgresIdentityRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    return { rowCount: 1, rows: [] };
  }));

  await repository.updateUserSecurityState({
    userId: 'user_a',
    organizationId: 'org_a',
    expectedUpdatedAt: '2026-07-11T00:00:00.000Z',
    passwordHash: 'next-hash',
    updatedAt: '2026-07-11T00:01:00.000Z'
  });

  const update = queries.find((query) => /UPDATE users/.test(query.text));
  assert.match(update.text, /organization_id = \$2/);
  assert.deepEqual(update.values.slice(0, 3), ['user_a', 'org_a', '2026-07-11T00:00:00.000Z']);
});

test('identity repository records login attempts with one atomic upsert', async () => {
  const queries = [];
  const repository = new PostgresIdentityRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    return { rowCount: 1, rows: [] };
  }));

  await repository.recordLoginAttempt({ keyHash: 'attempt_hash', succeeded: false });

  const upsert = queries.find((query) => /INSERT INTO auth_login_attempts/.test(query.text));
  assert.ok(upsert);
  assert.match(upsert.text, /ON CONFLICT \(key_hash\) DO UPDATE/);
  assert.doesNotMatch(queries.map((query) => query.text).join('\n'), /DELETE FROM auth_login_attempts/);
});

test('identity repository revokes only one tenant user sessions', async () => {
  const queries = [];
  const repository = new PostgresIdentityRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    return { rowCount: 2, rows: [] };
  }));

  await repository.revokeUserSessions({ actorId: 'user_a', organizationId: 'org_a', revokedAt: '2026-07-11T00:00:00.000Z' });

  const update = queries.find((query) => /UPDATE sessions/.test(query.text));
  assert.match(update.text, /user_id = \$1 AND organization_id = \$2/);
  assert.doesNotMatch(update.text, /DELETE FROM/);
});

test('identity repository appends one audit row without replacing history', async () => {
  const queries = [];
  const repository = new PostgresIdentityRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    return { rowCount: 1, rows: [] };
  }));

  await repository.appendAudit({
    id: 'audit_a', organizationId: 'org_a', enterpriseId: null, actorUserId: 'user_a',
    action: 'login', resourceType: 'auth', resourceId: 'user_a', result: 'success',
    detail: 'login', createdAt: '2026-07-11T00:00:00.000Z'
  });

  const sql = queries.map((query) => query.text).join('\n');
  assert.match(sql, /INSERT INTO audit_logs/);
  assert.doesNotMatch(sql, /DELETE FROM audit_logs/);
});

test('identity repository increments MFA attempts with optimistic session scope', async () => {
  const queries = [];
  const repository = new PostgresIdentityRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    return { rowCount: 1, rows: [] };
  }));

  await repository.updateSessionMfaAttemptCount({
    sessionId: 'session_a', actorId: 'user_a', organizationId: 'org_a', expectedCount: 2
  });

  const update = queries.find((query) => /mfa_attempt_count = mfa_attempt_count \+ 1/.test(query.text));
  assert.match(update.text, /mfa_attempt_count = \$4/);
  assert.deepEqual(update.values, ['session_a', 'user_a', 'org_a', 2]);
});

test('identity repository locks and rejects the 101st customer before any account write', async () => {
  const queries = [];
  const repository = new PostgresIdentityRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    if (/COUNT\(DISTINCT u\.id\)/.test(text)) return { rows: [{ count: 100 }] };
    return { rows: [], rowCount: 0 };
  }));

  await assert.rejects(
    () => repository.createCustomerAccount(customerAccountInput()),
    (error) => error.code === 'LAUNCH_CUSTOMER_LIMIT_REACHED'
      && error.httpStatus === 409
      && error.quota?.current === 100
  );

  const sql = queries.map((query) => query.text).join('\n');
  assert.match(sql, /pg_advisory_xact_lock\(hashtext\('launch:customers:' \|\| \$1\)\)/);
  assert.match(sql, /r\.name = 'enterprise_user'/);
  assert.match(sql, /metadata::jsonb\s*->>\s*'approvalStatus'/);
  assert.doesNotMatch(sql, /INSERT INTO (enterprises|users|user_profiles|enterprise_profiles|rbac_user_roles|user_enterprise_access|audit_logs)/);
  assert.equal(queries.at(-1).text, 'ROLLBACK');
});

test('identity repository creates a customer, profiles, roles, access and audit atomically', async () => {
  const queries = [];
  const repository = new PostgresIdentityRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    if (/COUNT\(DISTINCT u\.id\)/.test(text)) return { rows: [{ count: 99 }] };
    if (/SELECT u\.id[\s\S]*SERVICE_OWNER/.test(text)) return { rows: [{ id: 'finance_owner' }] };
    return { rows: [], rowCount: 1 };
  }));

  const result = await repository.createCustomerAccount(customerAccountInput());

  assert.equal(result.responsibleUserId, 'finance_owner');
  const sql = queries.map((query) => query.text).join('\n');
  for (const table of [
    'enterprises', 'enterprise_profiles', 'users', 'user_profiles',
    'rbac_user_roles', 'user_enterprise_access', 'audit_logs'
  ]) {
    assert.match(sql, new RegExp(`INSERT INTO ${table}`), table);
  }
  assert.equal(queries.at(-1).text, 'COMMIT');
});

test('identity repository counts finance users once and rejects the sixth active seat', async () => {
  const queries = [];
  const repository = new PostgresIdentityRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    if (/COUNT\(DISTINCT u\.id\)/.test(text)) return { rows: [{ count: 5 }] };
    return { rows: [], rowCount: 0 };
  }));

  await assert.rejects(
    () => repository.createFinanceUser(financeUserInput()),
    (error) => error.code === 'LAUNCH_FINANCE_USER_LIMIT_REACHED'
      && error.httpStatus === 409
      && error.quota?.limit === 5
  );

  const sql = queries.map((query) => query.text).join('\n');
  assert.match(sql, /pg_advisory_xact_lock\(hashtext\('launch:finance-users:' \|\| \$1\)\)/);
  assert.match(sql, /COUNT\(DISTINCT u\.id\)/);
  assert.match(sql, /'organization_admin',\s*'finance_operator',\s*'reviewer'/);
  assert.match(sql, /system_admin/);
  assert.doesNotMatch(sql, /INSERT INTO (users|user_profiles|rbac_user_roles|audit_logs)/);
  assert.equal(queries.at(-1).text, 'ROLLBACK');
});

test('identity repository creates a finance member and both fixed roles in one transaction', async () => {
  const queries = [];
  const repository = new PostgresIdentityRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    if (/COUNT\(DISTINCT u\.id\)/.test(text)) return { rows: [{ count: 4 }] };
    return { rows: [], rowCount: 1 };
  }));

  await repository.createFinanceUser(financeUserInput());

  const sql = queries.map((query) => query.text).join('\n');
  assert.match(sql, /INSERT INTO users/);
  assert.match(sql, /INSERT INTO user_profiles/);
  assert.equal(queries.filter((query) => /INSERT INTO rbac_user_roles/.test(query.text)).length, 2);
  assert.match(sql, /INSERT INTO audit_logs/);
  assert.equal(queries.at(-1).text, 'COMMIT');
});

test('identity repository clamps launch capacity to the active T81 package limits', async () => {
  const queries = [];
  const repository = new PostgresIdentityRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    if (/SELECT p\.staff_limit/.test(text)) {
      return { rows: [{ staff_limit: 2, enterprise_limit: 1 }] };
    }
    if (/COUNT\(DISTINCT u\.id\)/.test(text)) return { rows: [{ count: 1 }] };
    return { rows: [], rowCount: 0 };
  }));

  await assert.rejects(
    () => repository.createCustomerAccount(customerAccountInput()),
    (error) => error.code === 'LAUNCH_CUSTOMER_LIMIT_REACHED'
      && error.quota?.limit === 1
  );

  const sql = queries.map((query) => query.text).join('\n');
  assert.match(sql, /JOIN platform_plans p ON p\.id = b\.plan_id/);
  assert.doesNotMatch(sql, /INSERT INTO (enterprises|users|user_profiles)/);
});

test('identity repository lists managed accounts without selecting password hashes', async () => {
  const queries = [];
  const repository = new PostgresIdentityRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    if (/FROM users u/.test(text)) return { rows: [principalRow()] };
    return { rows: [], rowCount: 0 };
  }));

  const accounts = await repository.listManagedAccounts({
    organizationId: 'org_a',
    systemScope: false
  });

  assert.equal(accounts[0].id, 'user_a');
  assert.equal('passwordHash' in accounts[0], false);
  const select = queries.find((item) => /FROM users u/.test(item.text));
  assert.doesNotMatch(select.text, /password_hash/);
  assert.deepEqual(select.values, ['org_a']);
  assert.match(queries.map((item) => item.text).join('\n'), /set_config\('app\.tenant_id', \$1, true\)/);
});

test('identity repository resets one scoped password revokes sessions and audits without plaintext', async () => {
  const queries = [];
  const repository = new PostgresIdentityRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    if (/UPDATE users/.test(text)) return { rowCount: 1, rows: [] };
    if (/UPDATE sessions/.test(text)) return { rowCount: 2, rows: [] };
    return { rowCount: 1, rows: [] };
  }));

  const result = await repository.resetManagedPassword({
    actor: { id: 'admin_a', organizationId: 'org_a', roles: ['organization_admin'] },
    sessionId: 'session_a',
    targetUserId: 'member_a',
    targetOrganizationId: 'org_a',
    auditOrganizationId: 'org_a',
    expectedUpdatedAt: '2026-07-11T00:00:00.000Z',
    passwordHash: 'pbkdf2$secret-hash',
    passwordChangedAt: '2026-07-11T00:01:00.000Z',
    profileMetadata: { security: { schemaVersion: 1, passwordPolicyVersion: 2, mustChangePassword: false } },
    changedAt: '2026-07-11T00:01:00.000Z',
    traceId: 'trace-reset'
  });

  assert.equal(result.revokedSessionCount, 2);
  const sql = queries.map((item) => item.text).join('\n');
  assert.match(sql, /UPDATE users/);
  assert.match(sql, /UPDATE sessions/);
  assert.match(sql, /INSERT INTO audit_logs/);
  assert.match(sql, /organization_id = \$2/);
  assert.equal(JSON.stringify(queries).includes('ResetSecure2026'), false);
  assert.equal(queries.at(-1).text, 'COMMIT');
});

test('identity repository enforces real postgres constraints and permits cross-tenant writes in parallel', async (t) => {
  if (!hasPostgresConnectionConfig(getPostgresConfig())) {
    t.skip('postgres connection is not configured');
    return;
  }
  const pool = await createPostgresPool(process.env);
  try {
    if (process.env.POSTGRES_TEST_RESET_SCHEMA === 'true') {
      await pool.query('DROP SCHEMA IF EXISTS public CASCADE');
      await pool.query('CREATE SCHEMA public');
    }
    await applyPostgresMigrations(pool);
    await seedIdentityTenant(pool, 'org_identity_a', 'user_identity_a', 'identity_a');
    await seedIdentityTenant(pool, 'org_identity_b', 'user_identity_b', 'identity_b');
    await pool.query(`
      UPDATE user_profiles
      SET metadata = '{"mustChangePassword":true,"passwordPolicyVersion":1,"security":{"schemaVersion":1,"passwordPolicyVersion":1,"mustChangePassword":true}}'
      WHERE user_id = 'user_identity_a'
    `);
    await applyPostgresMigrations(pool);
    const owners = await pool.query(`
      SELECT ur.organization_id, COUNT(*)::integer AS count
      FROM rbac_user_roles ur
      JOIN rbac_roles r ON r.id = ur.role_id
      JOIN users u ON u.id = ur.user_id AND u.organization_id = ur.organization_id
      WHERE r.name = 'organization_owner'
        AND u.status = 'active'
        AND u.deleted_at IS NULL
        AND ur.organization_id IN ('org_identity_a', 'org_identity_b')
      GROUP BY ur.organization_id
      ORDER BY ur.organization_id
    `);
    assert.deepEqual(owners.rows, [
      { organization_id: 'org_identity_a', count: 1 },
      { organization_id: 'org_identity_b', count: 1 }
    ]);
    const reconciledSecurity = await pool.query(`
      SELECT metadata::jsonb -> 'security' ->> 'mustChangePassword' AS must_change,
             metadata::jsonb ? 'mustChangePassword' AS has_legacy_flag
      FROM user_profiles
      WHERE user_id = 'user_identity_a'
    `);
    assert.deepEqual(reconciledSecurity.rows[0], {
      must_change: 'false',
      has_legacy_flag: false
    });
    const repository = new PostgresIdentityRepository(pool);
    const startedAt = Date.now();
    await Promise.all([
      repository.createSession(sessionInput('a')),
      repository.createSession(sessionInput('b'))
    ]);
    assert.equal(Date.now() - startedAt < 1000, true);
    const sessions = await pool.query(`
      SELECT organization_id, COUNT(*)::integer AS count
      FROM sessions
      WHERE id IN ('session_identity_a', 'session_identity_b')
      GROUP BY organization_id
      ORDER BY organization_id
    `);
    assert.deepEqual(sessions.rows, [
      { organization_id: 'org_identity_a', count: 1 },
      { organization_id: 'org_identity_b', count: 1 }
    ]);
    const attemptAt = new Date('2026-07-11T00:00:00.000Z');
    for (let index = 0; index < 5; index += 1) {
      await repository.recordLoginAttempt({ keyHash: 'real_attempt_hash', succeeded: false }, attemptAt);
    }
    assert.equal(await repository.isLoginRateLimited('real_attempt_hash', attemptAt), true);
    await repository.appendAudit({
      id: 'audit_identity_a', organizationId: 'org_identity_a', actorUserId: 'user_identity_a',
      action: 'login', resourceType: 'auth', resourceId: 'user_identity_a', result: 'success',
      detail: 'integration login', createdAt: attemptAt.toISOString()
    });
    assert.equal((await pool.query("SELECT COUNT(*)::integer AS count FROM audit_logs WHERE id = 'audit_identity_a'")).rows[0].count, 1);
    assert.equal(await repository.revokeUserSessions({
      actorId: 'user_identity_a', organizationId: 'org_identity_a', revokedAt: attemptAt.toISOString()
    }), 1);
    assert.equal((await pool.query("SELECT status FROM sessions WHERE id = 'session_identity_a'")).rows[0].status, 'revoked');
    const actor = await repository.findLoginPrincipal('identity_a');
    assert.equal(actor.roles.includes('organization_owner'), true);
    assert.deepEqual(
      (await repository.listManagedAccounts({ organizationId: 'org_identity_a' })).map((item) => item.id),
      ['user_identity_a']
    );
    await repository.createSession({
      ...sessionInput('a'),
      id: 'session_password_reset_a',
      tokenHash: 'hash_password_reset_a'
    });
    const resetAt = '2026-07-11T00:02:00.000Z';
    const reset = await repository.resetManagedPassword({
      actor,
      sessionId: null,
      targetUserId: actor.id,
      targetOrganizationId: actor.organizationId,
      auditOrganizationId: actor.organizationId,
      expectedUpdatedAt: actor.updatedAt,
      passwordHash: 'pbkdf2$real-reset-hash',
      passwordChangedAt: resetAt,
      profileMetadata: { security: { schemaVersion: 1, passwordPolicyVersion: 2, mustChangePassword: false } },
      changedAt: resetAt,
      traceId: 'real-reset'
    });
    assert.equal(reset.revokedSessionCount, 1);
    assert.equal((await pool.query("SELECT status FROM sessions WHERE id = 'session_password_reset_a'")).rows[0].status, 'revoked');
    assert.equal((await pool.query("SELECT password_hash FROM users WHERE id = 'user_identity_a'")).rows[0].password_hash, 'pbkdf2$real-reset-hash');
    const resetAudit = await pool.query(`
      SELECT details::jsonb AS details
      FROM audit_logs
      WHERE action = 'accounts:password_reset' AND resource_id = 'user_identity_a'
    `);
    assert.equal(resetAudit.rows.length, 1);
    assert.equal(JSON.stringify(resetAudit.rows[0]).includes('pbkdf2$real-reset-hash'), false);
    await assert.rejects(
      () => repository.createSession({
        ...sessionInput('a'),
        id: 'session_wrong_tenant',
        actorId: 'user_identity_b',
        tokenHash: 'hash_wrong_tenant'
      }),
      (error) => error.code === 'TENANT_SCOPE_VIOLATION' && error.httpStatus === 403
    );
  } finally {
    await pool.end();
  }
});

function principalRow() {
  return {
    id: 'user_a',
    organization_id: 'org_a',
    username: 'operator_a',
    password_hash: 'hash',
    display_name: '张会计',
    status: 'active',
    created_at: '2026-07-11T00:00:00.000Z',
    updated_at: '2026-07-11T00:00:00.000Z',
    legacy_role: 'service',
    role_label: '财税人员',
    company: '测试机构',
    enterprise_id: null,
    password_changed_at: null,
    metadata: '{}',
    roles: ['finance_operator'],
    permissions: ['conversation:read']
  };
}

function fakePool(handler) {
  return {
    query: handler,
    async connect() {
      return {
        query: handler,
        release() {}
      };
    }
  };
}

function sessionInput(suffix) {
  return {
    id: `session_identity_${suffix}`,
    organizationId: `org_identity_${suffix}`,
    actorId: `user_identity_${suffix}`,
    tokenHash: `hash_identity_${suffix}`,
    authenticationLevel: 'full',
    mfaAttemptCount: 0,
    expiresAt: '2026-07-12T00:00:00.000Z',
    createdAt: '2026-07-11T00:00:00.000Z'
  };
}

function customerAccountInput() {
  return {
    actor: { id: 'org_admin_a', organizationId: 'org_a' },
    sessionId: 'session_a',
    traceId: 'trace_a',
    responsibleUserId: 'finance_owner',
    enterprise: {
      id: 'enterprise_new', organizationId: 'org_a', name: '新客户公司',
      status: 'active', approvalStatus: 'active'
    },
    customer: {
      id: 'customer_new', organizationId: 'org_a', username: 'customer_new',
      name: '客户联系人', company: '新客户公司', status: 'active',
      approvalStatus: 'active', roles: ['enterprise_user'], passwordHash: 'pbkdf2$hash',
      mustChangePassword: false
    }
  };
}

function financeUserInput() {
  return {
    actor: { id: 'org_admin_a', organizationId: 'org_a' },
    sessionId: 'session_a',
    traceId: 'trace_a',
    operator: {
      id: 'finance_new', organizationId: 'org_a', username: 'finance_new',
      name: '新会计', company: '测试机构', status: 'active', role: 'service',
      roleLabel: '会计', position: 'accountant', positionLabel: '会计',
      roles: ['finance_operator', 'reviewer'], passwordHash: 'pbkdf2$hash',
      mustChangePassword: false
    }
  };
}

async function seedIdentityTenant(pool, organizationId, userId, username) {
  const timestamp = '2026-07-11T00:00:00.000Z';
  await pool.query(`
    INSERT INTO organizations (id, name, status, created_at, updated_at)
    VALUES ($1, $2, 'active', $3, $3)
    ON CONFLICT (id) DO NOTHING
  `, [organizationId, organizationId, timestamp]);
  await pool.query(`
    INSERT INTO users (id, organization_id, username, password_hash, display_name, status, created_at, updated_at)
    VALUES ($1, $2, $3, 'hash', $3, 'active', $4, $4)
    ON CONFLICT (id) DO NOTHING
  `, [userId, organizationId, username, timestamp]);
  await pool.query(`
    INSERT INTO user_profiles (user_id, organization_id, legacy_role, role_label, company, metadata)
    VALUES ($1, $2, 'service', '财税人员', '测试机构', '{}')
    ON CONFLICT (user_id) DO NOTHING
  `, [userId, organizationId]);
  await pool.query(`
    INSERT INTO rbac_user_roles (organization_id, user_id, role_id, created_at, created_by)
    VALUES ($1, $2, 'rbac_role_organization_admin', $3, $2)
    ON CONFLICT (organization_id, user_id, role_id) DO NOTHING
  `, [organizationId, userId, timestamp]);
}
