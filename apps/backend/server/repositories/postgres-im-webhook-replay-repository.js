const CLEANUP_LOCK_KEY = 42884341;

export class PostgresImWebhookReplayRepository {
  constructor(pool) {
    this.pool = pool;
  }

  async claim(input) {
    return this.withTenantTransaction(input.organizationId, async (client) => {
      const inserted = await client.query(`
        INSERT INTO im_webhook_replay_records (
          id, organization_id, platform, event_id_hash, nonce_hash, payload_hash,
          status, claim_token, received_at, expires_at, created_at, updated_at
        ) VALUES ($1, $2, $3, $4, $5, $6, 'processing', $7, $8, $9, $8, $8)
        ON CONFLICT DO NOTHING
        RETURNING id, status
      `, [
        input.id, input.organizationId, input.platform, input.eventIdHash,
        input.nonceHash, input.payloadHash, input.claimToken, input.receivedAt, input.expiresAt
      ]);
      if (inserted.rowCount === 1) return { claimed: true, record: inserted.rows[0] };
      const existing = await client.query(`
        SELECT id, status
        FROM im_webhook_replay_records
        WHERE organization_id = $1
          AND platform = $2
          AND (event_id_hash = $3 OR nonce_hash = $4)
        ORDER BY created_at ASC
        LIMIT 1
      `, [input.organizationId, input.platform, input.eventIdHash, input.nonceHash]);
      return { claimed: false, record: existing.rows[0] || { status: 'processing' } };
    });
  }

  async complete(input) {
    return this.updateClaim(input, 'completed', input.completedAt, '');
  }

  async markUnknown(input) {
    return this.updateClaim(input, 'unknown', input.updatedAt, input.reason);
  }

  async cleanupExpired({ limit = 500, at = new Date() } = {}) {
    const boundedLimit = Math.max(1, Math.min(500, Number(limit) || 500));
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.system_scope', 'platform', true)");
      const lock = await client.query('SELECT pg_try_advisory_xact_lock($1) AS acquired', [CLEANUP_LOCK_KEY]);
      if (lock.rows[0]?.acquired === false) {
        await client.query('COMMIT');
        return 0;
      }
      const result = await client.query(`
        DELETE FROM im_webhook_replay_records
        WHERE id IN (
          SELECT id
          FROM im_webhook_replay_records
          WHERE expires_at < $1
            AND status IN ('completed', 'failed_safe')
          ORDER BY expires_at ASC
          LIMIT $2
          FOR UPDATE SKIP LOCKED
        )
      `, [at.toISOString(), boundedLimit]);
      await client.query('COMMIT');
      return result.rowCount;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async updateClaim(input, status, updatedAt, reason) {
    return this.withTenantTransaction(input.organizationId, async (client) => {
      const result = await client.query(`
        UPDATE im_webhook_replay_records
        SET status = $4,
            completed_at = CASE WHEN $4 = 'completed' THEN $5 ELSE completed_at END,
            failure_reason = CASE WHEN $4 = 'unknown' THEN $6 ELSE failure_reason END,
            updated_at = $5
        WHERE id = $1
          AND organization_id = $2
          AND claim_token = $3
          AND status = 'processing'
      `, [input.id, input.organizationId, input.claimToken, status, updatedAt, reason]);
      return result.rowCount === 1;
    });
  }

  async withTenantTransaction(organizationId, operation) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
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
