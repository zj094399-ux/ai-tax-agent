import { spawn } from 'node:child_process';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { writeImmutableJson } from './release-evidence.mjs';

const FULL_SHA = /^[0-9a-f]{40}$/;

export const PRODUCTION_GATE_CHECKS = Object.freeze([
  Object.freeze({ id: 'quality_and_build', command: 'npm', args: ['run', 'test:ci'] }),
  Object.freeze({ id: 'browser_e2e', command: 'npm', args: ['run', 'e2e:frontend'] }),
  Object.freeze({ id: 'postgres_recovery', command: 'npm', args: ['--workspace', '@zhangling/backend', 'run', 'docker:postgres-smoke'] }),
  Object.freeze({
    id: 'dependency_audit',
    command: 'npm',
    args: ['audit', '--omit=dev', '--audit-level=moderate'],
    maxAttempts: 3,
    retryDelayMs: 10_000
  }),
  Object.freeze({ id: 'image_vulnerability_scan', command: 'bash', args: ['apps/backend/scripts/production-image-gate.sh'] }),
  Object.freeze({ id: 'migration_compatibility', command: 'npm', args: ['run', 'check:release-migrations', '--', '--base={baseSha}'] }),
  Object.freeze({ id: 'blue_green_rollback', command: 'npm', args: ['run', 'test:release-drill'] }),
  Object.freeze({ id: 'release_evidence_upload', command: 'npm', args: ['run', 'test:release-evidence-upload'] })
]);

export function productionGateEvidenceName(commitSha) {
  return `gate-evidence-${fullSha(commitSha)}.json`;
}

export async function runProductionGate({
  commitSha,
  treeSha,
  baseSha,
  mode,
  checks = PRODUCTION_GATE_CHECKS,
  runCheck,
  validateClean = async () => {},
  writeEvidence,
  wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
  now = () => new Date().toISOString(),
  runner = 'local:self-hosted'
}) {
  const normalizedCommit = fullSha(commitSha);
  const normalizedTree = fullSha(treeSha);
  const normalizedBase = fullSha(baseSha);
  const startedAt = now();
  const results = [];
  for (const check of checks) {
    const resolved = resolveCheck(check, normalizedBase);
    const checkStartedAt = now();
    let attempt = 0;
    let checkResult;
    let checkFailure;
    while (attempt < resolved.maxAttempts) {
      attempt += 1;
      try {
        checkResult = await runCheck(resolved);
        checkFailure = undefined;
        break;
      } catch (cause) {
        checkFailure = cause;
        if (attempt < resolved.maxAttempts) {
          await wait(resolved.retryDelayMs * attempt);
        }
      }
    }
    if (checkFailure) {
      throw codedError('PRODUCTION_GATE_CHECK_FAILED', checkFailure);
    }
    results.push({
      id: resolved.id,
      result: 'passed',
      command: safeCommand(resolved),
      attempts: attempt,
      startedAt: checkStartedAt,
      completedAt: now(),
      durationMs: Number(checkResult?.durationMs || 0)
    });
    await validateClean();
  }
  const evidence = {
    schemaVersion: 1,
    kind: 'production_gate',
    result: 'passed',
    mode: String(mode || 'local'),
    commitSha: normalizedCommit,
    treeSha: normalizedTree,
    productionBaseSha: normalizedBase,
    runner: String(runner || 'local:self-hosted'),
    checks: results,
    startedAt,
    completedAt: now()
  };
  await writeEvidence(productionGateEvidenceName(normalizedCommit), evidence);
  return evidence;
}

