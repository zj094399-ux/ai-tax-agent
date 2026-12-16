import crypto from 'node:crypto';
import { mkdir, open, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const FULL_SHA = /^[0-9a-f]{40}$/;
const SHA256_DIGEST = /^sha256:[0-9a-f]{64}$/;
const FILE_SHA256 = /^[0-9a-f]{64}$/;
const RELEASE_TAG = /^v\d+\.\d+\.\d+$/;

export const REQUIRED_PRODUCTION_GATE_CHECK_IDS = Object.freeze([
  'quality_and_build',
  'browser_e2e',
  'postgres_recovery',
  'dependency_audit',
  'image_vulnerability_scan',
  'migration_compatibility',
  'blue_green_rollback',
  'release_evidence_upload'
]);

export function releaseEvidenceName(commitSha) {
  return `release-evidence-${fullSha(commitSha)}.json`;
}

export function buildReleaseEvidence({
  releaseTag,
  gateEvidence,
  gateEvidenceSha256,
  backendImage,
  frontendImage,
  backendImageDigest,
  frontendImageDigest,
  approval,
  workflow,
  createdAt = new Date().toISOString()
}) {
  validateGateEvidence(gateEvidence, {
    commitSha: gateEvidence?.commitSha,
    treeSha: gateEvidence?.treeSha,
    productionBaseSha: gateEvidence?.productionBaseSha
  });
  const tag = requiredMatch(releaseTag, RELEASE_TAG, 'RELEASE_TAG_INVALID');
  const backendDigest = requiredMatch(backendImageDigest, SHA256_DIGEST, 'RELEASE_BACKEND_DIGEST_INVALID');
  const frontendDigest = requiredMatch(frontendImageDigest, SHA256_DIGEST, 'RELEASE_FRONTEND_DIGEST_INVALID');
  const gateHash = requiredMatch(gateEvidenceSha256, FILE_SHA256, 'RELEASE_GATE_EVIDENCE_HASH_INVALID');
  const normalizedApproval = normalizeApproval(approval);
  const normalizedWorkflow = normalizeWorkflow(workflow);
  const backend = requiredText(backendImage, 'RELEASE_BACKEND_IMAGE_REQUIRED');
  const frontend = requiredText(frontendImage, 'RELEASE_FRONTEND_IMAGE_REQUIRED');
  if (!backend.endsWith(`@${backendDigest}`)) throw codedError('RELEASE_BACKEND_IMAGE_DIGEST_MISMATCH');
  if (!frontend.endsWith(`@${frontendDigest}`)) throw codedError('RELEASE_FRONTEND_IMAGE_DIGEST_MISMATCH');
  return {
    schemaVersion: 1,
    kind: 'production_release',
    result: 'passed',
    releaseTag: tag,
    commitSha: gateEvidence.commitSha,
    treeSha: gateEvidence.treeSha,
    productionBaseSha: gateEvidence.productionBaseSha,
    gate: {
      result: gateEvidence.result,
      evidenceSha256: gateHash,
      completedAt: gateEvidence.completedAt,
      runner: gateEvidence.runner,
      checks: gateEvidence.checks.map((check) => ({
        id: check.id,
        result: check.result,
        durationMs: Number(check.durationMs || 0)
      }))
    },
    migration: {
      baseSha: gateEvidence.productionBaseSha,
      targetSha: gateEvidence.commitSha,
      compatibility: 'backward-compatible'
    },
    images: {
      backend: { reference: backend, digest: backendDigest },
      frontend: { reference: frontend, digest: frontendDigest }
    },
    approval: normalizedApproval,
    workflow: normalizedWorkflow,
    createdAt: requiredTimestamp(createdAt, 'RELEASE_CREATED_AT_INVALID')
  };
}

export function validateGateEvidence(evidence, expectations = {}) {
  if (!evidence || evidence.kind !== 'production_gate') throw codedError('RELEASE_GATE_EVIDENCE_REQUIRED');
  if (evidence.schemaVersion !== 1) throw codedError('RELEASE_GATE_SCHEMA_UNSUPPORTED');
  if (evidence.result !== 'passed') throw codedError('RELEASE_GATE_NOT_PASSED');
  const commitSha = fullSha(evidence.commitSha);
  const treeSha = fullSha(evidence.treeSha);
  const productionBaseSha = fullSha(evidence.productionBaseSha);
  validateGateChecks(evidence.checks);
  requireSelfHostedRunner(evidence.runner, 'RELEASE_GATE_SELF_HOSTED_RUNNER_REQUIRED');
  if (expectations.commitSha && commitSha !== expectations.commitSha) throw codedError('RELEASE_GATE_COMMIT_SHA_MISMATCH');
  if (expectations.treeSha && treeSha !== expectations.treeSha) throw codedError('RELEASE_GATE_TREE_SHA_MISMATCH');
  if (expectations.productionBaseSha && productionBaseSha !== expectations.productionBaseSha) {
    throw codedError('RELEASE_GATE_PRODUCTION_BASE_SHA_MISMATCH');
  }
  requiredTimestamp(evidence.completedAt, 'RELEASE_GATE_COMPLETED_AT_INVALID');
  return true;
}

export function validateReleaseEvidence(evidence, expectations = {}) {
  if (!evidence || evidence.kind !== 'production_release') throw codedError('RELEASE_EVIDENCE_REQUIRED');
  if (evidence.schemaVersion !== 1) throw codedError('RELEASE_EVIDENCE_SCHEMA_UNSUPPORTED');
  if (evidence.result !== 'passed') throw codedError('RELEASE_EVIDENCE_NOT_PASSED');
  if (!evidence.gate) throw codedError('RELEASE_GATE_EVIDENCE_REQUIRED');
  const commitSha = fullSha(evidence.commitSha);
  const treeSha = fullSha(evidence.treeSha);
  const productionBaseSha = fullSha(evidence.productionBaseSha);
  const tag = requiredMatch(evidence.releaseTag, RELEASE_TAG, 'RELEASE_TAG_INVALID');
  if (expectations.releaseTag && tag !== expectations.releaseTag) throw codedError('RELEASE_TAG_MISMATCH');
  if (expectations.commitSha && commitSha !== expectations.commitSha) throw codedError('RELEASE_COMMIT_SHA_MISMATCH');
  if (expectations.treeSha && treeSha !== expectations.treeSha) throw codedError('RELEASE_TREE_SHA_MISMATCH');
  if (expectations.productionBaseSha && productionBaseSha !== expectations.productionBaseSha) {
    throw codedError('RELEASE_PRODUCTION_BASE_SHA_MISMATCH');
  }
  if (evidence.gate.result !== 'passed') throw codedError('RELEASE_GATE_NOT_PASSED');
  validateGateChecks(evidence.gate.checks);
  requireSelfHostedRunner(evidence.gate.runner, 'RELEASE_GATE_SELF_HOSTED_RUNNER_REQUIRED');
  requiredMatch(evidence.gate.evidenceSha256, FILE_SHA256, 'RELEASE_GATE_EVIDENCE_HASH_INVALID');
  if (evidence.migration?.baseSha !== productionBaseSha
    || evidence.migration?.targetSha !== commitSha
    || evidence.migration?.compatibility !== 'backward-compatible') {
    throw codedError('RELEASE_MIGRATION_BINDING_INVALID');
  }
  validateImage(evidence.images?.backend, expectations.backendImageDigest, 'BACKEND');
  validateImage(evidence.images?.frontend, expectations.frontendImageDigest, 'FRONTEND');
  const approval = normalizeApproval(evidence.approval);
  if (expectations.approvalRunId && approval.runId !== String(expectations.approvalRunId)) {
    throw codedError('RELEASE_APPROVAL_RUN_ID_MISMATCH');
  }
  normalizeWorkflow(evidence.workflow);
  requiredTimestamp(evidence.createdAt, 'RELEASE_CREATED_AT_INVALID');
  return true;
}

export async function writeImmutableJson(filePath, value) {
  await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const handle = await open(filePath, 'wx', 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, 'utf8');
  } finally {
    await handle.close();
  }
  return filePath;
}

