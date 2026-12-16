import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { FOUNDATION_MIGRATIONS } from './schema.js';

export function openFoundationDatabase(databaseFile, { apply = true } = {}) {
  const resolved = path.resolve(databaseFile);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const database = new DatabaseSync(resolved);
  database.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  if (apply) applyMigrations(database);
  return database;
}

export function applyMigrations(database) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL,
      checksum TEXT NOT NULL
    )
  `);
  const findMigration = database.prepare('SELECT checksum FROM schema_migrations WHERE version = ?');
  const insertMigration = database.prepare(`
    INSERT INTO schema_migrations (version, name, applied_at, checksum)
    VALUES (?, ?, ?, ?)
  `);

  for (const migration of FOUNDATION_MIGRATIONS) {
    const existing = findMigration.get(migration.version);
    if (existing) {
      if (existing.checksum !== migration.checksum) {
        const error = new Error(`MIGRATION_CHECKSUM_MISMATCH_${migration.version}`);
        error.code = 'MIGRATION_CHECKSUM_MISMATCH';
        throw error;
      }
      continue;
    }
    const shouldDisableForeignKeys = Boolean(migration.disableForeignKeys);
    if (shouldDisableForeignKeys) database.exec('PRAGMA foreign_keys = OFF');
    try {
      transaction(database, () => {
        database.exec(migration.sql);
        if (migration.verifyForeignKeys) {
          const violations = database.prepare('PRAGMA foreign_key_check').all();
          if (violations.length) {
            const error = new Error(`MIGRATION_FOREIGN_KEY_CHECK_FAILED_${migration.version}`);
            error.code = 'MIGRATION_FOREIGN_KEY_CHECK_FAILED';
            error.violations = violations;
            throw error;
          }
        }
        insertMigration.run(migration.version, migration.name, new Date().toISOString(), migration.checksum);
      });
    } finally {
      if (shouldDisableForeignKeys) database.exec('PRAGMA foreign_keys = ON');
    }
  }
}

export function transaction(database, operation) {
  database.exec('BEGIN IMMEDIATE');
  try {
    const result = operation();
    database.exec('COMMIT');
    return result;
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}
