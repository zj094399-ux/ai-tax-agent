import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const backendRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const repositoryRoot = path.resolve(backendRoot, '..', '..');

const forbiddenPatterns = [
  {
    label: 'backend tests must not read or import apps/frontend',
    pattern: /\bapps\/frontend\b/
  },
  {
    label: 'backend tests must not traverse into frontend source',
    pattern: /(?:\.\.\/)+frontend\b/
  },
  {
    label: 'legacy SPA app.js is not a backend test contract',
    pattern: /frontend\/src\/app\.js\b/
  },
  {
    label: 'frontend supplier mocks are retired; supplier/provider belongs to backend domain',
    pattern: /frontend\/src\/suppliers\b/
  },
  {
    label: 'frontend gateway mocks are retired; gateway/provider belongs to backend domain',
    pattern: /frontend\/src\/gateway\b/
  },
  {
    label: 'frontend design-system files are implementation details',
    pattern: /frontend\/src\/design-system\b/
  },
  {
    label: 'legacy chat-os files are not a backend test contract',
    pattern: /frontend\/src\/chat-os\b/
  },
  {
    label: 'legacy work-os files are not a backend test contract',
    pattern: /frontend\/src\/work-os\b/
  },
  {
    label: 'legacy analytics-os files are not a backend test contract',
    pattern: /frontend\/src\/analytics-os\b/
  },
  {
    label: 'legacy dev-os files are not a backend test contract',
    pattern: /frontend\/src\/dev-os\b/
  }
];

export async function checkBackendTestBoundaries(projectRoot = backendRoot) {
  const testFiles = (await Promise.all([
    listTestFiles(path.join(projectRoot, 'server')),
    listTestFiles(path.join(projectRoot, 'contract-tests'))
  ])).flat().sort();
  const violations = [];

  for (const file of testFiles) {
    const source = await fs.readFile(file, 'utf8');
    const lines = source.split(/\r?\n/);

    for (const [index, line] of lines.entries()) {
      for (const rule of forbiddenPatterns) {
        if (!rule.pattern.test(line)) continue;

        violations.push({
          file: path.relative(repositoryRoot, file),
          line: index + 1,
          rule: rule.label,
          match: line.trim()
        });
      }
    }
  }

  return {
    ok: violations.length === 0,
    violations,
    checkedTestFiles: testFiles.length
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const result = await checkBackendTestBoundaries();
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exitCode = 1;
}

async function listTestFiles(directory) {
  const result = [];
  if (!await exists(directory)) return result;
  const entries = await fs.readdir(directory, { withFileTypes: true });

  for (const entry of entries) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      result.push(...await listTestFiles(fullPath));
      continue;
    }

    if (entry.isFile() && entry.name.endsWith('.test.js')) result.push(fullPath);
  }

  return result.sort();
}

async function exists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}
