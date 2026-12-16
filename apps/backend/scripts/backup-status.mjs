import fs from 'node:fs/promises';
import path from 'node:path';

const directory = path.resolve(process.env.BACKUP_DIR || '/app/backups/postgres');
const rpoMinutes = Number(process.env.BACKUP_RPO_MINUTES || 15);
const minimumFreeBytes = Number(process.env.BACKUP_MIN_FREE_BYTES || 1073741824);
const status = JSON.parse(await fs.readFile(path.join(directory, 'latest-status.json'), 'utf8'));
const completedAt = Date.parse(status.completedAt || '');
const ageMinutes = (Date.now() - completedAt) / 60000;
if (!status.ok || status.status !== 'completed') throw new Error('POSTGRES_BACKUP_LAST_RUN_FAILED');
if (!Number.isFinite(ageMinutes) || ageMinutes > rpoMinutes + 1) throw new Error('POSTGRES_BACKUP_RPO_EXCEEDED');
if (!Number.isFinite(minimumFreeBytes) || minimumFreeBytes < 0) throw new Error('BACKUP_MIN_FREE_BYTES_INVALID');
const filesystem = await fs.statfs(directory);
const availableBytes = Number(filesystem.bavail) * Number(filesystem.bsize);
if (!Number.isSafeInteger(availableBytes) || availableBytes < minimumFreeBytes) {
  throw new Error('POSTGRES_BACKUP_CAPACITY_LOW');
}
console.log(JSON.stringify({
  ok: true,
  backupId: status.backupId,
  ageMinutes,
  rpoMinutes,
  availableBytes,
  minimumFreeBytes
}));
