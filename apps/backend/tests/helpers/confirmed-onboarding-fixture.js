import { DatabaseSync } from 'node:sqlite';
import pg from 'pg';

const { Client: PostgresClient } = pg;

export function confirmOnboardingFixture(databasePath, enterpriseId, sessionId) {
  const database = new DatabaseSync(databasePath);
  try {
    database.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE');
    const enterprise = database.prepare(`
      UPDATE enterprises SET onboarding_status = 'CONFIRMED'
      WHERE id = ?
    `).run(enterpriseId);
    const session = database.prepare(`
      UPDATE conversation_profiles SET workflow_state = 'CONFIRMED'
      WHERE conversation_id = ?
    `).run(sessionId);
    if (Number(enterprise.changes) !== 1 || Number(session.changes) !== 1) {
      throw new Error('CONFIRMED_ONBOARDING_FIXTURE_SCOPE_MISMATCH');
    }
    database.exec('COMMIT');
    return {
      enterpriseChanges: Number(enterprise.changes),
      sessionChanges: Number(session.changes)
    };
  } catch (error) {
    try {
      database.exec('ROLLBACK');
    } catch {
      // The transaction may already have ended before the fixture assertion failed.
    }
    throw error;
  } finally {
    database.close();
  }
}

export async function confirmPostgresOnboardingFixture({
  databaseUrl,
  enterpriseId,
  sessionId,
  ClientClass = PostgresClient
}) {
  const target = parseIsolatedPostgresTarget(databaseUrl);
  if (!isFixtureIdentifier(enterpriseId) || !isFixtureIdentifier(sessionId)) {
    throw new Error('CONFIRMED_ONBOARDING_POSTGRES_FIXTURE_SCOPE_INVALID');
  }
  const client = new ClientClass({ connectionString: target.toString() });
  let transactionStarted = false;
  try {
    await client.connect();
    await client.query('BEGIN');
    transactionStarted = true;
    const enterprise = await client.query(`
      UPDATE enterprises SET onboarding_status = 'CONFIRMED'
      WHERE id = $1
    `, [enterpriseId]);
    const session = await client.query(`
      UPDATE conversation_profiles SET workflow_state = 'CONFIRMED'
      WHERE conversation_id = $1
    `, [sessionId]);
    if (Number(enterprise.rowCount) !== 1 || Number(session.rowCount) !== 1) {
      throw new Error('CONFIRMED_ONBOARDING_FIXTURE_SCOPE_MISMATCH');
    }
    await client.query('COMMIT');
    transactionStarted = false;
    return {
      enterpriseChanges: Number(enterprise.rowCount),
      sessionChanges: Number(session.rowCount)
    };
  } catch (error) {
    if (transactionStarted) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // Preserve the original fixture failure.
      }
    }
    throw error;
  } finally {
    await client.end();
  }
}

function parseIsolatedPostgresTarget(databaseUrl) {
  let target;
  try {
    target = new URL(String(databaseUrl || ''));
  } catch {
    throw new Error('CONFIRMED_ONBOARDING_POSTGRES_FIXTURE_TARGET_INVALID');
  }
  const loopback = target.hostname === '127.0.0.1' || target.hostname === 'localhost';
  if (target.protocol !== 'postgresql:' || !loopback
    || target.pathname !== '/four_space_validation'
    || target.username !== 'four_space_validation') {
    throw new Error('CONFIRMED_ONBOARDING_POSTGRES_FIXTURE_TARGET_INVALID');
  }
  return target;
}

function isFixtureIdentifier(value) {
  return /^[A-Za-z0-9_-]{1,160}$/.test(String(value || ''));
}
