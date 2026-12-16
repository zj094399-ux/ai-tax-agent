import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';

const backendRoot = new URL('../', import.meta.url);
const repositoryRoot = new URL('../../../../', import.meta.url);

test('production restore drill is protected, immutable and isolated from production postgres', async () => {
  const [workflow, drill, packageJson] = await Promise.all([
    fs.readFile(new URL('.github/workflows/production-backup-restore-drill.yml', repositoryRoot), 'utf8'),
    fs.readFile(new URL('scripts/production-backup-restore-drill.sh', backendRoot), 'utf8'),
    fs.readFile(new URL('AI财税员工/package.json', repositoryRoot), 'utf8')
  ]);

  assert.match(workflow, /workflow_dispatch:/);
  assert.match(workflow, /release_tag:/);
  assert.match(workflow, /runs-on: \[self-hosted, linux, zhangling-ai\]/);
  assert.match(workflow, /environment:\s*\n\s+name: production/);
  assert.match(workflow, /BACKUP_ENCRYPTION_KEY: \$\{\{ secrets\.BACKUP_ENCRYPTION_KEY \}\}/);
  assert.match(workflow, /BACKUP_HOST_PATH: \$\{\{ vars\.BACKUP_HOST_PATH \}\}/);
  assert.match(workflow, /release-manifest\.env/);
  assert.match(workflow, /BACKEND_IMAGE=/);
  assert.match(workflow, /production-backup-restore-drill\.sh/);
  assert.match(workflow, /production-backup-restore-latest\.json/);
  assert.doesNotMatch(workflow, /printenv|set -x|docker inspect/);
  const jobEnvironment = workflow.slice(workflow.indexOf('    env:'), workflow.indexOf('    steps:'));
  assert.doesNotMatch(jobEnvironment, /runner\.temp/);

  assert.match(drill, /zhangling_restore_/);
  assert.match(drill, /network create --internal/);
  assert.match(drill, /pgvector\/pgvector:pg17/);
  assert.match(drill, /--network "\$network_name"/);
  assert.match(drill, /printf 'POSTGRES_HOST=%s\\n' "\$database_container"/);
  assert.match(drill, /BACKUP_ENCRYPTION_KEY/);
  assert.match(drill, /install -m 0600/);
  assert.match(drill, /restore-postgres-backup\.mjs/);
  assert.match(drill, /run-lifecycle-cleanup\.mjs/);
  assert.match(drill, /PRODUCTION_BACKUP_RESTORE_LIFECYCLE_CLEANUP_FAILED/);
  assert.match(drill, /lifecycleCleanupExecuted/);
  assert.match(drill, /restore-detail\.json/);
  assert.match(drill, /trap 'cleanup[^']*' EXIT/);
  assert.match(drill, /network rm/);
  assert.match(drill, /rm -rf "\$runtime_dir"/);
  assert.match(drill, /7200/);
  assert.match(drill, /production-backup-restore-latest\.json/);
  assert.doesNotMatch(drill, /--publish|-p [0-9]|--network zhangling-production|POSTGRES_HOST=postgres/);

  assert.equal(
    JSON.parse(packageJson).scripts['test:production-restore-drill'],
    'bash apps/backend/scripts/production-backup-restore-drill-smoke-test.sh'
  );
});

test('restore evidence upload is restricted to approved secret-free asset names', async () => {
  const uploader = await fs.readFile(new URL('scripts/upload-release-evidence.sh', backendRoot), 'utf8');

  assert.match(uploader, /RELEASE_EVIDENCE_NAMES/);
  assert.match(uploader, /production-backup-restore-latest\.json/);
  assert.match(uploader, /RELEASE_EVIDENCE_NAME_INVALID/);
  assert.doesNotMatch(uploader, /find .*\.json|for evidence_name in \$\(ls/);
});

test('restore drill smoke covers success, stale backup, restore failure and cleanup', async () => {
  const smoke = await fs.readFile(
    new URL('scripts/production-backup-restore-drill-smoke-test.sh', backendRoot),
    'utf8'
  );

  assert.match(smoke, /PRODUCTION_BACKUP_RESTORE_DRILL_OK/);
  assert.match(smoke, /PRODUCTION_BACKUP_RESTORE_RPO_EXCEEDED/);
  assert.match(smoke, /PRODUCTION_BACKUP_RESTORE_FAILED/);
  assert.match(smoke, /FAKE_LIFECYCLE_CLEANUP_FAIL/);
  assert.match(smoke, /PRODUCTION_BACKUP_RESTORE_LIFECYCLE_CLEANUP_FAILED/);
  assert.match(smoke, /PRODUCTION_BACKUP_RESTORE_DRILL_SMOKE_OK/);
  assert.match(smoke, /network rm/);
  assert.match(smoke, /rm -f zhangling_restore_db_/);
});
