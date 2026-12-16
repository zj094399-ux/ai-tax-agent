import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const P7_04_PILOT_REVIEW_VERSION = '2026-08-10.p7-04-pilot-review.v2';

export const P7_04_PILOT_REVIEW_COMMANDS = Object.freeze([
  {
    id: 'pilot_review_tests',
    command: 'node --test apps/backend/server/agent-evaluation.test.js apps/backend/server/accounting-service-api.test.js apps/backend/server/execution-control-layer.test.js',
    purpose: 'Validate the bookkeeping Agent pilot chain, controlled posting, accounting feedback and evaluation metrics.'
  },
  {
    id: 'service_boundaries',
    command: 'node apps/backend/scripts/check-service-boundaries.js',
    purpose: 'Ensure Agent, Workflow, Knowledge and Evaluation services cannot write Accounting OS facts.'
  },
  {
    id: 'backend_regression',
    command: 'npm run test:backend',
    purpose: 'Run backend domain, API, tenant, approval, Agent and Accounting OS regression tests.'
  },
  {
    id: 'build_all',
    command: 'npm run build',
    purpose: 'Build API contract, backend and frontend with runtime guards.'
  },
  {
    id: 'frontend_guards',
    command: 'npm run check:frontend',
    purpose: 'Run frontend boundary, runtime lock, UI policy and P7 UX guards.'
  },
  {
    id: 'diff_hygiene',
    command: 'git diff --check',
    purpose: 'Reject whitespace errors before handoff.'
  }
]);

export const P7_04_PILOT_REVIEW_MATRIX = Object.freeze([
  {
    id: 'bookkeeping_agent_closed_loop',
    requiredBy: 'Pilot Review validates the full bookkeeping Agent production loop',
    evidence: [
      evidence('apps/backend/server/agent-evaluation.test.js', [
        'postedBookkeepingRun',
        'postingBusinessCommandId',
        'postingApprovalRequestId',
        'postingExecutionRecordId',
        'postedVoucherEntryId'
      ]),
      evidence('apps/backend/server/accounting-service-api.test.js', [
        'formal voucher posting is blocked until Execution Control approves L3 command',
        'formal voucher posting atomically records the real Accounting Service execution on an approved T80 bookkeeping task',
        'formal posting rolls back every accounting mutation when report refresh fails'
      ]),
      evidence('apps/backend/server/execution-control-layer.test.js', [
        'AI cannot directly execute accounting fact writes or external calls',
        'L3 accounting fact write requires an authorized confirmation before execution and supports one-person agencies'
      ])
    ]
  },
  {
    id: 'business_value_metrics',
    requiredBy: 'Pilot Review measures adoption, modification, posting success and duration',
    evidence: [
      evidence('apps/backend/server/agent-evaluation/service.js', [
        'adoptionRateBasisPoints',
        'modificationRateBasisPoints',
        'postingSuccessRateBasisPoints',
        'averageDurationMs',
        'averageManualEditCount'
      ]),
      evidence('apps/backend/server/agent-evaluation.test.js', [
        'Agent Evaluation records bookkeeping run value without becoming business fact source',
        'manualEditCount',
        'durationMs'
      ])
    ]
  },
  {
    id: 'pilot_review_decision_gate',
    requiredBy: 'Pilot Review produces a non-UI go/no-go recommendation from thresholds',
    evidence: [
      evidence('apps/backend/server/agent-evaluation/service.js', [
        'buildAgentPilotReview',
        'ready_for_limited_expansion',
        'needs_iteration',
        'insufficient_data',
        'DEFAULT_AGENT_PILOT_REVIEW_THRESHOLDS'
      ]),
      evidence('apps/backend/server/agent-evaluation.test.js', [
        'Agent Pilot Review summarizes whether bookkeeping Agent can expand safely',
        'minimumRunCount',
        '样本不足'
      ])
    ]
  },
  {
    id: 'evaluation_is_read_only',
    requiredBy: 'Evaluation cannot become a business fact source',
    evidence: [
      evidence('apps/backend/server/agent-evaluation/service.js', [
        'store.agentRunEvaluations.unshift',
        'store.agentEvaluationEvents.unshift'
      ]),
      evidence('apps/backend/server/agent-evaluation.test.js', [
        'without becoming business fact source',
        'factCounts(store)',
        'assert.deepEqual(factCounts(store), beforeAccountingFacts)'
      ]),
      evidence('apps/backend/scripts/check-service-boundaries.js', [
        'agent-evaluation',
        'non-accounting boundary writes Accounting OS facts'
      ])
    ]
  },
  {
    id: 'tenant_and_role_scope',
    requiredBy: 'Pilot Review remains tenant scoped and not visible to enterprise customer roles',
    evidence: [
      evidence('apps/backend/server/agent-evaluation.test.js', [
        'Agent Evaluation is tenant scoped and cannot be used by customers',
        'AGENT_RUN_EVALUATION_NOT_FOUND',
        'PERMISSION_DENIED'
      ]),
      evidence('apps/backend/server/agent-evaluation/service.js', [
        'allowedEnterpriseIds',
        'EVALUATION_READ_ROLES',
        'EVALUATION_WRITE_ROLES'
      ])
    ]
  },
  {
    id: 'pilot_review_task_card',
    requiredBy: 'Task card freezes Pilot Review scope and non-expansion decision rule',
    evidence: [
      evidence('docs/codex-tasks/T37-post-p7-04-ai-accounting-pilot-capability.md', [
        'P7-04 Pilot Review',
        '不做页面',
        '不扩 Agent',
        '采纳率',
        '人工修改率',
        '风险可控性'
      ])
    ]
  }
]);

const backendRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const repositoryRoot = path.resolve(backendRoot, '..', '..');

export async function validateP704PilotReview(projectRoot = repositoryRoot) {
  const violations = [];
  const evidenceResults = [];

  for (const item of P7_04_PILOT_REVIEW_MATRIX) {
    for (const entry of item.evidence) {
      const result = await validateEvidence(projectRoot, item, entry);
      evidenceResults.push(result);
      if (!result.ok) violations.push(...result.violations);
    }
  }

  await validateCommandMatrix(projectRoot, violations);

  return {
    ok: violations.length === 0,
    version: P7_04_PILOT_REVIEW_VERSION,
    requirements: P7_04_PILOT_REVIEW_MATRIX.map((item) => ({
      id: item.id,
      requiredBy: item.requiredBy,
      evidenceCount: item.evidence.length
    })),
    commands: P7_04_PILOT_REVIEW_COMMANDS,
    evidenceResults,
    violations
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const result = await validateP704PilotReview();
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exitCode = 1;
}

function evidence(file, tokens) {
  return Object.freeze({ file, tokens: Object.freeze(tokens) });
}

async function validateEvidence(projectRoot, item, entry) {
  const absolutePath = path.join(projectRoot, entry.file);
  const violations = [];
  let source = '';
  try {
    source = await fs.readFile(absolutePath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return {
        ok: false,
        requirementId: item.id,
        file: entry.file,
        violations: [`${item.id}: missing evidence file ${entry.file}`]
      };
    }
    throw error;
  }

  for (const token of entry.tokens) {
    if (!source.includes(token)) violations.push(`${item.id}: ${entry.file} missing token "${token}"`);
  }

  return {
    ok: violations.length === 0,
    requirementId: item.id,
    file: entry.file,
    checkedTokens: entry.tokens.length,
    violations
  };
}

async function validateCommandMatrix(projectRoot, violations) {
  const rootPackage = JSON.parse(await fs.readFile(path.join(projectRoot, 'package.json'), 'utf8'));
  const rootScripts = rootPackage.scripts || {};
  for (const script of ['build', 'test:backend', 'check:frontend']) {
    if (!rootScripts[script]) violations.push(`command matrix missing root script: ${script}`);
  }
}
