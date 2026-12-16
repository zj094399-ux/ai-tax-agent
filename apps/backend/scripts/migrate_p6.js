import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openFoundationDatabase } from '../server/db/connection.js';
import { StructuredStoreRepository } from '../server/repositories/structured-store-repository.js';

export async function migrateP6Database({
  sourceFile,
  targetFile,
  backupFile,
  dryRun = true,
  verificationFunction = verifyP6Database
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
  const backup = path.resolve(backupFile || `${source}.p6-backup-${Date.now()}`);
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
    if (!verification.ok) throw codedError('P6_MIGRATION_VERIFICATION_FAILED');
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

export function verifyP6Database(database, repository = new StructuredStoreRepository(database)) {
  const tables = ['business_objects', 'business_object_events'];
  const existing = new Set(database.prepare(
    `SELECT name FROM sqlite_master WHERE type = 'table'`
  ).all().map((row) => row.name));
  const missingTables = tables.filter((table) => !existing.has(table));
  const schemaVersion = Number(database.prepare(
    `SELECT MAX(version) AS version FROM schema_migrations`
  ).get()?.version || 0);
  const taskCount = countTable(database, 'tax_tasks');
  const mappedTaskCount = database.prepare(`
    SELECT COUNT(DISTINCT source_task_id) AS count FROM business_objects
  `).get().count;
  const orphanCount = database.prepare(`
    SELECT COUNT(*) AS count
    FROM tax_tasks t
    LEFT JOIN business_objects b ON b.source_task_id = t.id
    WHERE b.id IS NULL
  `).get().count;
  repository.loadStore();
  return {
    ok: schemaVersion >= 7
      && missingTables.length === 0
      && orphanCount === 0
      && mappedTaskCount === taskCount,
    schemaVersion,
    missingTables,
    taskCount,
    mappedTaskCount,
    orphanCount,
    counts: Object.fromEntries(tables.map((table) => [table, countTable(database, table)]))
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  console.log(JSON.stringify(await migrateP6Database({
    sourceFile: valueAfter('--source'),
    targetFile: valueAfter('--target'),
    backupFile: valueAfter('--backup') || undefined,
    dryRun: process.argv.includes('--dry-run') || !process.argv.includes('--execute')
  }), null, 2));
}

function migrationOperations() {
  return [
    'hash and copy the P5 source to an immutable backup',
    'copy the source to a distinct P6 target',
    'apply schema migration version 7',
    'backfill one BusinessObject for every existing tax_task',
    'verify tenant scope, source-task mapping and event tables',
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
