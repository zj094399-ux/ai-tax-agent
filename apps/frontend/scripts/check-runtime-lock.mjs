import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const violations = [];
const retiredPaths = [
  'src/mocks',
  'src/stores',
  'src/runtime/task-flow-runtime.ts',
  'src/domains/index.ts'
];

for (const relativePath of retiredPaths) {
  if (await exists(path.join(root, relativePath))) {
    violations.push(`${relativePath} is retired and must not return to the production runtime`);
  }
}

await scanDirectory(path.join(root, 'app'));
await scanDirectory(path.join(root, 'src'));

if (violations.length > 0) {
  console.error('Runtime Lock check failed:');
  for (const violation of violations) console.error(`- ${violation}`);
  process.exit(1);
}

console.log('Runtime Lock check passed: official UI uses server-backed workflow facts');

async function scanDirectory(directory) {
  let entries;
  try {
    entries = await fs.readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error?.code === 'ENOENT') return;
    throw error;
  }

  for (const entry of entries) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      await scanDirectory(fullPath);
      continue;
    }
    if (!entry.isFile() || !['.ts', '.tsx'].includes(path.extname(entry.name))) continue;

    const relativePath = path.relative(root, fullPath);
    const content = await fs.readFile(fullPath, 'utf8');
    if (/from\s+['"]@\/(mocks|stores|runtime)/.test(content)) {
      violations.push(`${relativePath} imports a retired local business runtime`);
    }
    if (/\btask\.status\s*=(?!=)/.test(content)) {
      violations.push(`${relativePath} directly assigns task.status`);
    }
    if (/\bsetTaskStatus\b/.test(content)) {
      violations.push(`${relativePath} references setTaskStatus`);
    }
  }
}

async function exists(filePath) {
  try {
    await fs.stat(filePath);
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}
