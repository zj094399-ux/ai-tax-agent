import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  createEncryptedPostgresBackup,
  collectPostgresVerificationSnapshot,
  parsePostgresBackupConfig,
  restoreEncryptedPostgresBackup
} from './db/postgres-backup.js';

const BACKUP_KEY = crypto.createHash('sha256').update('p0-05-test-key').digest('hex');

test('postgres backup config requires postgres and a dedicated 256-bit encryption key', () => {
  assert.throws(
    () => parsePostgresBackupConfig({ STORAGE_DRIVER: 'sqlite' }),
    /POSTGRES_BACKUP_REQUIRES_POSTGRES/
  );
  assert.throws(
    () => parsePostgresBackupConfig(postgresEnvironment({ BACKUP_ENCRYPTION_KEY: '' })),
    /BACKUP_ENCRYPTION_KEY_REQUIRED/
  );

  const config = parsePostgresBackupConfig(postgresEnvironment());
  assert.equal(config.database, 'zhangling_backup_test');
  assert.equal(config.retentionDays, 30);
  assert.equal(config.rpoMinutes, 15);
  assert.equal(config.encryptionKey.length, 32);
});

test('postgres backup uses one exported snapshot and writes only an encrypted authenticated artifact', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'zhangling-pg-backup-'));
  const calls = [];
  const client = fakeSnapshotClient('snapshot-42');
  const pool = { connect: async () => client };
  try {
    const result = await createEncryptedPostgresBackup({
      pool,
      environment: postgresEnvironment({ BACKUP_DIR: directory }),
      reason: 'test',
      now: new Date('2026-07-13T06:00:00.000Z'),
      snapshotCollector: async () => verificationSnapshot(),
      commandRunner: async (command, args, options) => {
        calls.push({ command, args, options });
        const output = args.find((arg) => arg.startsWith('--file=')).slice('--file='.length);
        await fs.writeFile(output, 'postgres-custom-dump-fixture', 'utf8');
      }
    });

    assert.equal(result.ok, true);
    assert.equal(client.released, true);
    assert.deepEqual(client.statements.slice(0, 2), ['BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY', 'SELECT pg_export_snapshot() AS snapshot_id']);
    assert.equal(client.statements.at(-1), 'COMMIT');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].command, 'pg_dump');
    assert.ok(calls[0].args.includes('--format=custom'));
    assert.ok(calls[0].args.includes('--snapshot=snapshot-42'));
    assert.equal(JSON.stringify(calls[0].args).includes('backup-password'), false);
    assert.equal(calls[0].options.env.PGPASSWORD, 'backup-password');

    const manifest = JSON.parse(await fs.readFile(result.manifestPath, 'utf8'));
    const artifact = await fs.readFile(result.artifactPath);
    assert.equal(manifest.status, 'completed');
    assert.equal(manifest.encryption.algorithm, 'aes-256-gcm');
    assert.equal(manifest.verification.financialFacts.totalAmountCents, '30000');
    assert.notEqual(artifact.toString('utf8'), 'postgres-custom-dump-fixture');
    assert.equal((await fs.readdir(directory)).some((name) => name.endsWith('.dump')), false);
    assert.match(manifest.manifestHmacSha256, /^[a-f0-9]{64}$/);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('postgres restore verifies the encrypted artifact and restored business facts', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'zhangling-pg-restore-'));
  const sourceClient = fakeSnapshotClient('snapshot-restore');
  const calls = [];
  try {
    const backup = await createEncryptedPostgresBackup({
      pool: { connect: async () => sourceClient },
      environment: postgresEnvironment({ BACKUP_DIR: directory }),
      snapshotCollector: async () => verificationSnapshot(),
      commandRunner: async (_command, args) => {
        const output = args.find((arg) => arg.startsWith('--file=')).slice('--file='.length);
        await fs.writeFile(output, 'restore-source-dump', 'utf8');
      }
    });

    const restored = await restoreEncryptedPostgresBackup({
      manifestPath: backup.manifestPath,
      pool: {},
      environment: postgresEnvironment({ POSTGRES_DB: 'zhangling_restored' }),
      snapshotCollector: async () => verificationSnapshot(),
      commandRunner: async (command, args, options) => calls.push({ command, args, options })
    });

    assert.equal(restored.ok, true);
    assert.equal(restored.verification.matches, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].command, 'pg_restore');
    assert.ok(calls[0].args.includes('--exit-on-error'));
    assert.ok(calls[0].args.includes('--dbname=zhangling_restored'));
    assert.equal(JSON.stringify(calls[0].args).includes('backup-password'), false);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('postgres restore rejects tampering before invoking pg_restore', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'zhangling-pg-tamper-'));
  let restoreCalled = false;
  try {
    const backup = await createEncryptedPostgresBackup({
      pool: { connect: async () => fakeSnapshotClient('snapshot-tamper') },
      environment: postgresEnvironment({ BACKUP_DIR: directory }),
      snapshotCollector: async () => verificationSnapshot(),
      commandRunner: async (_command, args) => {
        const output = args.find((arg) => arg.startsWith('--file=')).slice('--file='.length);
        await fs.writeFile(output, 'tamper-source-dump', 'utf8');
      }
    });
    await fs.appendFile(backup.artifactPath, 'tampered');

    await assert.rejects(
      () => restoreEncryptedPostgresBackup({
        manifestPath: backup.manifestPath,
        pool: {},
        environment: postgresEnvironment({ POSTGRES_DB: 'zhangling_restored' }),
        snapshotCollector: async () => verificationSnapshot(),
        commandRunner: async () => { restoreCalled = true; }
      }),
      /BACKUP_ARTIFACT_HASH_MISMATCH/
    );
    assert.equal(restoreCalled, false);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('postgres backup records a failed status when encrypted artifact storage fails', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'zhangling-pg-storage-failure-'));
  try {
    await assert.rejects(
      () => createEncryptedPostgresBackup({
        pool: { connect: async () => fakeSnapshotClient('snapshot-storage-failure') },
        environment: postgresEnvironment({ BACKUP_DIR: directory }),
        reason: 'scheduled',
        now: new Date('2026-07-13T07:00:00.000Z'),
        snapshotCollector: async () => verificationSnapshot(),
        commandRunner: async (_command, args) => {
          const output = args.find((arg) => arg.startsWith('--file=')).slice('--file='.length);
          await fs.writeFile(output, 'storage-failure-source-dump', 'utf8');
          const artifact = path.join(
            path.dirname(output),
            path.basename(output).replace(/^\./, '').replace(/\.dump\.tmp$/, '.dump.enc')
          );
          await fs.mkdir(artifact);
        }
      }),
      /EISDIR/
    );

    const status = JSON.parse(await fs.readFile(path.join(directory, 'latest-status.json'), 'utf8'));
    assert.equal(status.ok, false);
    assert.equal(status.status, 'failed');
    assert.equal(status.reason, 'scheduled');
    assert.equal(status.errorCode, 'EISDIR');
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('verification snapshot accepts an already connected pg client without reconnecting it', async () => {
  let connectCalled = false;
  const client = {
    release() {},
    async connect() { connectCalled = true; throw new Error('client must not reconnect'); },
    async query(sql) {
      if (sql.includes('information_schema.tables')) return { rows: [] };
      if (sql.includes("contype='f'")) return { rows: [{ total: 0, validated: 0 }] };
      throw new Error(`unexpected query: ${sql}`);
    }
  };

  const snapshot = await collectPostgresVerificationSnapshot(client);

  assert.equal(connectCalled, false);
  assert.deepEqual(snapshot.tables, {});
  assert.deepEqual(snapshot.foreignKeys, { total: 0, validated: 0 });
});

test('verification snapshot reads the canonical formal accounting record columns', async () => {
  const client = {
    release() {},
    async query(sql) {
      if (sql.includes('information_schema.tables')) return { rows: [{ table_name: 'formal_service_records' }] };
      if (sql.includes('string_agg')) return { rows: [{ row_count: 1, content_hash: 'formal-hash' }] };
      if (sql.includes('FROM formal_service_records')) {
        assert.match(sql, /collection_key/);
        assert.match(sql, /record_id/);
        assert.match(sql, /payload_json/);
        return { rows: [{ id: 'voucher:voucher_1', data: { debitCents: 10000, creditCents: 10000 } }] };
      }
      if (sql.includes("contype='f'")) return { rows: [{ total: 1, validated: 1 }] };
      throw new Error(`unexpected query: ${sql}`);
    }
  };

  const snapshot = await collectPostgresVerificationSnapshot(client);

  assert.equal(snapshot.financialFacts.recordCount, 1);
  assert.equal(snapshot.financialFacts.amountFieldCount, 2);
  assert.equal(snapshot.financialFacts.totalAmountCents, '20000');
});

function postgresEnvironment(overrides = {}) {
  return {
    STORAGE_DRIVER: 'postgres',
    POSTGRES_HOST: '127.0.0.1',
    POSTGRES_PORT: '5432',
    POSTGRES_DB: 'zhangling_backup_test',
    POSTGRES_USER: 'backup_user',
    POSTGRES_PASSWORD: 'backup-password',
    BACKUP_ENCRYPTION_KEY: BACKUP_KEY,
    BACKUP_RETENTION_DAYS: '30',
    BACKUP_RPO_MINUTES: '15',
    ...overrides
  };
}

function fakeSnapshotClient(snapshotId) {
  return {
    statements: [],
    released: false,
    async query(sql) {
      this.statements.push(sql);
      if (sql === 'SELECT pg_export_snapshot() AS snapshot_id') return { rows: [{ snapshot_id: snapshotId }] };
      return { rows: [] };
    },
    release() { this.released = true; }
  };
}

function verificationSnapshot() {
  return {
    tables: {
      organizations: { rowCount: 1, contentHash: 'org-hash' },
      users: { rowCount: 3, contentHash: 'user-hash' },
      tickets: { rowCount: 1, contentHash: 'ticket-hash' },
      approval_requests: { rowCount: 1, contentHash: 'approval-hash' },
      formal_service_records: { rowCount: 2, contentHash: 'accounting-hash' },
      audit_logs: { rowCount: 4, contentHash: 'audit-hash' }
    },
    financialFacts: {
      recordCount: 2,
      amountFieldCount: 3,
      totalAmountCents: '30000',
      contentHash: 'financial-hash'
    },
    foreignKeys: { total: 10, validated: 10 }
  };
}
