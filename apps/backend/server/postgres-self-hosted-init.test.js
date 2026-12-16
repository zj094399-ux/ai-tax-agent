import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createPostgresPool, getPostgresConfig, hasPostgresConnectionConfig } from './db/postgres.js';
import { parseSelfHostedConfig, initializeSelfHostedTenant } from './db/postgres-self-hosted-init.js';
import { verifyPasswordHash } from './security/credentials.js';

test('self-hosted config rejects missing values and unsafe ids', () => {
  assert.throws(() => parseSelfHostedConfig({}), /SELF_HOSTED_TENANT_ID/);
  assert.throws(
    () => parseSelfHostedConfig(validEnvironment({ SELF_HOSTED_TENANT_ID: 'bad id' })),
    /SELF_HOSTED_TENANT_ID/
  );
});

test('self-hosted initializer is postgres-native and never imports aggregate storage', async () => {
  const script = await fs.readFile(new URL('../scripts/init-self-hosted-tenant.mjs', import.meta.url), 'utf8');
  const service = await fs.readFile(new URL('./db/postgres-self-hosted-init.js', import.meta.url), 'utf8');
  assert.doesNotMatch(script + service, /createStoreStorage|storage\.read\(|storage\.write\(|loadStore|readStore/);
  assert.match(service, /BEGIN/);
  assert.match(service, /ROLLBACK/);
  assert.doesNotMatch(service, /DELETE\s+FROM/i);
});

test('self-hosted initializer creates complete tenant facts and never resets existing passwords', async (t) => {
  if (!hasPostgresConnectionConfig(getPostgresConfig())) {
    t.skip('postgres connection is not configured');
    return;
  }
  const pool = await createPostgresPool(process.env);
  const initial = parseSelfHostedConfig(validEnvironment());
  const changed = parseSelfHostedConfig(validEnvironment({
    SELF_HOSTED_ADMIN_INITIAL_PASSWORD: 'ChangedAdmin123',
    SELF_HOSTED_CUSTOMER_INITIAL_PASSWORD: 'ChangedCustomer123',
    PLATFORM_ADMIN_INITIAL_PASSWORD: 'ChangedPlatform123'
  }));
  try {
    await pool.query('DROP SCHEMA IF EXISTS public CASCADE');
    await pool.query('CREATE SCHEMA public');
    const first = await initializeSelfHostedTenant({ pool, config: initial });
    const originalHashes = await pool.query(
      'SELECT username,password_hash FROM users ORDER BY username'
    );
    const second = await initializeSelfHostedTenant({ pool, config: changed });
    const repeatedHashes = await pool.query(
      'SELECT username,password_hash FROM users ORDER BY username'
    );

    assert.equal(first.knowledgeSeedCount, 3);
    assert.equal(second.knowledgeSeedCount, 3);
    assert.deepEqual(repeatedHashes.rows, originalHashes.rows);
    assert.equal(
      verifyPasswordHash('StrongAdmin123', originalHashes.rows.find((row) => row.username === 'self_admin_test').password_hash),
      true
    );
    assert.equal(
      verifyPasswordHash('StrongCustomer123', originalHashes.rows.find((row) => row.username === 'self_customer_test').password_hash),
      true
    );
    assert.equal(
      verifyPasswordHash('StrongPlatform123', originalHashes.rows.find((row) => row.username === 'platform_admin_test').password_hash),
      true
    );

    const counts = await pool.query(`
      SELECT
        (SELECT COUNT(*)::integer FROM organizations WHERE id='tenant_self_test') AS organizations,
        (SELECT COUNT(*)::integer FROM enterprises WHERE id='enterprise_self_test') AS enterprises,
        (SELECT COUNT(*)::integer FROM users WHERE organization_id='tenant_self_test') AS users,
        (SELECT COUNT(*)::integer FROM rbac_user_roles WHERE organization_id='tenant_self_test') AS roles,
        (SELECT COUNT(*)::integer FROM user_enterprise_access WHERE organization_id='tenant_self_test') AS access_rows,
        (SELECT COUNT(*)::integer FROM conversations WHERE id='session_tenant_self_test_wecom') AS conversations,
        (SELECT COUNT(*)::integer FROM knowledge_entries WHERE organization_id='tenant_self_test') AS knowledge_entries,
        (SELECT COUNT(*)::integer
          FROM rbac_user_roles user_role
          JOIN rbac_roles role ON role.id=user_role.role_id
          WHERE user_role.organization_id='tenant_self_test'
            AND user_role.user_id='user_tenant_self_test_admin'
            AND role.name='organization_owner') AS owners,
        (SELECT COUNT(*)::integer
          FROM user_profiles
          WHERE organization_id='tenant_self_test'
            AND metadata::jsonb -> 'security' ->> 'mustChangePassword'='false'
            AND NOT metadata::jsonb ? 'mustChangePassword') AS non_blocking_profiles
    `);
    assert.deepEqual(counts.rows[0], {
      organizations: 1,
      enterprises: 1,
      users: 3,
      roles: 5,
      access_rows: 2,
      conversations: 1,
      knowledge_entries: 3,
      owners: 1,
      non_blocking_profiles: 3
    });
  } finally {
    await pool.end();
  }
});

function validEnvironment(overrides = {}) {
  return {
    SELF_HOSTED_TENANT_ID: 'tenant_self_test',
    SELF_HOSTED_TENANT_NAME: '自营测试机构',
    SELF_HOSTED_ENTERPRISE_ID: 'enterprise_self_test',
    SELF_HOSTED_ENTERPRISE_NAME: '自营测试企业',
    SELF_HOSTED_ADMIN_USERNAME: 'self_admin_test',
    SELF_HOSTED_ADMIN_INITIAL_PASSWORD: 'StrongAdmin123',
    SELF_HOSTED_CUSTOMER_USERNAME: 'self_customer_test',
    SELF_HOSTED_CUSTOMER_INITIAL_PASSWORD: 'StrongCustomer123',
    PLATFORM_ADMIN_USERNAME: 'platform_admin_test',
    PLATFORM_ADMIN_INITIAL_PASSWORD: 'StrongPlatform123',
    ...overrides
  };
}
