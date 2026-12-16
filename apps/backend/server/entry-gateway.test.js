import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createTaskFromEntryMessage,
  detectEntryIntent,
  normalizeEntryMessage,
  normalizeEntryProtocol,
  registerEntryBusinessCase
} from './entry-gateway/index.js';
import { createInitialStore } from './logic.js';
import { buildTrustedAccessContext } from './security/access-context.js';
import {
  attachTaskAuthorization,
  createTaskOsTask,
  TASK_OS_LIFECYCLE,
  transitionTaskOsTask
} from './task-os/lifecycle.js';

test('Entry Gateway normalizes supported group messages and rejects unknown platforms', () => {
  const message = normalizeEntryMessage({
    platform: 'wechat_work',
    groupId: 'group_1',
    senderId: 'user_1',
    text: '@帐灵 帮我绑定杭州云帆科技有限公司',
    mentioned: true,
    tenantCandidates: [{ id: 'tenant_demo' }],
    enterpriseCandidates: [{ id: 'enterprise_yunfan' }]
  });
  assert.equal(message.platform, 'wechat_work');
  assert.equal(message.messageType, 'text');
  assert.equal(message.mentioned, true);
  assert.throws(() => normalizeEntryMessage({ platform: 'sms' }), /ENTRY_PLATFORM_UNSUPPORTED/);
});

test('Entry Gateway creates a group binding Task OS task that requires accountant approval', () => {
  const result = createTaskFromEntryMessage({
    platform: 'dingtalk',
    groupId: 'ding_group_1',
    senderId: 'ding_user_1',
    text: '这个群绑定杭州云帆科技有限公司',
    tenantCandidates: [{ id: 'tenant_demo' }],
    enterpriseCandidates: [{ id: 'enterprise_yunfan' }],
    receivedAt: '2026-06-18T00:00:00.000Z'
  }, {
    actorUserId: 'user_service'
  });
  assert.equal(result.intent, 'group_binding');
  assert.equal(result.task.type, 'group_binding');
  assert.equal(result.task.status, 'parsed');
  assert.equal(result.task.requiresReview, true);
  assert.equal(result.task.payload.accountantApprovalRequired, true);
  assert.match(result.reply, /等待会计审批/);
});

test('Entry Gateway routes mainstream fiscal intents to Task OS types', () => {
  assert.equal(detectEntryIntent({ text: '我要开票' }), 'invoice');
  assert.equal(detectEntryIntent({ text: '帮我做账，流水已上传' }), 'bookkeeping');
  assert.equal(detectEntryIntent({ text: '本月增值税申报' }), 'tax_filing');
  assert.equal(detectEntryIntent({ text: '检查发票风险' }), 'risk');
  assert.equal(detectEntryIntent({ text: '提醒客户回款' }), 'collection');
  assert.equal(detectEntryIntent({ text: '本月缺票，请催票跟进' }), 'collection');
  assert.equal(detectEntryIntent({ text: '客户健康评分' }), 'customer_success');
  assert.equal(detectEntryIntent({ text: '客户成功需要做续费和活跃提升' }), 'customer_success');
});

test('Entry Gateway protocol creates BusinessCase for portal, WeCom, Feishu and DingTalk through one schema', () => {
  const store = createInitialStore();
  const context = customerContext(store);
  const cases = [
    ['enterprise_portal', '我要开票'],
    ['wecom', '本月增值税申报'],
    ['feishu', '帮我做账，银行流水已上传'],
    ['dingtalk', '检查发票风险']
  ].map(([source, text], index) => {
    return registerEntryBusinessCase(store, {
      source,
      platform: source === 'wecom' ? 'wechat_work' : source,
      groupId: `group_${source}`,
      senderId: `sender_${index}`,
      text,
      idempotencyKey: `entry-test-${source}`,
      receivedAt: '2026-07-02T00:00:00.000Z'
    }, context);
  });
  assert.deepEqual(cases.map((item) => item.businessCase.source), ['enterprise_portal', 'wecom', 'feishu', 'dingtalk']);
  assert.deepEqual(cases.map((item) => item.businessCase.organizationId), Array(4).fill(context.organizationId));
  assert.deepEqual(cases.map((item) => item.businessCase.enterpriseId), Array(4).fill(context.enterpriseId));
  assert.deepEqual(cases.map((item) => item.businessCase.status), Array(4).fill('created'));
  assert.deepEqual(cases.map((item) => item.businessCase.payload.entryProtocol.source), ['enterprise_portal', 'wecom', 'feishu', 'dingtalk']);
  assert.equal(store.businessCases.length, 4);
  assert.equal(store.taxTasks.length, 4);
});

