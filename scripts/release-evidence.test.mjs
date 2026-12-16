import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  buildReleaseEvidence,
  REQUIRED_PRODUCTION_GATE_CHECK_IDS,
  releaseEvidenceName,
  validateGateEvidence,
  validateReleaseEvidence,
  writeImmutableJson
} from './release-evidence.mjs';

const COMMIT_SHA = 'a'.repeat(40);
const TREE_SHA = 'b'.repeat(40);
const BASE_SHA = 'c'.repeat(40);
const BACKEND_DIGEST = `sha256:${'d'.repeat(64)}`;
const FRONTEND_DIGEST = `sha256:${'e'.repeat(64)}`;

function gateEvidence() {
  return {
    schemaVersion: 1,
    kind: 'production_gate',
    result: 'passed',
    commitSha: COMMIT_SHA,
    treeSha: TREE_SHA,
    productionBaseSha: BASE_SHA,
    runner: 'self-hosted:zhangling-gate-mac-arm64:self-hosted,zhangling-gate',
    checks: REQUIRED_PRODUCTION_GATE_CHECK_IDS.map((id) => ({ id, result: 'passed' })),
    completedAt: '2026-07-16T00:00:00.000Z'
  };
}

function releaseEvidence() {
  return buildReleaseEvidence({
    releaseTag: 'v1.0.45',
    gateEvidence: gateEvidence(),
    gateEvidenceSha256: 'f'.repeat(64),
    backendImage: `ghcr.io/example/backend@${BACKEND_DIGEST}`,
    frontendImage: `ghcr.io/example/frontend@${FRONTEND_DIGEST}`,
    backendImageDigest: BACKEND_DIGEST,
    frontendImageDigest: FRONTEND_DIGEST,
    approval: { runId: '12345', actor: 'release-owner', record: 'approval-20260716' },
    workflow: { runId: '12345', runAttempt: '1', runner: 'self-hosted:zhangling-gate' },
    createdAt: '2026-07-16T01:00:00.000Z'
  });
}

test('T42 release evidence binds gate result, SHA, tree, production base, tag, approval and image digests', () => {
  const evidence = releaseEvidence();
  validateGateEvidence(gateEvidence(), {
    commitSha: COMMIT_SHA,
    treeSha: TREE_SHA,
    productionBaseSha: BASE_SHA
  });
  assert.doesNotThrow(() => validateReleaseEvidence(evidence, {
    releaseTag: 'v1.0.45',
    commitSha: COMMIT_SHA,
    treeSha: TREE_SHA,
    productionBaseSha: BASE_SHA,
    backendImageDigest: BACKEND_DIGEST,
    frontendImageDigest: FRONTEND_DIGEST,
    approvalRunId: '12345'
  }));
  assert.equal(evidence.gate.result, 'passed');
  assert.equal(evidence.images.backend.digest, BACKEND_DIGEST);
  assert.equal(evidence.images.frontend.digest, FRONTEND_DIGEST);
});

test('T42 release verifier rejects missing gate, mismatched identities, digests and approval', () => {
  const mutations = [
    ['gate missing', (value) => { delete value.gate; }, 'RELEASE_GATE_EVIDENCE_REQUIRED'],
    ['commit mismatch', (value) => { value.commitSha = '1'.repeat(40); }, 'RELEASE_COMMIT_SHA_MISMATCH'],
    ['tree mismatch', (value) => { value.treeSha = '2'.repeat(40); }, 'RELEASE_TREE_SHA_MISMATCH'],
    ['tag mismatch', (value) => { value.releaseTag = 'v9.9.9'; }, 'RELEASE_TAG_MISMATCH'],
    ['base mismatch', (value) => { value.productionBaseSha = '3'.repeat(40); }, 'RELEASE_PRODUCTION_BASE_SHA_MISMATCH'],
    ['backend digest mismatch', (value) => {
      value.images.backend.digest = `sha256:${'4'.repeat(64)}`;
      value.images.backend.reference = `ghcr.io/example/backend@${value.images.backend.digest}`;
    }, 'RELEASE_BACKEND_DIGEST_MISMATCH'],
    ['approval missing', (value) => { value.approval.record = ''; }, 'RELEASE_APPROVAL_REQUIRED']
  ];
  for (const [label, mutate, code] of mutations) {
    const value = releaseEvidence();
    mutate(value);
    assert.throws(() => validateReleaseEvidence(value, {
      releaseTag: 'v1.0.45',
      commitSha: COMMIT_SHA,
      treeSha: TREE_SHA,
      productionBaseSha: BASE_SHA,
      backendImageDigest: BACKEND_DIGEST,
      frontendImageDigest: FRONTEND_DIGEST,
      approvalRunId: '12345'
    }), (error) => error.code === code, label);
  }
});

test('T42 release verifier rejects incomplete or non-self-hosted gate evidence', () => {
  const incomplete = gateEvidence();
  incomplete.checks.pop();
  assert.throws(() => validateGateEvidence(incomplete), (error) => error.code === 'RELEASE_GATE_CHECK_SET_INVALID');

  const hosted = gateEvidence();
  hosted.runner = 'GitHub Actions 42';
  assert.throws(() => validateGateEvidence(hosted), (error) => error.code === 'RELEASE_GATE_SELF_HOSTED_RUNNER_REQUIRED');
});

test('T42 release evidence is named by full SHA and cannot be overwritten', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'zhangling-t42-evidence-'));
  try {
    const filename = releaseEvidenceName(COMMIT_SHA);
    const target = path.join(root, filename);
    await writeImmutableJson(target, releaseEvidence());
    const saved = JSON.parse(await readFile(target, 'utf8'));
    assert.equal(saved.commitSha, COMMIT_SHA);
    await assert.rejects(writeImmutableJson(target, releaseEvidence()), (error) => error.code === 'EEXIST');
    assert.throws(() => releaseEvidenceName('a3c3e08'), /FULL_GIT_SHA_REQUIRED/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
