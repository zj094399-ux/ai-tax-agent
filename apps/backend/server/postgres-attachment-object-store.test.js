import test from 'node:test';
import assert from 'node:assert/strict';

import { createAttachmentStorageProvider, getAttachmentStorageProviderStatus } from './providers/attachment-storage-provider.js';
import { createPostgresAttachmentObjectStore } from './providers/postgres-attachment-object-store.js';
import { FOUNDATION_MIGRATIONS, FOUNDATION_SCHEMA_VERSION } from './db/schema.js';

test('PostgreSQL object store is production-ready without a separately billed storage service', async () => {
  const pool = fakePool();
  const adapter = createPostgresAttachmentObjectStore({ pool });
  const env = {
    ATTACHMENT_STORAGE_PROVIDER: 'postgres_object_store',
    STORAGE_DRIVER: 'postgres'
  };
  const status = getAttachmentStorageProviderStatus(env);

  assert.deepEqual(status, {
    capability: 'object_storage',
    provider: 'postgres_object_store',
    configured: true,
    productionReady: true,
    reason: 'POSTGRES_OBJECT_STORAGE_READY'
  });

  const provider = createAttachmentStorageProvider({
    env,
    adapters: { postgres_object_store: adapter }
  });
  const input = {
    storageKey: 'org_a/enterprise_a/0123456789abcdef/attachment_a.png',
    buffer: Buffer.from('safe attachment bytes'),
    contentType: 'image/png',
    metadata: { organizationId: 'org_a', enterpriseId: 'enterprise_a' }
  };
  const stored = await provider.put(input);
  assert.equal(stored.storageKey, input.storageKey);
  assert.match(stored.versionId, /^[a-f0-9]{64}$/);
  assert.deepEqual((await provider.get({
    storageKey: input.storageKey,
    versionId: stored.versionId,
    metadata: input.metadata
  })).buffer, input.buffer);
  assert.equal((await provider.head({ storageKey: input.storageKey, metadata: input.metadata })).contentLength, input.buffer.length);
  await provider.delete({ storageKey: input.storageKey, versionId: stored.versionId, metadata: input.metadata });
  await assert.rejects(
    provider.get({ storageKey: input.storageKey, metadata: input.metadata }),
    /OBJECT_STORAGE_PROVIDER_REQUEST_FAILED/
  );

  assert.ok(pool.tenantScopes.length >= 4);
  assert.deepEqual(new Set(pool.tenantScopes), new Set(['org_a']));
});

test('PostgreSQL object store fails closed on scope confusion and conflicting replay', async () => {
  const pool = fakePool();
  const adapter = createPostgresAttachmentObjectStore({ pool });
  const first = {
    storageKey: 'org_a/enterprise_a/0123456789abcdef/attachment_a.pdf',
    buffer: Buffer.from('%PDF-1.4 safe'),
    contentType: 'application/pdf',
    metadata: { organizationId: 'org_a', enterpriseId: 'enterprise_a' }
  };

  await adapter.put(first);
  await assert.rejects(
    adapter.put({ ...first, buffer: Buffer.from('%PDF-1.4 changed') }),
    /OBJECT_STORAGE_IDEMPOTENCY_CONFLICT/
  );
  await assert.rejects(adapter.put({
    ...first,
    metadata: { organizationId: 'org_b', enterpriseId: 'enterprise_a' }
  }), /OBJECT_STORAGE_SCOPE_INVALID/);
  await assert.rejects(adapter.get({ storageKey: '../org_a/private' }), /OBJECT_STORAGE_KEY_INVALID/);
  await assert.rejects(adapter.get({
    storageKey: first.storageKey,
    metadata: { organizationId: 'org_b', enterpriseId: 'enterprise_a' }
  }), /OBJECT_STORAGE_SCOPE_INVALID/);
  await assert.rejects(adapter.get({ storageKey: first.storageKey }), /OBJECT_STORAGE_SCOPE_INVALID/);
});

test('schema v33 stores small attachment objects under tenant RLS scope', () => {
  assert.equal(FOUNDATION_SCHEMA_VERSION, 33);
  const migration = FOUNDATION_MIGRATIONS.find((item) => item.version === 32);
  assert.equal(migration.version, 32);
  assert.equal(migration.name, 't82_postgres_attachment_object_store');
  assert.match(migration.sql, /CREATE TABLE attachment_objects/);
  assert.match(migration.sql, /organization_id TEXT NOT NULL/);
  assert.match(migration.sql, /enterprise_id TEXT NOT NULL/);
  assert.match(migration.sql, /content_bytes BYTEA NOT NULL/);
  assert.match(migration.sql, /length\(content_sha256\) = 64/);
  assert.match(migration.sql, /lower\(content_sha256\) = content_sha256/);
  assert.match(migration.sql, /PRIMARY KEY \(organization_id, storage_key\)/);
});

function fakePool() {
  const rows = new Map();
  const tenantScopes = [];
  const client = {
    async query(sql, values = []) {
      const normalized = String(sql).replace(/\s+/g, ' ').trim();
      if (normalized === 'BEGIN' || normalized === 'BEGIN READ ONLY'
        || normalized === 'COMMIT' || normalized === 'ROLLBACK') {
        return { rowCount: 0, rows: [] };
      }
      if (normalized.startsWith("SELECT set_config('app.tenant_id'")) {
        tenantScopes.push(values[0]);
        return { rowCount: 1, rows: [{ set_config: values[0] }] };
      }
      if (normalized.startsWith('INSERT INTO attachment_objects')) {
        const [organizationId, enterpriseId, storageKey, contentType, sizeBytes, sha256, bytes, createdAt] = values;
        const key = `${organizationId}:${storageKey}`;
        if (rows.has(key)) return { rowCount: 0, rows: [] };
        rows.set(key, { organizationId, enterpriseId, storageKey, contentType, sizeBytes, sha256, bytes, createdAt });
        return { rowCount: 1, rows: [{ content_sha256: sha256, size_bytes: sizeBytes }] };
      }
      if (normalized.startsWith('SELECT content_sha256, size_bytes FROM attachment_objects')) {
        const row = rows.get(`${values[0]}:${values[1]}`);
        return { rowCount: row ? 1 : 0, rows: row ? [{ content_sha256: row.sha256, size_bytes: row.sizeBytes }] : [] };
      }
      if (normalized.startsWith('SELECT content_bytes, content_sha256, size_bytes FROM attachment_objects')) {
        const row = rows.get(`${values[0]}:${values[1]}`);
        return { rowCount: row ? 1 : 0, rows: row ? [{ content_bytes: row.bytes, content_sha256: row.sha256, size_bytes: row.sizeBytes }] : [] };
      }
      if (normalized.startsWith('DELETE FROM attachment_objects')) {
        const key = `${values[0]}:${values[1]}`;
        const row = rows.get(key);
        if (!row || (values[2] && row.sha256 !== values[2])) return { rowCount: 0, rows: [] };
        rows.delete(key);
        return { rowCount: 1, rows: [] };
      }
      throw new Error(`UNEXPECTED_SQL:${normalized}`);
    },
    release() {}
  };
  return {
    tenantScopes,
    async connect() { return client; }
  };
}
