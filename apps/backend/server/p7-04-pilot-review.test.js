import test from 'node:test';
import assert from 'node:assert/strict';
import {
  P7_04_PILOT_REVIEW_COMMANDS,
  P7_04_PILOT_REVIEW_MATRIX,
  P7_04_PILOT_REVIEW_VERSION,
  validateP704PilotReview
} from '../scripts/validate-p7-04-pilot-review.js';

test('P7-04 Pilot Review matrix covers value, safety and decision evidence', async () => {
  const result = await validateP704PilotReview();
  const requirementIds = new Set(P7_04_PILOT_REVIEW_MATRIX.map((item) => item.id));

  assert.equal(result.ok, true, result.violations.join('\n'));
  assert.equal(result.version, P7_04_PILOT_REVIEW_VERSION);
  assert.deepEqual([...requirementIds].sort(), [
    'bookkeeping_agent_closed_loop',
    'business_value_metrics',
    'evaluation_is_read_only',
    'pilot_review_decision_gate',
    'pilot_review_task_card',
    'tenant_and_role_scope'
  ]);
  assert.equal(P7_04_PILOT_REVIEW_COMMANDS.some((item) => item.command.includes('agent-evaluation.test.js')), true);
  assert.equal(P7_04_PILOT_REVIEW_COMMANDS.some((item) => item.command === 'npm run test:backend'), true);
  assert.equal(P7_04_PILOT_REVIEW_COMMANDS.some((item) => item.command === 'npm run build'), true);
  assert.equal(P7_04_PILOT_REVIEW_COMMANDS.some((item) => item.command === 'npm run check:frontend'), true);
  assert.equal(P7_04_PILOT_REVIEW_COMMANDS.some((item) => item.command === 'git diff --check'), true);
  assert.equal(result.evidenceResults.every((item) => item.ok), true);
});
