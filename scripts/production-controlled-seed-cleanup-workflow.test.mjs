import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const projectRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const repositoryRoot = path.dirname(projectRoot);
const workflow = fs.readFileSync(
  path.join(repositoryRoot, '.github/workflows/production-controlled-seed-cleanup.yml'),
  'utf8'
);
const cleanupScript = fs.readFileSync(
  path.join(projectRoot, 'apps/backend/scripts/controlled-seed-cleanup.mjs'),
  'utf8'
);

test('controlled seed cleanup workflow is production-scoped and exact-target only', () => {
  assert.match(workflow, /runs-on: \[self-hosted, linux, zhangling-ai\]/);
  assert.match(workflow, /environment:\s*\n\s+name: production/);
  assert.match(workflow, /approval_record:\s*\n\s+description:/);
  assert.match(workflow, /\/opt\/zhangling-ai\/rollback\/deployed\.env/);
  assert.match(workflow, /ACTIVE_CONTAINER=/);
  assert.match(workflow, /\^zhangling-app-\(blue\|green\)\$/);
  assert.match(workflow, /\/opt\/zhangling-ai\/operations\/controlled-seed-cleanup/);
  assert.match(workflow, /operation_failed_before_sanitized_result/);
  assert.match(workflow, /continue-on-error: true/);
  assert.doesNotMatch(workflow, /organization_id:\s*\n\s+description:/);
  assert.doesNotMatch(workflow, /user_ids:\s*\n\s+description:/);
  assert.doesNotMatch(workflow, /enterprise_names:\s*\n\s+description:/);
});

test('controlled seed cleanup creates backup before every mutating execution', () => {
  const preflight = workflow.indexOf('Preflight exact cleanup inventory');
  const backup = workflow.indexOf('Create encrypted production backup');
  const execute = workflow.indexOf('Execute selected operation');
  assert.ok(preflight > 0);
  assert.ok(backup > preflight);
  assert.ok(execute > backup);
  assert.match(workflow, /backup-database\.mjs/);
});

test('controlled seed cleanup script protects system admin and formal facts', () => {
  assert.match(cleanupScript, /CONTROLLED_SEED_SYSTEM_ADMIN_TARGET_BLOCKED/);
  assert.match(cleanupScript, /CONTROLLED_SEED_SYSTEM_ADMIN_UNAVAILABLE/);
  assert.match(cleanupScript, /CONTROLLED_SEED_USER_COUNT_MISMATCH/);
  assert.match(cleanupScript, /CONTROLLED_SEED_FORMAL_FACTS_PRESENT/);
  assert.match(cleanupScript, /RETENTION_MS = 7 \* 24 \* 60 \* 60 \* 1000/);
  assert.match(cleanupScript, /organizationName: '帐灵平台'/);
  assert.match(cleanupScript, /EXPECTED_USER_COUNT = 3/);
  assert.match(cleanupScript, /'T37 Post Bootstrap Validation': 2/);
  assert.match(cleanupScript, /'T37 P5 首聊测试 20260703081824': 1/);
});
