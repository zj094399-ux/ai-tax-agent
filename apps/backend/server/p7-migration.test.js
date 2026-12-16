import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { FOUNDATION_MIGRATIONS, FOUNDATION_SCHEMA_VERSION } from './db/schema.js';
import { migrateP7Database } from '../scripts/migrate_p7.js';

test('P7 migration backs up P6 and explains every existing BusinessObject', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'p7-migration-'));
  const source = path.join(directory, 'p6.sqlite');
  const target = path.join(directory, 'p7.sqlite');
  const backup = path.join(directory, 'p6.backup.sqlite');
  try {
    createP6Database(source);
    const sourceHash = await hashFile(source);
    const result = await migrateP7Database({
      sourceFile: source,
      targetFile: target,
      backupFile: backup,
      dryRun: false
    });
    assert.equal(result.verification.ok, true);
    assert.equal(result.verification.schemaVersion, FOUNDATION_SCHEMA_VERSION);
    assert.equal(result.verification.objectCount, 1);
    assert.equal(result.verification.explainedObjectCount, 1);
    assert.equal(await hashFile(source), sourceHash);
    assert.equal(await hashFile(backup), sourceHash);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('P7 migration failure preserves backup and failed evidence', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'p7-migration-failure-'));
  const source = path.join(directory, 'p6.sqlite');
  const target = path.join(directory, 'p7.sqlite');
  const backup = path.join(directory, 'p6.backup.sqlite');
  try {
    createP6Database(source);
    let failure;
    try {
      await migrateP7Database({
        sourceFile: source,
        targetFile: target,
        backupFile: backup,
        dryRun: false,
        verificationFunction: () => ({ ok: false })
      });
    } catch (error) {
      failure = error;
    }
    assert.equal(failure?.code, 'P7_MIGRATION_VERIFICATION_FAILED');
    await fs.access(backup);
    await fs.access(failure.failedDatabaseFile);
    await assert.rejects(() => fs.access(target));
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

function createP6Database(file) {
  const database = new DatabaseSync(file);
  database.exec('PRAGMA foreign_keys = ON');
  for (const migration of FOUNDATION_MIGRATIONS.filter((item) => item.version <= 7)) {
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
  database.exec(`
    INSERT INTO organizations (id, name, status, created_at, updated_at)
    VALUES ('org_p7', 'P7 测试组织', 'active', '${timestamp}', '${timestamp}');
    INSERT INTO enterprises (
      id, organization_id, name, taxpayer_identifier, credit_code, enterprise_type,
      industry, has_agent, onboarding_status, tax_config, status, created_at, updated_at
    ) VALUES (
      'enterprise_p7', 'org_p7', 'P7 测试企业', 'P7-FICTIONAL', 'P7-FICTIONAL',
      '小规模纳税人', '服务', 1, 'CONFIRMED', '{}', 'active', '${timestamp}', '${timestamp}'
    );
    INSERT INTO users (
      id, organization_id, username, password_hash, display_name, status, created_at, updated_at
    ) VALUES (
      'user_p7', 'org_p7', 'p7', 'pbkdf2$test', 'P7 用户', 'active', '${timestamp}', '${timestamp}'
    );
    INSERT INTO tax_tasks (
      id, organization_id, enterprise_id, type, title, summary, status, status_label,
      source, source_message, created_by, reviewed_by, reviewed_at, idempotency_key,
      version, created_at, updated_at
    ) VALUES (
      'task_p7', 'org_p7', 'enterprise_p7', 'invoice', '开票任务', '等待运营审核',
      'pending', '待审核', 'tax_ai_orchestrator', '', 'user_p7', NULL, NULL,
      'p7:test', 1, '${timestamp}', '${timestamp}'
    );
    INSERT INTO business_objects (
      id, organization_id, enterprise_id, type, status, source_task_id,
      payload_json, created_at, updated_at
    ) VALUES (
      'object_p7', 'org_p7', 'enterprise_p7', 'invoice', 'generated', 'task_p7',
      '{"title":"开票任务"}', '${timestamp}', '${timestamp}'
    );
  `);
  database.close();
}

async function hashFile(file) {
  return crypto.createHash('sha256').update(await fs.readFile(file)).digest('hex');
}
