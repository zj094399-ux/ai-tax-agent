import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openFoundationDatabase } from '../server/db/connection.js';
import { StructuredStoreRepository } from '../server/repositories/structured-store-repository.js';

export async function migrateP3Database({
  sourceFile,
  targetFile,
  backupFile,
  dryRun = true,
  verificationFunction = verifyP3Database
} = {}) {
  if (!sourceFile && dryRun) {
    return {
      mode: 'dry-run',
      modified: false,
      sourceRequiredForExecution: true,
      operations: migrationOperations()
    };
  }
  if (!sourceFile || !targetFile) throw codedError('SOURCE_AND_TARGET_REQUIRED');
  const source = path.resolve(sourceFile);
  const target = path.resolve(targetFile);
  if (source === target) throw codedError('SOURCE_TARGET_MUST_DIFFER');
  const sourceStat = await fs.stat(source);
  if (!sourceStat.isFile()) throw codedError('SOURCE_DATABASE_NOT_FOUND');
  if (await exists(target)) throw codedError('TARGET_DATABASE_ALREADY_EXISTS');
  const backup = path.resolve(backupFile || `${source}.p3-backup-${Date.now()}`);
  const sourceHash = await hashFile(source);
  const plan = {
    sourceFile: source,
    targetFile: target,
    backupFile: backup,
    sourceBytes: sourceStat.size,
    sourceSha256: sourceHash,
    operations: migrationOperations()
  };
  if (dryRun) return { mode: 'dry-run', modified: false, plan };

  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.mkdir(path.dirname(backup), { recursive: true });
  await fs.copyFile(source, backup, fs.constants.COPYFILE_EXCL);
  if (await hashFile(backup) !== sourceHash) throw codedError('BACKUP_HASH_MISMATCH');
  await fs.copyFile(source, target, fs.constants.COPYFILE_EXCL);
  let database;
  try {
    database = openFoundationDatabase(target);
    const repository = new StructuredStoreRepository(database);
    const verification = verificationFunction(database, repository);
    if (!verification.ok) throw codedError('P3_MIGRATION_VERIFICATION_FAILED');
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

export function verifyP3Database(database, repository = new StructuredStoreRepository(database)) {
  const requiredTables = [
    'business_execution_attempts',
    'execution_attempt_events',
    'operational_alerts',
    'operational_alert_events'
  ];
  const tables = new Set(database.prepare(`
    SELECT name FROM sqlite_master WHERE type = 'table'
  `).all().map((row) => row.name));
  const missingTables = requiredTables.filter((table) => !tables.has(table));
  const schemaVersion = Number(database.prepare(`
    SELECT MAX(version) AS version FROM schema_migrations
  `).get()?.version || 0);
  const orphanChecks = {
    attempts: count(database, `
      SELECT COUNT(*) AS count FROM business_execution_attempts a
      LEFT JOIN organizations o ON o.id = a.organization_id
      LEFT JOIN enterprises e ON e.id = a.enterprise_id
      WHERE o.id IS NULL OR e.id IS NULL OR e.organization_id <> a.organization_id
    `),
    executionEvents: count(database, `
      SELECT COUNT(*) AS count FROM execution_attempt_events e
      LEFT JOIN business_execution_attempts a ON a.id = e.execution_attempt_id
      WHERE a.id IS NULL
    `),
    alertEvents: count(database, `
      SELECT COUNT(*) AS count FROM operational_alert_events e
      LEFT JOIN operational_alerts a ON a.id = e.alert_id
      WHERE a.id IS NULL
    `)
  };
  return {
    ok: schemaVersion >= 4
      && missingTables.length === 0
      && Object.values(orphanChecks).every((value) => value === 0)
      && repository.loadStore() !== null,
    schemaVersion,
    missingTables,
    orphanChecks,
    counts: Object.fromEntries(requiredTables.map((table) => [table, countTable(database, table)]))
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const result = await migrateP3Database({
    sourceFile: valueAfter('--source'),
    targetFile: valueAfter('--target'),
    backupFile: valueAfter('--backup') || undefined,
    dryRun: process.argv.includes('--dry-run') || !process.argv.includes('--execute')
  });
  console.log(JSON.stringify(result, null, 2));
}

function migrationOperations() {
  return [
    'hash and copy the P2 source to an immutable backup',
    'copy the source to a new P3 target database',
    'apply schema migration version 4',
    'verify execution state, event and alert tables',
    'verify organization, enterprise and foreign-key scope integrity',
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
