import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { applyMigrations } from './db/connection.js';
import { createPostgresPool, getPostgresConfig, hasPostgresConnectionConfig } from './db/postgres.js';
import { applyPostgresMigrations } from './db/postgres-schema.js';
import {
  buildPostgresColumnReconciliationStatements,
  buildPostgresFinalSchemaStatements,
  buildPostgresRlsStatements,
  buildPostgresTenantIntegrityStatements,
  createSqliteFinalSchemaSnapshot,
  getPostgresRlsPolicyName,
  getPostgresRlsTables,
  reconcilePostgresAccountSecurityPolicy,
  reconcilePostgresOrganizationOwners,
  seedPostgresRbacCatalog
} from './db/postgres-schema.js';
import { FOUNDATION_MIGRATIONS, FOUNDATION_SCHEMA_VERSION } from './db/schema.js';

test('postgres final schema mirrors sqlite v19 tables and indexes', () => {
  const sqliteSnapshot = createSqliteFinalSchemaSnapshot();
  const postgresSql = buildPostgresFinalSchemaStatements().join('\n');
  const sqliteTables = sqliteSnapshot.filter((row) => row.type === 'table' && row.name !== 'schema_migrations');
  const sqliteIndexes = sqliteSnapshot.filter((row) => row.type === 'index');

  for (const table of sqliteTables) {
    assert.ok(postgresSql.includes(`CREATE TABLE IF NOT EXISTS ${table.name} (`), table.name);
  }
  for (const index of sqliteIndexes) {
    assert.match(postgresSql, new RegExp(`CREATE (?:UNIQUE )?INDEX IF NOT EXISTS ${index.name}\\b`), index.name);
  }

  assert.equal(FOUNDATION_MIGRATIONS.length, FOUNDATION_SCHEMA_VERSION);
});

