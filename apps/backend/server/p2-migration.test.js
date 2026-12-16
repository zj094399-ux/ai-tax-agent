import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { FOUNDATION_MIGRATIONS } from './db/schema.js';
import { migrateLegacyStore } from './db/legacy-migration.js';
import { openFoundationDatabase } from './db/connection.js';
import { migrateP2Database, verifyP2Database } from '../scripts/migrate_p2.js';
import { restoreP1Backup } from '../scripts/restore-p1-backup.js';

test('P2 migration supports dry-run, repeatability, verification and restore', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'p2-migration-'));
  const source = path.join(tempDir, 'p1.sqlite');
  const target = path.join(tempDir, 'p2.sqlite');
  const backup = path.join(tempDir, 'p1.backup.sqlite');
  const secondTarget = path.join(tempDir, 'p2-second.sqlite');
  const secondBackup = path.join(tempDir, 'p1-second.backup.sqlite');
  const restored = path.join(tempDir, 'restored.sqlite');
  try {
    await createP1FixtureDatabase(source);
    const sourceHash = await hashFile(source);
    const dryRun = await migrateP2Database({
      sourceFile: source,
      targetFile: target,
      backupFile: backup,
      dryRun: true
    });
    assert.equal(dryRun.modified, false);
    await assert.rejects(() => fs.access(target));

    const first = await migrateP2Database({
      sourceFile: source,
      targetFile: target,
      backupFile: backup,
      dryRun: false
    });
    assert.equal(first.verification.ok, true);
    assert.ok(first.verification.schemaVersion >= 3);
    assert.equal(await hashFile(source), sourceHash);
    assert.equal(await hashFile(backup), sourceHash);

    const database = openFoundationDatabase(target);
    try {
      assert.equal(verifyP2Database(database).ok, true);
    } finally {
      database.close();
    }

    const second = await migrateP2Database({
      sourceFile: source,
      targetFile: secondTarget,
      backupFile: secondBackup,
      dryRun: false
    });
    assert.deepEqual(second.verification.counts, first.verification.counts);
    assert.deepEqual(second.verification.orphanChecks, first.verification.orphanChecks);

    await restoreP1Backup({ backupFile: backup, destinationFile: restored });
    assert.equal(await hashFile(restored), sourceHash);
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('P2 migration validation failure removes target and preserves evidence', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'p2-migration-failure-'));
  const source = path.join(tempDir, 'p1.sqlite');
  const target = path.join(tempDir, 'p2.sqlite');
  const backup = path.join(tempDir, 'p1.backup.sqlite');
  try {
    await createP1FixtureDatabase(source);
    let failure;
    try {
      await migrateP2Database({
        sourceFile: source,
        targetFile: target,
        backupFile: backup,
        dryRun: false,
        verificationFunction: () => ({ ok: false })
      });
    } catch (error) {
      failure = error;
    }
    assert.equal(failure?.code, 'P2_MIGRATION_VERIFICATION_FAILED');
    await assert.rejects(() => fs.access(target));
    assert.equal((await fs.stat(backup)).isFile(), true);
    assert.equal((await fs.stat(failure.failedDatabaseFile)).isFile(), true);
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

async function createP1FixtureDatabase(file) {
  const database = new DatabaseSync(file);
  try {
    for (const migration of FOUNDATION_MIGRATIONS.slice(0, 2)) {
      database.exec(migration.sql);
      database.prepare(`
        INSERT INTO schema_migrations (version, name, applied_at, checksum)
        VALUES (?, ?, ?, ?)
      `).run(migration.version, migration.name, new Date().toISOString(), migration.checksum);
    }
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
