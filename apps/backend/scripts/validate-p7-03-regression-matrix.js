import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const P7_03_REGRESSION_MATRIX_VERSION = '2026-08-10.p7-03-10.regression-matrix.v2';

export const P7_03_COMMAND_MATRIX = Object.freeze([
  {
    id: 'build_all',
    command: 'npm run build',
    purpose: 'Build API contract, backend and frontend with runtime and UI guards.'
  },
  {
    id: 'backend_tests',
    command: 'npm run test:backend',
    purpose: 'Run backend domain, API, boundary, tenant, Agent and Accounting OS tests.'
  },
  {
    id: 'frontend_guards',
    command: 'npm run check:frontend',
    purpose: 'Run frontend boundary, runtime lock, UI policy, Task OS, interaction and P7 UX guards.'
  },
  {
    id: 'diff_hygiene',
    command: 'git diff --check',
    purpose: 'Reject whitespace errors before handoff.'
  }
]);

export const P7_03_REGRESSION_MATRIX = Object.freeze([
  {
    id: 'accounting_model_unit_tests',
    requiredBy: 'Accounting model unit tests',
    evidence: [
      evidence('apps/backend/server/accounting-domain-model.test.js', [
        'accounting domain model creates canonical scoped bookkeeping objects',
        'rejects cross-tenant and cross-book scope mismatches',
        'rejects invalid money and unbalanced vouchers'
      ])
    ]
  },
  {
    id: 'voucher_balance_tests',
    requiredBy: 'Voucher balance tests',
    evidence: [
      evidence('apps/backend/server/accounting-domain-model.test.js', [
        'voucherTotals',
        'unbalanced vouchers'
      ]),
      evidence('apps/backend/server/accounting-report-engine.test.js', [
        'accounting voucher requires balanced debit and credit entries'
      ])
    ]
  },
  {
    id: 'trial_balance_tests',
    requiredBy: 'Trial balance tests',
    evidence: [
      evidence('apps/backend/server/accounting-report-engine.test.js', [
        'generates trial balance and three statements'
      ]),
      evidence('apps/backend/server/accounting-service-api.test.js', [
        'generateAccountingTrialBalance',
        'trialBalance'
      ])
    ]
  },
  {
    id: 'financial_statement_tests',
    requiredBy: 'Financial statement tests',
    evidence: [
      evidence('apps/backend/server/accounting-report-engine.test.js', [
        'three statements',
        'draft vouchers are visible as drafts but do not enter reports before review'
      ]),
      evidence('apps/backend/server/accounting-service-api.test.js', [
        'generateAccountingFinancialStatements',
        'statements'
      ])
    ]
  },
  {
    id: 'workflow_accounting_resource_mapping_tests',
    requiredBy: 'Workflow to accounting resource mapping tests',
    evidence: [
      evidence('apps/backend/server/accounting-service-api.test.js', [
        'formal voucher posting atomically records the real Accounting Service execution on an approved T80 bookkeeping task',
        'accountingRef',
        'linked T80 task scope, review, CAS and pair failures are rejected before approval'
      ])
    ]
  },
  {
    id: 'aiartifact_approval_tests',
    requiredBy: 'AIArtifact approval tests',
    evidence: [
      evidence('apps/backend/server/ai-artifacts.test.js', [
        'voucher draft artifact is L2 pending confirmation and supports a single-person agency',
        'execution suggestion artifact is L3 and can link to BusinessCommand',
        'AIArtifact rejects invalid status and redacts secrets'
      ])
    ]
  },
  {
    id: 'agent_execution_boundary_tests',
    requiredBy: 'Agent permission and execution boundary tests',
    evidence: [
      evidence('apps/backend/server/execution-control-layer.test.js', [
        'AI cannot directly execute accounting fact writes or external calls',
        'L3 accounting fact write requires an authorized confirmation before execution and supports one-person agencies'
      ]),
      evidence('apps/backend/server/accounting-service-api.test.js', [
        'formal voucher posting is blocked until Execution Control approves L3 command',
        'formal voucher posting rejects rejected approvals and non-L3 commands'
      ])
    ]
  },
  {
    id: 'knowledge_reference_tests',
    requiredBy: 'Knowledge OS grounding and reference tests',
    evidence: [
      evidence('apps/backend/server/knowledge-os.test.js', [
        'Knowledge OS creates business knowledge sources with immutable versions',
        'Knowledge OS enforces tenant and enterprise boundaries for private knowledge',
        'Knowledge OS links traceable references to AIArtifact without writing accounting facts'
      ])
    ]
  },
  {
    id: 'tenant_isolation_tests',
    requiredBy: 'Tenant isolation tests',
    evidence: [
      evidence('apps/backend/server/tenant-isolation.test.js', [
        'enterprise A user cannot read enterprise B users or conversations',
        'forged enterprise id cannot expand trusted access context',
        'private knowledge cannot cross organization boundary'
      ]),
      evidence('apps/backend/server/accounting-service-api.test.js', [
        'Accounting Service enforces tenant, accountBook and role boundaries'
      ])
    ]
  },
  {
    id: 'backend_boundary_guard',
    requiredBy: 'Backend service boundary guard',
    evidence: [
      evidence('apps/backend/server/backend-boundary-convergence.test.js', [
        'P7-03 backend service boundaries are declared and guarded'
      ]),
      evidence('apps/backend/scripts/check-service-boundaries.js', [
        'P7 service imports legacy boundary',
        'non-accounting boundary writes Accounting OS facts'
      ])
    ]
  },
  {
    id: 'frontend_ux_guard',
    requiredBy: 'Frontend UX guard',
    evidence: [
      evidence('apps/frontend/scripts/validate-p7-ux.mjs', [
        'P7 UX acceptance guard passed',
        '财税人员页回答账套数据处理',
        'P7 外部真实执行只表达为否'
      ]),
      evidence('apps/frontend/scripts/check-ui-policy.mjs', [
        'UI Policy check passed'
      ])
    ]
  },
  {
    id: 'no_op_button_guard',
    requiredBy: 'No-op button guard',
    evidence: [
      evidence('apps/frontend/src/components/workbench/operator-server-workspace.tsx', [
        "draft.allowedActions.includes('review')",
        "draft.allowedActions.includes('request_posting')",
        'request.canReview',
        'request.canPost',
        '当前审批状态没有可执行动作'
      ]),
      evidence('apps/frontend/scripts/validate-interaction-regression.mjs', [
        '非法状态流转',
        '状态机阻止跳步和归档后操作'
      ])
    ]
  },
  {
    id: 'forbidden_automation_wording_guard',
    requiredBy: 'Forbidden automation wording guard',
    evidence: [
      evidence('apps/frontend/scripts/validate-p7-ux.mjs', [
        '自动完成开票',
        '无需审核自动申报',
        '全流程无人化',
        '自动写入账套',
        'P7 禁止用户可见误导文案'
      ])
    ]
  }
]);

const backendRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const repositoryRoot = path.resolve(backendRoot, '..', '..');

export async function validateP703RegressionMatrix(projectRoot = repositoryRoot) {
  const violations = [];
  const evidenceResults = [];

  for (const item of P7_03_REGRESSION_MATRIX) {
    for (const entry of item.evidence) {
      const result = await validateEvidence(projectRoot, item, entry);
      evidenceResults.push(result);
      if (!result.ok) violations.push(...result.violations);
    }
  }

  await validateCommandMatrix(projectRoot, violations);

  return {
    ok: violations.length === 0,
    version: P7_03_REGRESSION_MATRIX_VERSION,
    requirements: P7_03_REGRESSION_MATRIX.map((item) => ({
      id: item.id,
      requiredBy: item.requiredBy,
      evidenceCount: item.evidence.length
    })),
    commands: P7_03_COMMAND_MATRIX,
    evidenceResults,
    violations
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const result = await validateP703RegressionMatrix();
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
  const frontendPackage = JSON.parse(await fs.readFile(path.join(projectRoot, 'apps/frontend/package.json'), 'utf8'));
  const backendPackage = JSON.parse(await fs.readFile(path.join(projectRoot, 'apps/backend/package.json'), 'utf8'));
  const rootScripts = rootPackage.scripts || {};
  const frontendScripts = frontendPackage.scripts || {};
  const backendScripts = backendPackage.scripts || {};

  for (const script of ['build', 'test:backend', 'check:frontend']) {
    if (!rootScripts[script]) violations.push(`command matrix missing root script: ${script}`);
  }
  for (const script of ['check', 'validate:p7-ux', 'validate:interaction']) {
    if (!frontendScripts[script]) violations.push(`command matrix missing frontend script: ${script}`);
  }
  if (!backendScripts.test) violations.push('command matrix missing backend test script');
}