test('postgres final schema includes v10 through v19 final-state changes', () => {
  const statements = buildPostgresFinalSchemaStatements();
  const knowledgeProfile = statementFor(statements, 'knowledge_entry_profiles');
  assert.match(knowledgeProfile, /category TEXT NOT NULL DEFAULT ''/);
  assert.match(knowledgeProfile, /scope TEXT NOT NULL DEFAULT 'tenant'/);

  const taxTasks = statementFor(statements, 'tax_tasks');
  assert.match(taxTasks, /type TEXT NOT NULL,/);
  assert.match(taxTasks, /status TEXT NOT NULL,/);
  assert.doesNotMatch(taxTasks, /type TEXT NOT NULL CHECK/);
  assert.doesNotMatch(taxTasks, /status TEXT NOT NULL CHECK/);

  const efficiencyEvents = statementFor(statements, 'efficiency_events');
  assert.match(efficiencyEvents, /tenant_id TEXT NOT NULL/);
  assert.match(efficiencyEvents, /event_type TEXT NOT NULL CHECK/);
  assert.match(efficiencyEvents, /payload_json TEXT NOT NULL DEFAULT '{}'/);

  const taskQueueJobs = statementFor(statements, 'task_queue_jobs');
  assert.match(taskQueueJobs, /organization_id TEXT NOT NULL/);
  assert.match(taskQueueJobs, /status TEXT NOT NULL CHECK/);
  assert.match(taskQueueJobs, /attempt_count INTEGER NOT NULL DEFAULT 0/);
  assert.match(taskQueueJobs, /UNIQUE \(organization_id, enterprise_id, job_type, idempotency_key\)/);

  const platformPlans = statementFor(statements, 'platform_plans');
  assert.match(platformPlans, /enabled_agent_ids TEXT NOT NULL DEFAULT '\[\]'/);
  assert.match(platformPlans, /monthly_price_cents INTEGER NOT NULL DEFAULT 0/);
  assert.match(platformPlans, /ai_call_quota_monthly INTEGER NOT NULL DEFAULT 0/);

  const tenantBranding = statementFor(statements, 'tenant_branding');
  assert.match(tenantBranding, /organization_id TEXT NOT NULL/);
  assert.match(tenantBranding, /logo_asset_ref TEXT NOT NULL DEFAULT ''/);

  const tenantAgentConfigs = statementFor(statements, 'tenant_agent_configs');
  assert.match(tenantAgentConfigs, /knowledge_base_ids TEXT NOT NULL DEFAULT '\[\]'/);
  assert.match(tenantAgentConfigs, /knowledge_base_reindex_required INTEGER NOT NULL DEFAULT 0/);
  assert.match(tenantAgentConfigs, /knowledge_base_reindex_reason TEXT NOT NULL DEFAULT ''/);

  const platformImportJobs = statementFor(statements, 'platform_import_jobs');
  assert.match(platformImportJobs, /connector_id TEXT NOT NULL/);
  assert.match(platformImportJobs, /payload_summary TEXT NOT NULL DEFAULT '{}'/);

  const periodClosings = statementFor(statements, 'bookkeeping_period_closings');
  assert.match(periodClosings, /period TEXT NOT NULL/);
  assert.match(periodClosings, /checks_json TEXT NOT NULL DEFAULT '\[\]'/);
  assert.match(periodClosings, /UNIQUE \(organization_id, enterprise_id, period\)/);

  const executionEvidence = statementFor(statements, 'execution_evidence_records');
  assert.match(executionEvidence, /task_id TEXT NOT NULL/);
  assert.match(executionEvidence, /execution_mode TEXT NOT NULL CHECK \(execution_mode IN \('manual_external'\)\)/);
  assert.match(executionEvidence, /evidence_source TEXT NOT NULL DEFAULT 'manual_attestation'/);
  assert.match(executionEvidence, /provider_verified INTEGER NOT NULL DEFAULT 0/);
  assert.match(executionEvidence, /business_result TEXT NOT NULL CHECK \(business_result IN \('draft', 'succeeded', 'failed', 'unknown'\)\)/);
  assert.match(executionEvidence, /receipt_summary TEXT NOT NULL DEFAULT '{}'/);
  assert.match(executionEvidence, /receipt_file_refs TEXT NOT NULL DEFAULT '\[\]'/);
  assert.match(executionEvidence, /UNIQUE \(organization_id, enterprise_id, idempotency_key\)/);

  const businessObjects = statementFor(statements, 'business_objects');
  assert.match(businessObjects, /customer_confirming/);
  assert.match(businessObjects, /customer_confirmed/);
  assert.match(businessObjects, /customer_disputed/);

  const businessCases = statementFor(statements, 'business_cases');
  assert.match(businessCases, /source_task_id TEXT NOT NULL/);
  assert.match(businessCases, /business_object_id TEXT/);
  assert.match(businessCases, /draft_reviewing/);
  assert.match(businessCases, /provider_executing/);
  assert.match(businessCases, /customer_confirmed/);

  const businessCaseEvents = statementFor(statements, 'business_case_events');
  assert.match(businessCaseEvents, /business_case_id TEXT NOT NULL/);
  assert.match(businessCaseEvents, /detail_json TEXT NOT NULL DEFAULT '{}'/);
});

