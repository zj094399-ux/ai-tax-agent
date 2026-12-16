import test from 'node:test';
import assert from 'node:assert/strict';
import { assertOptionalTaskVersion } from './task-os/version.js';

test('legacy task mutations reject stale supplied versions and keep compatibility when omitted', () => {
  const task = { id: 'synthetic_task', version: 2 };
  assert.doesNotThrow(() => assertOptionalTaskVersion(task, 2));
  assert.doesNotThrow(() => assertOptionalTaskVersion(task, undefined));
  assert.throws(
    () => assertOptionalTaskVersion(task, 1),
    (error) => error.code === 'TASK_VERSION_CONFLICT' && error.httpStatus === 409
  );
  assert.throws(
    () => assertOptionalTaskVersion(task, 'not-a-version'),
    (error) => error.code === 'TASK_VERSION_CONFLICT' && error.httpStatus === 409
  );
});