export async function sha256File(filePath) {
  return crypto.createHash('sha256').update(await readFile(filePath)).digest('hex');
}

async function cli() {
  const [command, ...rawArgs] = process.argv.slice(2);
  const args = parseArgs(rawArgs);
  if (command === 'create') {
    const gatePath = requiredText(args.gate, 'RELEASE_GATE_PATH_REQUIRED');
    const gateEvidence = JSON.parse(await readFile(gatePath, 'utf8'));
    const evidence = buildReleaseEvidence({
      releaseTag: args['release-tag'],
      gateEvidence,
      gateEvidenceSha256: await sha256File(gatePath),
      backendImage: args['backend-image'],
      frontendImage: args['frontend-image'],
      backendImageDigest: args['backend-digest'],
      frontendImageDigest: args['frontend-digest'],
      approval: {
        runId: args['approval-run-id'], actor: args['approval-actor'], record: args['approval-record']
      },
      workflow: {
        runId: args['workflow-run-id'], runAttempt: args['workflow-run-attempt'], runner: args.runner
      },
      createdAt: args['created-at'] || new Date().toISOString()
    });
    const outputDir = path.resolve(args['output-dir'] || process.cwd());
    const outputPath = path.join(outputDir, releaseEvidenceName(evidence.commitSha));
    await writeImmutableJson(outputPath, evidence);
    process.stdout.write(`${JSON.stringify({ ok: true, path: outputPath, sha256: await sha256File(outputPath) })}\n`);
    return;
  }
  if (command === 'verify') {
    const gatePath = requiredText(args.gate, 'RELEASE_GATE_PATH_REQUIRED');
    const releasePath = requiredText(args.release, 'RELEASE_EVIDENCE_PATH_REQUIRED');
    const [gateEvidence, releaseEvidence] = await Promise.all([
      readFile(gatePath, 'utf8').then(JSON.parse),
      readFile(releasePath, 'utf8').then(JSON.parse)
    ]);
    const expected = {
      releaseTag: args['release-tag'], commitSha: args['commit-sha'], treeSha: args['tree-sha'],
      productionBaseSha: args['production-base-sha'], backendImageDigest: args['backend-digest'],
      frontendImageDigest: args['frontend-digest'], approvalRunId: args['approval-run-id']
    };
    validateGateEvidence(gateEvidence, expected);
    validateReleaseEvidence(releaseEvidence, expected);
    if (releaseEvidence.gate.evidenceSha256 !== await sha256File(gatePath)) throw codedError('RELEASE_GATE_FILE_HASH_MISMATCH');
    if (args['release-sha256'] && args['release-sha256'] !== await sha256File(releasePath)) {
      throw codedError('RELEASE_EVIDENCE_FILE_HASH_MISMATCH');
    }
    process.stdout.write(`${JSON.stringify({ ok: true, commitSha: releaseEvidence.commitSha })}\n`);
    return;
  }
  throw codedError('RELEASE_EVIDENCE_COMMAND_REQUIRED');
}

