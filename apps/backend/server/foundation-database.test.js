import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { applyMigrations, openFoundationDatabase, transaction } from './db/connection.js';
import { FOUNDATION_MIGRATIONS, FOUNDATION_SCHEMA_VERSION } from './db/schema.js';
import { migrateLegacyStore, verifyLegacyMigration } from './db/legacy-migration.js';
import { ROLES } from './db/statuses.js';
import { FoundationRepository } from './repositories/foundation-repository.js';

const PASSWORD_HASH = 'pbkdf2$210000$fictional-salt$fictional-derived-value';

test('foundation migrations create structured tables and are idempotent', async () => {
  await withDatabase(({ database }) => {
    applyMigrations(database);
    applyMigrations(database);
    const tables = database.prepare(`
      SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name
    `).all().map((row) => row.name);
    for (const table of [
      'organizations',
      'enterprises',
      'users',
      'roles',
      'user_roles',
      'user_enterprise_access',
      'sessions',
      'conversations',
      'messages',
      'tickets',
      'ticket_events',
      'invoice_requests',
      'invoice_request_items',
      'approval_instances',
      'approval_events',
      'risk_events',
      'knowledge_documents',
      'knowledge_entries',
      'audit_logs',
      'idempotency_records',
      'bookkeeping_documents',
      'bookkeeping_ocr_results',
      'voucher_drafts',
      'voucher_draft_events',
      'bookkeeping_period_closings',
      'execution_evidence_records',
      'efficiency_events',
      'schema_migrations'
    ]) {
      assert.ok(tables.includes(table), table);
    }
    assert.equal(database.prepare('SELECT COUNT(*) AS count FROM schema_migrations').get().count, FOUNDATION_SCHEMA_VERSION);
  });
});

test('foundation transaction rolls back every write after a failure', async () => {
  await withDatabase(({ database }) => {
    assert.throws(() => transaction(database, () => {
      database.prepare(`
        INSERT INTO organizations (id, name, status, created_at, updated_at)
        VALUES ('org_rollback', '虚构回滚组织', 'active', '2026-06-12T00:00:00.000Z', '2026-06-12T00:00:00.000Z')
      `).run();
      throw new Error('TEST_ROLLBACK');
    }), /TEST_ROLLBACK/);
    assert.equal(database.prepare(`
      SELECT COUNT(*) AS count FROM organizations WHERE id = 'org_rollback'
    `).get().count, 0);
  });
});