test('postgres migration reconciliation adds missing ALTER TABLE columns idempotently', () => {
  const statements = buildPostgresColumnReconciliationStatements().join('\n');
  assert.match(statements, /ALTER TABLE platform_plans ADD COLUMN IF NOT EXISTS ai_call_quota_monthly INTEGER NOT NULL DEFAULT 0/);
  assert.match(statements, /ALTER TABLE tenant_agent_configs ADD COLUMN IF NOT EXISTS knowledge_base_reindex_required INTEGER NOT NULL DEFAULT 0/);
  assert.match(statements, /ALTER TABLE tenant_agent_configs ADD COLUMN IF NOT EXISTS knowledge_base_reindex_reason TEXT NOT NULL DEFAULT ''/);
  assert.match(statements, /ALTER TABLE tenant_agent_configs ADD COLUMN IF NOT EXISTS knowledge_base_reindex_at TEXT/);
  assert.match(statements, /DROP CONSTRAINT IF EXISTS business_objects_status_check/);
  assert.match(statements, /ADD CONSTRAINT business_objects_status_check CHECK/);
  assert.match(statements, /customer_confirmed/);
  assert.match(statements, /DROP CONSTRAINT IF EXISTS business_objects_type_check/);
  assert.match(statements, /ADD CONSTRAINT business_objects_type_check CHECK/);
  assert.match(statements, /DROP CONSTRAINT IF EXISTS business_cases_business_type_check/);
  assert.match(statements, /ADD CONSTRAINT business_cases_business_type_check CHECK/);
  assert.match(statements, /customer_acceptance/);
  assert.match(statements, /monthly_service/);
  assert.match(statements, /employee_transfer/);
  assert.match(statements, /customer_pause/);
  assert.match(statements, /DROP CONSTRAINT IF EXISTS bookkeeping_documents_status_check/);
  assert.match(statements, /ADD CONSTRAINT bookkeeping_documents_status_check CHECK/);
  assert.match(statements, /ocr_pending_manual/);
  assert.match(statements, /ALTER TABLE execution_evidence_records ADD COLUMN IF NOT EXISTS evidence_source TEXT NOT NULL DEFAULT 'manual_attestation'/);
  assert.match(statements, /ALTER TABLE execution_evidence_records ADD COLUMN IF NOT EXISTS provider_verified INTEGER NOT NULL DEFAULT 0/);
});

test('postgres final schema includes organization overview query indexes', () => {
  const statements = buildPostgresFinalSchemaStatements().join('\n');
  assert.match(statements, /idx_enterprises_org_updated/);
  assert.match(statements, /idx_business_cases_scope_updated/);
  assert.match(statements, /idx_approvals_org_state_created/);
});

test('T80 workflow execution persistence has immutable identity columns and scoped idempotency index', () => {
  const statements = buildPostgresFinalSchemaStatements();
  const taxTasks = statementFor(statements, 'tax_tasks');
  assert.match(taxTasks, /t80_workflow_id TEXT/);
  assert.match(taxTasks, /t80_agent_id TEXT/);
  assert.match(taxTasks, /t80_business_period TEXT/);
  assert.match(taxTasks, /t80_idempotency_fingerprint TEXT/);
  assert.match(taxTasks, /t80_workflow_state_json TEXT NOT NULL DEFAULT '\{\}'/);
  const sql = statements.join('\n');
  assert.match(
    sql,
    /CREATE UNIQUE INDEX IF NOT EXISTS idx_t80_workflow_execution_idempotency[\s\S]*organization_id,\s*enterprise_id,\s*t80_workflow_id,\s*t80_business_period,\s*idempotency_key/
  );
  const reconciliation = buildPostgresColumnReconciliationStatements().join('\n');
  assert.match(reconciliation, /ALTER TABLE tax_tasks ADD COLUMN IF NOT EXISTS t80_workflow_id TEXT/);
  assert.match(reconciliation, /ALTER TABLE tax_tasks ADD COLUMN IF NOT EXISTS t80_workflow_state_json TEXT NOT NULL DEFAULT '\{\}'/);
});

test('T41 replay records have tenant uniqueness, bounded cleanup indexes and forced RLS', () => {
  const statements = buildPostgresFinalSchemaStatements();
  const replay = statementFor(statements, 'im_webhook_replay_records');
  assert.match(replay, /organization_id TEXT NOT NULL/);
  assert.match(replay, /UNIQUE \(organization_id, platform, event_id_hash\)/);
  assert.match(replay, /UNIQUE \(organization_id, platform, nonce_hash\)/);
  assert.match(replay, /'processing', 'completed', 'failed_safe', 'unknown'/);
  const rls = buildPostgresRlsStatements().join('\n');
  assert.match(rls, /ALTER TABLE "im_webhook_replay_records" FORCE ROW LEVEL SECURITY/);
});

test('postgres forces RLS and permits only explicit transaction-local system scopes', () => {
  const sql = buildPostgresRlsStatements().join('\n');
  assert.match(sql, /FORCE ROW LEVEL SECURITY/);
  assert.match(sql, /app\.system_scope/);
  assert.match(sql, /platform/);
  assert.match(sql, /auth/);
  assert.match(sql, /migration/);
});

