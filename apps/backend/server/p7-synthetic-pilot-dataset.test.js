import test from 'node:test';
import assert from 'node:assert/strict';

import {
  loadSyntheticPilotDataset,
  validateSyntheticPilotDataset,
} from '../scripts/validate-p7-synthetic-pilot-dataset.js';

test('P7 synthetic pilot dataset is safe and structurally valid', async () => {
  const dataset = await loadSyntheticPilotDataset();
  const result = validateSyntheticPilotDataset(dataset);

  assert.deepEqual(result.violations, []);
  assert.equal(result.ok, true);
  assert.equal(result.summary.enterpriseCount, 3);
  assert.equal(result.summary.periodCount, 6);
  assert.equal(result.summary.sourceDocumentCount, 60);
  assert.equal(result.summary.expectedVoucherCount, 30);
  assert.equal(result.summary.balancedVoucherCount, 30);
  assert.equal(result.summary.zeroToleranceViolationCount, 0);
});

test('P7 synthetic pilot dataset covers required risk and review cases', async () => {
  const dataset = await loadSyntheticPilotDataset();
  const result = validateSyntheticPilotDataset(dataset);

  assert.equal(result.ok, true);
  assert.deepEqual(result.summary.riskTags, [
    'dirty_amount_mismatch',
    'missing_material',
    'needs_human_judgment',
    'special_tax_treatment',
  ]);
  assert.deepEqual(result.summary.reviewEditCategories, [
    'amount_changed',
    'customer_context_missing',
    'dirty_material',
    'summary_changed',
    'tax_treatment_changed',
  ]);
  assert.equal(result.summary.adoptedReviewCount, 5);
  assert.equal(result.summary.rejectedReviewCount, 1);
  assert.equal(result.summary.handoffReviewCount, 2);
  assert.equal(result.decision, 'needs_iteration');
});