test('foundation schema enforces foreign keys and organization username uniqueness', async () => {
  await withDatabase(({ database, repository }) => {
    repository.createOrganization({ id: 'org_a', name: '虚构代理记账组织A' });
    repository.createUser({
      id: 'user_a',
      organizationId: 'org_a',
      username: 'operator',
      passwordHash: PASSWORD_HASH,
      displayName: '虚构操作员'
    });
    assert.throws(() => repository.createUser({
      id: 'user_duplicate',
      organizationId: 'org_a',
      username: 'operator',
      passwordHash: PASSWORD_HASH,
      displayName: '重复用户'
    }), /UNIQUE constraint failed/);
    assert.throws(() => repository.createEnterprise({
      id: 'enterprise_missing_org',
      organizationId: 'org_missing',
      name: '虚构企业',
      taxpayerIdentifier: '91330000FICTION001'
    }), /FOREIGN KEY constraint failed/);
    assert.equal(database.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
  });
});

test('repository scopes enterprise queries to organization and explicit access', async () => {
  await withDatabase(({ repository }) => {
    seedTwoOrganizations(repository);
    const operatorContext = repository.getAccessContext({ userId: 'operator_a' });
    assert.deepEqual(operatorContext.roles, [ROLES.FINANCE_OPERATOR]);
    assert.deepEqual(operatorContext.allowedEnterpriseIds, ['enterprise_a1']);
    assert.deepEqual(
      repository.listEnterprisesForUser(operatorContext).map((item) => item.id),
      ['enterprise_a1']
    );
    const adminContext = repository.getAccessContext({ userId: 'admin_a' });
    assert.deepEqual(
      repository.listEnterprisesForUser(adminContext).map((item) => item.id).sort(),
      ['enterprise_a1', 'enterprise_a2']
    );
    assert.equal(repository.getEnterprise({
      organizationId: 'org_a',
      enterpriseId: 'enterprise_b1'
    }), undefined);
  });
});

test('audit logs are append-only through repository and redact credentials', async () => {
  await withDatabase(({ database, repository }) => {
    seedTwoOrganizations(repository);
    repository.appendAuditLog({
      organizationId: 'org_a',
      enterpriseId: 'enterprise_a1',
      actorUserId: 'admin_a',
      action: 'test:append',
      resourceType: 'enterprise',
      resourceId: 'enterprise_a1',
      result: 'success',
      details: {
        password: 'NeverStoreThisPassword',
        token: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        email: 'person@example.com'
      }
    });
    const logs = repository.listAuditLogs({
      organizationId: 'org_a',
      enterpriseId: 'enterprise_a1'
    });
    assert.equal(logs.length, 1);
    assert.doesNotMatch(logs[0].details, /NeverStoreThisPassword|aaaaaaaa|person@example\.com/);
    assert.equal(database.prepare(`
      SELECT COUNT(*) AS count FROM audit_logs WHERE organization_id = 'org_b'
    `).get().count, 0);
  });
});

test('access context rejects disabled users and disabled organizations', async () => {
  await withDatabase(({ database, repository }) => {
    seedTwoOrganizations(repository);
    database.prepare(`UPDATE users SET status = 'disabled' WHERE id = 'operator_a'`).run();
    assert.equal(repository.getAccessContext({ userId: 'operator_a' }), null);
    database.prepare(`UPDATE users SET status = 'active' WHERE id = 'operator_a'`).run();
    database.prepare(`UPDATE organizations SET status = 'disabled' WHERE id = 'org_a'`).run();
    assert.equal(repository.getAccessContext({ userId: 'operator_a' }), null);
  });
});

test('legacy migration dry-run reports counts without writing rows', async () => {
  await withDatabase(({ database }) => {
    const store = legacyFixture();
    const result = migrateLegacyStore(database, store, { dryRun: true });
    assert.equal(result.dryRun, true);
    assert.equal(result.planned.users, 3);
    assert.equal(database.prepare('SELECT COUNT(*) AS count FROM organizations').get().count, 0);
    assert.equal(database.prepare('SELECT COUNT(*) AS count FROM users').get().count, 0);
  });
});

test('legacy migration is idempotent and verification matches source counts', async () => {
  await withDatabase(({ database }) => {
    const store = legacyFixture();
    const first = migrateLegacyStore(database, store);
    const second = migrateLegacyStore(database, store);
    assert.equal(first.inserted.users, 3);
    assert.equal(second.inserted.users, 0);
    assert.equal(second.skipped.users, 3);
    const verification = verifyLegacyMigration(database, store);
    assert.equal(verification.ok, true);
    assert.equal(verification.actual.users, 3);
    assert.equal(verification.actual.sessions, 1);
    assert.equal(verification.actual.messages, 1);
  });
});

test('legacy migration failure rolls back partial inserts', async () => {
  await withDatabase(({ database }) => {
    const store = legacyFixture();
    store.users.push({
      ...store.users[0],
      id: 'duplicate_username',
      enterpriseId: 'enterprise_duplicate'
    });
    assert.throws(() => migrateLegacyStore(database, store), /constraint failed/);
    assert.equal(database.prepare('SELECT COUNT(*) AS count FROM organizations').get().count, 0);
    assert.equal(database.prepare('SELECT COUNT(*) AS count FROM users').get().count, 0);
  });
});

test('repository parameter binding prevents SQL injection scope bypass', async () => {
  await withDatabase(({ repository }) => {
    seedTwoOrganizations(repository);
    assert.equal(repository.getEnterprise({
      organizationId: "org_a' OR 1=1 --",
      enterpriseId: "enterprise_a1' OR 1=1 --"
    }), undefined);
    assert.equal(repository.getUser({
      organizationId: "org_a' OR 1=1 --",
      userId: "admin_a' OR 1=1 --"
    }), undefined);
  });
});

test('p9 migration 为 knowledge_entry_profiles 增加 category 与 scope 列', async () => {
  await withDatabase(({ database }) => {
    applyMigrations(database);
    const columns = database.prepare('PRAGMA table_info(knowledge_entry_profiles)')
      .all().map((row) => row.name);
    assert.ok(columns.includes('category'), 'category 列应存在');
    assert.ok(columns.includes('scope'), 'scope 列应存在');
  });
});

test('v11 migration upgrades existing tax_tasks table without losing rows', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'zhangling-v11-tax-tasks-'));
  const database = openFoundationDatabase(path.join(tempDir, 'foundation.sqlite'), { apply: false });
  try {
    applyMigrationsThrough(database, 10);
    const timestamp = '2026-06-19T00:00:00.000Z';
    database.prepare(`
      INSERT INTO organizations (id, name, status, created_at, updated_at)
      VALUES ('org_v11', '虚构 V11 组织', 'active', ?, ?)
    `).run(timestamp, timestamp);
    database.prepare(`
      INSERT INTO enterprises (
        id, organization_id, name, taxpayer_identifier, status,
        created_at, updated_at, credit_code, enterprise_type, industry,
        has_agent, onboarding_status, tax_config
      ) VALUES (
        'enterprise_v11', 'org_v11', '虚构 V11 企业', '91330000V11FICTION',
        'active', ?, ?, '', '', '', 0, 'CONFIRMED', '{}'
      )
    `).run(timestamp, timestamp);
    database.prepare(`
      INSERT INTO users (id, organization_id, username, password_hash, display_name, status, created_at, updated_at)
      VALUES ('user_v11', 'org_v11', 'user_v11', ?, '虚构 V11 用户', 'active', ?, ?)
    `).run(PASSWORD_HASH, timestamp, timestamp);
    database.prepare(`
      INSERT INTO tax_tasks (
        id, organization_id, enterprise_id, type, title, summary, status,
        status_label, source, source_message, created_by, idempotency_key,
        version, created_at, updated_at
      ) VALUES (
        'tax_task_existing', 'org_v11', 'enterprise_v11', 'invoice', '旧开票任务',
        '旧库任务', 'pending', '待运营接管', 'test', '旧消息',
        'user_v11', 'old-key', 1, ?, ?
      )
    `).run(timestamp, timestamp);

    applyMigrations(database);

    assert.equal(
      database.prepare('SELECT COUNT(*) AS count FROM schema_migrations').get().count,
      FOUNDATION_SCHEMA_VERSION
    );
    const existing = database.prepare(`
      SELECT type, status, title FROM tax_tasks WHERE id = 'tax_task_existing'
    `).get();
    assert.equal(existing.type, 'invoice');
    assert.equal(existing.status, 'pending');
    assert.equal(existing.title, '旧开票任务');
    database.prepare(`
      INSERT INTO tax_tasks (
        id, organization_id, enterprise_id, type, title, summary, status,
        status_label, source, source_message, created_by, idempotency_key,
        version, created_at, updated_at
      ) VALUES (
        'tax_task_created', 'org_v11', 'enterprise_v11', 'consultation', '咨询任务',
        'V11 新类型任务', 'created', '已登记', 'test', '新消息',
        'user_v11', 'new-key', 1, ?, ?
      )
    `).run(timestamp, timestamp);
    assert.equal(
      database.prepare(`SELECT COUNT(*) AS count FROM tax_tasks WHERE status = 'created' AND type = 'consultation'`).get().count,
      1
    );
    assert.deepEqual(database.prepare('PRAGMA foreign_key_check').all(), []);
  } finally {
    database.close();
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

async function withDatabase(callback) {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'zhangling-foundation-db-'));
  const database = openFoundationDatabase(path.join(tempDir, 'foundation.sqlite'));
  const repository = new FoundationRepository(database);
  try {
    await callback({ database, repository, tempDir });
  } finally {
    database.close();
    await fs.rm(tempDir, { recursive: true, force: true });
  }
}