test('postgres adds composite tenant foreign keys for scoped references', () => {
  const sql = buildPostgresTenantIntegrityStatements().join('\n');
  const finalSchema = buildPostgresFinalSchemaStatements().join('\n');
  assert.match(sql, /CREATE UNIQUE INDEX IF NOT EXISTS uq_tenant_parent_enterprises/);
  assert.match(sql, /FOREIGN KEY \(organization_id, enterprise_id\)\s+REFERENCES enterprises \(organization_id, id\)/);
  assert.match(sql, /FOREIGN KEY \(organization_id, actor_user_id\)\s+REFERENCES users \(organization_id, id\)/);
  assert.doesNotMatch(
    sql,
    /ADD CONSTRAINT fk_tenant_application_settings_updated_by_users[\s\S]*FOREIGN KEY \(organization_id, updated_by\)/
  );
  assert.match(
    sql,
    /ALTER TABLE application_settings DROP CONSTRAINT IF EXISTS fk_tenant_application_settings_updated_by_users/
  );
  assert.match(
    finalSchema,
    /FOREIGN KEY \(organization_id, enterprise_id, linked_task_id\)\s+REFERENCES tax_tasks\(organization_id, enterprise_id, id\)/
  );
  assert.match(
    finalSchema,
    /FOREIGN KEY \(organization_id, enterprise_id, task_id\)\s+REFERENCES tax_tasks\(organization_id, enterprise_id, id\)/
  );
});

test('postgres migration seeds the complete RBAC catalog idempotently', async () => {
  const queries = [];
  await seedPostgresRbacCatalog({
    async query(text, values) { queries.push({ text, values }); return { rowCount: 1, rows: [] }; }
  }, 'now');
  const sql = queries.map((item) => item.text).join('\n');
  assert.match(sql, /INSERT INTO rbac_roles/);
  assert.match(sql, /INSERT INTO permissions/);
  assert.match(sql, /DELETE FROM role_permissions WHERE role_id=\$1/);
  assert.match(sql, /INSERT INTO role_permissions/);
  assert.equal(queries.some((item) => item.values?.includes('rbac_role_organization_admin')), true);
  assert.equal(queries.some((item) => item.values?.includes('rbac_role_organization_owner')), true);
  assert.equal(queries.some((item) => item.values?.includes('permission_audit.read')), true);
});

