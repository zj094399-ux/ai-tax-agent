import fs from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const dist = path.join(root, 'dist');
const out = path.join(root, 'out');

run(process.execPath, ['scripts/check-boundaries.mjs']);
run(process.execPath, ['scripts/check-runtime-lock.mjs']);
run(process.execPath, ['scripts/check-ui-policy.mjs']);
run(process.execPath, ['scripts/validate-task-os.mjs']);
run(process.execPath, ['scripts/validate-interaction-regression.mjs']);
run(process.platform === 'win32' ? 'npx.cmd' : 'npx', ['next', 'build']);

await fs.rm(dist, { recursive: true, force: true });
await copyDirectory(out, dist);

async function copyDirectory(source, target) {
  await fs.mkdir(target, { recursive: true });
  for (const entry of await fs.readdir(source, { withFileTypes: true })) {
    const sourcePath = path.join(source, entry.name);
    const targetPath = path.join(target, entry.name);
    if (entry.isDirectory()) await copyDirectory(sourcePath, targetPath);
    else if (entry.isFile()) await fs.copyFile(sourcePath, targetPath);
  }
}

function run(command, args) {
  const result = spawnSync(command, args, {
    cwd: root,
    stdio: 'inherit',
    env: process.env
  });

  if (result.status !== 0) process.exit(result.status || 1);
}
