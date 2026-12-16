import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { FOUNDATION_MIGRATIONS, FOUNDATION_SCHEMA_VERSION } from './db/schema.js';
import { migrateT51Database, verifyT51Database } from '../scripts/migrate_t51.js';

test('T51 migration backs up the source and preserves historical tasks as unverified legacy state', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 't51-migration-'));
  const source = path.join(directory, 'v25.sqlite');
  const target = path.join(directory, 'v26.sqlite');
  const backup = path.join(directory, 'v25.backup.sqlite');
  try {
    createV25Database(source);
    const sourceHash = await hashFile(source);
    const result = await migrateT51Database({
      sourceFile: source,
      targetFile: target,
      backupFile: backup,
      dryRun: false
    });

    assert.equal(result.verification.ok, true);
    assert.equal(result.verification.schemaVersion, FOUNDATION_SCHEMA_VERSION);
    assert.equal(result.verification.taskCount, 1);
    assert.equal(result.verification.legacyCount, 1);
    assert.equal(result.verification.invalidProjectionCount, 0);
    assert.equal(await hashFile(source), sourceHash);
    assert.equal(await hashFile(backup), sourceHash);
    const migrated = new DatabaseSync(target);
    try {
      const task = migrated.prepare(`
        SELECT status, state_model_version, task_state_json, state_projection_status
        FROM tax_tasks WHERE id='task_t51'
      `).get();
      assert.equal(task.status, 'completed_with_evidence');
      assert.equal(task.state_model_version, 'legacy');
      assert.equal(task.task_state_json, '{}');
      assert.equal(task.state_projection_status, 'legacy_unverified');
      assert.equal(verifyT51Database(migrated).ok, true);
    } finally {
      migrated.close();
    }
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('T51 dry run reports an additive plan without modifying the source', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 't51-dry-run-'));
  const source = path.join(directory, 'v25.sqlite');
  const target = path.join(directory, 'v26.sqlite');
  try {
    createV25Database(source);
    const before = await hashFile(source);
    const result = await migrateT51Database({ sourceFile: source, targetFile: target, dryRun: true });

    assert.equal(result.mode, 'dry-run');
    assert.equal(result.modified, false);
    assert.equal(result.plan.operations.some((item) => /do not infer review/.test(item)), true);
    assert.equal(await hashFile(source), before);
    await assert.rejects(() => fs.access(target));
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('T51 failed verification keeps backup and failure evidence but removes the target', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 't51-failure-'));
  const source = path.join(directory, 'v25.sqlite');
  const target = path.join(directory, 'v26.sqlite');
  const backup = path.join(directory, 'v25.backup.sqlite');
  try {
    createV25Database(source);
    let failure;
    try {
      await migrateT51Database({
        sourceFile: source,
        targetFile: target,
        backupFile: backup,
        dryRun: false,
        verificationFunction: () => ({ ok: false })
      });
    } catch (error) {
      failure = error;
    }
    assert.equal(failure?.code, 'T51_MIGRATION_VERIFICATION_FAILED');
    await fs.access(backup);
    await fs.access(failure.failedDatabaseFile);
    await assert.rejects(() => fs.access(target));
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

function createV25Database(file) {
  const database = new DatabaseSync(file);
  database.exec('PRAGMA foreign_keys = ON');
  for (const migration of FOUNDATION_MIGRATIONS.filter((item) => item.version <= 25)) {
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
  const timestamp = '2026-07-20T00:00:00.000Z';
  database.exec(`
    INSERT INTO organizations (id, name, status, created_at, updated_at)
    VALUES ('org_t51', 'T51 测试机构', 'active', '${timestamp}', '${timestamp}');
    INSERT INTO enterprises (
      id, organization_id, name, taxpayer_identifier, credit_code, enterprise_type,
      industry, has_agent, onboarding_status, tax_config, status, created_at, updated_at
    ) VALUES (
      'enterprise_t51', 'org_t51', 'T51 测试企业', 'T51-FICTIONAL', 'T51-FICTIONAL',
      '小规模纳税人', '服务', 1, 'CONFIRMED', '{}', 'active', '${timestamp}', '${timestamp}'
    );
    INSERT INTO users (
      id, organization_id, username, password_hash, display_name, status, created_at, updated_at
    ) VALUES (
      'user_t51', 'org_t51', 't51', 'pbkdf2$test', 'T51 用户', 'active',
      '${timestamp}', '${timestamp}'
    );
    INSERT INTO tax_tasks (
      id, organization_id, enterprise_id, type, title, summary, status, status_label,
      source, source_message, created_by, reviewed_by, reviewed_at, idempotency_key,
      version, created_at, updated_at
    ) VALUES (
      'task_t51', 'org_t51', 'enterprise_t51', 'tax', '历史申报任务', '已有旧回执状态',
      'completed_with_evidence', '已完成，回执已复核', 'tax_ai_orchestrator', '',
      'user_t51', NULL, NULL, 't51:legacy', 1, '${timestamp}', '${timestamp}'
    );
  `);
  database.close();
}

async function hashFile(file) {
  return crypto.createHash('sha256').update(await fs.readFile(file)).digest('hex');
}
