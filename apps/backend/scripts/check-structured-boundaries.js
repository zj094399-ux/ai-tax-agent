import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MODULE_MIGRATION_STATUS,
  allBusinessModulesStructured
} from '../server/db/module-migration-status.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

export async function checkStructuredBoundaries(projectRoot = root) {
  const runtimeFiles = await listJavaScriptFiles(path.join(projectRoot, 'server'));
  const businessFiles = runtimeFiles.filter((file) => {
    return !file.endsWith('.test.js')
      && !file.includes(`${path.sep}db${path.sep}`)
      && !file.includes(`${path.sep}repositories${path.sep}`)
      && !file.endsWith(`${path.sep}storage.js`);
  });
  const runtimeSource = await readSources(runtimeFiles.filter((file) => !file.endsWith('.test.js')));
  const businessSource = await readSources(businessFiles);
  const violations = [];

  for (const [file, source] of runtimeSource) {
    if (/\bapp_state\b/.test(source)) violations.push(`${relative(projectRoot, file)}: app_state`);
    if (/store\.json/.test(source)) violations.push(`${relative(projectRoot, file)}: runtime store.json`);
  }
  for (const [file, source] of businessSource) {
    if (/\.prepare\s*\(|\bDatabaseSync\b|\bSELECT\s+.+\bFROM\b|\bINSERT\s+INTO\b|\bUPDATE\s+\w+\s+SET\b|\bDELETE\s+FROM\b/i.test(source)) {
      violations.push(`${relative(projectRoot, file)}: direct SQL outside repository`);
    }
  }
  if (!allBusinessModulesStructured()) {
    violations.push('module migration status contains non-structured modules');
  }
  return {
    ok: violations.length === 0,
    violations,
    modules: MODULE_MIGRATION_STATUS,
    checkedRuntimeFiles: runtimeSource.size,
    checkedBusinessFiles: businessSource.size
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const result = await checkStructuredBoundaries();
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exitCode = 1;
}

async function listJavaScriptFiles(directory) {
  const result = [];
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) result.push(...await listJavaScriptFiles(fullPath));
    else if (entry.isFile() && entry.name.endsWith('.js')) result.push(fullPath);
  }
  return result;
}

async function readSources(files) {
  return new Map(await Promise.all(files.map(async (file) => {
    return [file, await fs.readFile(file, 'utf8')];
  })));
}

function relative(projectRoot, file) {
  return path.relative(projectRoot, file);
}
