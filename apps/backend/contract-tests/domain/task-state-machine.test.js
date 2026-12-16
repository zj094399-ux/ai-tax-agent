import test from 'node:test';
import assert from 'node:assert/strict';
import {
  attachTaskAuthorization,
  createTaskOsTask,
  TASK_OS_LIFECYCLE,
  transitionTaskOsTask
} from '../../server/task-os/lifecycle.js';

test('domain contract: Task OS lifecycle is linear, versioned and auditable', () => {
  const task = createTaskOsTask({
    type: 'invoice',
    organizationId: 'tenant_demo',
    enterpriseId: 'enterprise_demo',
    createdBy: 'user_customer',
    now: '2026-07-02T00:00:00.000Z'
  });

  assert.deepEqual(TASK_OS_LIFECYCLE, [
    'created',
    'parsed',
    'assigned',
    'executing',
    'drafted',
    'reviewing',
    'authorized',
    'submitted',
    'completed',
    'archived'
  ]);
  assert.equal(task.organizationId, 'tenant_demo');
  assert.equal(task.enterpriseId, 'enterprise_demo');
  assert.equal(task.requiresReview, true);
  assert.equal(task.requiresAuthorization, true);
  assert.equal(task.auditTrail.length, 1);

  const parsed = transitionTaskOsTask(task, 'parsed', {
    actorId: 'user_service',
    expectedVersion: 1,
    auditId: 'audit_parse',
    now: '2026-07-02T00:01:00.000Z'
  });

  assert.equal(parsed.status, 'parsed');
  assert.equal(parsed.version, 2);
  assert.equal(parsed.auditId, 'audit_parse');
  assert.equal(parsed.nextAction, 'assign_agent');
  assert.equal(task.auditTrail.at(-1).from, 'created');
  assert.equal(task.auditTrail.at(-1).to, 'parsed');

  assert.throws(
    () => transitionTaskOsTask(task, 'drafted', { actorId: 'user_service', expectedVersion: 2 }),
    /TASK_OS_ILLEGAL_TRANSITION/
  );
  assert.throws(
    () => transitionTaskOsTask(task, 'assigned', { actorId: 'user_service', expectedVersion: 1 }),
    /TASK_OS_VERSION_CONFLICT/
  );
});

test('domain contract: authorized external submission requires explicit customer authorization', () => {
  const task = createTaskOsTask({
    type: 'tax_filing',
    organizationId: 'tenant_demo',
    enterpriseId: 'enterprise_demo'
  });

  for (const [status, version] of [
    ['parsed', 1],
    ['assigned', 2],
    ['executing', 3],
    ['drafted', 4],
    ['reviewing', 5],
    ['authorized', 6]
  ]) {
    transitionTaskOsTask(task, status, { actorId: 'user_service', expectedVersion: version });
  }

  assert.throws(
    () => transitionTaskOsTask(task, 'submitted', { actorId: 'user_service', expectedVersion: 7 }),
    /TASK_OS_AUTHORIZATION_REQUIRED/
  );

  const authorization = attachTaskAuthorization(task, {
    authorizationId: 'auth_customer_001',
    durationType: '24h',
    scope: ['tax_filing'],
    authorizedBy: 'user_customer'
  });
  const submitted = transitionTaskOsTask(task, 'submitted', {
    actorId: 'user_service',
    expectedVersion: 7,
    auditId: 'audit_submit'
  });

  assert.equal(authorization.status, 'active');
  assert.equal(task.authorizationId, 'auth_customer_001');
  assert.equal(submitted.status, 'submitted');
  assert.equal(submitted.auditId, 'audit_submit');
});
