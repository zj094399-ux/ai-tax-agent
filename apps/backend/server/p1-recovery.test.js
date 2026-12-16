import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { FOUNDATION_MIGRATIONS } from './db/schema.js';
import { migrateLegacyStore } from './db/legacy-migration.js';
import { openFoundationDatabase, transaction } from './db/connection.js';
import {
  migrateP1Database,
  verifyP1Database
} from '../scripts/migrate-p1-core-workflow.js';
import { restoreP1Backup } from '../scripts/restore-p1-backup.js';

test('P1 migration dry-run, backup, verification and rollback preserve source bytes', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'p1-migration-'));
  const source = path.join(tempDir, 'p0.sqlite');
  const target = path.join(tempDir, 'p1.sqlite');
  const backup = path.join(tempDir, 'p0.backup.sqlite');
  const secondTarget = path.join(tempDir, 'p1-second.sqlite');
  const secondBackup = path.join(tempDir, 'p0-second.backup.sqlite');
  const restored = path.join(tempDir, 'restored.sqlite');
  try {
    await createP0FixtureDatabase(source);
    const sourceHash = await hashFile(source);
    const dryRun = await migrateP1Database({
      sourceFile: source,
      targetFile: target,
      backupFile: backup,
      dryRun: true
    });
    assert.equal(dryRun.modified, false);
    await assert.rejects(() => fs.access(target));

    const migrated = await migrateP1Database({
      sourceFile: source,
      targetFile: target,
      backupFile: backup,
      dryRun: false
    });
    assert.equal(migrated.verification.ok, true);
    assert.ok(migrated.verification.schemaVersion >= 2);
    assert.equal(await hashFile(source), sourceHash);
    assert.equal(await hashFile(backup), sourceHash);

    const database = openFoundationDatabase(target);
    try {
      const verification = verifyP1Database(database);
      assert.equal(verification.ok, true);
      assert.equal(verification.counts.organizations, 1);
      assert.equal(verification.counts.users, 2);
      assert.equal(verification.counts.conversations, 1);
    } finally {
      database.close();
    }

    await restoreP1Backup({ backupFile: backup, destinationFile: restored });
    assert.equal(await hashFile(restored), sourceHash);

    const repeated = await migrateP1Database({
      sourceFile: source,
      targetFile: secondTarget,
      backupFile: secondBackup,
      dryRun: false
    });
    assert.deepEqual(repeated.verification.counts, migrated.verification.counts);
    assert.deepEqual(repeated.verification.orphanChecks, migrated.verification.orphanChecks);
    assert.equal(await hashFile(source), sourceHash);

    await assert.rejects(() => migrateP1Database({
      sourceFile: source,
      targetFile: target,
      dryRun: false
    }), /TARGET_DATABASE_ALREADY_EXISTS/);
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('failed P1 verification rolls back the target and preserves backup and failed artifact', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'p1-migration-failure-'));
  const source = path.join(tempDir, 'p0.sqlite');
  const target = path.join(tempDir, 'p1.sqlite');
  const backup = path.join(tempDir, 'p0.backup.sqlite');
  try {
    await createP0FixtureDatabase(source);
    const sourceHash = await hashFile(source);
    let failure;
    try {
      await migrateP1Database({
        sourceFile: source,
        targetFile: target,
        backupFile: backup,
        dryRun: false,
        verificationFunction: () => ({ ok: false })
      });
    } catch (error) {
      failure = error;
    }
    assert.equal(failure?.code, 'P1_MIGRATION_VERIFICATION_FAILED');
    await assert.rejects(() => fs.access(target));
    assert.equal(await hashFile(source), sourceHash);
    assert.equal(await hashFile(backup), sourceHash);
    assert.ok(failure.failedDatabaseFile);
    assert.equal((await fs.stat(failure.failedDatabaseFile)).isFile(), true);
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('database lock competition rejects the second writer and preserves rollback', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'p1-lock-'));
  const databaseFile = path.join(tempDir, 'lock.sqlite');
  const first = openFoundationDatabase(databaseFile);
  const second = openFoundationDatabase(databaseFile);
  try {
    second.exec('PRAGMA busy_timeout = 50');
    first.exec('BEGIN IMMEDIATE');
    first.prepare(`
      INSERT INTO organizations (id, name, status, created_at, updated_at)
      VALUES ('org_lock', '虚构锁测试组织', 'active', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
    `).run();
    assert.throws(() => second.exec('BEGIN IMMEDIATE'), /database is locked/);
    first.exec('ROLLBACK');
    assert.equal(first.prepare(`
      SELECT COUNT(*) AS count FROM organizations WHERE id = 'org_lock'
    `).get().count, 0);
  } finally {
    try {
      first.exec('ROLLBACK');
    } catch {
      // The transaction may already be rolled back.
    }
    first.close();
    second.close();
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('transaction failure rolls back structured workflow rows atomically', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'p1-atomic-'));
  const database = openFoundationDatabase(path.join(tempDir, 'atomic.sqlite'));
  try {
    assert.throws(() => transaction(database, () => {
      database.prepare(`
        INSERT INTO organizations (id, name, status, created_at, updated_at)
        VALUES ('org_atomic', '虚构原子性组织', 'active', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
      `).run();
      database.prepare(`
        INSERT INTO enterprises (
          id, organization_id, name, taxpayer_identifier, status, created_at, updated_at
        ) VALUES (
          'enterprise_atomic', 'missing_org', '虚构失败企业',
          '91330000FICTION777', 'active', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
        )
      `).run();
    }), /constraint failed/);
    assert.equal(database.prepare(`
      SELECT COUNT(*) AS count FROM organizations WHERE id = 'org_atomic'
    `).get().count, 0);
  } finally {
    database.close();
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

async function createP0FixtureDatabase(file) {
  const database = new DatabaseSync(file);
  try {
    const migration = FOUNDATION_MIGRATIONS[0];
    database.exec(migration.sql);
    database.prepare(`
      INSERT INTO schema_migrations (version, name, applied_at, checksum)
      VALUES (?, ?, ?, ?)
    `).run(migration.version, migration.name, new Date().toISOString(), migration.checksum);
    const store = JSON.parse(await fs.readFile(
      path.resolve('tests/fixtures/legacy-store-fictional.json'),
      'utf8'
    ));
    migrateLegacyStore(database, store);
  } finally {
    database.close();
  }
}

async function hashFile(file) {
  return crypto.createHash('sha256').update(await fs.readFile(file)).digest('hex');
}
