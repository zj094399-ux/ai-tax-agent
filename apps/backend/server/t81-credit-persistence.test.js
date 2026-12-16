import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { applyMigrations, openFoundationDatabase } from './db/connection.js';
import {
  applyPostgresMigrations,
  buildPostgresColumnReconciliationStatements,
  buildPostgresFinalSchemaStatements,
  buildPostgresLifecycleGuardStatements,
  buildPostgresRlsStatements,
  buildPostgresTenantIntegrityStatements
} from './db/postgres-schema.js';
import { FOUNDATION_MIGRATIONS, FOUNDATION_SCHEMA_VERSION } from './db/schema.js';
import { createInitialStore, normalizeStore } from './logic.js';
import { getTenantCreditSummary } from './billing/credits.js';
import { PostgresPlatformRepository } from './repositories/postgres-platform-repository.js';
import { PostgresTaskOsRepository } from './repositories/postgres-task-os-repository.js';
import { StructuredStoreRepository } from './repositories/structured-store-repository.js';

const creditCollections = Object.freeze([
  'tenantCreditPeriods',
  'tenantCreditBatches',
  'tenantCreditUserLimits',
  'tenantCreditReservations',
  'tenantCreditLedger',
  'externalProviderCostRecords',
  'auditLogs'
]);

test('T81 initializes and normalizes all credit persistence collections without sharing defaults', () => {
  const first = createInitialStore();
  const second = createInitialStore();
  for (const collection of creditCollections) {
    assert.ok(Array.isArray(first[collection]), collection);
    assert.ok(Array.isArray(second[collection]), collection);
    assert.notEqual(first[collection], second[collection], `${collection} must not share a mutable default`);
  }

  const input = Object.fromEntries(creditCollections.map((collection) => [
    collection,
    [{ id: `${collection}_sentinel` }]
  ]));
  const normalized = normalizeStore(input);
  for (const collection of creditCollections) {
    assert.equal(normalized[collection][0].id, `${collection}_sentinel`, collection);
  }
});

test('T81 v31 migration is forward-only and creates constrained tenant-scoped credit tables', () => {
  assert.ok(FOUNDATION_SCHEMA_VERSION >= 31);
  assert.equal(FOUNDATION_MIGRATIONS.length, FOUNDATION_SCHEMA_VERSION);
  const migration = FOUNDATION_MIGRATIONS.find((item) => item.version === 31);
  assert.equal(migration.name, 't81_package_task_credits');
  assert.doesNotMatch(migration.sql, /\b(?:DROP|DELETE|RENAME|TRUNCATE)\b/i);
  assert.match(migration.sql, /ALTER TABLE platform_plans\s+ADD COLUMN cycle_credits INTEGER NOT NULL DEFAULT 1000/);
  assert.match(migration.sql, /ALTER TABLE platform_plans\s+ADD COLUMN cycle_rollover INTEGER NOT NULL DEFAULT 0/);
  assert.match(migration.sql, /ALTER TABLE platform_plans\s+ADD COLUMN staff_limit INTEGER NOT NULL DEFAULT 0/);
  assert.match(migration.sql, /ALTER TABLE platform_plans\s+ADD COLUMN enterprise_limit INTEGER NOT NULL DEFAULT 0/);
  assert.match(migration.sql, /ALTER TABLE tenant_plan_bindings\s+ADD COLUMN billing_status TEXT NOT NULL DEFAULT 'disabled'/);
  assert.match(migration.sql, /ALTER TABLE tenant_plan_bindings\s+ADD COLUMN billing_effective_at TEXT/);
  assert.match(migration.sql, /ALTER TABLE tenant_plan_bindings\s+ADD COLUMN billing_anchor_at TEXT/);
  assert.match(migration.sql, /ALTER TABLE tenant_plan_bindings\s+ADD COLUMN billing_time_zone TEXT NOT NULL DEFAULT 'Asia\/Shanghai'/);
  assert.match(
    migration.sql,
    /CREATE UNIQUE INDEX uq_t81_tax_tasks_org_enterprise_id\s+ON tax_tasks \(organization_id, enterprise_id, id\)/
  );

  const expectedTables = [
    'tenant_credit_periods',
    'tenant_credit_batches',
    'tenant_credit_user_limits',
    'tenant_credit_reservations',
    'tenant_credit_ledger',
    'external_provider_cost_records'
  ];
  const database = new DatabaseSync(':memory:');
  try {
    database.exec('PRAGMA foreign_keys = ON');
    applyMigrations(database);
    for (const table of expectedTables) {
      const row = database.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(table);
      assert.ok(row?.sql, table);
      assert.match(row.sql, /organization_id TEXT NOT NULL/, `${table} tenant scope`);
      assert.ok(database.prepare(`PRAGMA index_list(${table})`).all().length > 0, `${table} indexes`);
    }
    const batchSql = database.prepare("SELECT sql FROM sqlite_master WHERE name='tenant_credit_batches'").get().sql;
    assert.match(batchSql, /source IN \('cycle', 'top_up', 'reversal'\)/);
    assert.match(batchSql, /reserved_credits <= remaining_credits/);
    assert.match(batchSql, /status TEXT NOT NULL DEFAULT 'active'/);
    assert.match(batchSql, /status IN \('active', 'reversed'\)/);
    assert.match(batchSql, /reversed_credits INTEGER NOT NULL DEFAULT 0/);
    const reservationSql = database.prepare("SELECT sql FROM sqlite_master WHERE name='tenant_credit_reservations'").get().sql;
    assert.match(reservationSql, /status IN \('reserved', 'consumed', 'released_safe', 'unknown', 'reversed'\)/);
    assert.match(reservationSql, /allocations_json TEXT NOT NULL DEFAULT '\[\]'/);
    assert.match(reservationSql, /attempt_count INTEGER NOT NULL DEFAULT 1/);
    assert.match(reservationSql, /FOREIGN KEY \(reversed_by\) REFERENCES users\(id\)/);
    assert.doesNotMatch(reservationSql, /FOREIGN KEY \(organization_id, reversed_by\)/);
    assert.match(
      reservationSql,
      /FOREIGN KEY \(organization_id, enterprise_id, linked_task_id\)\s+REFERENCES tax_tasks\(organization_id, enterprise_id, id\)/
    );
    const providerSql = database.prepare("SELECT sql FROM sqlite_master WHERE name='external_provider_cost_records'").get().sql;
    assert.match(providerSql, /cost_micros INTEGER NOT NULL DEFAULT 0 CHECK \(cost_micros >= 0\)/);
    assert.match(
      providerSql,
      /FOREIGN KEY \(organization_id, enterprise_id, task_id\)\s+REFERENCES tax_tasks\(organization_id, enterprise_id, id\)/
    );
  } finally {
    database.close();
  }
});

