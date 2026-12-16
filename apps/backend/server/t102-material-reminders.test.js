import test from 'node:test';
import assert from 'node:assert/strict';

import { sendMaterialReminder } from './task-os/material-reminders.js';

test('T102 material reminder writes one portal message and one scoped audit without changing fiscal state', () => {
  const store = reminderStore();
  const task = store.taxTasks[0];
  const result = sendMaterialReminder(store, operatorContext(), {
    taskId: task.id,
    idempotencyKey: 'material-reminder:batch-a:task-a'
  });

  assert.equal(result.ok, true);
  assert.equal(result.delivery.channel, 'customer_portal');
  assert.equal(result.delivery.status, 'delivered');
  assert.equal(store.sessions[0].messages.length, 1);
  assert.match(store.sessions[0].messages[0].content, /本期资料清单/);
  assert.equal(store.sessions[0].messages[0].taskId, task.id);
  assert.equal(store.auditLogs.length, 1);
  assert.equal(store.auditLogs[0].action, 'material_reminder:sent');
  assert.equal(store.auditLogs[0].organizationId, 'org_a');
  assert.equal(store.auditLogs[0].enterpriseId, 'ent_a');
  assert.equal(task.version, 5);
  assert.equal(task.stateV2.isFormalResult, false);
});

test('T102 material reminder is idempotent and key reuse cannot target another task', () => {
  const store = reminderStore();
  const input = { taskId: 'task_a', idempotencyKey: 'material-reminder:batch-a:task-a' };
  const first = sendMaterialReminder(store, operatorContext(), input);
  const replay = sendMaterialReminder(store, operatorContext(), input);

  assert.equal(replay.message.id, first.message.id);
  assert.equal(replay.replayed, true);
  assert.equal(store.sessions[0].messages.length, 1);
  assert.equal(store.auditLogs.length, 1);
  assert.equal(store.taxTasks[0].version, 5);

  store.taxTasks.push(materialTask({ id: 'task_b' }));
  assert.throws(() => sendMaterialReminder(store, operatorContext(), {
    taskId: 'task_b',
    idempotencyKey: input.idempotencyKey
  }), hasCode('MATERIAL_REMINDER_IDEMPOTENCY_CONFLICT'));
});

test('T102 material reminder closes on missing permissions, invalid stage and ambiguous customer sessions', () => {
  const denied = reminderStore();
  assert.throws(() => sendMaterialReminder(denied, {
    ...operatorContext(),
    permissions: ['conversation.write']
  }, {
    taskId: 'task_a',
    idempotencyKey: 'material-reminder:batch-a:task-a'
  }), hasCode('PERMISSION_DENIED'));

  const wrongStage = reminderStore();
  wrongStage.taxTasks[0].stateV2.businessStage = 'review';
  assert.throws(() => sendMaterialReminder(wrongStage, operatorContext(), {
    taskId: 'task_a',
    idempotencyKey: 'material-reminder:batch-a:task-a'
  }), hasCode('MATERIAL_REMINDER_TASK_NOT_COLLECTING'));

  const ambiguous = reminderStore();
  ambiguous.sessions.push({
    ...ambiguous.sessions[0],
    id: 'conversation_b',
    customerUserId: 'customer_b',
    messages: []
  });
  assert.throws(() => sendMaterialReminder(ambiguous, operatorContext(), {
    taskId: 'task_a',
    idempotencyKey: 'material-reminder:batch-a:task-a'
  }), hasCode('MATERIAL_REMINDER_CONVERSATION_AMBIGUOUS'));
});

test('T102 material reminder never uses another tenant or inaccessible enterprise', () => {
  const store = reminderStore();
  assert.throws(() => sendMaterialReminder(store, {
    ...operatorContext(),
    organizationId: 'org_b'
  }, {
    taskId: 'task_a',
    idempotencyKey: 'material-reminder:batch-a:task-a'
  }), hasCode('TAX_TASK_NOT_FOUND'));
  assert.equal(store.sessions[0].messages.length, 0);
  assert.equal(store.auditLogs.length, 0);
});

function reminderStore() {
  return {
    organizations: [{ id: 'org_a', status: 'active' }],
    enterprises: [{ id: 'ent_a', organizationId: 'org_a', status: 'active' }],
    taxTasks: [materialTask()],
    sessions: [{
      id: 'conversation_a',
      organizationId: 'org_a',
      enterpriseId: 'ent_a',
      customerUserId: 'customer_a',
      status: 'active',
      messages: []
    }],
    auditLogs: []
  };
}

function materialTask(overrides = {}) {
  return {
    id: 'task_a',
    organizationId: 'org_a',
    enterpriseId: 'ent_a',
    sessionId: null,
    version: 4,
    stateModelVersion: 'v2',
    stateV2: {
      mainStatus: 'processing',
      businessStage: 'material_collection',
      isFormalResult: false
    },
    ...overrides
  };
}

function operatorContext() {
  return {
    actorUserId: 'operator_a',
    organizationId: 'org_a',
    roles: ['finance_operator'],
    permissions: ['conversation.write', 'ticket.update'],
    allowedEnterpriseIds: ['ent_a'],
    sessionId: 'auth_a',
    requestId: 'request_a'
  };
}

function hasCode(code) {
  return (error) => error?.code === code;
}