test('postgres owner reconciliation keeps one active non-system owner for every organization', async () => {
  const queries = [];
  await reconcilePostgresOrganizationOwners({
    async query(text, values) { queries.push({ text, values }); return { rowCount: 1, rows: [] }; }
  }, 'now');
  const sql = queries.map((item) => item.text).join('\n');
  assert.match(sql, /organization_owner/);
  assert.match(sql, /organization_owner\.reconciled/);
  assert.match(sql, /invalid_or_duplicate_owner_grant/);
  assert.match(sql, /organization_admin/);
  assert.match(sql, /system_admin/);
  assert.match(sql, /ROW_NUMBER\(\) OVER \(/);
  assert.match(sql, /ON CONFLICT \(organization_id, user_id, role_id\) DO NOTHING/);
});

test('postgres security reconciliation removes legacy first-login blocking metadata', async () => {
  const queries = [];
  await reconcilePostgresAccountSecurityPolicy({
    async query(text, values) { queries.push({ text, values }); return { rowCount: 1, rows: [] }; }
  });
  const sql = queries.map((item) => item.text).join('\n');
  assert.match(sql, /UPDATE user_profiles/);
  assert.match(sql, /mustChangePassword/);
  assert.match(sql, /jsonb_build_object\('mustChangePassword', false\)/);
});

test('postgres applied schema matches sqlite v14 columns defaults and foreign keys', async (t) => {
  if (!hasPostgresConnectionConfig(getPostgresConfig())) {
    t.skip('postgres connection is not configured');
    return;
  }

  const sqliteSchema = readSqliteSchema();
  const pool = await createPostgresPool(process.env);
  try {
    if (process.env.POSTGRES_TEST_RESET_SCHEMA === 'true') {
      await pool.query('DROP SCHEMA IF EXISTS public CASCADE');
      await pool.query('CREATE SCHEMA IF NOT EXISTS public');
    }
    await applyPostgresMigrations(pool);
    const pgSchema = await readPostgresSchema(pool);

    assert.deepEqual([...pgSchema.keys()].sort(), [...sqliteSchema.keys()].sort());
    assert.equal(sqliteSchema.size, 98);

    for (const [tableName, sqliteTable] of sqliteSchema) {
      const pgTable = pgSchema.get(tableName);
      assert.ok(pgTable, tableName);
      assert.deepEqual(pgTable.columns.map((column) => column.name), sqliteTable.columns.map((column) => column.name), tableName);
      for (const sqliteColumn of sqliteTable.columns) {
        const pgColumn = pgTable.columns.find((column) => column.name === sqliteColumn.name);
        assert.ok(pgColumn, `${tableName}.${sqliteColumn.name}`);
        assert.equal(pgColumn.type, mapSqliteType(sqliteColumn.type), `${tableName}.${sqliteColumn.name} type`);
        assert.equal(pgColumn.notNull, sqliteColumn.notNull, `${tableName}.${sqliteColumn.name} not null`);
        assert.equal(
          normalizeDefault(pgColumn.defaultValue),
          normalizeDefault(sqliteColumn.defaultValue),
          `${tableName}.${sqliteColumn.name} default`
        );
      }
      for (const foreignKey of sqliteTable.foreignKeys) {
        assert.equal(
          pgTable.foreignKeys.some((candidate) =>
            candidate.column === foreignKey.column &&
            candidate.foreignTable === foreignKey.foreignTable &&
            candidate.foreignColumn === foreignKey.foreignColumn
          ),
          true,
          `${tableName} foreign key ${foreignKey.column}`
        );
      }
    }
  } finally {
    await pool.end();
  }
});

test('postgres business tables enable tenant RLS policies', async (t) => {
  if (!hasPostgresConnectionConfig(getPostgresConfig())) {
    t.skip('postgres connection is not configured');
    return;
  }

  const expectedTables = getPostgresRlsTables();
  const pool = await createPostgresPool(process.env);
  try {
    if (process.env.POSTGRES_TEST_RESET_SCHEMA === 'true') {
      await pool.query('DROP SCHEMA IF EXISTS public CASCADE');
      await pool.query('CREATE SCHEMA IF NOT EXISTS public');
    }
    await applyPostgresMigrations(pool);
    const rlsRows = await pool.query(`
      SELECT relname AS table_name, relrowsecurity, relforcerowsecurity
      FROM pg_class
      JOIN pg_namespace ON pg_namespace.oid = pg_class.relnamespace
      WHERE pg_namespace.nspname = 'public'
        AND relkind = 'r'
    `);
    const policyRows = await pool.query(`
      SELECT tablename, policyname, qual, with_check
      FROM pg_policies
      WHERE schemaname = 'public'
    `);
    for (const table of expectedTables) {
      const rls = rlsRows.rows.find((row) => row.table_name === table.name);
      assert.equal(rls?.relrowsecurity, true, `${table.name} should enable RLS`);
      assert.equal(rls?.relforcerowsecurity, true, `${table.name} should force RLS`);
      const policy = policyRows.rows.find((row) => row.tablename === table.name && row.policyname === getPostgresRlsPolicyName());
      assert.ok(policy, `${table.name} should have tenant policy`);
      assert.match(policy.qual, new RegExp(`${table.tenantColumn}.*current_setting\\('app.tenant_id'::text, true\\)`), `${table.name} USING`);
      assert.match(policy.with_check, new RegExp(`${table.tenantColumn}.*current_setting\\('app.tenant_id'::text, true\\)`), `${table.name} WITH CHECK`);
    }
  } finally {
    await pool.end();
  }
});

test('forced RLS blocks a non-superuser from reading or writing another tenant', async (t) => {
  if (!hasPostgresConnectionConfig(getPostgresConfig())) {
    t.skip('postgres connection is not configured');
    return;
  }
  const admin = await createPostgresPool(process.env);
  const role = 'zhangling_rls_test';
  const password = 'Rls-test-password-9x';
  let application = null;
  try {
    await applyPostgresMigrations(admin);
    await admin.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='${role}') THEN CREATE ROLE ${role} LOGIN PASSWORD '${password}'; END IF; END $$`);
    await admin.query(`ALTER ROLE ${role} WITH NOSUPERUSER NOBYPASSRLS PASSWORD '${password}'`);
    await admin.query(`GRANT USAGE ON SCHEMA public TO ${role}`);
    await admin.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA public TO ${role}`);
    const timestamp = '2026-07-13T00:00:00.000Z';
    await admin.query("INSERT INTO organizations (id,name,status,created_at,updated_at) VALUES ('org_rls_a','A','active',$1,$1),('org_rls_b','B','active',$1,$1) ON CONFLICT (id) DO NOTHING", [timestamp]);
    application = await createPostgresPool({
      POSTGRES_HOST: process.env.POSTGRES_HOST,
      POSTGRES_PORT: process.env.POSTGRES_PORT,
      POSTGRES_DB: process.env.POSTGRES_DB,
      POSTGRES_USER: role,
      POSTGRES_PASSWORD: password,
      POSTGRES_POOL_MAX: '2'
    });
    const client = await application.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.tenant_id','org_rls_a',true)");
      const visible = await client.query("SELECT id FROM organizations WHERE id IN ('org_rls_a','org_rls_b') ORDER BY id");
      assert.deepEqual(visible.rows, [{ id: 'org_rls_a' }]);
      await assert.rejects(
        () => client.query("INSERT INTO enterprises (id,organization_id,name,taxpayer_identifier,status,created_at,updated_at) VALUES ('ent_rls_cross','org_rls_b','cross','FICTIONAL-RLS','active',$1,$1)", [timestamp]),
        (error) => error.code === '42501'
      );
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
  } finally {
    await application?.end();
    await admin.query("DELETE FROM organizations WHERE id IN ('org_rls_a','org_rls_b')");
    await admin.query(`DROP OWNED BY ${role}`);
    await admin.query(`DROP ROLE IF EXISTS ${role}`);
    await admin.end();
  }
});

