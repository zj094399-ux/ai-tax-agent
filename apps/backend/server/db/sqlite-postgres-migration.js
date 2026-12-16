import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { applyPostgresMigrations, getPostgresApplicationTables } from './postgres-schema.js';

const excludedTables = new Set([
  'store_metadata',
  'rbac_roles',
  'permissions',
  'role_permissions'
]);

export async function migrateSqliteToPostgres({
  sourceFile,
  pool = null,
  dryRun = true,
  backupFile = null
} = {}) {
  if (!sourceFile) throw coded('SQLITE_SOURCE_REQUIRED');
  const sourceBytes = await fs.readFile(sourceFile);
  const sourceSha256 = crypto.createHash('sha256').update(sourceBytes).digest('hex');
  const database = new DatabaseSync(sourceFile, { readOnly: true });
  const tables = getPostgresApplicationTables().filter((table) => !excludedTables.has(table.name));
  try {
    const sourceRows = new Map();
    const reportTables = [];
    for (const table of tables) {
      const rows = database.prepare(`SELECT ${table.columns.map(quoteSqlite).join(',')} FROM ${quoteSqlite(table.name)}`).all();
      sourceRows.set(table.name, rows);
      reportTables.push({
        name: table.name,
        sourceCount: rows.length,
        sourceHash: rowsHash(rows, table.columns),
        targetCount: null,
        targetHash: null
      });
    }
    const financialFacts = {
      source: financialFingerprint(sourceRows.get('formal_service_records') || []),
      target: null
    };
    if (dryRun) {
      return {
        mode: 'dry-run',
        sourceFile,
        sourceSha256,
        backupFile: null,
        verified: false,
        tables: reportTables,
        financialFacts
      };
    }
    if (!pool) throw coded('POSTGRES_POOL_REQUIRED');
    const resolvedBackup = backupFile || `${sourceFile}.pre-postgres-${Date.now()}.backup`;
    await fs.copyFile(sourceFile, resolvedBackup);
    await applyPostgresMigrations(pool);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.system_scope','migration',true)");
      for (const table of tables) {
        const count = await client.query(`SELECT COUNT(*)::integer AS count FROM ${quotePostgres(table.name)}`);
        if (Number(count.rows[0]?.count || 0) !== 0) throw coded(`POSTGRES_TARGET_NOT_EMPTY_${table.name}`);
      }
      for (const table of tables) {
        const sql = insertSql(table);
        for (const row of sourceRows.get(table.name) || []) {
          await client.query(sql, table.columns.map((column) => row[column]));
        }
      }
      for (const [index, table] of tables.entries()) {
        const target = await client.query(`SELECT ${table.columns.map(quotePostgres).join(',')} FROM ${quotePostgres(table.name)}`);
        reportTables[index].targetCount = target.rows.length;
        reportTables[index].targetHash = rowsHash(target.rows, table.columns);
        if (
          reportTables[index].sourceCount !== reportTables[index].targetCount ||
          reportTables[index].sourceHash !== reportTables[index].targetHash
        ) {
          throw coded(`POSTGRES_MIGRATION_VERIFY_FAILED_${table.name}`);
        }
      }
      const targetFinancialRows = await client.query(
        'SELECT collection_key,record_id,payload_json FROM formal_service_records'
      );
      financialFacts.target = financialFingerprint(targetFinancialRows.rows);
      if (JSON.stringify(financialFacts.source) !== JSON.stringify(financialFacts.target)) {
        throw coded('POSTGRES_MIGRATION_VERIFY_FAILED_FORMAL_ACCOUNTING_AMOUNTS');
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
    return {
      mode: 'execute',
      sourceFile,
      sourceSha256,
      backupFile: resolvedBackup,
      verified: true,
      tables: reportTables,
      financialFacts
    };
  } finally {
    database.close();
  }
}

function financialFingerprint(rows) {
  const entries = [];
  let amountCentsTotal = 0n;
  for (const row of rows) {
    const payload = parsePayload(row.payload_json);
    collectAmountFields(payload, '', (path, value) => {
      const amount = BigInt(value);
      amountCentsTotal += amount;
      entries.push(`${row.collection_key}:${row.record_id}:${path}:${amount}`);
    });
  }
  const canonical = entries.sort().join('\n');
  return {
    recordCount: rows.length,
    amountFieldCount: entries.length,
    amountCentsTotal: amountCentsTotal.toString(),
    hash: crypto.createHash('sha256').update(canonical).digest('hex')
  };
}

function collectAmountFields(value, path, append) {
  if (Array.isArray(value)) {
    value.forEach((item, index) => collectAmountFields(item, `${path}[${index}]`, append));
    return;
  }
  if (!value || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    const childPath = path ? `${path}.${key}` : key;
    if (/Cents$/.test(key) && (typeof child === 'number' || typeof child === 'string') && /^-?\d+$/.test(String(child))) {
      append(childPath, String(child));
    }
    collectAmountFields(child, childPath, append);
  }
}

function parsePayload(value) {
  if (value && typeof value === 'object') return value;
  try {
    return JSON.parse(String(value || '{}'));
  } catch {
    return {};
  }
}

function insertSql(table) {
  const columns = table.columns.map(quotePostgres).join(',');
  const values = table.columns.map((_, index) => `$${index + 1}`).join(',');
  return `INSERT INTO ${quotePostgres(table.name)} (${columns}) VALUES (${values})`;
}

function rowsHash(rows, columns) {
  const canonical = rows
    .map((row) => JSON.stringify(columns.map((column) => normalize(row[column]))))
    .sort()
    .join('\n');
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

function normalize(value) {
  if (typeof value === 'bigint') return value.toString();
  if (Buffer.isBuffer(value)) return value.toString('base64');
  return value;
}

function quotePostgres(identifier) {
  return `"${identifier.replaceAll('"', '""')}"`;
}

function quoteSqlite(identifier) {
  return `"${identifier.replaceAll('"', '""')}"`;
}

function coded(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}
