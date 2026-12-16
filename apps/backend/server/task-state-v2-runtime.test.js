import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyTaskActionStateV2,
  assertTaskStateV2Ready,
  initializeWhitelistedTaskStateV2,
  isTaskStateV2
} from './task-state-v2/runtime.js';

const operatorContext = Object.freeze({
  organizationId: 'org_a',
  actorUserId: 'operator_a',
  roles: ['accounting_operator'],
  requestId: 'request_operator'
});

const reviewerContext = Object.freeze({
  organizationId: 'org_a',
  actorUserId: 'reviewer_a',
  roles: ['reviewer'],
  requestId: 'request_reviewer'
});

test('new task stays on legacy path when its business capability is not whitelisted', () => {
  const task = taskFixture();
  initializeWhitelistedTaskStateV2(task, {
    store: { settings: { taskStateV2CapabilityWhitelist: [] } }
  });

  assert.equal(task.stateModelVersion, undefined);
  assert.equal(task.stateV2, undefined);
});

test('invalid persisted V2 state is blocked for manual verification instead of falling back to legacy mutation', () => {
  const task = {
    ...taskFixture(),
    stateModelVersion: 'v2',
    stateProjectionStatus: 'manual_verification_required',
    stateV2: { schemaVersion: '2026-07-20.task-state.v2' }
  };

  assert.equal(isTaskStateV2(task), false);
  assert.throws(() => assertTaskStateV2Ready(task), /TASK_STATE_V2_MANUAL_VERIFICATION_REQUIRED/);
});

test('whitelisted new task starts V2 without changing the legacy status field', () => {
  const task = taskFixture();
  initializeWhitelistedTaskStateV2(task, {
    store: { settings: { taskStateV2CapabilityWhitelist: ['filing_preparation'] } }
  });

  assert.equal(isTaskStateV2(task), true);
  assert.equal(task.status, 'created');
  assert.equal(task.stateV2.mainStatus, 'created');
  assert.equal(task.stateProjectionStatus, 'v2_active');
});

test('V2 action guard rejects execute before a human owner is assigned', () => {
  const store = v2Store();
  const task = store.taxTasks[0];

  assert.throws(() => applyTaskActionStateV2(
    store,
    task,
    operatorContext,
    {},
    'execute'
  ), /TASK_STATE_ILLEGAL_TRANSITION/);
  assert.equal(task.status, 'created');
  assert.equal(store.taxTaskEvents.length, 0);
});

test('material preparation assigns an owner and enters collection without formal execution', () => {
  const store = v2Store();
  const task = store.taxTasks[0];

  applyTaskActionStateV2(store, task, operatorContext, {
    comment: '批量启动资料收集'
  }, 'prepare_materials');

  assert.equal(task.stateV2.mainStatus, 'processing');
  assert.equal(task.stateV2.businessStage, 'material_collection');
  assert.equal(task.stateV2.owner.userId, 'operator_a');
  assert.equal(task.stateV2.executionMode, 'ai_preparation');
  assert.equal(task.stateV2.isFormalResult, false);
  assert.equal(store.taxTaskEvents.length, 2);
});

test('high-risk V2 task cannot enter manual execution readiness without review and authorization', () => {
  const store = v2Store();
  const task = store.taxTasks[0];
  applyTaskActionStateV2(store, task, operatorContext, {}, 'assign');
  applyTaskActionStateV2(store, task, operatorContext, {}, 'execute');

  assert.throws(() => applyTaskActionStateV2(
    store,
    task,
    operatorContext,
    {},
    'complete'
  ), /TASK_STATE_REVIEW_REQUIRED/);
  assert.equal(task.stateV2.waitingReason, null);
});

test('V2 action flow requires evidence and permits same-person authorization confirmation', (t) => {
  t.mock.timers.enable({
    apis: ['Date'],
    now: new Date('2026-07-20T00:00:00.000Z')
  });
  const store = v2Store();
  const task = store.taxTasks[0];

  applyTaskActionStateV2(store, task, operatorContext, {}, 'assign');
  applyTaskActionStateV2(store, task, operatorContext, {}, 'execute');
  assert.throws(() => applyTaskActionStateV2(
    store,
    task,
    operatorContext,
    {},
    'review'
  ), /TASK_STATE_MATERIAL_VERIFICATION_REQUIRED/);
  applyTaskActionStateV2(store, task, operatorContext, {
    materialVerificationEvidenceId: 'material_check_a'
  }, 'review');
  applyTaskActionStateV2(store, task, operatorContext, {
    reviewEvidenceId: 'review_a',
    authorizationEvidenceId: 'authorization_a',
    authorizationValidUntil: '2026-08-01T00:00:00.000Z',
    now: '2026-07-20T00:00:00.000Z'
  }, 'authorize');
  applyTaskActionStateV2(store, task, operatorContext, {}, 'complete');

  assert.equal(task.stateV2.reviewStatus, 'approved');
  assert.equal(task.stateV2.authorizationStatus, 'approved');
  assert.equal(task.stateV2.mainStatus, 'processing');
  assert.equal(task.stateV2.waitingReason, 'waiting_manual_operation');
  assert.equal(task.stateV2.isFormalResult, false);
  assert.equal(store.taxTaskEvents.length, 5);
  assert.equal(store.taxTaskEvents.every((event) => event.after.taskStateV2Event), true);
});

function v2Store() {
  const store = {
    settings: { taskStateV2CapabilityWhitelist: ['filing_preparation'] },
    taxTasks: [taskFixture()],
    taxTaskEvents: []
  };
  initializeWhitelistedTaskStateV2(store.taxTasks[0], { store });
  return store;
}

function taskFixture() {
  return {
    id: 'task_a',
    organizationId: 'org_a',
    enterpriseId: 'enterprise_a',
    type: 'tax',
    title: '申报准备',
    summary: '核对资料',
    status: 'created',
    statusLabel: '已登记',
    source: 'tax_ai_orchestrator',
    createdBy: 'operator_a',
    version: 1
  };
}
