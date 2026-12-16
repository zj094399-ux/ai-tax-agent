import test from 'node:test';
import assert from 'node:assert/strict';
import { FOUNDATION_SCHEMA_VERSION, FOUNDATION_MIGRATIONS } from './db/schema.js';
import { getPostgresRlsTables } from './db/postgres-schema.js';

test('T83 schema persists tenant connections and routes without plaintext credentials', () => {
  assert.equal(FOUNDATION_SCHEMA_VERSION >= 33, true);
  const migration = FOUNDATION_MIGRATIONS.find((item) => item.name === 't83_agency_wecom_connections');
  assert.ok(migration);
  assert.match(migration.sql, /CREATE TABLE external_channel_connections/);
  assert.match(migration.sql, /CREATE TABLE external_channel_routes/);
  assert.match(migration.sql, /credential_ref/);
  assert.match(migration.sql, /session_id TEXT/);
  assert.doesNotMatch(migration.sql, /secret TEXT|token TEXT|encoding_aes_key TEXT/i);
  const rls = new Map(getPostgresRlsTables().map((item) => [item.name, item.tenantColumn]));
  assert.equal(rls.get('external_channel_connections'), 'organization_id');
  assert.equal(rls.get('external_channel_routes'), 'organization_id');
});
