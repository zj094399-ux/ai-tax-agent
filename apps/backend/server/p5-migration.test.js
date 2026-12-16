import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { FOUNDATION_MIGRATIONS, FOUNDATION_SCHEMA_VERSION } from './db/schema.js';
import { openFoundationDatabase } from './db/connection.js';
import { migrateP5Database, verifyP5Database } from '../scripts/migrate_p5.js';

test('P5 migration supports dry-run, backup, schema verification and repeat execution', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'p5-migration-'));
  const source = path.join(directory, 'p4.sqlite');
  const target = path.join(directory, 'p5.sqlite');
  const backup = path.join(directory, 'p4.backup.sqlite');
  const repeatedTarget = path.join(directory, 'p5-repeated.sqlite');
  const repeatedBackup = path.join(directory, 'p4-repeated.backup.sqlite');
  try {
    createP4Database(source);
    const sourceHash = await hashFile(source);
    const dryRun = await migrateP5Database({
      sourceFile: source,
      targetFile: target,
      backupFile: backup,
      dryRun: true
    });
    assert.equal(dryRun.modified, false);
    await assert.rejects(() => fs.access(target));

    const result = await migrateP5Database({
      sourceFile: source,
      targetFile: target,
      backupFile: backup,
      dryRun: false
    });
    assert.equal(result.verification.ok, true);
    assert.equal(result.verification.schemaVersion, FOUNDATION_SCHEMA_VERSION);
    assert.equal(await hashFile(source), sourceHash);
    assert.equal(await hashFile(backup), sourceHash);

    const database = openFoundationDatabase(target);
    try {
      assert.equal(verifyP5Database(database).ok, true);
    } finally {
      database.close();
    }

    const repeated = await migrateP5Database({
      sourceFile: source,
      targetFile: repeatedTarget,
      backupFile: repeatedBackup,
      dryRun: false
    });
    assert.deepEqual(repeated.verification.counts, result.verification.counts);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('P5 migration failure preserves backup and removes unverified target', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'p5-migration-failure-'));
  const source = path.join(directory, 'p4.sqlite');
  const target = path.join(directory, 'p5.sqlite');
  const backup = path.join(directory, 'p4.backup.sqlite');
  try {
    createP4Database(source);
    let failure;
    try {
      await migrateP5Database({
        sourceFile: source,
        targetFile: target,
        backupFile: backup,
        dryRun: false,
        verificationFunction: () => ({ ok: false })
      });
    } catch (error) {
      failure = error;
    }
    assert.equal(failure?.code, 'P5_MIGRATION_VERIFICATION_FAILED');
    await fs.access(backup);
    await fs.access(failure.failedDatabaseFile);
    await assert.rejects(() => fs.access(target));
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

function createP4Database(file) {
  const database = new DatabaseSync(file);
  database.exec('PRAGMA foreign_keys = ON');
  for (const migration of FOUNDATION_MIGRATIONS.filter((item) => item.version <= 5)) {
    database.exec('BEGIN IMMEDIATE');
    try {
      database.exec(migration.sql);
      database.prepare(`
        INSERT INTO schema_migrations (version, name, applied_at, checksum)
        VALUES (?, ?, ?, ?)
      `).run(migration.version, migration.name, new Date().toISOString(), migration.checksum);
      database.exec('COMMIT');
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    }
  }
  database.close();
}

async function hashFile(file) {
  return crypto.createHash('sha256').update(await fs.readFile(file)).digest('hex');
}
