import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { getPostgresConfig, hasPostgresConnectionConfig } from './postgres.js';

const MANIFEST_VERSION = 1;

export function parsePostgresBackupConfig(environment = process.env) {
  if (String(environment.STORAGE_DRIVER || '').toLowerCase() !== 'postgres') {
    throw codedError('POSTGRES_BACKUP_REQUIRES_POSTGRES');
  }
  const postgres = getPostgresConfig(environment);
  if (!hasPostgresConnectionConfig(postgres)) throw codedError('POSTGRES_CONNECTION_NOT_CONFIGURED');
  const connection = normalizeConnection(postgres);
  const encryptionKey = parseEncryptionKey(environment.BACKUP_ENCRYPTION_KEY);
  return {
    ...connection,
    encryptionKey,
    backupDir: path.resolve(environment.BACKUP_DIR || '/app/backups/postgres'),
    retentionDays: positiveInteger(environment.BACKUP_RETENTION_DAYS, 30, 'BACKUP_RETENTION_DAYS_INVALID'),
    rpoMinutes: positiveInteger(environment.BACKUP_RPO_MINUTES, 15, 'BACKUP_RPO_MINUTES_INVALID')
  };
}

export async function createEncryptedPostgresBackup({
  pool,
  environment = process.env,
  reason = 'scheduled',
  now = new Date(),
  snapshotCollector = collectPostgresVerificationSnapshot,
  commandRunner = runCommand
} = {}) {
  if (!pool) throw codedError('POSTGRES_POOL_REQUIRED');
  const config = parsePostgresBackupConfig(environment);
  await fs.mkdir(config.backupDir, { recursive: true, mode: 0o700 });
  const backupId = `zhangling-${timestampForFile(now)}-${crypto.randomBytes(4).toString('hex')}`;
  const plainPath = path.join(config.backupDir, `.${backupId}.dump.tmp`);
  const artifactPath = path.join(config.backupDir, `${backupId}.dump.enc`);
  const manifestPath = path.join(config.backupDir, `${backupId}.manifest.json`);
  const client = await pool.connect();
  let verification;
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const exported = await client.query('SELECT pg_export_snapshot() AS snapshot_id');
    const snapshotId = String(exported.rows[0]?.snapshot_id || '');
    if (!snapshotId) throw codedError('POSTGRES_SNAPSHOT_EXPORT_FAILED');
    verification = await snapshotCollector(client);
    await commandRunner('pg_dump', dumpArguments(config, snapshotId, plainPath), commandOptions(config));
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    await writeLatestStatus(config.backupDir, {
      ok: false,
      status: 'failed',
      reason: safeReason(reason),
      failedAt: now.toISOString(),
      errorCode: error.code || 'POSTGRES_BACKUP_FAILED'
    });
    throw error;
  } finally {
    client.release();
  }

  try {
    const plaintext = await fs.readFile(plainPath);
    const plaintextSha256 = sha256(plaintext);
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', config.encryptionKey, iv);
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const authenticationTag = cipher.getAuthTag();
    await fs.writeFile(artifactPath, encrypted, { mode: 0o600 });
    const manifestPayload = {
      version: MANIFEST_VERSION,
      backupId,
      status: 'completed',
      reason: safeReason(reason),
      createdAt: now.toISOString(),
      database: config.database,
      rpoMinutes: config.rpoMinutes,
      artifact: {
        file: path.basename(artifactPath),
        bytes: encrypted.length,
        sha256: sha256(encrypted),
        plaintextSha256
      },
      encryption: {
        algorithm: 'aes-256-gcm',
        iv: iv.toString('hex'),
        authenticationTag: authenticationTag.toString('hex')
      },
      verification
    };
    const manifest = withManifestHmac(manifestPayload, config.encryptionKey);
    await fs.writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
    await writeLatestStatus(config.backupDir, {
      ok: true,
      status: 'completed',
      backupId,
      completedAt: now.toISOString(),
      manifestPath,
      artifactPath
    });
    await pruneExpiredBackups(config.backupDir, config.retentionDays, now);
    return { ok: true, backupId, manifestPath, artifactPath, verification };
  } catch (error) {
    await writeLatestStatus(config.backupDir, {
      ok: false,
      status: 'failed',
      reason: safeReason(reason),
      failedAt: now.toISOString(),
      errorCode: error.code || 'POSTGRES_BACKUP_FAILED'
    }).catch(() => {});
    throw error;
  } finally {
    await fs.rm(plainPath, { force: true });
  }
}

