import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { execFileSync } from 'node:child_process';

const root = path.resolve(import.meta.dirname, '..');
const trackedFiles = execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' })
  .trim()
  .split('\n')
  .filter((file) => file && fs.existsSync(path.join(root, file)));

const operationalBackendModules = new Set([
  'apps/backend/server/db/legacy-migration.js',
  'apps/backend/server/db/module-migration-status.js',
  'apps/backend/server/db/postgres-self-hosted-init.js',
  'apps/backend/server/db/sqlite-postgres-migration.js',
  'apps/backend/server/repositories/foundation-repository.js'
]);

test('production source contains no legacy frontend entry or test-only runtime modules', () => {
  assert.equal(trackedFiles.includes('apps/frontend/index.html'), false);

  const backendFiles = trackedFiles.filter((file) => (
    file.startsWith('apps/backend/server/')
      && file.endsWith('.js')
      && !file.endsWith('.test.js')
  ));
  const backendReachable = reachableFiles({
    candidates: backendFiles,
    entries: ['apps/backend/server/index.js'],
    aliasRoot: 'apps/backend/server'
  });
  const backendOrphans = backendFiles.filter((file) => (
    !backendReachable.has(file) && !operationalBackendModules.has(file)
  ));
  assert.deepEqual(backendOrphans, []);

  const frontendFiles = trackedFiles.filter((file) => (
    (file.startsWith('apps/frontend/app/') || file.startsWith('apps/frontend/src/'))
      && /\.(?:css|js|jsx|ts|tsx)$/.test(file)
  ));
  const frontendEntries = frontendFiles.filter((file) => file.startsWith('apps/frontend/app/'));
  const frontendReachable = reachableFiles({
    candidates: frontendFiles,
    entries: frontendEntries,
    aliasRoot: 'apps/frontend/src'
  });
  const frontendOrphans = frontendFiles.filter((file) => !frontendReachable.has(file));
  assert.deepEqual(frontendOrphans, []);
});

function reachableFiles({ candidates, entries, aliasRoot }) {
  const candidatesSet = new Set(candidates);
  const reached = new Set();

  function visit(file) {
    if (reached.has(file) || !candidatesSet.has(file)) return;
    reached.add(file);
    const source = fs.readFileSync(path.join(root, file), 'utf8');
    const imports = source.matchAll(
      /(?:import|export)\s+(?:[^'"()]*?\s+from\s*)?['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)|require\s*\(\s*['"]([^'"]+)['"]\s*\)/g
    );
    for (const match of imports) {
      const target = resolveImport(file, match[1] || match[2] || match[3]);
      if (target) visit(target);
    }
  }

  function resolveImport(from, specifier) {
    let base;
    if (specifier.startsWith('@/')) {
      base = path.posix.join(aliasRoot, specifier.slice(2));
    } else if (specifier.startsWith('.')) {
      base = path.posix.normalize(path.posix.join(path.posix.dirname(from), specifier));
    } else {
      return null;
    }
    const possibilities = [
      base,
      ...['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.css'].map((extension) => `${base}${extension}`),
      ...['index.js', 'index.ts', 'index.tsx', 'index.jsx'].map((name) => path.posix.join(base, name))
    ];
    return possibilities.find((candidate) => candidatesSet.has(candidate)) || null;
  }

  entries.forEach(visit);
  return reached;
}
