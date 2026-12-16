import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openFoundationDatabase } from '../server/db/connection.js';
import { StructuredStoreRepository } from '../server/repositories/structured-store-repository.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

export async function migrateP1Database({
  sourceFile,
  targetFile,
  dryRun = true,
  backupFile,
  verificationFunction = verifyP1Database
}) {
  const source = path.resolve(sourceFile);
  const target = path.resolve(targetFile);
  if (source === target) throw codedError('SOURCE_TARGET_MUST_DIFFER');
  const sourceStat = await fs.stat(source);
  if (!sourceStat.isFile()) throw codedError('SOURCE_DATABASE_NOT_FOUND');
  const targetExists = await exists(target);
  if (targetExists) throw codedError('TARGET_DATABASE_ALREADY_EXISTS');
  const backup = path.resolve(backupFile || `${source}.p1-backup-${Date.now()}`);
  const plan = {
    sourceFile: source,
    targetFile: target,
    backupFile: backup,
    sourceBytes: sourceStat.size,
    operations: [
      'copy source to immutable local backup',
      'copy source to a new target database',
      'apply schema migration version 2',
      'migrate P0 structured rows into P1 workflow tables',
      'verify schema, RBAC, invoice workflow and execution-attempt tables'
    ]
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
    if (!verification.ok) throw codedError('P1_MIGRATION_VERIFICATION_FAILED');
    return {
      mode: 'execute',
      modified: true,
      plan,
      verification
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

export function verifyP1Database(database, repository = new StructuredStoreRepository(database)) {
  const requiredTables = [
    'permissions',
    'rbac_roles',
    'rbac_user_roles',
    'role_permissions',
    'invoice_workflows',
    'invoice_workflow_items',
    'approval_execution_attempts',
    'conversation_profiles',
    'ticket_profiles',
    'knowledge_entry_profiles',
    'application_settings',
    'store_metadata'
  ];
  const tables = new Set(database.prepare(`
    SELECT name FROM sqlite_master WHERE type = 'table'
  `).all().map((row) => row.name));
  const missingTables = requiredTables.filter((table) => !tables.has(table));
  const schemaVersion = Number(database.prepare(`
    SELECT MAX(version) AS version FROM schema_migrations
  `).get()?.version || 0);
  const orphanChecks = {
    enterprises: count(database, `
      SELECT COUNT(*) AS count FROM enterprises e
      LEFT JOIN organizations o ON o.id = e.organization_id
      WHERE o.id IS NULL
    `),
    conversations: count(database, `
      SELECT COUNT(*) AS count FROM conversations c
      LEFT JOIN organizations o ON o.id = c.organization_id
      LEFT JOIN enterprises e ON e.id = c.enterprise_id
      WHERE o.id IS NULL OR e.id IS NULL OR e.organization_id <> c.organization_id
    `),
    invoices: count(database, `
      SELECT COUNT(*) AS count FROM invoice_workflows i
      LEFT JOIN organizations o ON o.id = i.organization_id
      LEFT JOIN enterprises e ON e.id = i.enterprise_id
      WHERE o.id IS NULL OR e.id IS NULL OR e.organization_id <> i.organization_id
    `)
  };
  const store = repository.loadStore();
  return {
    ok: schemaVersion >= 2
      && missingTables.length === 0
      && Object.values(orphanChecks).every((value) => value === 0),
    schemaVersion,
    missingTables,
    orphanChecks,
    counts: {
      organizations: countTable(database, 'organizations'),
      enterprises: countTable(database, 'enterprises'),
      users: countTable(database, 'users'),
      conversations: countTable(database, 'conversations'),
      messages: countTable(database, 'messages'),
      tickets: countTable(database, 'tickets'),
      invoices: countTable(database, 'invoice_workflows'),
      approvals: countTable(database, 'approval_instances'),
      executionAttempts: countTable(database, 'approval_execution_attempts'),
      knowledgeEntries: countTable(database, 'knowledge_entries'),
      auditLogs: countTable(database, 'audit_logs')
    },
    aggregateReadable: store !== null
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = new Set(process.argv.slice(2));
  const result = await migrateP1Database({
    sourceFile: valueAfter('--source') || path.join(root, 'data', 'ai-tax-employee.sqlite'),
    targetFile: valueAfter('--target') || path.join(root, 'data', 'p1-core-workflow.sqlite'),
    backupFile: valueAfter('--backup') || undefined,
    dryRun: !args.has('--execute')
  });
  console.log(JSON.stringify(result, null, 2));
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