export async function restoreEncryptedPostgresBackup({
  manifestPath,
  pool,
  environment = process.env,
  snapshotCollector = collectPostgresVerificationSnapshot,
  commandRunner = runCommand,
  now = new Date()
} = {}) {
  if (!manifestPath) throw codedError('BACKUP_MANIFEST_REQUIRED');
  if (!pool) throw codedError('POSTGRES_POOL_REQUIRED');
  const config = parsePostgresBackupConfig(environment);
  const resolvedManifest = path.resolve(manifestPath);
  const manifest = JSON.parse(await fs.readFile(resolvedManifest, 'utf8'));
  verifyManifestHmac(manifest, config.encryptionKey);
  if (manifest.version !== MANIFEST_VERSION || manifest.status !== 'completed') {
    throw codedError('BACKUP_MANIFEST_UNSUPPORTED');
  }
  const artifactPath = path.resolve(path.dirname(resolvedManifest), manifest.artifact.file);
  const encrypted = await fs.readFile(artifactPath);
  if (sha256(encrypted) !== manifest.artifact.sha256) throw codedError('BACKUP_ARTIFACT_HASH_MISMATCH');
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    config.encryptionKey,
    Buffer.from(manifest.encryption.iv, 'hex')
  );
  decipher.setAuthTag(Buffer.from(manifest.encryption.authenticationTag, 'hex'));
  let plaintext;
  try {
    plaintext = Buffer.concat([decipher.update(encrypted), decipher.final()]);
  } catch {
    throw codedError('BACKUP_DECRYPTION_FAILED');
  }
  if (sha256(plaintext) !== manifest.artifact.plaintextSha256) {
    throw codedError('BACKUP_PLAINTEXT_HASH_MISMATCH');
  }
  const temporaryDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'zhangling-pg-restore-'));
  const dumpPath = path.join(temporaryDirectory, `${manifest.backupId}.dump`);
  try {
    await fs.writeFile(dumpPath, plaintext, { mode: 0o600 });
    await commandRunner('pg_restore', restoreArguments(config, dumpPath), commandOptions(config));
    const actual = await snapshotCollector(pool);
    const matches = stableStringify(actual) === stableStringify(manifest.verification);
    if (!matches) throw codedError('POSTGRES_RESTORE_VERIFICATION_FAILED');
    const report = {
      ok: true,
      backupId: manifest.backupId,
      restoredAt: now.toISOString(),
      targetDatabase: config.database,
      verification: { matches: true, expected: manifest.verification, actual }
    };
    const reportPath = path.join(
      path.dirname(resolvedManifest),
      `${manifest.backupId}.restore-${timestampForFile(now)}.json`
    );
    await fs.writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
    return { ...report, reportPath };
  } finally {
    await fs.rm(temporaryDirectory, { recursive: true, force: true });
  }
}

export async function collectPostgresVerificationSnapshot(database) {
  const { client, release } = await acquireClient(database);
  try {
    const tablesResult = await client.query(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema='public' AND table_type='BASE TABLE'
       ORDER BY table_name`
    );
    const tables = {};
    for (const row of tablesResult.rows) {
      const table = String(row.table_name);
      const identifier = quoteIdentifier(table);
      const result = await client.query(
        `SELECT COUNT(*)::bigint AS row_count,
                md5(COALESCE(string_agg(row_hash,'' ORDER BY row_hash),'')) AS content_hash
         FROM (SELECT md5(to_jsonb(t)::text) AS row_hash FROM ${identifier} t) rows`
      );
      tables[table] = {
        rowCount: Number(result.rows[0]?.row_count || 0),
        contentHash: String(result.rows[0]?.content_hash || '')
      };
    }
    const formalRecords = tables.formal_service_records
      ? await client.query(
          `SELECT collection_key || ':' || record_id AS id, payload_json AS data
           FROM formal_service_records
           ORDER BY collection_key,record_id`
        )
      : { rows: [] };
    const financialFacts = buildFinancialFingerprint(formalRecords.rows);
    const foreignKeyResult = await client.query(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE convalidated)::int AS validated
       FROM pg_constraint
       WHERE contype='f' AND connamespace='public'::regnamespace`
    );
    return {
      tables,
      financialFacts,
      foreignKeys: {
        total: Number(foreignKeyResult.rows[0]?.total || 0),
        validated: Number(foreignKeyResult.rows[0]?.validated || 0)
      }
    };
  } finally {
    release();
  }
}

export async function pruneExpiredBackups(directory, retentionDays, now = new Date()) {
  const threshold = now.getTime() - retentionDays * 24 * 60 * 60 * 1000;
  let entries = [];
  try {
    entries = await fs.readdir(directory, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isFile() || !/^zhangling-.*\.(dump\.enc|manifest\.json|restore-.*\.json)$/.test(entry.name)) continue;
    const file = path.join(directory, entry.name);
    const stat = await fs.stat(file);
    if (stat.mtimeMs < threshold) await fs.rm(file, { force: true });
  }
}

async function acquireClient(database) {
  if (typeof database?.query === 'function' && typeof database?.release === 'function') {
    return { client: database, release: () => {} };
  }
  if (typeof database?.connect === 'function') {
    const client = await database.connect();
    return { client, release: () => client.release() };
  }
  if (typeof database?.query === 'function') return { client: database, release: () => {} };
  throw codedError('POSTGRES_POOL_REQUIRED');
}

