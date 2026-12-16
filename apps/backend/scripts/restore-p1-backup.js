import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export async function restoreP1Backup({ backupFile, destinationFile }) {
  const backup = path.resolve(backupFile);
  const destination = path.resolve(destinationFile);
  if (backup === destination) throw codedError('BACKUP_DESTINATION_MUST_DIFFER');
  const stat = await fs.stat(backup);
  if (!stat.isFile()) throw codedError('BACKUP_NOT_FOUND');
  try {
    await fs.access(destination);
    throw codedError('RESTORE_DESTINATION_ALREADY_EXISTS');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  await fs.mkdir(path.dirname(destination), { recursive: true });
  await fs.copyFile(backup, destination, fs.constants.COPYFILE_EXCL);
  return { backupFile: backup, destinationFile: destination, bytes: stat.size };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const result = await restoreP1Backup({
    backupFile: valueAfter('--backup'),
    destinationFile: valueAfter('--destination')
  });
  console.log(JSON.stringify(result, null, 2));
}

function valueAfter(flag) {
  const index = process.argv.indexOf(flag);
  return index >= 0 ? process.argv[index + 1] : '';
}

function codedError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}
