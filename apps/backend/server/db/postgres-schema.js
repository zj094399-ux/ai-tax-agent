import { DatabaseSync } from 'node:sqlite';
import { applyMigrations } from './connection.js';
import { FOUNDATION_MIGRATIONS } from './schema.js';
import { PERMISSIONS, ROLES, ROLE_PERMISSION_GRANTS } from './statuses.js';

const SCHEMA_APPLY_LOCK_KEY = 42884302;
const RLS_POLICY_NAME = 'tenant_isolation_policy';

export async function applyPostgresMigrations(pool) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.system_scope', 'migration', true)");
    await client.query('SELECT pg_advisory_xact_lock($1)', [SCHEMA_APPLY_LOCK_KEY]);
    await client.query('CREATE EXTENSION IF NOT EXISTS vector');
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TEXT NOT NULL,
        checksum TEXT NOT NULL
      )
    `);

    const existingResult = await client.query('SELECT version, checksum FROM schema_migrations');
    const existing = new Map(existingResult.rows.map((row) => [Number(row.version), row.checksum]));
    for (const migration of FOUNDATION_MIGRATIONS) {
      if (existing.has(migration.version) && existing.get(migration.version) !== migration.checksum) {
        const error = new Error(`POSTGRES_MIGRATION_CHECKSUM_MISMATCH_${migration.version}`);
        error.code = 'POSTGRES_MIGRATION_CHECKSUM_MISMATCH';
        throw error;
      }
    }

    const finalSchemaStatements = buildPostgresFinalSchemaStatements();
    const earlyTenantParentIndexes = finalSchemaStatements.filter(isT81TenantParentIndexStatement);
    for (const statement of finalSchemaStatements.filter(isPostgresTableStatement)) {
      await client.query(statement);
      const tableName = postgresTableName(statement);
      for (const indexStatement of earlyTenantParentIndexes) {
        if (postgresIndexTableName(indexStatement) === tableName) {
          await client.query(indexStatement);
        }
      }
    }
    for (const statement of buildPostgresColumnReconciliationStatements()) {
      await client.query(statement);
    }
    await seedPostgresRbacCatalog(client);
    await reconcilePostgresOrganizationOwners(client);
    await reconcilePostgresAccountSecurityPolicy(client);
    for (const statement of finalSchemaStatements.filter(isPostgresIndexStatement)) {
      await client.query(statement);
    }
    for (const statement of buildPostgresTenantIntegrityStatements()) {
      await client.query(statement);
    }
    await client.query(`
      INSERT INTO store_metadata (key, value, updated_at)
      VALUES ('revision', '0', CURRENT_TIMESTAMP)
      ON CONFLICT (key) DO NOTHING
    `);
    for (const statement of buildPostgresRlsStatements()) {
      await client.query(statement);
    }
    for (const statement of buildPostgresLifecycleGuardStatements()) {
      await client.query(statement);
    }

    const insertMigration = `
      INSERT INTO schema_migrations (version, name, applied_at, checksum)
      VALUES ($1, $2, $3, $4)
      ON CONFLICT (version) DO NOTHING
    `;
    const appliedAt = new Date().toISOString();
    for (const migration of FOUNDATION_MIGRATIONS) {
      await client.query(insertMigration, [migration.version, migration.name, appliedAt, migration.checksum]);
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function seedPostgresRbacCatalog(client, timestamp = new Date().toISOString()) {
  for (const role of Object.values(ROLES)) {
    await client.query(
      'INSERT INTO rbac_roles (id,name,description,created_at) VALUES ($1,$2,$2,$3) ON CONFLICT (id) DO UPDATE SET name=EXCLUDED.name,description=EXCLUDED.description',
      [`rbac_role_${role}`, role, timestamp],
    );
  }
  for (const permission of Object.values(PERMISSIONS)) {
    await client.query(
      'INSERT INTO permissions (id,code,description,created_at) VALUES ($1,$2,$2,$3) ON CONFLICT (id) DO UPDATE SET code=EXCLUDED.code,description=EXCLUDED.description',
      [`permission_${permission}`, permission, timestamp],
    );
  }
  for (const [role, permissions] of Object.entries(ROLE_PERMISSION_GRANTS)) {
    const roleId = `rbac_role_${role}`;
    await client.query(
      'DELETE FROM role_permissions WHERE role_id=$1 /* release-safe: reconcile system-owned RBAC grants */',
      [roleId],
    );
    for (const permission of permissions) {
      await client.query(
        'INSERT INTO role_permissions (role_id,permission_id,created_at) VALUES ($1,$2,$3)',
        [roleId, `permission_${permission}`, timestamp],
      );
    }
  }
}

export async function reconcilePostgresOrganizationOwners(client, timestamp = new Date().toISOString()) {
  await client.query(`
    WITH ranked_active_owners AS (
      SELECT
        ur.organization_id,
        ur.user_id,
        ur.role_id,
        ROW_NUMBER() OVER (
          PARTITION BY ur.organization_id
          ORDER BY u.created_at ASC, u.id ASC
        ) AS owner_rank
      FROM rbac_user_roles ur
      JOIN rbac_roles owner_role
        ON owner_role.id = ur.role_id AND owner_role.name = 'organization_owner'
      JOIN users u
        ON u.id = ur.user_id AND u.organization_id = ur.organization_id
      WHERE u.status = 'active' AND u.deleted_at IS NULL
    )
    , revoked_owner_grants AS (
      DELETE FROM rbac_user_roles ur /* release-safe: revoke invalid or duplicate organization owner grants */
      USING rbac_roles owner_role, users u
      WHERE ur.role_id = owner_role.id
        AND owner_role.name = 'organization_owner'
        AND u.id = ur.user_id
        AND u.organization_id = ur.organization_id
        AND (
          u.status <> 'active'
          OR u.deleted_at IS NOT NULL
          OR EXISTS (
            SELECT 1
            FROM ranked_active_owners ranked
            WHERE ranked.organization_id = ur.organization_id
              AND ranked.user_id = ur.user_id
              AND ranked.role_id = ur.role_id
              AND ranked.owner_rank > 1
          )
        )
      RETURNING ur.organization_id, ur.user_id, ur.role_id
    )
    INSERT INTO audit_logs (
      id, organization_id, enterprise_id, actor_user_id, session_id,
      action, resource_type, resource_id, result, ip_address, user_agent,
      request_id, details, created_at
    )
    SELECT
      'audit_owner_reconcile_' || md5(
        revoked.organization_id || ':' || revoked.user_id || ':' || revoked.role_id || ':' || $1
      ),
      revoked.organization_id,
      NULL,
      'system',
      NULL,
      'organization_owner.reconciled',
      'rbac_user_role',
      revoked.organization_id || ':' || revoked.user_id || ':' || revoked.role_id,
      'success',
      '',
      '',
      '',
      '{"reason":"invalid_or_duplicate_owner_grant"}',
      $1
    FROM revoked_owner_grants revoked
    ON CONFLICT (id) DO NOTHING
  `, [timestamp]);
  await client.query(`
    WITH eligible_admins AS (
      SELECT
        u.organization_id,
        u.id AS user_id,
        ROW_NUMBER() OVER (
          PARTITION BY u.organization_id
          ORDER BY u.created_at ASC, u.id ASC
        ) AS candidate_rank
      FROM users u
      JOIN rbac_user_roles admin_assignment
        ON admin_assignment.user_id = u.id
        AND admin_assignment.organization_id = u.organization_id
      JOIN rbac_roles admin_role
        ON admin_role.id = admin_assignment.role_id
        AND admin_role.name = 'organization_admin'
      WHERE u.status = 'active'
        AND u.deleted_at IS NULL
        AND NOT EXISTS (
          SELECT 1
          FROM rbac_user_roles system_assignment
          JOIN rbac_roles system_role
            ON system_role.id = system_assignment.role_id
            AND system_role.name = 'system_admin'
          WHERE system_assignment.user_id = u.id
            AND system_assignment.organization_id = u.organization_id
        )
    )
    INSERT INTO rbac_user_roles (
      organization_id, user_id, role_id, created_at, created_by
    )
    SELECT
      candidate.organization_id,
      candidate.user_id,
      owner_role.id,
      $1,
      candidate.user_id
    FROM eligible_admins candidate
    JOIN rbac_roles owner_role ON owner_role.name = 'organization_owner'
    WHERE candidate.candidate_rank = 1
      AND NOT EXISTS (
        SELECT 1
        FROM rbac_user_roles existing_owner
        JOIN rbac_roles existing_owner_role
          ON existing_owner_role.id = existing_owner.role_id
          AND existing_owner_role.name = 'organization_owner'
        JOIN users owner_user
          ON owner_user.id = existing_owner.user_id
          AND owner_user.organization_id = existing_owner.organization_id
        WHERE existing_owner.organization_id = candidate.organization_id
          AND owner_user.status = 'active'
          AND owner_user.deleted_at IS NULL
      )
    ON CONFLICT (organization_id, user_id, role_id) DO NOTHING
  `, [timestamp]);
}

export async function reconcilePostgresAccountSecurityPolicy(client) {
  await client.query(`
    UPDATE user_profiles
    SET metadata = ((
      metadata::jsonb - 'mustChangePassword' - 'passwordPolicyVersion'
    ) || jsonb_build_object(
      'security',
      COALESCE(metadata::jsonb -> 'security', '{}'::jsonb)
        || jsonb_build_object('mustChangePassword', false)
    ))::text
    WHERE COALESCE(metadata::jsonb -> 'security' ->> 'mustChangePassword', 'false') <> 'false'
       OR metadata::jsonb ? 'mustChangePassword'
       OR metadata::jsonb ? 'passwordPolicyVersion'
  `);
}

export function buildPostgresFinalSchemaStatements() {
  const rows = createSqliteFinalSchemaSnapshot();
  const tables = orderTablesByForeignKeys(rows.filter((row) => row.type === 'table' && row.name !== 'schema_migrations'));
  const indexes = rows.filter((row) => row.type === 'index' && row.sql);
  return [
    ...tables.map((row) => toPostgresTableStatement(row.sql)),
    ...indexes.map((row) => toPostgresIndexStatement(row.sql))
  ];
}

export function buildPostgresColumnReconciliationStatements() {
  const addColumnStatements = FOUNDATION_MIGRATIONS
    .flatMap((migration) => splitSqlStatements(migration.sql))
    .filter((statement) => /^ALTER\s+TABLE\s+[A-Za-z_][A-Za-z0-9_]*\s+ADD\s+COLUMN\s+/i.test(normalizeSql(statement)))
    .map(toPostgresAddColumnIfMissingStatement);
  return [
    ...addColumnStatements,
    ...buildPostgresCheckConstraintReconciliationStatements()
  ];
}

function buildPostgresCheckConstraintReconciliationStatements() {
  return [
    'ALTER TABLE business_objects DROP CONSTRAINT IF EXISTS business_objects_type_check',
    `ALTER TABLE business_objects ADD CONSTRAINT business_objects_type_check CHECK (type IN (
      'invoice', 'tax_filing', 'risk', 'bookkeeping', 'invoice_verification',
      'customer_acceptance', 'monthly_service', 'employee_transfer', 'customer_pause'
    ))`,
    'ALTER TABLE business_objects DROP CONSTRAINT IF EXISTS business_objects_status_check',
    `ALTER TABLE business_objects ADD CONSTRAINT business_objects_status_check CHECK (status IN (
      'generated', 'reviewing', 'approved', 'rejected', 'completed',
      'customer_confirming', 'customer_confirmed', 'customer_disputed', 'archived'
    ))`,
    'ALTER TABLE business_cases DROP CONSTRAINT IF EXISTS business_cases_business_type_check',
    `ALTER TABLE business_cases ADD CONSTRAINT business_cases_business_type_check CHECK (business_type IN (
      'invoice', 'tax_filing', 'bookkeeping', 'invoice_verification', 'risk',
      'customer_acceptance', 'monthly_service', 'employee_transfer', 'customer_pause'
    ))`,
    'ALTER TABLE bookkeeping_documents DROP CONSTRAINT IF EXISTS bookkeeping_documents_status_check',
    `ALTER TABLE bookkeeping_documents ADD CONSTRAINT bookkeeping_documents_status_check CHECK (status IN (
      'uploaded', 'ocr_processing', 'ocr_pending_manual', 'ocr_succeeded', 'ocr_failed',
      'voucher_generated', 'reviewed'
    ))`
  ];
}

export function getPostgresApplicationTables() {
  const database = new DatabaseSync(':memory:');
  try {
    database.exec('PRAGMA foreign_keys = ON');
    applyMigrations(database);
    const tableRows = database.prepare(`
      SELECT name, sql
      FROM sqlite_master
      WHERE type = 'table'
        AND name NOT LIKE 'sqlite_%'
        AND name != 'schema_migrations'
      ORDER BY name
    `).all();
    return orderTablesByForeignKeys(tableRows).map((table) => {
      const columns = database.prepare(`PRAGMA table_info(${quoteSqliteIdentifier(table.name)})`).all();
      return {
        name: table.name,
        columns: columns.map((column) => column.name),
        primaryKeyColumns: columns
          .filter((column) => Number(column.pk) > 0)
          .sort((left, right) => Number(left.pk) - Number(right.pk))
          .map((column) => column.name)
      };
    });
  } finally {
    database.close();
  }
}

export function getPostgresRlsTables() {
  const database = new DatabaseSync(':memory:');
  try {
    database.exec('PRAGMA foreign_keys = ON');
    applyMigrations(database);
    const tableRows = database.prepare(`
      SELECT name
      FROM sqlite_master
      WHERE type = 'table'
        AND name NOT LIKE 'sqlite_%'
        AND name != 'schema_migrations'
      ORDER BY name
    `).all();
    return tableRows
      .map((row) => {
        const columns = database.prepare(`PRAGMA table_info(${quoteSqliteIdentifier(row.name)})`).all()
          .map((column) => column.name);
        const tenantColumn = tenantColumnForTable(row.name, columns);
        return tenantColumn ? { name: row.name, tenantColumn } : null;
      })
      .filter(Boolean);
  } finally {
    database.close();
  }
}

export function buildPostgresRlsStatements() {
  const statements = [];
  for (const table of getPostgresRlsTables()) {
    const tableName = quotePostgresIdentifier(table.name);
    const tenantColumn = quotePostgresIdentifier(table.tenantColumn);
    statements.push(`ALTER TABLE ${tableName} ENABLE ROW LEVEL SECURITY`);
    statements.push(`ALTER TABLE ${tableName} FORCE ROW LEVEL SECURITY`);
    statements.push(`DROP POLICY IF EXISTS ${quotePostgresIdentifier(RLS_POLICY_NAME)} ON ${tableName}`);
    statements.push(`
      CREATE POLICY ${quotePostgresIdentifier(RLS_POLICY_NAME)}
      ON ${tableName}
      USING (
        ${tenantColumn} = current_setting('app.tenant_id', true)
        OR current_setting('app.system_scope', true) IN ('platform', 'auth', 'migration')
      )
      WITH CHECK (
        ${tenantColumn} = current_setting('app.tenant_id', true)
        OR current_setting('app.system_scope', true) IN ('platform', 'auth', 'migration')
      )
    `);
  }
  return statements;
}

export function buildPostgresLifecycleGuardStatements() {
  const guardedTables = [
    'users',
    'enterprises',
    'conversations',
    'messages',
    'tickets',
    'ticket_profiles',
    'tax_tasks',
    'business_cases',
    'business_objects',
    'invoice_workflows',
    'declaration_workflows',
    'bookkeeping_documents',
    'voucher_drafts',
    'approval_instances',
    'tenant_credit_periods',
    'tenant_credit_batches',
    'tenant_credit_user_limits',
    'tenant_credit_reservations',
    'tenant_credit_ledger',
    'external_provider_cost_records'
  ];
  const statements = [`
    CREATE OR REPLACE FUNCTION guard_frozen_organization_write()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $$
    DECLARE
      tenant_id text;
      lifecycle_state text;
    BEGIN
      IF current_setting('app.system_scope', true) = 'migration'
        OR current_setting('app.lifecycle_operation', true) = 'allowed' THEN
        IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
        RETURN NEW;
      END IF;
      IF TG_OP = 'DELETE' THEN
        tenant_id := OLD.organization_id;
      ELSE
        tenant_id := NEW.organization_id;
      END IF;
      SELECT request.lifecycle_state
      INTO lifecycle_state
      FROM organization_lifecycle_requests request
      WHERE request.organization_id = tenant_id;
      IF lifecycle_state IN ('frozen', 'pending_deletion', 'deleted') THEN
        RAISE EXCEPTION 'ORGANIZATION_WRITE_FROZEN'
          USING ERRCODE = 'P0001';
      END IF;
      IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
      RETURN NEW;
    END;
    $$
  `];
  for (const table of guardedTables) {
    statements.push(`DROP TRIGGER IF EXISTS lifecycle_write_guard ON ${table}`);
    statements.push(`
      CREATE TRIGGER lifecycle_write_guard
      BEFORE INSERT OR UPDATE OR DELETE ON ${table}
      FOR EACH ROW EXECUTE FUNCTION guard_frozen_organization_write()
    `);
  }
  return statements;
}

export function buildPostgresTenantIntegrityStatements() {
  const database = new DatabaseSync(':memory:');
  try {
    database.exec('PRAGMA foreign_keys = ON');
    applyMigrations(database);
    const tableNames = database.prepare(`
      SELECT name FROM sqlite_master
      WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name!='schema_migrations'
      ORDER BY name
    `).all().map((row) => row.name);
    const columnsByTable = new Map(tableNames.map((name) => [
      name,
      database.prepare(`PRAGMA table_info(${quoteSqliteIdentifier(name)})`).all().map((column) => column.name)
    ]));
    const parentIndexes = new Map();
    const constraints = [];
    for (const child of tableNames) {
      const childColumns = columnsByTable.get(child) || [];
      const childTenant = tenantColumnForTable(child, childColumns);
      if (!childTenant || child === 'organizations') continue;
      const foreignKeys = database.prepare(`PRAGMA foreign_key_list(${quoteSqliteIdentifier(child)})`).all();
      for (const foreignKey of foreignKeys) {
        if (foreignKey.to !== 'id' || foreignKey.table === 'organizations') continue;
        if (isCrossTenantActorReference(child, foreignKey.from, foreignKey.table)) continue;
        const parentColumns = columnsByTable.get(foreignKey.table) || [];
        const parentTenant = tenantColumnForTable(foreignKey.table, parentColumns);
        if (!parentTenant || !childColumns.includes(foreignKey.from)) continue;
        parentIndexes.set(
          foreignKey.table,
          `CREATE UNIQUE INDEX IF NOT EXISTS uq_tenant_parent_${foreignKey.table} ON ${foreignKey.table} (${parentTenant}, id)`,
        );
        const constraintName = tenantConstraintName(child, foreignKey.from, foreignKey.table);
        constraints.push(`DO $$
          BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='${constraintName}') THEN
              ALTER TABLE ${child} ADD CONSTRAINT ${constraintName}
                FOREIGN KEY (${childTenant}, ${foreignKey.from})
                REFERENCES ${foreignKey.table} (${parentTenant}, id) NOT VALID;
            END IF;
          END $$`);
        constraints.push(`ALTER TABLE ${child} VALIDATE CONSTRAINT ${constraintName}`);
      }
    }
    return [
      'ALTER TABLE application_settings DROP CONSTRAINT IF EXISTS fk_tenant_application_settings_updated_by_users',
      ...parentIndexes.values(),
      ...constraints,
    ];
  } finally {
    database.close();
  }
}

export function getPostgresRlsPolicyName() {
  return RLS_POLICY_NAME;
}

export function createSqliteFinalSchemaSnapshot() {
  const database = new DatabaseSync(':memory:');
  try {
    database.exec('PRAGMA foreign_keys = ON');
    applyMigrations(database);
    return database.prepare(`
      SELECT type, name, sql
      FROM sqlite_master
      WHERE type IN ('table', 'index')
        AND name NOT LIKE 'sqlite_%'
        AND sql IS NOT NULL
      ORDER BY name
    `).all();
  } finally {
    database.close();
  }
}

function orderTablesByForeignKeys(tables) {
  const byName = new Map(tables.map((table) => [table.name, table]));
  const ordered = [];
  const visiting = new Set();
  const visited = new Set();

  function visit(table) {
    if (visited.has(table.name)) return;
    if (visiting.has(table.name)) {
      const error = new Error(`POSTGRES_SCHEMA_DEPENDENCY_CYCLE_${table.name}`);
      error.code = 'POSTGRES_SCHEMA_DEPENDENCY_CYCLE';
      throw error;
    }
    visiting.add(table.name);
    for (const dependencyName of referencedTables(table.sql)) {
      if (dependencyName === table.name) continue;
      const dependency = byName.get(dependencyName);
      if (dependency) visit(dependency);
    }
    visiting.delete(table.name);
    visited.add(table.name);
    ordered.push(table);
  }

  for (const table of tables) visit(table);
  return ordered;
}

function referencedTables(sql) {
  return [...sql.matchAll(/REFERENCES\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/g)]
    .map((match) => match[1]);
}

function toPostgresTableStatement(sql) {
  return sql
    .replace(/^CREATE TABLE(?: IF NOT EXISTS)?\s+"?([A-Za-z_][A-Za-z0-9_]*)"?\s*\(/, 'CREATE TABLE IF NOT EXISTS $1 (')
    .replaceAll('CURRENT_TIMESTAMP', 'CURRENT_TIMESTAMP');
}

function toPostgresIndexStatement(sql) {
  return sql
    .replace(/^CREATE UNIQUE INDEX(?: IF NOT EXISTS)?\s+([A-Za-z_][A-Za-z0-9_]*)/, 'CREATE UNIQUE INDEX IF NOT EXISTS $1')
    .replace(/^CREATE INDEX(?: IF NOT EXISTS)?\s+([A-Za-z_][A-Za-z0-9_]*)/, 'CREATE INDEX IF NOT EXISTS $1');
}

function toPostgresAddColumnIfMissingStatement(sql) {
  return normalizeSql(sql).replace(
    /^ALTER\s+TABLE\s+([A-Za-z_][A-Za-z0-9_]*)\s+ADD\s+COLUMN\s+/i,
    'ALTER TABLE $1 ADD COLUMN IF NOT EXISTS '
  );
}

function splitSqlStatements(sql) {
  return sql
    .split(';')
    .map((statement) => statement.trim())
    .filter(Boolean);
}

function normalizeSql(sql) {
  return sql.replace(/\s+/g, ' ').trim();
}

function isPostgresTableStatement(statement) {
  return /^CREATE TABLE IF NOT EXISTS\b/i.test(statement.trim());
}

function isPostgresIndexStatement(statement) {
  return /^CREATE (?:UNIQUE )?INDEX IF NOT EXISTS\b/i.test(statement.trim());
}

function isT81TenantParentIndexStatement(statement) {
  return /^CREATE UNIQUE INDEX IF NOT EXISTS uq_t81_(?:(?:enterprises|users|tax_tasks)_org_id|tax_tasks_org_enterprise_id)\b/i
    .test(statement.trim());
}

function postgresTableName(statement) {
  return statement.trim().match(/^CREATE TABLE IF NOT EXISTS\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/i)?.[1] || '';
}

function postgresIndexTableName(statement) {
  return statement.match(/\bON\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/i)?.[1] || '';
}

function tenantColumnForTable(tableName, columns) {
  if (tableName === 'organizations') return 'id';
  if (columns.includes('organization_id')) return 'organization_id';
  if (columns.includes('tenant_id')) return 'tenant_id';
  return null;
}

function tenantConstraintName(child, column, parent) {
  return `fk_tenant_${child}_${column}_${parent}`.slice(0, 63);
}

function isCrossTenantActorReference(child, column, parent) {
  if (parent !== 'users') return false;
  // Platform governance legitimately records the platform operator against target-tenant settings.
  if (child === 'application_settings' && column === 'updated_by') return true;
  return column === 'reversed_by'
    && ['tenant_credit_batches', 'tenant_credit_reservations'].includes(child);
}

function quotePostgresIdentifier(identifier) {
  return `"${identifier.replaceAll('"', '""')}"`;
}

function quoteSqliteIdentifier(identifier) {
  return `"${identifier.replaceAll('"', '""')}"`;
}
