import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import { applyPostgresMigrations } from './db/postgres-schema.js';
import {
  createPostgresPool,
  getPostgresConfig,
  hasPostgresConnectionConfig
} from './db/postgres.js';
import { createPostgresAttachmentObjectStore } from './providers/postgres-attachment-object-store.js';

test('T82 real PostgreSQL persists, verifies and deletes a tenant-scoped attachment object', async (t) => {
  if (!hasPostgresConnectionConfig(getPostgresConfig())) {
    t.skip('postgres connection is not configured');
    return;
  }
  const pool = await createPostgresPool(process.env);
  const suffix = crypto.randomUUID().replaceAll('-', '');
  const organizationId = `org_t82_object_${suffix}`;
  const enterpriseId = `enterprise_t82_object_${suffix}`;
  const storageKey = `${organizationId}/${enterpriseId}/0123456789abcdef/attachment_${suffix}.png`;
  const buffer = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    Buffer.from('t82-postgres-object-store')
  ]);
  try {
    await applyPostgresMigrations(pool);
    await withSystemScope(pool, async (client) => {
      const timestamp = new Date().toISOString();
      await client.query(
        'INSERT INTO organizations (id,name,status,created_at,updated_at) VALUES ($1,$2,$3,$4,$4)',
        [organizationId, 'T82 object storage fixture', 'active', timestamp]
      );
      await client.query(`
        INSERT INTO enterprises (
          id,organization_id,name,taxpayer_identifier,status,created_at,updated_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$6)
      `, [enterpriseId, organizationId, 'T82 synthetic enterprise', suffix.slice(0, 18), 'active', timestamp]);
    });

    const adapter = createPostgresAttachmentObjectStore({ pool });
    const stored = await adapter.put({
      storageKey,
      buffer,
      contentType: 'image/png',
      metadata: { organizationId, enterpriseId }
    });
    assert.match(stored.versionId, /^[a-f0-9]{64}$/);
    const metadata = { organizationId, enterpriseId };
    assert.deepEqual((await adapter.get({ storageKey, versionId: stored.versionId, metadata })).buffer, buffer);
    assert.equal((await adapter.head({ storageKey, metadata })).contentLength, buffer.length);

    const persisted = await withSystemScope(pool, (client) => client.query(`
      SELECT organization_id, enterprise_id, storage_key, size_bytes,
        content_bytes, content_sha256
      FROM attachment_objects
      WHERE organization_id=$1 AND storage_key=$2
    `, [organizationId, storageKey]));
    assert.equal(persisted.rowCount, 1);
    assert.equal(
      crypto.createHash('sha256').update(persisted.rows[0].content_bytes).digest('hex'),
      persisted.rows[0].content_sha256
    );

    await adapter.delete({ storageKey, versionId: stored.versionId, metadata });
    const removed = await withSystemScope(pool, (client) => client.query(
      'SELECT COUNT(*)::integer AS count FROM attachment_objects WHERE organization_id=$1',
      [organizationId]
    ));
    assert.equal(removed.rows[0].count, 0);
  } finally {
    await withSystemScope(pool, async (client) => {
      await client.query('DELETE FROM attachment_objects WHERE organization_id=$1', [organizationId]);
      await client.query('DELETE FROM enterprises WHERE organization_id=$1', [organizationId]);
      await client.query('DELETE FROM organizations WHERE id=$1', [organizationId]);
    }).catch(() => {});
    await pool.end();
  }
});

async function withSystemScope(pool, operation) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.system_scope', 'migration', true)");
    const result = await operation(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
