import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openFoundationDatabase } from '../server/db/connection.js';
import { StructuredStoreRepository } from '../server/repositories/structured-store-repository.js';

export async function migrateP4Database({
  sourceFile,
  targetFile,
  backupFile,
  dryRun = true,
  verificationFunction = verifyP4Database
} = {}) {
  if (!sourceFile && dryRun) {
    return { mode: 'dry-run', modified: false, operations: migrationOperations() };
  }
  if (!sourceFile || !targetFile) throw codedError('SOURCE_AND_TARGET_REQUIRED');
  const source = path.resolve(sourceFile);
  const target = path.resolve(targetFile);
  if (source === target) throw codedError('SOURCE_TARGET_MUST_DIFFER');
  if (await exists(target)) throw codedError('TARGET_DATABASE_ALREADY_EXISTS');
  const sourceStat = await fs.stat(source);
  if (!sourceStat.isFile()) throw codedError('SOURCE_DATABASE_NOT_FOUND');
  const backup = path.resolve(backupFile || `${source}.p4-backup-${Date.now()}`);
  const sourceSha256 = await hashFile(source);
  const plan = {
    sourceFile: source,
    targetFile: target,
    backupFile: backup,
    sourceBytes: sourceStat.size,
    sourceSha256,
    operations: migrationOperations()
  };
  if (dryRun) return { mode: 'dry-run', modified: false, plan };
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.mkdir(path.dirname(backup), { recursive: true });
  await fs.copyFile(source, backup, fs.constants.COPYFILE_EXCL);
  if (await hashFile(backup) !== sourceSha256) throw codedError('BACKUP_HASH_MISMATCH');
  await fs.copyFile(source, target, fs.constants.COPYFILE_EXCL);
  let database;
  try {
    database = openFoundationDatabase(target);
    const verification = verificationFunction(database, new StructuredStoreRepository(database));
    if (!verification.ok) throw codedError('P4_MIGRATION_VERIFICATION_FAILED');
    return {
      mode: 'execute',
      modified: true,
      plan,
      verification,
      backupSha256: await hashFile(backup)
    };
  } catch (error) {
    database?.close();
    database = null;
    const failedDatabaseFile = `${target}.failed-${Date.now()}`;
    await fs.copyFile(target, failedDatabaseFile, fs.constants.COPYFILE_EXCL);
    await fs.rm(target);
    error.failedDatabaseFile = failedDatabaseFile;
    throw error;
  } finally {
    database?.close();
  }
}

export function verifyP4Database(database, repository = new StructuredStoreRepository(database)) {
  const tables = [
    'business_execution_attempts',
    'execution_attempt_events',
    'vendor_callback_records',
    'vendor_callback_nonces',
    'execution_reconciliation_records'
  ];
  const existing = new Set(database.prepare(
    `SELECT name FROM sqlite_master WHERE type = 'table'`
  ).all().map((row) => row.name));
  const missingTables = tables.filter((table) => !existing.has(table));
  const schemaVersion = Number(database.prepare(
    `SELECT MAX(version) AS version FROM schema_migrations`
  ).get()?.version || 0);
  const orphanChecks = {
    callbacks: count(database, `
      SELECT COUNT(*) AS count FROM vendor_callback_records c
      LEFT JOIN business_execution_attempts a ON a.id = c.execution_attempt_id
      WHERE a.id IS NULL OR a.organization_id <> c.organization_id
        OR a.enterprise_id <> c.enterprise_id
    `),
    reconciliations: count(database, `
      SELECT COUNT(*) AS count FROM execution_reconciliation_records r
      LEFT JOIN business_execution_attempts a ON a.id = r.execution_attempt_id
      WHERE a.id IS NULL OR a.organization_id <> r.organization_id
        OR a.enterprise_id <> r.enterprise_id
    `)
  };
  return {
    ok: schemaVersion >= 5
      && missingTables.length === 0
      && Object.values(orphanChecks).every((value) => value === 0),
    schemaVersion,
    missingTables,
    orphanChecks,
    counts: Object.fromEntries(tables.map((table) => [table, countTable(database, table)]))
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  console.log(JSON.stringify(await migrateP4Database({
    sourceFile: valueAfter('--source'),
    targetFile: valueAfter('--target'),
    backupFile: valueAfter('--backup') || undefined,
    dryRun: process.argv.includes('--dry-run') || !process.argv.includes('--execute')
  }), null, 2));
}

function migrationOperations() {
  return [
    'hash and copy the P3 source to an immutable backup',
    'copy the source to a distinct P4 target',
    'apply schema migration version 5',
    'verify callback and reconciliation scope and foreign keys',
    'retain source, backup and failed evidence for rollback'
  ];
}

function valueAfter(flag) {
  const index = process.argv.indexOf(flag);
  return index >= 0 ? process.argv[index + 1] : '';
}

function countTable(database, table) {
  return database.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count;
}

function count(database, sql) {
  return database.prepare(sql).get().count;
}

async function hashFile(file) {
  return crypto.createHash('sha256').update(await fs.readFile(file)).digest('hex');
}

async function exists(file) {
  try {
    await fs.access(file);
    return true;
  } catch {
    return false;
  }
}

function codedError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}
