import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const violations = [];
const sourceExtensions = new Set(['.ts', '.tsx']);

for (const relativePath of [
  'src/policies/ui-policy.ts',
  'src/policies/action-policy.ts',
  'src/policies/navigation-policy.ts'
]) {
  await assertExists(path.join(root, relativePath), `${relativePath} is required by T36 UI Policy Layer`);
}

await scanDirectory(path.join(root, 'src/components'));
await scanDirectory(path.join(root, 'app'));

if (violations.length > 0) {
  console.error('UI Policy check failed:');
  for (const violation of violations) console.error(`- ${violation}`);
  process.exit(1);
}

console.log('UI Policy check passed');

async function assertExists(filePath, message) {
  try {
    await fs.stat(filePath);
  } catch (error) {
    if (error?.code === 'ENOENT') {
      violations.push(message);
      return;
    }
    throw error;
  }
}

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
    if (!entry.isFile() || !sourceExtensions.has(path.extname(entry.name))) continue;

    const relativePath = path.relative(root, fullPath);
    const content = await fs.readFile(fullPath, 'utf8');
    for (const pattern of [
      /\brole\s*={2,3}/,
      /\brole\s*!={1,2}/,
      /\btenantId\s*={2,3}/,
      /\btenantId\s*!={1,2}/,
      /\.tenantId\s*={2,3}/,
      /\.tenantId\s*!={1,2}/,
      /\.permissions\.includes\(/,
      /\bpermission\s*:/i
    ]) {
      if (pattern.test(content)) {
        violations.push(`${relativePath} contains direct role/permission logic; use UI Policy Layer`);
        break;
      }
    }
  }
}
