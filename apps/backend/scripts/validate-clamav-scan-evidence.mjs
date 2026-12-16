#!/usr/bin/env node
import fs from 'node:fs/promises';
import {
  validateClamAvScanEvidence
} from '../server/providers/clamav-scan-evidence.js';

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function parseArgs(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (!flag.startsWith('--') || value === undefined || value.startsWith('--')) {
      fail('CLAMAV_EVIDENCE_ARGUMENT_INVALID');
    }
    options[flag.slice(2)] = value;
    index += 1;
  }
  return options;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const evidencePath = String(args.evidence || '');
  if (!evidencePath) fail('CLAMAV_EVIDENCE_PATH_REQUIRED');
  const evidence = JSON.parse(await fs.readFile(evidencePath, 'utf8'));
  const result = validateClamAvScanEvidence(evidence, {
    expectedReleaseSha: args['expected-release-sha'],
    expectedWorkflowRunId: args['expected-workflow-run-id'],
    expectedWorkflowRunAttempt: args['expected-workflow-run-attempt'],
    expectedEnvironment: args['expected-environment'],
    expectedTargetHostSha256: args['expected-target-host-sha256'],
    expectedClamdHostSha256: args['expected-clamd-host-sha256'],
    maxAgeSeconds: args['max-age-seconds'],
    maxSignatureAgeSeconds: args['max-signature-age-seconds']
  });
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

main().catch((error) => {
  process.stderr.write(`CLAMAV_EVIDENCE_INVALID:${error?.code || 'VALIDATION_FAILED'}\n`);
  process.exitCode = 1;
});