test('composite tenant foreign keys reject mixed-tenant rows and rollback the transaction', async (t) => {
  if (!hasPostgresConnectionConfig(getPostgresConfig())) {
    t.skip('postgres connection is not configured');
    return;
  }
  const pool = await createPostgresPool(process.env);
  const client = await pool.connect();
  try {
    await applyPostgresMigrations(pool);
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.system_scope','migration',true)");
    await client.query(`
      INSERT INTO organizations (id,name,status,created_at,updated_at)
      VALUES ('org_fk_a','A','active',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP),
             ('org_fk_b','B','active',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
    `);
    await client.query(`
      INSERT INTO enterprises (id,organization_id,name,taxpayer_identifier,status,created_at,updated_at)
      VALUES ('ent_fk_a','org_fk_a','A企业','tax-fk-a','active',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
    `);
    await client.query(`
      INSERT INTO users (id,organization_id,username,password_hash,display_name,status,created_at,updated_at)
      VALUES ('user_fk_b','org_fk_b','user_fk_b','hash','B用户','active',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
    `);
    await assert.rejects(
      () => client.query(`
        INSERT INTO tickets (id,organization_id,enterprise_id,created_by,type,status,reason,created_at,updated_at)
        VALUES ('ticket_fk_cross','org_fk_b','ent_fk_a','user_fk_b','service','open','cross',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
      `),
      (error) => error.code === '23503'
    );
    await client.query('ROLLBACK');
    const retained = await pool.query("SELECT COUNT(*)::integer AS count FROM organizations WHERE id IN ('org_fk_a','org_fk_b')");
    assert.equal(retained.rows[0].count, 0);
  } finally {
    if (!client.released) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // The transaction may already have been rolled back by PostgreSQL.
      }
    }
    client.release();
    await pool.end();
  }
});

