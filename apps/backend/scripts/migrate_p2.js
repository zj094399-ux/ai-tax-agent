import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openFoundationDatabase } from '../server/db/connection.js';
import { StructuredStoreRepository } from '../server/repositories/structured-store-repository.js';

export async function migrateP2Database({
  sourceFile,
  targetFile,
  backupFile,
  dryRun = true,
  verificationFunction = verifyP2Database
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
  const backup = path.resolve(backupFile || `${source}.p2-backup-${Date.now()}`);
  const plan = {
    sourceFile: source,
    targetFile: target,
    backupFile: backup,
    sourceBytes: sourceStat.size,
    operations: migrationOperations()
  };
  if (dryRun) return { mode: 'dry-run', modified: false, plan };

  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.mkdir(path.dirname(backup), { recursive: true });
  await fs.copyFile(source, backup, fs.constants.COPYFILE_EXCL);
  await fs.copyFile(source, target, fs.constants.COPYFILE_EXCL);
  let database;
  try {
    database = openFoundationDatabase(target);
    const repository = new StructuredStoreRepository(database);
    const verification = verificationFunction(database, repository);
    if (!verification.ok) throw codedError('P2_MIGRATION_VERIFICATION_FAILED');
    return { mode: 'execute', modified: true, plan, verification };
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

export function verifyP2Database(database, repository = new StructuredStoreRepository(database)) {
  const requiredTables = [
    'declaration_workflows',
    'business_execution_attempts',
    'calculation_attempts',
    'memory_events'
  ];
  const tables = new Set(database.prepare(`
    SELECT name FROM sqlite_master WHERE type = 'table'
  `).all().map((row) => row.name));
  const missingTables = requiredTables.filter((table) => !tables.has(table));
  const schemaVersion = Number(database.prepare(`
    SELECT MAX(version) AS version FROM schema_migrations
  `).get()?.version || 0);
  const orphanChecks = {
    declarations: count(database, `
      SELECT COUNT(*) AS count FROM declaration_workflows d
      LEFT JOIN organizations o ON o.id = d.organization_id
      LEFT JOIN enterprises e ON e.id = d.enterprise_id
      WHERE o.id IS NULL OR e.id IS NULL OR e.organization_id <> d.organization_id
    `),
    businessAttempts: count(database, `
      SELECT COUNT(*) AS count FROM business_execution_attempts a
      LEFT JOIN organizations o ON o.id = a.organization_id
      LEFT JOIN enterprises e ON e.id = a.enterprise_id
      WHERE o.id IS NULL OR e.id IS NULL OR e.organization_id <> a.organization_id
    `)
  };
  return {
    ok: schemaVersion >= 3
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
  const sourceFile = valueAfter('--source');
  const targetFile = valueAfter('--target');
  const result = await migrateP2Database({
    sourceFile,
    targetFile,
    backupFile: valueAfter('--backup') || undefined,
    dryRun: process.argv.includes('--dry-run') || !process.argv.includes('--execute')
  });
  console.log(JSON.stringify(result, null, 2));
}

function migrationOperations() {
  return [
    'copy P1 source to immutable local backup',
    'copy source to a new P2 target database',
    'apply schema migration version 3',
    'verify declaration, sandbox execution, calculation and memory event tables',
    'verify organization and enterprise scope integrity',
    'retain source and backup for rollback'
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
