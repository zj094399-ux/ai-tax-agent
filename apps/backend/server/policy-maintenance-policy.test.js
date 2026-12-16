import test from 'node:test';
import assert from 'node:assert/strict';
import { isPolicyCollectionSchedulerEnabled } from './integrations/policy-maintenance-policy.js';

test('policy collection scheduler is fail-closed unless explicitly enabled', () => {
  assert.equal(isPolicyCollectionSchedulerEnabled({}), false);
  assert.equal(isPolicyCollectionSchedulerEnabled({
    API_EXECUTION_ENABLED: 'true'
  }), false);
  assert.equal(isPolicyCollectionSchedulerEnabled({
    API_EXECUTION_ENABLED: 'true',
    SEARCH_API_URL: 'https://search.example.cn/v1/search'
  }), false);
  assert.equal(isPolicyCollectionSchedulerEnabled({
    POLICY_COLLECTION_SCHEDULER_ENABLED: 'false'
  }), false);
  assert.equal(isPolicyCollectionSchedulerEnabled({
    POLICY_COLLECTION_SCHEDULER_ENABLED: 'true'
  }), true);
});