test('T81 postgres foreign keys reject same-tenant cross-enterprise task links', async (t) => {
  if (!hasPostgresConnectionConfig(getPostgresConfig())) {
    t.skip('postgres connection is not configured');
    return;
  }
  const pool = await createPostgresPool(process.env);
  const client = await pool.connect();
  try {
    await applyPostgresMigrations(pool);
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.system_scope','migration',true)");
    await client.query(`
      INSERT INTO organizations (id,name,status,created_at,updated_at)
      VALUES ('org_t81_task_scope','T81 scope','active',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
    `);
    await client.query(`
      INSERT INTO enterprises (
        id,organization_id,name,taxpayer_identifier,status,created_at,updated_at
      ) VALUES
        ('ent_t81_task','org_t81_task_scope','Task enterprise','tax-t81-task','active',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP),
        ('ent_t81_other','org_t81_task_scope','Other enterprise','tax-t81-other','active',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
    `);
    await client.query(`
      INSERT INTO users (
        id,organization_id,username,password_hash,display_name,status,created_at,updated_at
      ) VALUES (
        'user_t81_task_scope','org_t81_task_scope','user_t81_task_scope','hash',
        'T81 scope user','active',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP
      )
    `);
    await client.query(`
      INSERT INTO tax_tasks (
        id,organization_id,enterprise_id,type,title,summary,status,status_label,
        source,source_message,created_by,reviewed_by,reviewed_at,idempotency_key,
        version,created_at,updated_at,state_model_version,task_state_json,
        state_projection_status,configuration_snapshot_json,t80_workflow_state_json
      ) VALUES (
        'task_t81_enterprise_a','org_t81_task_scope','ent_t81_task','risk','T81 scope task','',
        'created','registered','local_test','','user_t81_task_scope',NULL,NULL,
        't81:scope:task',1,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,'legacy','{}',
        'legacy_unverified','{}','{}'
      )
    `);

    await client.query('SAVEPOINT reservation_scope_check');
    await assert.rejects(
      () => client.query(`
        INSERT INTO tenant_credit_reservations (
          id,organization_id,enterprise_id,period_id,root_task_id,linked_task_id,
          actor_user_id,idempotency_key,task_created_at,credits,attempt_count,status,
          allocations_json,reason,created_at,updated_at
        ) VALUES (
          'reservation_t81_cross_enterprise','org_t81_task_scope','ent_t81_other',NULL,
          'root_t81_cross_enterprise','task_t81_enterprise_a','user_t81_task_scope',
          't81:scope:reservation',CURRENT_TIMESTAMP,1,1,'consumed','[]','',
          CURRENT_TIMESTAMP,CURRENT_TIMESTAMP
        )
      `),
      (error) => error.code === '23503'
    );
    await client.query('ROLLBACK TO SAVEPOINT reservation_scope_check');

    await client.query('SAVEPOINT provider_cost_scope_check');
    await assert.rejects(
      () => client.query(`
        INSERT INTO external_provider_cost_records (
          id,organization_id,enterprise_id,task_id,provider,capability,outcome,
          units,cost_micros,fallback_result,created_by,created_at
        ) VALUES (
          'provider_cost_t81_cross_enterprise','org_t81_task_scope','ent_t81_other',
          'task_t81_enterprise_a','local-fake-provider','intent_classification',
          'succeeded',1,7,'','user_t81_task_scope',CURRENT_TIMESTAMP
        )
      `),
      (error) => error.code === '23503'
    );
    await client.query('ROLLBACK TO SAVEPOINT provider_cost_scope_check');
    await client.query('ROLLBACK');
  } finally {
    try {
      await client.query('ROLLBACK');
    } catch {
      // The explicit rollback may already have closed the test transaction.
    }
    client.release();
    await pool.end();
  }
});

test('postgres schema apply is safe under concurrent startup', async (t) => {
  if (!hasPostgresConnectionConfig(getPostgresConfig())) {
    t.skip('postgres connection is not configured');
    return;
  }

  const pool = await createPostgresPool(process.env);
  try {
    if (process.env.POSTGRES_TEST_RESET_SCHEMA === 'true') {
      await pool.query('DROP SCHEMA IF EXISTS public CASCADE');
      await pool.query('CREATE SCHEMA IF NOT EXISTS public');
    }
    await Promise.all([
      applyPostgresMigrations(pool),
      applyPostgresMigrations(pool)
    ]);
    const extension = await pool.query(`
      SELECT COUNT(*)::int AS count
      FROM pg_extension
      WHERE extname = 'vector'
    `);
    assert.equal(extension.rows[0].count, 1);
  } finally {
    await pool.end();
  }
});