function buildFinancialFingerprint(records) {
  const facts = [];
  for (const record of records) collectAmountFacts(parseJsonValue(record.data), `${record.id}.data`, facts);
  facts.sort((left, right) => left.path.localeCompare(right.path));
  const total = facts.reduce((sum, fact) => sum + BigInt(fact.value), 0n);
  return {
    recordCount: records.length,
    amountFieldCount: facts.length,
    totalAmountCents: total.toString(),
    contentHash: sha256(Buffer.from(stableStringify(facts)))
  };
}

function parseJsonValue(value) {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return null; }
}

function collectAmountFacts(value, currentPath, output) {
  if (Array.isArray(value)) {
    value.forEach((item, index) => collectAmountFacts(item, `${currentPath}[${index}]`, output));
    return;
  }
  if (!value || typeof value !== 'object') return;
  for (const [key, item] of Object.entries(value)) {
    const nextPath = `${currentPath}.${key}`;
    if (/Cents$/.test(key) && Number.isSafeInteger(item)) output.push({ path: nextPath, value: String(item) });
    else collectAmountFacts(item, nextPath, output);
  }
}

function dumpArguments(config, snapshotId, outputPath) {
  return [
    `--host=${config.host}`,
    `--port=${config.port}`,
    `--username=${config.user}`,
    `--dbname=${config.database}`,
    '--format=custom',
    '--no-owner',
    '--no-privileges',
    `--snapshot=${snapshotId}`,
    `--file=${outputPath}`
  ];
}

function restoreArguments(config, dumpPath) {
  return [
    `--host=${config.host}`,
    `--port=${config.port}`,
    `--username=${config.user}`,
    `--dbname=${config.database}`,
    '--exit-on-error',
    '--no-owner',
    '--no-privileges',
    dumpPath
  ];
}

function commandOptions(config) {
  return { env: { ...process.env, PGPASSWORD: config.password } };
}

function normalizeConnection(config) {
  if (!config.connectionString) return config;
  let url;
  try {
    url = new URL(config.connectionString);
  } catch {
    throw codedError('POSTGRES_CONNECTION_URL_INVALID');
  }
  return {
    ...config,
    host: url.hostname,
    port: Number(url.port || 5432),
    database: decodeURIComponent(url.pathname.replace(/^\//, '')),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password)
  };
}

function parseEncryptionKey(value) {
  const text = String(value || '').trim();
  if (!text) throw codedError('BACKUP_ENCRYPTION_KEY_REQUIRED');
  let key;
  if (/^[a-f0-9]{64}$/i.test(text)) key = Buffer.from(text, 'hex');
  else {
    try { key = Buffer.from(text, 'base64'); } catch { key = null; }
  }
  if (!key || key.length !== 32) throw codedError('BACKUP_ENCRYPTION_KEY_INVALID');
  return key;
}

function positiveInteger(value, fallback, code) {
  if (value === undefined || value === '') return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) throw codedError(code);
  return parsed;
}

function withManifestHmac(payload, key) {
  return {
    ...payload,
    manifestHmacSha256: crypto.createHmac('sha256', key).update(stableStringify(payload)).digest('hex')
  };
}

function verifyManifestHmac(manifest, key) {
  const { manifestHmacSha256, ...payload } = manifest;
  const expected = crypto.createHmac('sha256', key).update(stableStringify(payload)).digest();
  const actual = Buffer.from(String(manifestHmacSha256 || ''), 'hex');
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) {
    throw codedError('BACKUP_MANIFEST_HMAC_MISMATCH');
  }
}

function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function timestampForFile(value) {
  return value.toISOString().replace(/[:.]/g, '-');
}

function safeReason(value) {
  return String(value || 'scheduled').replace(/[^a-zA-Z0-9:_-]/g, '_').slice(0, 80);
}

function quoteIdentifier(value) {
  return `"${String(value).replaceAll('"', '""')}"`;
}

async function writeLatestStatus(directory, status) {
  await fs.writeFile(path.join(directory, 'latest-status.json'), `${JSON.stringify(status, null, 2)}\n`, { mode: 0o600 });
}

async function runCommand(command, args, options) {
  await new Promise((resolve, reject) => {
    const child = spawn(command, args, { ...options, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr = `${stderr}${chunk}`.slice(-4000); });
    child.once('error', (error) => reject(codedError('POSTGRES_BACKUP_COMMAND_UNAVAILABLE', error)));
    child.once('exit', (code) => {
      if (code === 0) resolve();
      else reject(codedError('POSTGRES_BACKUP_COMMAND_FAILED', new Error(stderr.trim() || `exit ${code}`)));
    });
  });
}

function codedError(code, cause) {
  const error = new Error(code);
  error.code = code;
  if (cause) error.cause = cause;
  return error;
}
