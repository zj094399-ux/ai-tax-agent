import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { openFoundationDatabase } from './db/connection.js';
import { createInitialStore } from './logic.js';
import { StructuredStoreRepository } from './repositories/structured-store-repository.js';
import { migrateSqliteToPostgres } from './db/sqlite-postgres-migration.js';
import { createPostgresPool, getPostgresConfig, hasPostgresConnectionConfig } from './db/postgres.js';

test('sqlite to postgres migration defaults to read-only dry-run', async () => {
  const fixture = await sqliteFixture();
  try {
    const report = await migrateSqliteToPostgres({ sourceFile: fixture.file });
    assert.equal(report.mode, 'dry-run');
    assert.equal(report.sourceSha256.length, 64);
    assert.equal(report.tables.find((item) => item.name === 'organizations').sourceCount, 1);
    assert.deepEqual(report.financialFacts.source, {
      recordCount: 1,
      amountFieldCount: 3,
      amountCentsTotal: '30000',
      hash: report.financialFacts.source.hash
    });
    assert.equal(report.financialFacts.target, null);
    assert.equal(report.backupFile, null);
  } finally {
    fixture.database.close();
    await fs.rm(fixture.directory, { recursive: true, force: true });
  }
});

test('sqlite to postgres migration copies a fresh database and verifies every row hash', async (t) => {
  if (!hasPostgresConnectionConfig(getPostgresConfig())) {
    t.skip('postgres connection is not configured');
    return;
  }
  const fixture = await sqliteFixture();
  const pool = await createPostgresPool(process.env);
  try {
    await pool.query('DROP SCHEMA IF EXISTS public CASCADE');
    await pool.query('CREATE SCHEMA public');
    const report = await migrateSqliteToPostgres({ sourceFile: fixture.file, pool, dryRun: false });
    assert.equal(report.mode, 'execute');
    assert.equal(report.verified, true);
    assert.equal(report.tables.every((item) => item.sourceCount === item.targetCount && item.sourceHash === item.targetHash), true);
    assert.deepEqual(report.financialFacts.target, report.financialFacts.source);
    assert.equal(Boolean(report.backupFile), true);
    await fs.access(report.backupFile);
  } finally {
    fixture.database.close();
    await pool.end();
    await fs.rm(fixture.directory, { recursive: true, force: true });
  }
});

test('sqlite to postgres migration rolls back every inserted row when verification fails', async (t) => {
  if (!hasPostgresConnectionConfig(getPostgresConfig())) {
    t.skip('postgres connection is not configured');
    return;
  }
  const fixture = await sqliteFixture();
  const pool = await createPostgresPool(process.env);
  const sabotagedPool = {
    query: (...args) => pool.query(...args),
    async connect() {
      const client = await pool.connect();
      return {
        release: () => client.release(),
        async query(text, values) {
          if (/^SELECT "id","name","status","created_at","updated_at","deleted_at" FROM "organizations"$/.test(text)) {
            return { rows: [], rowCount: 0 };
          }
          return client.query(text, values);
        }
      };
    }
  };
  try {
    await pool.query('DROP SCHEMA IF EXISTS public CASCADE');
    await pool.query('CREATE SCHEMA public');
    await assert.rejects(
      () => migrateSqliteToPostgres({ sourceFile: fixture.file, pool: sabotagedPool, dryRun: false }),
      (error) => error.code === 'POSTGRES_MIGRATION_VERIFY_FAILED_organizations'
    );
    const retained = await pool.query('SELECT COUNT(*)::integer AS count FROM organizations');
    assert.equal(retained.rows[0].count, 0);
  } finally {
    fixture.database.close();
    await pool.end();
    await fs.rm(fixture.directory, { recursive: true, force: true });
  }
});

async function sqliteFixture() {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'sqlite-postgres-migration-'));
  const file = path.join(directory, 'source.sqlite');
  const database = openFoundationDatabase(file);
  const repository = new StructuredStoreRepository(database);
  const store = createInitialStore();
  store.accountingVoucherEntries = [{
    voucherEntryId: 'voucher_entry_migration_amount',
    organizationId: store.organizations[0].id,
    enterpriseId: store.enterprises[0].id,
    accountBookId: 'account_book_migration',
    status: 'posted',
    amountCents: 10000,
    debitTotalCents: 10000,
    creditTotalCents: 10000,
    createdAt: '2026-07-13T00:00:00.000Z',
    updatedAt: '2026-07-13T00:00:00.000Z'
  }];
  repository.saveStore(store, { expectedRevision: 0 });
  return { directory, file, database };
}
