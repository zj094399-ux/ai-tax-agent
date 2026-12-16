import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';

test('postgres storage and CLI expose encrypted backup and verified restore', async () => {
  const [storage, backupScript, restoreScript, packageFile] = await Promise.all([
    fs.readFile(new URL('./storage.js', import.meta.url), 'utf8'),
    fs.readFile(new URL('../scripts/backup-database.mjs', import.meta.url), 'utf8'),
    fs.readFile(new URL('../scripts/restore-postgres-backup.mjs', import.meta.url), 'utf8'),
    fs.readFile(new URL('../package.json', import.meta.url), 'utf8')
  ]);

  assert.match(storage, /createEncryptedPostgresBackup/);
  assert.doesNotMatch(storage, /POSTGRES_BACKUP_NOT_IMPLEMENTED/);
  assert.match(backupScript, /createEncryptedPostgresBackup/);
  assert.match(restoreScript, /restoreEncryptedPostgresBackup/);
  assert.match(packageFile, /"restore:postgres"/);
  assert.match(packageFile, /"backup:status"/);
});

test('production containers schedule 15 minute backups and archive WAL outside the database volume', async () => {
  const [dockerfile, compose, scheduler, statusCheck] = await Promise.all([
    fs.readFile(new URL('../Dockerfile', import.meta.url), 'utf8'),
    fs.readFile(new URL('../docker-compose.yml', import.meta.url), 'utf8'),
    fs.readFile(new URL('../scripts/run-postgres-backup-scheduler.sh', import.meta.url), 'utf8'),
    fs.readFile(new URL('../scripts/backup-status.mjs', import.meta.url), 'utf8')
  ]);

  assert.match(dockerfile, /postgresql17-client/);
  assert.match(dockerfile, /until apk upgrade --no-cache/);
  assert.match(dockerfile, /if \[ "\$attempt" -ge 3 \]/);
  assert.match(compose, /archive_mode=on/);
  assert.match(compose, /archive_command=/);
  assert.match(compose, /wal-archive/);
  assert.match(compose, /backup:/);
  assert.match(compose, /BACKUP_INTERVAL_SECONDS: 900/);
  assert.match(compose, /BACKUP_ENCRYPTION_KEY/);
  assert.match(compose, /BACKUP_HOST_PATH/);
  assert.match(compose, /WAL_ARCHIVE_HOST_PATH/);
  assert.match(compose, /storage-init:/);
  assert.match(compose, /service_completed_successfully/);
  assert.match(compose, /chown -R 1000:1000 \/app\/backups/);
  assert.match(compose, /chown -R 999:999 \/wal-archive/);
  assert.match(scheduler, /BACKUP_INTERVAL_SECONDS/);
  assert.match(scheduler, /node apps\/backend\/scripts\/backup-database\.mjs/);
  assert.match(scheduler, /backup-status\.mjs/);
  assert.match(statusCheck, /POSTGRES_BACKUP_CAPACITY_LOW/);
  assert.match(statusCheck, /BACKUP_MIN_FREE_BYTES/);
});

test('deployment and destructive migration stop before candidate startup when backup fails', async () => {
  const [update, migration] = await Promise.all([
    fs.readFile(new URL('../deployment/server/update.sh', import.meta.url), 'utf8'),
    fs.readFile(new URL('../scripts/migrate-sqlite-to-postgres.mjs', import.meta.url), 'utf8')
  ]);

  assert.match(update, /create_database_backup/);
  assert.match(update, /node apps\/backend\/scripts\/backup-database\.mjs --reason=pre-deploy/);
  assert.ok(update.lastIndexOf('pull_and_verify_images') < update.lastIndexOf('create_database_backup'));
  assert.ok(update.lastIndexOf('create_database_backup') < update.lastIndexOf('extract_frontend_release'));
  assert.ok(update.lastIndexOf('create_database_backup') < update.lastIndexOf('start_candidate'));
  assert.doesNotMatch(update, /\$DOCKER compose down|docker compose down/);
  assert.match(migration, /createEncryptedPostgresBackup/);
  assert.match(migration, /pre-migration/);
  assert.ok(migration.indexOf('createEncryptedPostgresBackup') < migration.indexOf('migrateSqliteToPostgres'));
});

test('official postgres smoke performs a destructive restore drill and WAL archive check', async () => {
  const smoke = await fs.readFile(new URL('../scripts/docker-postgres-smoke-test.sh', import.meta.url), 'utf8');
  assert.match(smoke, /--reason=recovery-drill/);
  assert.match(smoke, /DROP SCHEMA public CASCADE/);
  assert.match(smoke, /restore-postgres-backup\.mjs/);
  assert.match(smoke, /POSTGRES_RESTORE_DB/);
  assert.match(smoke, /ticket_recovery_drill/);
  assert.match(smoke, /approval_recovery_drill/);
  assert.match(smoke, /accountingVoucherEntries/);
  assert.match(smoke, /accountingLedgerEntries/);
  assert.match(smoke, /recovery_business_fact_count/);
  assert.match(smoke, /pg_switch_wal\(\)/);
  assert.match(smoke, /RECOVERY_DRILL_RTO_SECONDS/);
});
