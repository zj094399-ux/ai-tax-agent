import test from 'node:test';
import assert from 'node:assert/strict';
import {
  P7_03_COMMAND_MATRIX,
  P7_03_REGRESSION_MATRIX,
  P7_03_REGRESSION_MATRIX_VERSION,
  validateP703RegressionMatrix
} from '../scripts/validate-p7-03-regression-matrix.js';

test('P7-03 regression matrix covers required guards and evidence', async () => {
  const result = await validateP703RegressionMatrix();
  const requirementIds = new Set(P7_03_REGRESSION_MATRIX.map((item) => item.id));

  assert.equal(result.ok, true, result.violations.join('\n'));
  assert.equal(result.version, P7_03_REGRESSION_MATRIX_VERSION);
  assert.deepEqual([...requirementIds].sort(), [
    'accounting_model_unit_tests',
    'agent_execution_boundary_tests',
    'aiartifact_approval_tests',
    'backend_boundary_guard',
    'financial_statement_tests',
    'forbidden_automation_wording_guard',
    'frontend_ux_guard',
    'knowledge_reference_tests',
    'no_op_button_guard',
    'tenant_isolation_tests',
    'trial_balance_tests',
    'voucher_balance_tests',
    'workflow_accounting_resource_mapping_tests'
  ]);
  assert.equal(P7_03_COMMAND_MATRIX.some((item) => item.command === 'npm run build'), true);
  assert.equal(P7_03_COMMAND_MATRIX.some((item) => item.command === 'npm run test:backend'), true);
  assert.equal(P7_03_COMMAND_MATRIX.some((item) => item.command === 'npm run check:frontend'), true);
  assert.equal(P7_03_COMMAND_MATRIX.some((item) => item.command === 'git diff --check'), true);
  assert.equal(result.evidenceResults.every((item) => item.ok), true);
});
