import test from 'node:test';
import assert from 'node:assert/strict';
import { createPostgresPool, getPostgresConfig, hasPostgresConnectionConfig } from './db/postgres.js';
import { createStoreStorage } from './storage.js';

test('postgres config is sourced only from environment variables', () => {
  const config = getPostgresConfig({
    POSTGRES_HOST: '127.0.0.1',
    POSTGRES_PORT: '5433',
    POSTGRES_DB: 'zhangling',
    POSTGRES_USER: 'service_user',
    POSTGRES_PASSWORD: 'not-logged',
    POSTGRES_POOL_MAX: '7',
    POSTGRES_SSL: 'no-verify'
  });

  assert.equal(config.host, '127.0.0.1');
  assert.equal(config.port, 5433);
  assert.equal(config.database, 'zhangling');
  assert.equal(config.user, 'service_user');
  assert.equal(config.password, 'not-logged');
  assert.equal(config.max, 7);
  assert.deepEqual(config.ssl, { rejectUnauthorized: false });
  assert.equal(hasPostgresConnectionConfig(config), true);
});

test('STORAGE_DRIVER can select postgres without changing sqlite default', async () => {
  const previousDriver = process.env.STORAGE_DRIVER;
  const previousUrl = process.env.DATABASE_URL;
  const previousPostgresUrl = process.env.POSTGRES_URL;
  const previousHost = process.env.POSTGRES_HOST;
  const previousDb = process.env.POSTGRES_DB;
  const previousUser = process.env.POSTGRES_USER;
  const previousPassword = process.env.POSTGRES_PASSWORD;

  try {
    process.env.STORAGE_DRIVER = 'postgres';
    delete process.env.DATABASE_URL;
    delete process.env.POSTGRES_URL;
    delete process.env.POSTGRES_HOST;
    delete process.env.POSTGRES_DB;
    delete process.env.POSTGRES_USER;
    delete process.env.POSTGRES_PASSWORD;

    const storage = createStoreStorage({ dataDir: '/tmp/unused-postgres-storage-test' });
    assert.equal(storage.driver, 'postgres');
    await assert.rejects(() => storage.health(), /POSTGRES_CONNECTION_NOT_CONFIGURED/);
    assert.equal(storage.read, undefined);
    assert.equal(storage.write, undefined);
    await storage.close();
  } finally {
    restoreEnv('STORAGE_DRIVER', previousDriver);
    restoreEnv('DATABASE_URL', previousUrl);
    restoreEnv('POSTGRES_URL', previousPostgresUrl);
    restoreEnv('POSTGRES_HOST', previousHost);
    restoreEnv('POSTGRES_DB', previousDb);
    restoreEnv('POSTGRES_USER', previousUser);
    restoreEnv('POSTGRES_PASSWORD', previousPassword);
  }
});

test('postgres storage exposes native repositories without aggregate read or write', async (t) => {
  if (!hasPostgresConnectionConfig(getPostgresConfig())) {
    t.skip('postgres connection is not configured');
    return;
  }

  const previousDriver = process.env.STORAGE_DRIVER;
  process.env.STORAGE_DRIVER = 'postgres';
  const pool = await createPostgresPool(process.env);
  const storage = createStoreStorage({ dataDir: '/tmp/unused-postgres-storage-roundtrip-test' });
  try {
    if (process.env.POSTGRES_TEST_RESET_SCHEMA === 'true') {
      await pool.query('DROP SCHEMA IF EXISTS public CASCADE');
      await pool.query('CREATE SCHEMA IF NOT EXISTS public');
    }
    const health = await storage.health();
    assert.equal(health.ok, true);
    assert.equal(typeof (await storage.identity()).findLoginPrincipal, 'function');
    assert.equal(typeof (await storage.bootstrap()).load, 'function');
    assert.equal(typeof (await storage.knowledgeGovernance()).loadStore, 'function');
    assert.equal(storage.read, undefined);
    assert.equal(storage.write, undefined);
  } finally {
    await storage.close();
    await pool.end();
    restoreEnv('STORAGE_DRIVER', previousDriver);
  }
});

function restoreEnv(name, value) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
