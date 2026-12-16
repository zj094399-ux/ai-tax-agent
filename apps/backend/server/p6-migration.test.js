import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { FOUNDATION_MIGRATIONS, FOUNDATION_SCHEMA_VERSION } from './db/schema.js';
import { openFoundationDatabase } from './db/connection.js';
import { migrateP6Database, verifyP6Database } from '../scripts/migrate_p6.js';

test('P6 migration backs up P5 and maps every existing tax task', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'p6-migration-'));
  const source = path.join(directory, 'p5.sqlite');
  const target = path.join(directory, 'p6.sqlite');
  const backup = path.join(directory, 'p5.backup.sqlite');
  try {
    createP5Database(source);
    const sourceHash = await hashFile(source);
    const result = await migrateP6Database({
      sourceFile: source,
      targetFile: target,
      backupFile: backup,
      dryRun: false
    });
    assert.equal(result.verification.ok, true);
    assert.equal(result.verification.schemaVersion, FOUNDATION_SCHEMA_VERSION);
    assert.equal(result.verification.taskCount, 1);
    assert.equal(result.verification.mappedTaskCount, 1);
    assert.equal(result.verification.orphanCount, 0);
    assert.equal(await hashFile(source), sourceHash);
    assert.equal(await hashFile(backup), sourceHash);
    const database = openFoundationDatabase(target);
    try {
      assert.equal(verifyP6Database(database).ok, true);
    } finally {
      database.close();
    }
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('P6 migration failure preserves backup and failed evidence', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'p6-migration-failure-'));
  const source = path.join(directory, 'p5.sqlite');
  const target = path.join(directory, 'p6.sqlite');
  const backup = path.join(directory, 'p5.backup.sqlite');
  try {
    createP5Database(source);
    let failure;
    try {
      await migrateP6Database({
        sourceFile: source,
        targetFile: target,
        backupFile: backup,
        dryRun: false,
        verificationFunction: () => ({ ok: false })
      });
    } catch (error) {
      failure = error;
    }
    assert.equal(failure?.code, 'P6_MIGRATION_VERIFICATION_FAILED');
    await fs.access(backup);
    await fs.access(failure.failedDatabaseFile);
    await assert.rejects(() => fs.access(target));
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

function createP5Database(file) {
  const database = new DatabaseSync(file);
  database.exec('PRAGMA foreign_keys = ON');
  for (const migration of FOUNDATION_MIGRATIONS.filter((item) => item.version <= 6)) {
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
  const timestamp = new Date().toISOString();
  database.prepare(`
    INSERT INTO organizations (id, name, status, created_at, updated_at)
    VALUES ('org_p6', 'P6 测试组织', 'active', ?, ?)
  `).run(timestamp, timestamp);
  database.prepare(`
    INSERT INTO enterprises (
      id, organization_id, name, taxpayer_identifier, credit_code,
      enterprise_type, industry, has_agent, onboarding_status, tax_config,
      status, created_at, updated_at
    ) VALUES (
      'enterprise_p6', 'org_p6', 'P6 测试企业', 'P6-FICTIONAL', 'P6-FICTIONAL',
      '小规模纳税人', '服务', 1, 'CONFIRMED', '{}', 'active', ?, ?
    )
  `).run(timestamp, timestamp);
  database.prepare(`
    INSERT INTO users (
      id, organization_id, username, password_hash, display_name, status, created_at, updated_at
    ) VALUES ('user_p6', 'org_p6', 'p6', 'pbkdf2$test', 'P6 用户', 'active', ?, ?)
  `).run(timestamp, timestamp);
  database.prepare(`
    INSERT INTO tax_tasks (
      id, organization_id, enterprise_id, type, title, summary, status,
      status_label, source, source_message, created_by, reviewed_by,
      reviewed_at, idempotency_key, version, created_at, updated_at
    ) VALUES (
      'tax_task_p6', 'org_p6', 'enterprise_p6', 'invoice', '开票任务', '等待运营审核',
      'pending', '待审核', 'tax_ai_orchestrator', '', 'user_p6', NULL, NULL,
      'p6:test', 1, ?, ?
    )
  `).run(timestamp, timestamp);
  database.close();
}

async function hashFile(file) {
  return crypto.createHash('sha256').update(await fs.readFile(file)).digest('hex');
}
