import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { FOUNDATION_MIGRATIONS, FOUNDATION_SCHEMA_VERSION } from './db/schema.js';
import { openFoundationDatabase } from './db/connection.js';
import { migrateP4Database, verifyP4Database } from '../scripts/migrate_p4.js';

test('P4 migration dry-run, execute, repeat and restore preserve P3 source', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'p4-migration-'));
  const source = path.join(directory, 'p3.sqlite');
  const target = path.join(directory, 'p4.sqlite');
  const backup = path.join(directory, 'p3.backup.sqlite');
  const second = path.join(directory, 'p4-second.sqlite');
  const secondBackup = path.join(directory, 'p3-second.backup.sqlite');
  try {
    createP3Database(source);
    const originalHash = await hashFile(source);
    const dryRun = await migrateP4Database({
      sourceFile: source,
      targetFile: target,
      backupFile: backup,
      dryRun: true
    });
    assert.equal(dryRun.modified, false);
    await assert.rejects(() => fs.access(target));
    const result = await migrateP4Database({
      sourceFile: source,
      targetFile: target,
      backupFile: backup,
      dryRun: false
    });
    assert.equal(result.verification.ok, true);
    assert.equal(result.verification.schemaVersion, FOUNDATION_SCHEMA_VERSION);
    assert.equal(await hashFile(source), originalHash);
    assert.equal(await hashFile(backup), originalHash);
    const database = openFoundationDatabase(target);
    assert.equal(verifyP4Database(database).ok, true);
    database.close();
    const repeated = await migrateP4Database({
      sourceFile: source,
      targetFile: second,
      backupFile: secondBackup,
      dryRun: false
    });
    assert.deepEqual(repeated.verification.counts, result.verification.counts);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('P4 migration failure removes target and retains backup and evidence', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'p4-migration-failure-'));
  const source = path.join(directory, 'p3.sqlite');
  const target = path.join(directory, 'p4.sqlite');
  const backup = path.join(directory, 'p3.backup.sqlite');
  try {
    createP3Database(source);
    let failure;
    try {
      await migrateP4Database({
        sourceFile: source,
        targetFile: target,
        backupFile: backup,
        dryRun: false,
        verificationFunction: () => ({ ok: false })
      });
    } catch (error) {
      failure = error;
    }
    assert.equal(failure?.code, 'P4_MIGRATION_VERIFICATION_FAILED');
    await assert.rejects(() => fs.access(target));
    assert.equal((await fs.stat(backup)).isFile(), true);
    assert.equal((await fs.stat(failure.failedDatabaseFile)).isFile(), true);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

function createP3Database(file) {
  const database = new DatabaseSync(file);
  try {
    for (const migration of FOUNDATION_MIGRATIONS.slice(0, 4)) {
      database.exec(migration.sql);
      database.prepare(`
        INSERT INTO schema_migrations (version, name, applied_at, checksum)
        VALUES (?, ?, ?, ?)
      `).run(migration.version, migration.name, new Date().toISOString(), migration.checksum);
    }
  } finally {
    database.close();
  }
}

async function hashFile(file) {
  return crypto.createHash('sha256').update(await fs.readFile(file)).digest('hex');
}
