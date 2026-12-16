import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { checkStructuredBoundaries } from '../scripts/check-structured-boundaries.js';
import {
  MODULE_MIGRATION_STATUS,
  allBusinessModulesStructured
} from './db/module-migration-status.js';

test('all P1 business modules use structured storage without app_state or direct SQL', async () => {
  const result = await checkStructuredBoundaries(path.resolve('.'));
  assert.equal(result.ok, true, result.violations.join('\n'));
  assert.equal(allBusinessModulesStructured(), true);
  assert.ok(Object.keys(MODULE_MIGRATION_STATUS).length >= 9);
});