test('T81 upgrades a populated v30 database without retroactive billing or row loss', () => {
  const database = new DatabaseSync(':memory:');
  try {
    applyMigrationRange(database, 30);
    const timestamp = '2026-07-31T00:00:00.000Z';
    database.prepare('INSERT INTO organizations (id,name,status,created_at,updated_at) VALUES (?,?,?,?,?)')
      .run('org_legacy', '历史机构', 'active', timestamp, timestamp);
    database.prepare(`
      INSERT INTO platform_plans (
        id,name,target,enabled_agent_ids,customer_limit,monthly_price_cents,
        currency,billing_cycle,status,created_by,updated_by,created_at,updated_at,
        ai_call_quota_monthly
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run('plan_legacy', '历史套餐', '', '[]', 0, 0, 'CNY', 'monthly', 'active', '', '', timestamp, timestamp, 0);
    database.prepare(`
      INSERT INTO tenant_plan_bindings (
        id,organization_id,plan_id,status,started_at,renewal_at,created_at,updated_at,updated_by
      ) VALUES (?,?,?,?,?,?,?,?,?)
    `).run('binding_legacy', 'org_legacy', 'plan_legacy', 'active', timestamp, null, timestamp, timestamp, '');

    applyMigrations(database);

    const plan = database.prepare('SELECT * FROM platform_plans WHERE id=?').get('plan_legacy');
    const binding = database.prepare('SELECT * FROM tenant_plan_bindings WHERE id=?').get('binding_legacy');
    assert.equal(plan.name, '历史套餐');
    assert.equal(plan.cycle_credits, 1000);
    assert.equal(plan.cycle_rollover, 0);
    assert.equal(binding.billing_status, 'disabled');
    assert.equal(binding.billing_effective_at, null);
    assert.equal(database.prepare('SELECT COUNT(*) AS count FROM tenant_credit_batches').get().count, 0);
    assert.equal(
      database.prepare('SELECT COUNT(*) AS count FROM schema_migrations').get().count,
      FOUNDATION_SCHEMA_VERSION
    );
    assert.deepEqual(database.prepare('PRAGMA foreign_key_check').all(), []);
  } finally {
    database.close();
  }
});

test('T81 SQLite credit foreign keys reject mixed-tenant period allocation', () => {
  const database = new DatabaseSync(':memory:');
  try {
    database.exec('PRAGMA foreign_keys = ON');
    applyMigrations(database);
    const timestamp = '2026-08-01T00:00:00.000Z';
    const organization = database.prepare('INSERT INTO organizations (id,name,status,created_at,updated_at) VALUES (?,?,?,?,?)');
    organization.run('org_a', 'A', 'active', timestamp, timestamp);
    organization.run('org_b', 'B', 'active', timestamp, timestamp);
    database.prepare(`
      INSERT INTO platform_plans (
        id,name,target,enabled_agent_ids,customer_limit,monthly_price_cents,
        currency,billing_cycle,status,created_by,updated_by,created_at,updated_at,
        ai_call_quota_monthly
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run('plan_a', 'A', '', '[]', 0, 0, 'CNY', 'monthly', 'active', '', '', timestamp, timestamp, 0);
    database.prepare(`
      INSERT INTO tenant_credit_periods (
        id,organization_id,plan_id,period_index,anchor_day,starts_at,ends_at,status,created_at,updated_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?)
    `).run('period_a', 'org_a', 'plan_a', 0, 1, timestamp, '2026-09-01T00:00:00.000Z', 'active', timestamp, timestamp);

    assert.throws(() => database.prepare(`
      INSERT INTO tenant_credit_batches (
        id,organization_id,period_id,source,idempotency_key,granted_credits,
        remaining_credits,reserved_credits,effective_at,expires_at,reason,created_by,created_at,updated_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run('batch_cross', 'org_b', 'period_a', 'cycle', 'cycle:cross', 1000, 1000, 0,
      timestamp, '2026-09-01T00:00:00.000Z', '', 'system', timestamp, timestamp), /FOREIGN KEY/);
  } finally {
    database.close();
  }
});

test('T81 SQLite credit foreign keys reject same-tenant cross-enterprise task links', () => {
  const database = new DatabaseSync(':memory:');
  try {
    database.exec('PRAGMA foreign_keys = ON');
    applyMigrations(database);
    const timestamp = '2026-08-01T00:00:00.000Z';
    database.prepare('INSERT INTO organizations (id,name,status,created_at,updated_at) VALUES (?,?,?,?,?)')
      .run('org_scope', '范围测试机构', 'active', timestamp, timestamp);
    const insertEnterprise = database.prepare(`
      INSERT INTO enterprises (
        id,organization_id,name,taxpayer_identifier,status,created_at,updated_at
      ) VALUES (?,?,?,?,?,?,?)
    `);
    insertEnterprise.run('enterprise_task', 'org_scope', '任务企业', 'tax-task', 'active', timestamp, timestamp);
    insertEnterprise.run('enterprise_other', 'org_scope', '其他企业', 'tax-other', 'active', timestamp, timestamp);
    database.prepare(`
      INSERT INTO users (
        id,organization_id,username,password_hash,display_name,status,created_at,updated_at
      ) VALUES (?,?,?,?,?,?,?,?)
    `).run('user_scope', 'org_scope', 'user_scope', 'local-hash', '范围测试用户', 'active', timestamp, timestamp);
    database.prepare(`
      INSERT INTO tax_tasks (
        id,organization_id,enterprise_id,type,title,summary,status,status_label,
        source,source_message,created_by,reviewed_by,reviewed_at,idempotency_key,
        version,created_at,updated_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      'task_enterprise_a', 'org_scope', 'enterprise_task', 'risk', '范围测试任务', '',
      'created', '已登记', 'local_test', '', 'user_scope', null, null,
      'scope:task-enterprise-a', 1, timestamp, timestamp
    );

    assert.throws(() => database.prepare(`
      INSERT INTO tenant_credit_reservations (
        id,organization_id,enterprise_id,period_id,root_task_id,linked_task_id,
        actor_user_id,idempotency_key,task_created_at,credits,attempt_count,status,
        allocations_json,reason,created_at,updated_at
      ) VALUES (?,?,?,?,?,?,?,?,?,1,1,'consumed','[]','',?,?)
    `).run(
      'reservation_cross_enterprise', 'org_scope', 'enterprise_other', null,
      'root_cross_enterprise', 'task_enterprise_a', 'user_scope',
      'scope:reservation-cross-enterprise', timestamp, timestamp, timestamp
    ), /FOREIGN KEY/);

    assert.throws(() => database.prepare(`
      INSERT INTO external_provider_cost_records (
        id,organization_id,enterprise_id,task_id,provider,capability,outcome,
        units,cost_micros,fallback_result,created_by,created_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      'provider_cost_cross_enterprise', 'org_scope', 'enterprise_other', 'task_enterprise_a',
      'local-fake-provider', 'intent_classification', 'succeeded', 1, 7, '',
      'user_scope', timestamp
    ), /FOREIGN KEY/);
  } finally {
    database.close();
  }
});

test('T81 postgres reconciliation, RLS, tenant integrity and lifecycle guards include every credit table', () => {
  const finalSql = buildPostgresFinalSchemaStatements().join('\n');
  const reconciliation = buildPostgresColumnReconciliationStatements().join('\n');
  const rls = buildPostgresRlsStatements().join('\n');
  const integrity = buildPostgresTenantIntegrityStatements().join('\n');
  const lifecycle = buildPostgresLifecycleGuardStatements().join('\n');
  for (const table of [
    'tenant_credit_periods',
    'tenant_credit_batches',
    'tenant_credit_user_limits',
    'tenant_credit_reservations',
    'tenant_credit_ledger',
    'external_provider_cost_records'
  ]) {
    assert.match(finalSql, new RegExp(`CREATE TABLE IF NOT EXISTS ${table} \\(`), table);
    assert.match(rls, new RegExp(`ALTER TABLE "${table}" FORCE ROW LEVEL SECURITY`), table);
    assert.match(lifecycle, new RegExp(`ON ${table}\\b`), table);
  }
  assert.match(reconciliation, /ALTER TABLE platform_plans ADD COLUMN IF NOT EXISTS cycle_credits/);
  assert.match(reconciliation, /ALTER TABLE tenant_plan_bindings ADD COLUMN IF NOT EXISTS billing_status/);
  assert.match(integrity, /uq_tenant_parent_tenant_credit_periods/);
  assert.match(integrity, /fk_tenant_tenant_credit_batches_period_id_tenant_credit_periods/);
  assert.match(integrity, /fk_tenant_tenant_credit_reservations_enterprise_id_enterprises/);
  assert.doesNotMatch(integrity, /fk_tenant_tenant_credit_(?:batches|reservations)_reversed_by_users/);
});

test('T81 fresh postgres apply creates composite tenant parent indexes before credit child tables', async () => {
  const statements = [];
  const client = {
    async query(sql) {
      statements.push(String(sql).trim());
      return { rows: [], rowCount: 0 };
    },
    release() {}
  };
  await applyPostgresMigrations({
    async connect() {
      return client;
    }
  });

  for (const [parentTable, parentIndex, childTable] of [
    ['enterprises', 'uq_t81_enterprises_org_id', 'tenant_credit_reservations'],
    ['users', 'uq_t81_users_org_id', 'tenant_credit_user_limits'],
    ['tax_tasks', 'uq_t81_tax_tasks_org_id', 'external_provider_cost_records'],
    ['tax_tasks', 'uq_t81_tax_tasks_org_enterprise_id', 'external_provider_cost_records']
  ]) {
    const parentTablePosition = statements.findIndex((sql) =>
      new RegExp(`^CREATE TABLE IF NOT EXISTS ${parentTable} \\(`, 'i').test(sql));
    const parentIndexPosition = statements.findIndex((sql) =>
      new RegExp(`^CREATE UNIQUE INDEX IF NOT EXISTS ${parentIndex}\\b`, 'i').test(sql));
    const childTablePosition = statements.findIndex((sql) =>
      new RegExp(`^CREATE TABLE IF NOT EXISTS ${childTable} \\(`, 'i').test(sql));
    assert.ok(parentTablePosition >= 0, parentTable);
    assert.ok(parentIndexPosition > parentTablePosition, parentIndex);
    assert.ok(childTablePosition > parentIndexPosition, `${childTable} must follow ${parentIndex}`);
  }
});

test('T81 structured store preserves plan credit fields and all credit rows across a SQLite restart', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 't81-credit-persistence-'));
  const databaseFile = path.join(directory, 'foundation.sqlite');
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const timestamp = '2026-08-01T00:00:00.000Z';
  let database = openFoundationDatabase(databaseFile);
  let repository = new StructuredStoreRepository(database);
  const store = createInitialStore();
  const organizationId = store.organizations[0].id;
  const enterpriseId = store.enterprises[0].id;
  const actorUserId = store.users.find((item) => item.organizationId === organizationId)?.id;
  store.platformPlans.push({
    id: 'plan_t81', name: 'T81', target: 'organization', enabledAgentIds: [],
    workflowIds: [], knowledgeCollectionIds: [],
    customerLimit: 5, monthlyPriceCents: 0, aiCallQuotaMonthly: 0,
    cycleCredits: 1000, cycleRollover: false, staffLimit: 100, enterpriseLimit: 5,
    currency: 'CNY', billingCycle: 'monthly', status: 'active',
    createdBy: actorUserId, updatedBy: actorUserId, createdAt: timestamp, updatedAt: timestamp
  });
  store.tenantPlanBindings.push({
    id: 'binding_t81', organizationId, planId: 'plan_t81', status: 'active',
    billingStatus: 'active', billingEffectiveAt: timestamp, billingAnchorAt: timestamp,
    billingTimeZone: 'Asia/Shanghai', startedAt: timestamp, renewalAt: null,
    createdAt: timestamp, updatedAt: timestamp, updatedBy: actorUserId
  });
  store.taxTasks.push({
    id: 'task_t81_provider', organizationId, enterpriseId, type: 'risk', title: '本地测试任务',
    summary: '', status: 'pending', statusLabel: '待处理', source: 'local_test', sourceMessage: '',
    createdBy: actorUserId, reviewedBy: null, reviewedAt: null,
    idempotencyKey: 't81:persistence:task', version: 1, createdAt: timestamp, updatedAt: timestamp
  });
  store.tenantCreditPeriods.push({
    id: 'period_t81', organizationId, planId: 'plan_t81', periodIndex: 0, anchorDay: 1,
    startsAt: timestamp, endsAt: '2026-09-01T00:00:00.000Z', status: 'active',
    createdAt: timestamp, updatedAt: timestamp
  });
  store.tenantCreditBatches.push({
    id: 'batch_t81', organizationId, periodId: 'period_t81', source: 'cycle',
    idempotencyKey: `cycle:${organizationId}:${timestamp}`, grantedCredits: 1000,
    requestFingerprint: '', requestedExpiresAt: null, status: 'active',
    reversedCredits: 0, reversalReservedCredits: 0, reversalReason: '', reversedAt: null, reversedBy: null,
    remainingCredits: 999, reservedCredits: 1, effectiveAt: timestamp,
    expiresAt: '2026-09-01T00:00:00.000Z', reason: 'periodic_plan_grant',
    createdBy: 'system', createdAt: timestamp, updatedAt: timestamp
  });
  store.tenantCreditUserLimits.push({
    id: 'limit_t81', organizationId, userId: actorUserId, limit: 100, status: 'active',
    updatedBy: actorUserId, createdAt: timestamp, updatedAt: timestamp
  });
  store.tenantCreditReservations.push({
    id: 'reservation_t81', organizationId, enterpriseId, periodId: 'period_t81',
    rootTaskId: 'root_t81', linkedTaskId: 'task_t81_provider', actorUserId,
    idempotencyKey: 't81:persistence:reservation', taskCreatedAt: timestamp,
    credits: 1, status: 'consumed', attemptCount: 2,
    allocations: [{ batchId: 'batch_t81', credits: 1 }], reason: 'completed',
    createdAt: timestamp, updatedAt: timestamp
  });
  store.tenantCreditLedger.push({
    id: 'ledger_t81', organizationId, enterpriseId, periodId: 'period_t81',
    batchId: 'batch_t81', reservationId: 'reservation_t81', rootTaskId: 'root_t81',
    action: 'consumed', credits: 1, actorUserId, resourceType: 'root_task',
    resourceId: 'root_t81', reason: 'completed', createdAt: timestamp
  });
  store.externalProviderCostRecords.push({
    id: 'provider_cost_t81', organizationId, enterpriseId, taskId: 'task_t81_provider',
    provider: 'local_mock', capability: 'ocr', outcome: 'succeeded', units: 1,
    costMicros: 1234, fallbackResult: '', createdBy: actorUserId, createdAt: timestamp
  });

  repository.saveStore(store, { expectedRevision: 0 });
  database.close();
  database = openFoundationDatabase(databaseFile);
  repository = new StructuredStoreRepository(database);
  try {
    const reloaded = normalizeStore(repository.loadStore());
    assert.deepEqual(reloaded.platformPlans.find((item) => item.id === 'plan_t81'), store.platformPlans.at(-1));
    assert.deepEqual(reloaded.tenantPlanBindings.find((item) => item.id === 'binding_t81'), store.tenantPlanBindings.at(-1));
    for (const [collection, id] of [
      ['tenantCreditPeriods', 'period_t81'],
      ['tenantCreditBatches', 'batch_t81'],
      ['tenantCreditUserLimits', 'limit_t81'],
      ['tenantCreditReservations', 'reservation_t81'],
      ['tenantCreditLedger', 'ledger_t81'],
      ['externalProviderCostRecords', 'provider_cost_t81']
    ]) {
      assert.deepEqual(reloaded[collection].find((item) => item.id === id), store[collection].find((item) => item.id === id), collection);
    }
  } finally {
    database.close();
  }
});

test('T81 postgres platform repository maps the credit control plane without loading customer facts', async () => {
  const queries = [];
  const repository = new PostgresPlatformRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    if (/FROM platform_plans/.test(text)) return { rows: [postgresPlanRow()] };
    if (/FROM tenant_plan_bindings/.test(text)) return { rows: [postgresBindingRow()] };
    if (/FROM tenant_credit_periods/.test(text)) return { rows: [postgresPeriodRow()] };
    if (/FROM tenant_credit_batches/.test(text)) return { rows: [postgresBatchRow()] };
    if (/FROM tenant_credit_user_limits/.test(text)) return { rows: [postgresUserLimitRow()] };
    if (/FROM tenant_credit_reservations/.test(text)) return { rows: [postgresReservationRow()] };
    if (/FROM tenant_credit_ledger/.test(text)) return { rows: [postgresLedgerRow()] };
    if (/FROM external_provider_cost_records/.test(text)) return { rows: [postgresProviderCostRow()] };
    return { rows: [] };
  }));

  const store = await repository.loadControlPlane();

  assert.equal(store.platformPlans[0].cycleCredits, 1000);
  assert.deepEqual(store.platformPlans[0].workflowIds, ['invoice_application_review']);
  assert.deepEqual(store.platformPlans[0].knowledgeCollectionIds, ['platform-common-knowledge-v1']);
  assert.equal(store.platformPlans[0].cycleRollover, false);
  assert.equal(store.tenantPlanBindings[0].billingStatus, 'active');
  assert.equal(store.tenantCreditPeriods[0].id, 'period_t81');
  assert.equal(store.tenantCreditBatches[0].remainingCredits, 999);
  assert.equal(store.tenantCreditUserLimits[0].limit, 100);
  assert.deepEqual(store.tenantCreditReservations[0].allocations, [{ batchId: 'batch_t81', credits: 1 }]);
  assert.equal(store.tenantCreditReservations[0].attemptCount, 2);
  assert.equal(store.tenantCreditLedger[0].action, 'consumed');
  assert.equal(store.externalProviderCostRecords[0].costMicros, 1234);
  const sql = queries.map((item) => item.text).join('\n');
  assert.doesNotMatch(sql, /messages|accounting_ledger_entries/);
});

test('T81 postgres platform repository persists changed credit rows incrementally', async () => {
  const queries = [];
  const repository = new PostgresPlatformRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    return { rowCount: 1, rows: [] };
  }));
  const before = emptyControlPlane();
  const after = structuredClone(before);
  after.platformPlans.push(mapPlanFixture());
  after.tenantPlanBindings.push(mapBindingFixture());
  after.tenantCreditPeriods.push(mapPeriodFixture());
  after.tenantCreditBatches.push(mapBatchFixture());
  after.tenantCreditUserLimits.push(mapUserLimitFixture());
  after.tenantCreditReservations.push(mapReservationFixture());
  after.tenantCreditLedger.push(mapLedgerFixture());
  after.externalProviderCostRecords.push(mapProviderCostFixture());

  await repository.persistControlPlane(before, after);

  const sql = queries.map((item) => item.text).join('\n');
  for (const table of [
    'platform_plans', 'tenant_plan_bindings', 'tenant_credit_periods',
    'tenant_credit_batches', 'tenant_credit_user_limits',
    'tenant_credit_reservations', 'tenant_credit_ledger',
    'external_provider_cost_records'
  ]) assert.match(sql, new RegExp(`INSERT INTO ${table}\\b`), table);
  assert.doesNotMatch(sql, /DELETE FROM/);
});

test('T81 postgres task repository loads tenant credit state inside trusted task scope', async () => {
  const queries = [];
  const repository = new PostgresTaskOsRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    if (/SELECT task\.\* FROM tax_tasks task/.test(text)) return { rows: [postgresTaskRow()] };
    if (/FROM platform_plans/.test(text)) return { rows: [postgresPlanRow()] };
    if (/FROM tenant_plan_bindings/.test(text)) return { rows: [postgresBindingRow()] };
    if (/FROM tenant_credit_periods/.test(text)) return { rows: [postgresPeriodRow()] };
    if (/FROM tenant_credit_batches/.test(text)) return { rows: [postgresBatchRow()] };
    if (/FROM tenant_credit_user_limits/.test(text)) return { rows: [postgresUserLimitRow()] };
    if (/FROM tenant_credit_reservations/.test(text)) return { rows: [postgresReservationRow()] };
    if (/FROM tenant_credit_ledger/.test(text)) return { rows: [postgresLedgerRow()] };
    if (/FROM external_provider_cost_records/.test(text)) return { rows: [postgresProviderCostRow()] };
    return { rows: [] };
  }));

  const store = await repository.loadMutationStore({
    actorId: 'admin_a', organizationId: 'org_a', roles: ['organization_admin']
  }, 'task_t81');

  assert.equal(store.platformPlans[0].cycleCredits, 1000);
  assert.equal(store.tenantPlanBindings[0].billingStatus, 'active');
  assert.equal(store.tenantCreditBatches[0].requestFingerprint, '');
  assert.equal(store.tenantCreditReservations[0].taskCreatedAt, '2026-08-01T00:00:00.000Z');
  assert.equal(store.tenantCreditReservations[0].attemptCount, 2);
  assert.equal(store.tenantCreditLedger[0].id, 'ledger_t81');
  assert.equal(store.externalProviderCostRecords[0].id, 'provider_cost_t81');
  const creditQueries = queries.filter((item) => /tenant_credit|external_provider_cost/.test(item.text));
  assert.equal(creditQueries.every((item) => item.values?.[0] === 'org_a'), true);
  const correctnessQueries = queries.filter((item) =>
    /FROM tenant_credit_(?:periods|batches|reservations)\b/.test(item.text));
  assert.equal(
    correctnessQueries.every((item) => !/\bLIMIT\b/.test(item.text)),
    true,
    'billing correctness state must never be silently truncated'
  );
});

test('T81 postgres platform repository exposes a tenant-scoped credit aggregate for native endpoints', async () => {
  const queries = [];
  const repository = new PostgresPlatformRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    if (/FROM organizations/.test(text)) return { rows: [{ id: 'org_a', name: 'A', status: 'active' }] };
    if (/FROM enterprises/.test(text)) return { rows: [{ id: 'ent_a', organization_id: 'org_a', name: 'A企业', status: 'active' }] };
    if (/FROM users/.test(text)) return { rows: [{ id: 'user_a', organization_id: 'org_a', username: 'user', display_name: 'User', status: 'active', roles: ['finance_operator'], metadata: '{}' }] };
    if (/FROM platform_plans/.test(text)) return { rows: [postgresPlanRow()] };
    if (/FROM tenant_plan_bindings/.test(text)) return { rows: [postgresBindingRow()] };
    if (/FROM tenant_credit_periods/.test(text)) return { rows: [postgresPeriodRow()] };
    if (/FROM tenant_credit_batches/.test(text)) return { rows: [postgresBatchRow()] };
    if (/FROM tenant_credit_user_limits/.test(text)) return { rows: [postgresUserLimitRow()] };
    if (/FROM tenant_credit_reservations/.test(text)) return { rows: [postgresReservationRow()] };
    if (/FROM tenant_credit_ledger/.test(text)) return { rows: [postgresLedgerRow()] };
    if (/FROM external_provider_cost_records/.test(text)) return { rows: [postgresProviderCostRow()] };
    return { rows: [] };
  }));

  const store = await repository.loadTenantCredits('org_a');

  assert.equal(store.organizations[0].id, 'org_a');
  assert.equal(store.enterprises[0].organizationId, 'org_a');
  assert.equal(store.users[0].organizationId, 'org_a');
  assert.equal(store.tenantCreditBatches[0].id, 'batch_t81');
  const sql = queries.map((item) => item.text).join('\n');
  assert.match(sql, /set_config\('app\.tenant_id', \$1, true\)/);
  assert.match(sql, /set_config\('app\.current_organization_id', \$1, true\)/);
  assert.doesNotMatch(sql, /password_hash/);
  assert.equal(queries.filter((item) => /tenant_credit|external_provider_cost/.test(item.text)).every((item) => item.values?.[0] === 'org_a'), true);
  const correctnessQueries = queries.filter((item) =>
    /FROM tenant_credit_(?:periods|batches|reservations)\b/.test(item.text));
  assert.equal(
    correctnessQueries.every((item) => !/\bLIMIT\b/.test(item.text)),
    true,
    'billing correctness state must never be silently truncated'
  );
});

test('T81 native postgres credit persistence locks the tenant and batches before optimistic updates', async () => {
  const queries = [];
  const repository = new PostgresPlatformRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    return { rowCount: 1, rows: [] };
  }));
  const before = mutationStoreFixture();
  before.auditLogs = [];
  const after = structuredClone(before);
  after.tenantCreditBatches[0].remainingCredits = 999;
  after.tenantCreditBatches[0].updatedAt = '2026-08-01T00:01:00.000Z';
  after.tenantCreditReservations.push(mapReservationFixture());
  after.tenantCreditLedger.push(mapLedgerFixture());

  await repository.persistTenantCredits(before, after);

  const sql = queries.map((item) => item.text).join('\n');
  assert.match(sql, /pg_advisory_xact_lock\(hashtext\(\$1\)\)/);
  assert.match(sql, /FROM tenant_credit_batches[\s\S]*FOR UPDATE/);
  assert.match(sql, /UPDATE tenant_credit_batches/);
  assert.match(sql, /INSERT INTO tenant_credit_reservations/);
  assert.match(sql, /tenant_credit_reservations \([^)]*attempt_count/);
  assert.equal(queries.at(-1).text, 'COMMIT');
});

test('T81 postgres task mutation updates balances and appends reservation, ledger and provider cost atomically', async () => {
  const queries = [];
  const repository = new PostgresTaskOsRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    return { rowCount: 1, rows: [] };
  }));
  const before = mutationStoreFixture();
  const after = structuredClone(before);
  after.taxTasks[0].version = 2;
  after.taxTasks[0].updatedAt = '2026-08-01T00:01:00.000Z';
  after.tenantCreditBatches[0].remainingCredits = 999;
  after.tenantCreditBatches[0].reservedCredits = 0;
  after.tenantCreditBatches[0].updatedAt = '2026-08-01T00:01:00.000Z';
  after.tenantCreditReservations.push(mapReservationFixture());
  after.tenantCreditLedger.push(mapLedgerFixture());
  after.externalProviderCostRecords.push(mapProviderCostFixture());

  await repository.persistMutation(before, after);

  const sql = queries.map((item) => item.text).join('\n');
  assert.equal(queries[0].text, 'BEGIN');
  assert.match(sql, /UPDATE tenant_credit_batches[\s\S]*remaining_credits=\$14[\s\S]*reserved_credits=\$15/);
  assert.match(sql, /INSERT INTO tenant_credit_reservations/);
  assert.match(sql, /tenant_credit_reservations \([^)]*attempt_count/);
  assert.match(sql, /INSERT INTO tenant_credit_ledger/);
  assert.match(sql, /INSERT INTO external_provider_cost_records/);
  assert.equal(queries.at(-1).text, 'COMMIT');
});

test('T81 native postgres credit loads keep recent provider rows but use SQL aggregate for the exact total', async () => {
  const recentRows = Array.from({ length: 5000 }, (_, index) => ({
    ...postgresProviderCostRow(),
    id: `provider_recent_${index}`,
    cost_micros: 1
  }));
  const queries = [];
  const repository = new PostgresPlatformRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    if (/SUM\(cost_micros\)/.test(text)) return { rows: [{ total_cost_micros: '6001' }] };
    if (/FROM organizations/.test(text)) return { rows: [{ id: 'org_a', name: 'A', status: 'active' }] };
    if (/FROM enterprises/.test(text)) return { rows: [{ id: 'ent_a', organization_id: 'org_a', name: 'A企业', status: 'active' }] };
    if (/FROM users/.test(text)) return { rows: [{ id: 'user_a', organization_id: 'org_a', username: 'user', display_name: 'User', status: 'active', roles: ['finance_operator'], metadata: '{}' }] };
    if (/FROM platform_plans/.test(text)) return { rows: [postgresPlanRow()] };
    if (/FROM tenant_plan_bindings/.test(text)) return { rows: [postgresBindingRow()] };
    if (/FROM tenant_credit_periods/.test(text)) return { rows: [postgresPeriodRow()] };
    if (/FROM tenant_credit_batches/.test(text)) return { rows: [postgresBatchRow()] };
    if (/FROM tenant_credit_user_limits/.test(text)) return { rows: [postgresUserLimitRow()] };
    if (/FROM tenant_credit_reservations/.test(text)) return { rows: [postgresReservationRow()] };
    if (/FROM tenant_credit_ledger/.test(text)) return { rows: [postgresLedgerRow()] };
    if (/FROM external_provider_cost_records/.test(text)) return { rows: recentRows };
    return { rows: [] };
  }));

  const store = await repository.loadTenantCredits('org_a');
  const summary = getTenantCreditSummary(store, {
    organizationId: 'platform_org', actorUserId: 'platform_admin', roles: ['system_admin']
  }, { organizationId: 'org_a', now: '2026-08-01T00:00:00.000Z' });

  assert.equal(store.externalProviderCostRecords.length, 5000);
  assert.equal(store.providerCostMicrosTotal, 6001);
  assert.equal(summary.providerCostMicros, 6001);
  assert.equal(queries.filter((item) => /SUM\(cost_micros\)/.test(item.text)).length, 1);
});

test('T81 both postgres repositories persist reservation attempt count on insert and optimistic update', async () => {
  for (const Repository of [PostgresPlatformRepository, PostgresTaskOsRepository]) {
    const queries = [];
    const repository = new Repository(fakePool(async (text, values) => {
      queries.push({ text, values });
      return { rowCount: 1, rows: [] };
    }));
    const before = mutationStoreFixture();
    before.tenantCreditReservations.push(mapReservationFixture());
    const after = structuredClone(before);
    after.tenantCreditReservations[0].attemptCount = 3;
    after.tenantCreditReservations[0].status = 'reserved';
    after.tenantCreditReservations[0].linkedTaskId = null;
    after.tenantCreditReservations[0].reason = 'safe_retry_reserved';
    after.tenantCreditReservations[0].updatedAt = '2026-08-01T00:02:00.000Z';

    if (Repository === PostgresPlatformRepository) {
      await repository.persistTenantCredits(before, after);
    } else {
      after.taxTasks[0].version = 2;
      after.taxTasks[0].updatedAt = '2026-08-01T00:02:00.000Z';
      await repository.persistMutation(before, after);
    }

    const update = queries.find((item) => /UPDATE tenant_credit_reservations/.test(item.text));
    assert.ok(update, Repository.name);
    assert.match(update.text, /attempt_count=/, Repository.name);
    assert.equal(update.values.includes(3), true, Repository.name);
  }
});

function fakePool(query) {
  return {
    async connect() {
      return { query, release() {} };
    }
  };
}

function applyMigrationRange(database, maximumVersion) {
  database.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL,
      checksum TEXT NOT NULL
    );
  `);
  const insert = database.prepare(`
    INSERT INTO schema_migrations (version,name,applied_at,checksum) VALUES (?,?,?,?)
  `);
  for (const migration of FOUNDATION_MIGRATIONS.filter((item) => item.version <= maximumVersion)) {
    if (migration.disableForeignKeys) database.exec('PRAGMA foreign_keys = OFF');
    try {
      database.exec(migration.sql);
      insert.run(migration.version, migration.name, new Date().toISOString(), migration.checksum);
    } finally {
      if (migration.disableForeignKeys) database.exec('PRAGMA foreign_keys = ON');
    }
  }
}

function emptyControlPlane() {
  return {
    organizations: [], users: [], platformPlans: [], tenantPlanBindings: [],
    tenantCreditPeriods: [], tenantCreditBatches: [], tenantCreditUserLimits: [],
    tenantCreditReservations: [], tenantCreditLedger: [], externalProviderCostRecords: [],
    tenantBranding: [], tenantAgentConfigs: [], platformBillingRecords: [], platformImportJobs: [],
    auditLogs: [], settings: {}, settingsVersion: null, settingsOwnerOrganizationId: ''
  };
}

function mutationStoreFixture() {
  return {
    targetTaskId: 'task_t81',
    organizations: [], enterprises: [], users: [], userEnterpriseAccess: [], sessions: [],
    onboardingEvents: [], taxTasks: [mapTaskFixture()], taxTaskEvents: [],
    businessObjects: [], businessObjectEvents: [], businessCases: [], businessCaseEvents: [],
    businessInsights: [], businessAlerts: [], efficiencyEvents: [], executionEvidenceRecords: [],
    idempotencyRecords: [], chatAttachments: [], auditLogs: [],
    platformPlans: [mapPlanFixture()], tenantPlanBindings: [mapBindingFixture()],
    tenantCreditPeriods: [mapPeriodFixture()], tenantCreditBatches: [{ ...mapBatchFixture(), remainingCredits: 1000, reservedCredits: 0 }],
    tenantCreditUserLimits: [mapUserLimitFixture()], tenantCreditReservations: [], tenantCreditLedger: [],
    externalProviderCostRecords: []
  };
}

function mapTaskFixture() {
  return {
    id: 'task_t81', organizationId: 'org_a', enterpriseId: 'ent_a', type: 'risk',
    title: '本地测试任务', summary: '', status: 'pending', statusLabel: '待处理',
    source: 'local_test', sourceMessage: '', createdBy: 'user_a', reviewedBy: null,
    reviewedAt: null, idempotencyKey: 'task:t81', version: 1,
    stateModelVersion: 'legacy', stateProjectionStatus: 'legacy_unverified',
    createdAt: '2026-08-01T00:00:00.000Z', updatedAt: '2026-08-01T00:00:00.000Z'
  };
}

function mapPlanFixture() {
  return {
    id: 'plan_t81', name: 'T81', target: 'organization', enabledAgentIds: [],
    workflowIds: ['invoice_application_review'],
    knowledgeCollectionIds: ['platform-common-knowledge-v1'],
    customerLimit: 5, monthlyPriceCents: 0, aiCallQuotaMonthly: 0,
    cycleCredits: 1000, cycleRollover: false, staffLimit: 100, enterpriseLimit: 5,
    currency: 'CNY', billingCycle: 'monthly', status: 'active',
    createdBy: 'system_a', updatedBy: 'system_a', createdAt: '2026-08-01T00:00:00.000Z',
    updatedAt: '2026-08-01T00:00:00.000Z'
  };
}
function mapBindingFixture() {
  return {
    id: 'binding_t81', organizationId: 'org_a', planId: 'plan_t81', status: 'active',
    billingStatus: 'active', billingEffectiveAt: '2026-08-01T00:00:00.000Z',
    billingAnchorAt: '2026-08-01T00:00:00.000Z', billingTimeZone: 'Asia/Shanghai',
    startedAt: '2026-08-01T00:00:00.000Z', renewalAt: null,
    createdAt: '2026-08-01T00:00:00.000Z', updatedAt: '2026-08-01T00:00:00.000Z', updatedBy: 'system_a'
  };
}
function mapPeriodFixture() {
  return {
    id: 'period_t81', organizationId: 'org_a', planId: 'plan_t81', periodIndex: 0,
    anchorDay: 1, startsAt: '2026-08-01T00:00:00.000Z', endsAt: '2026-09-01T00:00:00.000Z',
    status: 'active', createdAt: '2026-08-01T00:00:00.000Z', updatedAt: '2026-08-01T00:00:00.000Z'
  };
}
function mapBatchFixture() {
  return {
    id: 'batch_t81', organizationId: 'org_a', periodId: 'period_t81', source: 'cycle',
    idempotencyKey: 'cycle:org_a:2026-08-01', grantedCredits: 1000, remainingCredits: 999,
    requestFingerprint: '', requestedExpiresAt: null,
    status: 'active', reversedCredits: 0, reversalReservedCredits: 0,
    reversalReason: '', reversedAt: null, reversedBy: null,
    reservedCredits: 1, effectiveAt: '2026-08-01T00:00:00.000Z',
    expiresAt: '2026-09-01T00:00:00.000Z', reason: 'periodic_plan_grant', createdBy: 'system',
    createdAt: '2026-08-01T00:00:00.000Z', updatedAt: '2026-08-01T00:00:00.000Z'
  };
}
function mapUserLimitFixture() {
  return {
    id: 'limit_t81', organizationId: 'org_a', userId: 'user_a', limit: 100,
    status: 'active', updatedBy: 'admin_a', createdAt: '2026-08-01T00:00:00.000Z',
    updatedAt: '2026-08-01T00:00:00.000Z'
  };
}
function mapReservationFixture() {
  return {
    id: 'reservation_t81', organizationId: 'org_a', enterpriseId: 'ent_a',
    periodId: 'period_t81', rootTaskId: 'root_t81', linkedTaskId: 'task_t81', actorUserId: 'user_a',
    idempotencyKey: 'reserve:t81', taskCreatedAt: '2026-08-01T00:00:00.000Z', credits: 1, status: 'consumed',
    attemptCount: 2, allocations: [{ batchId: 'batch_t81', credits: 1 }], reason: 'completed',
    createdAt: '2026-08-01T00:00:00.000Z', updatedAt: '2026-08-01T00:00:00.000Z'
  };
}
function mapLedgerFixture() {
  return {
    id: 'ledger_t81', organizationId: 'org_a', enterpriseId: 'ent_a', periodId: 'period_t81',
    batchId: 'batch_t81', reservationId: 'reservation_t81', rootTaskId: 'root_t81', action: 'consumed',
    credits: 1, actorUserId: 'user_a', resourceType: 'root_task', resourceId: 'root_t81',
    reason: 'completed', createdAt: '2026-08-01T00:00:00.000Z'
  };
}
function mapProviderCostFixture() {
  return {
    id: 'provider_cost_t81', organizationId: 'org_a', enterpriseId: 'ent_a', taskId: 'task_t81',
    provider: 'local_mock', capability: 'ocr', outcome: 'succeeded', units: 1, costMicros: 1234,
    fallbackResult: '', createdBy: 'user_a', createdAt: '2026-08-01T00:00:00.000Z'
  };
}

function postgresPlanRow() { return snake(mapPlanFixture()); }
function postgresBindingRow() { return snake(mapBindingFixture()); }
function postgresPeriodRow() { return snake(mapPeriodFixture()); }
function postgresBatchRow() { return snake(mapBatchFixture()); }
function postgresUserLimitRow() { const row = snake(mapUserLimitFixture()); row.credit_limit = row.limit; delete row.limit; return row; }
function postgresReservationRow() { const row = snake(mapReservationFixture()); row.allocations_json = row.allocations; delete row.allocations; return row; }
function postgresLedgerRow() { return snake(mapLedgerFixture()); }
function postgresProviderCostRow() { return snake(mapProviderCostFixture()); }
function postgresTaskRow() { return snake(mapTaskFixture()); }
function snake(value) {
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [
    key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`),
    key === 'enabledAgentIds' || key === 'allocations' ? JSON.stringify(item) : item
  ]));
}