async function cli() {
  const cwd = process.cwd();
  const args = parseArgs(process.argv.slice(2));
  const head = git(cwd, ['rev-parse', 'HEAD']);
  const commitSha = fullSha(args['commit-sha'] || process.env.PRODUCTION_GATE_COMMIT_SHA || head);
  if (commitSha !== head) throw codedError('PRODUCTION_GATE_HEAD_SHA_MISMATCH');
  assertCleanWorktree(cwd);
  const treeSha = fullSha(git(cwd, ['rev-parse', 'HEAD^{tree}']));
  const baseSha = fullSha(args['base-sha'] || process.env.PRODUCTION_GATE_BASE_SHA);
  git(cwd, ['cat-file', '-e', `${baseSha}^{commit}`]);
  const mode = args.mode || process.env.PRODUCTION_GATE_MODE || 'local';
  if ((args['require-main'] || process.env.PRODUCTION_GATE_REQUIRE_MAIN) === 'true') {
    const mainSha = fullSha(git(cwd, ['rev-parse', 'origin/main']));
    if (mainSha !== commitSha) throw codedError('PRODUCTION_GATE_MAIN_SHA_MISMATCH');
  }
  const releaseTag = args['release-tag'] || process.env.PRODUCTION_GATE_RELEASE_TAG;
  if (releaseTag) {
    const tagSha = fullSha(git(cwd, ['rev-list', '-n', '1', `refs/tags/${releaseTag}`]));
    if (tagSha !== commitSha) throw codedError('PRODUCTION_GATE_TAG_SHA_MISMATCH');
  }
  const evidenceDir = path.resolve(args['evidence-dir'] || process.env.PRODUCTION_GATE_EVIDENCE_DIR || 'artifacts/production-gate');
  const evidence = await runProductionGate({
    commitSha,
    treeSha,
    baseSha,
    mode,
    runner: selfHostedRunnerIdentity(),
    runCheck: (check) => executeCheck(check, cwd),
    validateClean: () => assertCleanWorktree(cwd),
    writeEvidence: (name, value) => writeImmutableJson(path.join(evidenceDir, name), value)
  });
  process.stdout.write(`${JSON.stringify({
    ok: true,
    commitSha: evidence.commitSha,
    treeSha: evidence.treeSha,
    evidence: path.join(evidenceDir, productionGateEvidenceName(evidence.commitSha))
  })}\n`);
}

function executeCheck(check, cwd) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const child = spawn(check.command, check.args, { cwd, stdio: 'inherit', env: process.env });
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      if (code === 0) resolve({ durationMs: Date.now() - started });
      else reject(codedError('PRODUCTION_GATE_COMMAND_FAILED', new Error(`${check.id}:${code ?? signal}`)));
    });
  });
}

function resolveCheck(check, baseSha) {
  const requestedAttempts = Number(check.maxAttempts || 1);
  const requestedDelay = Number(check.retryDelayMs || 0);
  return {
    id: String(check.id),
    command: String(check.command),
    args: check.args.map((value) => String(value).replaceAll('{baseSha}', baseSha)),
    maxAttempts: Number.isInteger(requestedAttempts) ? Math.min(3, Math.max(1, requestedAttempts)) : 1,
    retryDelayMs: Number.isInteger(requestedDelay) ? Math.min(30_000, Math.max(0, requestedDelay)) : 0
  };
}

function safeCommand(check) {
  return [check.command, ...check.args].join(' ');
}

function selfHostedRunnerIdentity() {
  const name = String(process.env.RUNNER_NAME || 'local').trim();
  const labels = String(process.env.RUNNER_LABELS || process.env.PRODUCTION_GATE_RUNNER_LABELS || 'self-hosted').trim();
  return `self-hosted:${name}:${labels}`;
}

function git(cwd, args) {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch (cause) {
    throw codedError('PRODUCTION_GATE_GIT_VALIDATION_FAILED', cause);
  }
}

function assertCleanWorktree(cwd) {
  if (git(cwd, ['status', '--porcelain', '--untracked-files=all'])) {
    throw codedError('PRODUCTION_GATE_DIRTY_WORKTREE');
  }
}

function parseArgs(values) {
  return Object.fromEntries(values.map((value) => {
    const match = value.match(/^--([^=]+)=(.*)$/s);
    if (!match) throw codedError('PRODUCTION_GATE_ARGUMENT_INVALID');
    return [match[1], match[2]];
  }));
}

function fullSha(value) {
  const text = String(value || '').trim();
  if (!FULL_SHA.test(text)) throw codedError('FULL_GIT_SHA_REQUIRED');
  return text;
}

function codedError(code, cause) {
  const error = new Error(code, cause ? { cause } : undefined);
  error.code = code;
  return error;
}

if (process.argv[1] && path.basename(fileURLToPath(import.meta.url)) === path.basename(process.argv[1])) {
  cli().catch((error) => {
    process.stderr.write(`${error.code || 'PRODUCTION_GATE_FAILED'}\n`);
    process.exitCode = 1;
  });
}
