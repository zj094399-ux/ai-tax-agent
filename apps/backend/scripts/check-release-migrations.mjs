import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const destructivePattern = /\b(?:DROP\s+TABLE|DROP\s+COLUMN|TRUNCATE|ALTER\s+COLUMN\s+\S+\s+TYPE|ALTER\s+TABLE\b[^\r\n;]*\bRENAME\s+TO|RENAME\s+(?:TABLE|COLUMN)|DELETE\s+FROM)\b/i;
const reviewedSystemReconciliationPatterns = [
  /^\s*'DELETE FROM role_permissions WHERE role_id=\$1 \/\* release-safe: reconcile system-owned RBAC grants \*\/\s*',\s*$/i,
  /^\s*ALTER\s+TABLE\s+(business_case_events|business_cases|business_object_events|business_objects)\s+RENAME\s+TO\s+\1_t80_business_type\s*;\s*\/\*\s*release-safe:\s*rename verified T80 business-type source to transactional shadow\s*\*\/\s*$/i,
  /^\s*DROP\s+TABLE\s+(?:business_case_events|business_cases|business_object_events|business_objects)_t80_business_type\s*;\s*\/\*\s*release-safe:\s*drop verified T80 business-type shadow after transactional copy\s*\*\/\s*$/i
];

export function findBlockedDestructiveLines(diff) {
  return diff
    .split('\n')
    .filter((line) => line.startsWith('+') && !line.startsWith('+++'))
    .filter((line) => destructivePattern.test(line.slice(1)))
    .filter((line) => !reviewedSystemReconciliationPatterns.some((pattern) => pattern.test(line.slice(1))));
}

function main() {
  const baseArgument = process.argv.find((value) => value.startsWith('--base='));
  const base = baseArgument?.slice('--base='.length) || 'HEAD^';
  const result = spawnSync('git', [
    'diff', '--unified=0', `${base}...HEAD`, '--',
    'AI财税员工/apps/backend/server/db/schema.js',
    'AI财税员工/apps/backend/server/db/postgres-schema.js',
    ':(glob)AI财税员工/apps/backend/migrations/**',
    ':(glob)AI财税员工/apps/backend/**/*.sql',
    ':(glob)AI财税员工/apps/backend/scripts/migrate_*.js',
    ':(glob)AI财税员工/apps/backend/scripts/migrate-*.mjs'
  ], {
    cwd: new URL('../../../..', import.meta.url),
    encoding: 'utf8'
  });

  if (result.status !== 0) {
    process.stderr.write(result.stderr || 'MIGRATION_DIFF_FAILED\n');
    process.exit(result.status || 1);
  }

  const blocked = findBlockedDestructiveLines(result.stdout);
  if (blocked.length) {
    process.stderr.write(`DESTRUCTIVE_MIGRATION_BLOCKED\n${blocked.join('\n')}\n`);
    process.exit(1);
  }

  console.log(JSON.stringify({ ok: true, base, compatibility: 'backward-compatible' }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