function validateImage(image, expectedDigest, label) {
  if (!image) throw codedError(`RELEASE_${label}_IMAGE_REQUIRED`);
  const digest = requiredMatch(image.digest, SHA256_DIGEST, `RELEASE_${label}_DIGEST_INVALID`);
  if (!String(image.reference || '').endsWith(`@${digest}`)) throw codedError(`RELEASE_${label}_IMAGE_DIGEST_MISMATCH`);
  if (expectedDigest && digest !== expectedDigest) throw codedError(`RELEASE_${label}_DIGEST_MISMATCH`);
}

function validateGateChecks(checks) {
  if (!Array.isArray(checks) || checks.some((check) => check?.result !== 'passed')) {
    throw codedError('RELEASE_GATE_CHECKS_NOT_PASSED');
  }
  const ids = checks.map((check) => String(check?.id || ''));
  if (ids.length !== REQUIRED_PRODUCTION_GATE_CHECK_IDS.length
    || ids.some((id, index) => id !== REQUIRED_PRODUCTION_GATE_CHECK_IDS[index])) {
    throw codedError('RELEASE_GATE_CHECK_SET_INVALID');
  }
}

function requireSelfHostedRunner(value, code) {
  const runner = requiredText(value, code);
  if (!runner.toLowerCase().includes('self-hosted')) throw codedError(code);
  return runner;
}

function normalizeApproval(value = {}) {
  const runId = requiredText(value.runId, 'RELEASE_APPROVAL_REQUIRED');
  const actor = requiredText(value.actor, 'RELEASE_APPROVAL_REQUIRED');
  const record = requiredText(value.record, 'RELEASE_APPROVAL_REQUIRED');
  return { runId, actor, record };
}

function normalizeWorkflow(value = {}) {
  const runId = requiredText(value.runId, 'RELEASE_WORKFLOW_REQUIRED');
  const runAttempt = requiredText(value.runAttempt, 'RELEASE_WORKFLOW_REQUIRED');
  const runner = requiredText(value.runner, 'RELEASE_WORKFLOW_REQUIRED');
  if (!runner.toLowerCase().includes('self-hosted')) throw codedError('RELEASE_SELF_HOSTED_RUNNER_REQUIRED');
  return { runId, runAttempt, runner };
}

function parseArgs(values) {
  return Object.fromEntries(values.map((value) => {
    const match = value.match(/^--([^=]+)=(.*)$/s);
    if (!match) throw codedError('RELEASE_EVIDENCE_ARGUMENT_INVALID');
    return [match[1], match[2]];
  }));
}

function fullSha(value) {
  return requiredMatch(value, FULL_SHA, 'FULL_GIT_SHA_REQUIRED');
}

function requiredMatch(value, pattern, code) {
  const text = String(value || '').trim();
  if (!pattern.test(text)) throw codedError(code);
  return text;
}

function requiredText(value, code) {
  const text = String(value || '').trim();
  if (!text) throw codedError(code);
  return text;
}

function requiredTimestamp(value, code) {
  const text = requiredText(value, code);
  if (!Number.isFinite(Date.parse(text))) throw codedError(code);
  return text;
}

function codedError(code, cause) {
  const error = new Error(code, cause ? { cause } : undefined);
  error.code = code;
  return error;
}

if (process.argv[1] && path.basename(fileURLToPath(import.meta.url)) === path.basename(process.argv[1])) {
  cli().catch((error) => {
    process.stderr.write(`${error.code || 'RELEASE_EVIDENCE_FAILED'}\n`);
    process.exitCode = 1;
  });
}
