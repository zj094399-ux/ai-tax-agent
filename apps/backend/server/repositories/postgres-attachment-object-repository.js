export class PostgresAttachmentObjectRepository {
  constructor(pool) {
    if (!pool || typeof pool.connect !== 'function') {
      throw codedError('OBJECT_STORAGE_POOL_REQUIRED');
    }
    this.pool = pool;
  }

  async insertOrFind(input) {
    return this.withTenant(input.organizationId, async (client) => {
      const inserted = await client.query(`
        INSERT INTO attachment_objects (
          organization_id, enterprise_id, storage_key, content_type,
          size_bytes, content_sha256, content_bytes, created_at, updated_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8)
        ON CONFLICT (organization_id, storage_key) DO NOTHING
        RETURNING content_sha256, size_bytes
      `, [
        input.organizationId,
        input.enterpriseId,
        input.storageKey,
        input.contentType,
        input.buffer.length,
        input.sha256,
        input.buffer,
        input.createdAt
      ]);
      if (inserted.rowCount === 1) return inserted.rows[0];
      const existing = await client.query(`
        SELECT content_sha256, size_bytes
        FROM attachment_objects
        WHERE organization_id=$1 AND storage_key=$2
      `, [input.organizationId, input.storageKey]);
      return existing.rowCount === 1 ? existing.rows[0] : null;
    });
  }

  async find({ organizationId, storageKey }) {
    return this.withTenant(organizationId, async (client) => {
      const result = await client.query(`
        SELECT content_bytes, content_sha256, size_bytes
        FROM attachment_objects
        WHERE organization_id=$1 AND storage_key=$2
      `, [organizationId, storageKey]);
      return result.rowCount === 1 ? result.rows[0] : null;
    }, { readOnly: true });
  }

  async head({ organizationId, storageKey }) {
    return this.withTenant(organizationId, async (client) => {
      const result = await client.query(`
        SELECT content_sha256, size_bytes
        FROM attachment_objects
        WHERE organization_id=$1 AND storage_key=$2
      `, [organizationId, storageKey]);
      return result.rowCount === 1 ? result.rows[0] : null;
    }, { readOnly: true });
  }

  async delete({ organizationId, storageKey, versionId }) {
    return this.withTenant(organizationId, async (client) => {
      const values = [organizationId, storageKey];
      const versionFilter = versionId
        ? ` AND content_sha256=$${values.push(versionId)}`
        : '';
      const result = await client.query(`
        DELETE FROM attachment_objects
        WHERE organization_id=$1 AND storage_key=$2${versionFilter}
      `, values);
      if (result.rowCount === 1 || !versionId) {
        return { deleted: result.rowCount === 1, existingVersionId: null };
      }
      const existing = await client.query(`
        SELECT content_sha256, size_bytes
        FROM attachment_objects
        WHERE organization_id=$1 AND storage_key=$2
      `, [organizationId, storageKey]);
      return {
        deleted: false,
        existingVersionId: existing.rowCount === 1 ? existing.rows[0].content_sha256 : null
      };
    });
  }

  async withTenant(organizationId, operation, { readOnly = false } = {}) {
    const client = await this.pool.connect();
    try {
      await client.query(readOnly ? 'BEGIN READ ONLY' : 'BEGIN');
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [organizationId]);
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
}

function codedError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}