test('Entry Gateway protocol is idempotent and rejects forged enterprise scope', () => {
  const store = createInitialStore();
  const context = customerContext(store);
  const first = registerEntryBusinessCase(store, {
    source: 'wecom',
    platform: 'wechat_work',
    groupId: 'group_same',
    senderId: 'sender_same',
    text: '我要开票',
    idempotencyKey: 'entry-idempotent-001'
  }, context);
  const second = registerEntryBusinessCase(store, {
    source: 'wecom',
    platform: 'wechat_work',
    groupId: 'group_same',
    senderId: 'sender_same',
    text: '我要开票',
    idempotencyKey: 'entry-idempotent-001'
  }, context);
  assert.equal(second.task.id, first.task.id);
  assert.equal(second.businessCase.id, first.businessCase.id);
  assert.equal(store.taxTasks.length, 1);
  assert.equal(store.businessCases.length, 1);
  assert.throws(() => registerEntryBusinessCase(store, {
    source: 'feishu',
    platform: 'feishu',
    enterpriseId: 'enterprise_other',
    text: '帮我申报'
  }, context), /ENTRY_ENTERPRISE_SCOPE_DENIED/);
});

test('Entry Gateway protocol normalizes aliases without leaking unsupported channels', () => {
  const protocol = normalizeEntryProtocol({
    source: 'wecom',
    platform: 'wechat_work',
    tenantCandidates: [{ id: 'tenant_demo' }],
    enterpriseCandidates: [{ id: 'enterprise_demo' }],
    senderId: 'sender_1',
    text: '我要查验发票',
    businessType: 'verification'
  });
  assert.equal(protocol.source, 'wecom');
  assert.equal(protocol.businessType, 'invoice_verification');
  assert.throws(() => normalizeEntryProtocol({ source: 'sms', platform: 'sms' }), /ENTRY_PLATFORM_UNSUPPORTED|ENTRY_SOURCE_UNSUPPORTED/);
});

test('Task OS lifecycle enforces fixed sequence and authorization before submit', () => {
  const task = createTaskOsTask({
    type: 'invoice',
    organizationId: 'tenant_demo',
    enterpriseId: 'enterprise_yunfan',
    createdBy: 'user_customer'
  });
  assert.deepEqual(TASK_OS_LIFECYCLE.slice(0, 3), ['created', 'parsed', 'assigned']);
  transitionTaskOsTask(task, 'parsed', { actorId: 'user_service', expectedVersion: 1 });
  assert.throws(() => transitionTaskOsTask(task, 'drafted', { actorId: 'user_service', expectedVersion: 2 }), /TASK_OS_ILLEGAL_TRANSITION/);
  transitionTaskOsTask(task, 'assigned', { actorId: 'user_service', expectedVersion: 2 });
  transitionTaskOsTask(task, 'executing', { actorId: 'user_service', expectedVersion: 3 });
  transitionTaskOsTask(task, 'drafted', { actorId: 'user_service', expectedVersion: 4 });
  transitionTaskOsTask(task, 'reviewing', { actorId: 'user_service', expectedVersion: 5 });
  transitionTaskOsTask(task, 'authorized', { actorId: 'user_service', expectedVersion: 6 });
  assert.throws(() => transitionTaskOsTask(task, 'submitted', { actorId: 'user_service', expectedVersion: 7 }), /TASK_OS_AUTHORIZATION_REQUIRED/);
  const authorization = attachTaskAuthorization(task, {
    durationType: '24h',
    scope: ['invoice'],
    authorizedBy: 'user_customer'
  });
  assert.equal(authorization.status, 'active');
  const submitted = transitionTaskOsTask(task, 'submitted', { actorId: 'user_service', expectedVersion: 7 });
  assert.equal(createTaskOsTask({ type: 'collection', organizationId: 'tenant_demo', enterpriseId: 'enterprise_yunfan' }).title, '催票任务');
  assert.equal(createTaskOsTask({ type: 'customer_success', organizationId: 'tenant_demo', enterpriseId: 'enterprise_yunfan' }).title, '客户成功任务');
  assert.equal(submitted.status, 'submitted');
  assert.equal(Boolean(submitted.auditId), true);
});

function customerContext(store) {
  const actor = store.users.find((item) => item.id === 'user_customer_yunfan');
  const session = store.sessions.find((item) => item.customerUserId === actor.id);
  const context = buildTrustedAccessContext(store, actor, session.id);
  return {
    ...context,
    enterpriseId: session.enterpriseId,
    requestId: 'entry-gateway-test'
  };
}