function statementFor(statements, tableName) {
  const statement = statements.find((item) => item.startsWith(`CREATE TABLE IF NOT EXISTS ${tableName} (`));
  assert.ok(statement, `${tableName} should exist`);
  return statement;
}

function readSqliteSchema() {
  const database = new DatabaseSync(':memory:');
  try {
    database.exec('PRAGMA foreign_keys = ON');
    applyMigrations(database);
    const tableNames = database.prepare(`
      SELECT name
      FROM sqlite_master
      WHERE type = 'table'
        AND name NOT LIKE 'sqlite_%'
      ORDER BY name
    `).all().map((row) => row.name);
    const schema = new Map();
    for (const tableName of tableNames) {
      const columns = database.prepare(`PRAGMA table_info(${tableName})`).all().map((row) => ({
        name: row.name,
        type: String(row.type).toLowerCase(),
        notNull: Number(row.notnull) === 1 || Number(row.pk) > 0,
        defaultValue: row.dflt_value
      }));
      const foreignKeys = database.prepare(`PRAGMA foreign_key_list(${tableName})`).all()
        .map((row) => ({
          column: row.from,
          foreignTable: row.table,
          foreignColumn: row.to
        }))
        .sort(sortForeignKeys);
      schema.set(tableName, { columns, foreignKeys });
    }
    return schema;
  } finally {
    database.close();
  }
}

async function readPostgresSchema(pool) {
  const columnRows = await pool.query(`
    SELECT table_name, column_name, data_type, is_nullable, column_default, ordinal_position
    FROM information_schema.columns
    WHERE table_schema = 'public'
    ORDER BY table_name, ordinal_position
  `);
  const fkRows = await pool.query(`
    SELECT
      tc.table_name,
      kcu.column_name,
      ccu.table_name AS foreign_table_name,
      ccu.column_name AS foreign_column_name
    FROM information_schema.table_constraints tc
    JOIN information_schema.key_column_usage kcu
      ON tc.constraint_name = kcu.constraint_name
      AND tc.constraint_schema = kcu.constraint_schema
    JOIN information_schema.constraint_column_usage ccu
      ON ccu.constraint_name = tc.constraint_name
      AND ccu.constraint_schema = tc.constraint_schema
    WHERE tc.constraint_schema = 'public'
      AND tc.constraint_type = 'FOREIGN KEY'
    ORDER BY tc.table_name, kcu.ordinal_position
  `);
  const schema = new Map();
  for (const row of columnRows.rows) {
    if (!schema.has(row.table_name)) schema.set(row.table_name, { columns: [], foreignKeys: [] });
    schema.get(row.table_name).columns.push({
      name: row.column_name,
      type: row.data_type,
      notNull: row.is_nullable === 'NO',
      defaultValue: row.column_default
    });
  }
  for (const row of fkRows.rows) {
    if (!schema.has(row.table_name)) schema.set(row.table_name, { columns: [], foreignKeys: [] });
    schema.get(row.table_name).foreignKeys.push({
      column: row.column_name,
      foreignTable: row.foreign_table_name,
      foreignColumn: row.foreign_column_name
    });
  }
  for (const table of schema.values()) {
    table.foreignKeys.sort(sortForeignKeys);
  }
  return schema;
}

function mapSqliteType(type) {
  if (type === 'integer') return 'integer';
  if (type === 'text') return 'text';
  return type;
}

function normalizeDefault(value) {
  if (value === null || value === undefined) return null;
  return String(value)
    .replace(/::text\b/g, '')
    .replace(/::integer\b/g, '')
    .replace(/^\((.*)\)$/s, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

function sortForeignKeys(left, right) {
  return `${left.column}:${left.foreignTable}.${left.foreignColumn}`
    .localeCompare(`${right.column}:${right.foreignTable}.${right.foreignColumn}`);
}