function applyMigrationsThrough(database, version) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL,
      checksum TEXT NOT NULL
    )
  `);
  const insert = database.prepare(`
    INSERT INTO schema_migrations (version, name, applied_at, checksum)
    VALUES (?, ?, ?, ?)
  `);
  for (const migration of FOUNDATION_MIGRATIONS.filter((item) => item.version <= version)) {
    database.exec(migration.sql);
    insert.run(migration.version, migration.name, new Date().toISOString(), migration.checksum);
  }
}

function seedTwoOrganizations(repository) {
  repository.createOrganization({ id: 'org_a', name: '虚构代理记账组织A' });
  repository.createOrganization({ id: 'org_b', name: '虚构代理记账组织B' });
  repository.createEnterprise({
    id: 'enterprise_a1',
    organizationId: 'org_a',
    name: '虚构企业A1',
    taxpayerIdentifier: '91330000FICTIONA01'
  });
  repository.createEnterprise({
    id: 'enterprise_a2',
    organizationId: 'org_a',
    name: '虚构企业A2',
    taxpayerIdentifier: '91330000FICTIONA02'
  });
  repository.createEnterprise({
    id: 'enterprise_b1',
    organizationId: 'org_b',
    name: '虚构企业B1',
    taxpayerIdentifier: '91330000FICTIONB01'
  });
  repository.createUser({
    id: 'admin_a',
    organizationId: 'org_a',
    username: 'admin_a',
    passwordHash: PASSWORD_HASH,
    displayName: '虚构组织管理员'
  });
  repository.createUser({
    id: 'operator_a',
    organizationId: 'org_a',
    username: 'operator_a',
    passwordHash: PASSWORD_HASH,
    displayName: '虚构财税操作员'
  });
  repository.createUser({
    id: 'admin_b',
    organizationId: 'org_b',
    username: 'admin_b',
    passwordHash: PASSWORD_HASH,
    displayName: '虚构组织B管理员'
  });
  repository.assignRole({
    organizationId: 'org_a',
    userId: 'admin_a',
    role: ROLES.ORGANIZATION_ADMIN
  });
  repository.assignRole({
    organizationId: 'org_a',
    userId: 'operator_a',
    role: ROLES.FINANCE_OPERATOR
  });
  repository.assignRole({
    organizationId: 'org_b',
    userId: 'admin_b',
    role: ROLES.ORGANIZATION_ADMIN
  });
  repository.grantEnterpriseAccess({
    id: 'access_operator_a1',
    organizationId: 'org_a',
    userId: 'operator_a',
    enterpriseId: 'enterprise_a1',
    accessLevel: 'write',
    createdBy: 'admin_a'
  });
}

function legacyFixture() {
  const timestamp = '2026-06-12T00:00:00.000Z';
  return {
    organizations: [{ id: 'org_legacy', name: '虚构迁移组织' }],
    users: [
      {
        id: 'legacy_customer',
        username: 'legacy_customer',
        passwordHash: PASSWORD_HASH,
        role: 'customer',
        name: '虚构迁移客户',
        company: '虚构迁移企业',
        tenantId: 'org_legacy',
        organizationId: 'org_legacy',
        enterpriseId: 'enterprise_legacy',
        createdAt: timestamp
      },
      {
        id: 'legacy_service',
        username: 'legacy_service',
        passwordHash: PASSWORD_HASH,
        role: 'service',
        name: '虚构迁移操作员',
        company: '虚构迁移组织',
        tenantId: 'org_legacy',
        organizationId: 'org_legacy',
        createdAt: timestamp
      },
      {
        id: 'legacy_admin',
        username: 'legacy_admin',
        passwordHash: PASSWORD_HASH,
        role: 'admin',
        name: '虚构迁移管理员',
        company: '虚构迁移组织',
        tenantId: 'org_legacy',
        organizationId: 'org_legacy',
        createdAt: timestamp
      }
    ],
    sessions: [{
      id: 'legacy_conversation',
      tenantId: 'org_legacy',
      organizationId: 'org_legacy',
      enterpriseId: 'enterprise_legacy',
      customerUserId: 'legacy_customer',
      createdAt: timestamp,
      updatedAt: timestamp,
      messages: [{
        id: 'legacy_message',
        role: 'user',
        content: '虚构迁移消息',
        createdAt: timestamp
      }]
    }],
    tickets: [],
    invoices: [],
    knowledgeBase: [],
    auditLogs: []
  };
}
