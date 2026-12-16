import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openFoundationDatabase } from '../server/db/connection.js';

const T51_SCHEMA_VERSION = 26;

export async function migrateT51Database({
  sourceFile,
  targetFile,
  backupFile,
  dryRun = true,
  verificationFunction = verifyT51Database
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
  const backup = path.resolve(backupFile || `${source}.t51-backup-${Date.now()}`);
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
    const verification = verificationFunction(database);
    if (!verification.ok) throw codedError('T51_MIGRATION_VERIFICATION_FAILED');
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

export function verifyT51Database(database) {
  const schemaVersion = Number(database.prepare(
    'SELECT MAX(version) AS version FROM schema_migrations'
  ).get()?.version || 0);
  const columns = new Set(database.prepare('PRAGMA table_info(tax_tasks)').all().map((row) => row.name));
  const missingColumns = [
    'state_model_version',
    'task_state_json',
    'state_projection_status'
  ].filter((column) => !columns.has(column));
  const taskCount = count(database, 'SELECT COUNT(*) AS count FROM tax_tasks');
  const legacyCount = count(
    database,
    "SELECT COUNT(*) AS count FROM tax_tasks WHERE state_model_version='legacy'"
  );
  const invalidProjectionCount = count(
    database,
    `SELECT COUNT(*) AS count FROM tax_tasks
     WHERE state_model_version='legacy'
       AND state_projection_status!='legacy_unverified'`
  );
  return {
    ok: schemaVersion >= T51_SCHEMA_VERSION
      && missingColumns.length === 0
      && invalidProjectionCount === 0,
    schemaVersion,
    missingColumns,
    taskCount,
    legacyCount,
    invalidProjectionCount
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  console.log(JSON.stringify(await migrateT51Database({
    sourceFile: valueAfter('--source'),
    targetFile: valueAfter('--target'),
    backupFile: valueAfter('--backup') || undefined,
    dryRun: process.argv.includes('--dry-run') || !process.argv.includes('--execute')
  }), null, 2));
}

function migrationOperations() {
  return [
    'hash and copy the existing database to an immutable backup',
    'copy the source to a distinct T51 target',
    'add only the task state model version, state JSON and projection status columns',
    'keep every historical task on the legacy path and mark it pending verification',
    'do not infer review, authorization, receipt or formal accounting results',
    'verify row preservation and retain rollback evidence'
  ];
}

function count(database, query) {
  return Number(database.prepare(query).get()?.count || 0);
}

function valueAfter(flag) {
  const index = process.argv.indexOf(flag);
  return index >= 0 ? process.argv[index + 1] : '';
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
