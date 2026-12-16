import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createInitialStore,
  handleChatMessage
} from './logic.js';
import { buildTrustedAccessContext } from './security/access-context.js';
import { orchestrateTaxAIMessage } from './ai/tax-ai-orchestrator.js';
import {
  encryptFeishuPayload,
  processFeishuCallback
} from './feishu/callback.js';
import {
  createDingtalkSignature,
  processDingtalkCallback
} from './dingtalk/callback.js';
import {
  listEntryMappings,
  upsertEntryMapping
} from './platform/admin.js';

test('platform admin can persist IM entry mappings without storing callback secrets', () => {
  const fixture = createEntryFixture();
  const adminContext = { actorUserId: 'user_super_admin', organizationId: 'org_platform', roles: ['system_admin'] };
  const result = upsertEntryMapping(fixture.store, adminContext, {
    platform: 'feishu',
    externalTenantId: fixture.feishuAppId,
    channelId: fixture.feishuChatId,
    organizationId: fixture.tenantId,
    enterpriseId: fixture.enterpriseId,
    sessionId: fixture.sessionId,
    customerUserId: fixture.customerUserId,
    note: '飞书客户群'
  });

  assert.equal(result.ok, true);
  assert.equal(result.mapping.platform, 'feishu');
  assert.equal(result.mapping.organizationId, fixture.tenantId);
  assert.equal(JSON.stringify(result.mapping).includes('token'), false);
  const list = listEntryMappings(fixture.store, adminContext, { platform: 'feishu' });
  assert.equal(list.mappings.length, 1);
  assert.equal(list.mappings[0].channelId, fixture.feishuChatId);
  assert.equal(fixture.store.auditLogs.some((item) => item.action === 'platform:entry_mapping:upsert'), true);
});

test('Feishu challenge callback verifies token and returns platform challenge', async () => {
  const fixture = createEntryFixture();
  const result = await processFeishuCallback({
    store: fixture.store,
    rawBody: JSON.stringify({
      token: fixture.env.FEISHU_VERIFICATION_TOKEN,
      challenge: 'challenge-ok'
    }),
    env: fixture.env,
    orchestrate: orchestrateTaxAIMessage,
    fallbackHandler: fallbackChat,
    replayGuard: createTestReplayGuard()
  });

  assert.equal(result.ok, true);
  assert.deepEqual(result.responseBody, { challenge: 'challenge-ok' });
});

test('Feishu encrypted message routes to unified business case through persisted mapping', async () => {
  const fixture = createEntryFixture();
  addMapping(fixture, 'feishu', fixture.feishuAppId, fixture.feishuChatId);
  const event = {
    token: fixture.env.FEISHU_VERIFICATION_TOKEN,
    schema: '2.0',
    header: {
      app_id: fixture.feishuAppId,
      tenant_key: 'tenant-feishu',
      event_id: 'event-feishu-001'
    },
    event: {
      sender: { sender_id: { open_id: 'open-feishu-user' } },
      message: {
        message_id: 'msg-feishu-001',
        chat_id: fixture.feishuChatId,
        message_type: 'text',
        content: JSON.stringify({ text: '帮我开票' })
      }
    }
  };
  const result = await processFeishuCallback({
    store: fixture.store,
    rawBody: JSON.stringify({
      encrypt: encryptFeishuPayload(JSON.stringify(event), fixture.env.FEISHU_ENCRYPT_KEY)
    }),
    env: fixture.env,
    orchestrate: orchestrateTaxAIMessage,
    fallbackHandler: fallbackChat,
    replayGuard: createTestReplayGuard()
  });

  assert.equal(result.ok, true);
  assert.equal(result.route.organizationId, fixture.tenantId);
  assert.equal(result.route.enterpriseId, fixture.enterpriseId);
  assert.equal(result.result.task.status, 'created');
  assert.equal(result.result.centralIntent, 'invoice');
  assert.equal(result.result.businessCase.source, 'feishu');
  assert.equal(result.result.entryProtocol.source, 'feishu');
  assert.equal(result.responseBody.StatusCode, 0);
  assert.equal(JSON.stringify(fixture.store.auditLogs).includes(fixture.env.FEISHU_ENCRYPT_KEY), false);
});

test('Feishu rejects bad verification tokens before creating tasks', async () => {
  const fixture = createEntryFixture();
  addMapping(fixture, 'feishu', fixture.feishuAppId, fixture.feishuChatId);
  await assert.rejects(processFeishuCallback({
    store: fixture.store,
    rawBody: JSON.stringify({
      token: 'bad-token',
      header: { app_id: fixture.feishuAppId },
      event: {
        message: {
          message_id: 'msg-feishu-bad',
          chat_id: fixture.feishuChatId,
          message_type: 'text',
          content: JSON.stringify({ text: '帮我开票' })
        }
      }
    }),
    env: fixture.env,
    orchestrate: orchestrateTaxAIMessage,
    fallbackHandler: fallbackChat,
    replayGuard: createTestReplayGuard()
  }), /FEISHU_TOKEN_INVALID/);
  assert.equal(fixture.store.taxTasks.length, 0);
});

test('DingTalk signed message routes to unified business case through persisted mapping', async () => {
  const fixture = createEntryFixture();
  addMapping(fixture, 'dingtalk', fixture.dingtalkCorpId, fixture.dingtalkConversationId);
  const timestamp = '1780000000000';
  const sign = createDingtalkSignature(timestamp, fixture.env.DINGTALK_CALLBACK_SECRET);
  const result = await processDingtalkCallback({
    store: fixture.store,
    rawBody: JSON.stringify({
      corpId: fixture.dingtalkCorpId,
      conversationId: fixture.dingtalkConversationId,
      senderStaffId: 'staff-dingtalk-user',
      msgId: 'msg-dingtalk-001',
      msgtype: 'text',
      text: { content: '帮我申报增值税' }
    }),
    headers: { timestamp, sign: encodeURIComponent(sign) },
    query: new URLSearchParams(),
    env: fixture.env,
    orchestrate: orchestrateTaxAIMessage,
    fallbackHandler: fallbackChat,
    replayGuard: createTestReplayGuard()
  });

  assert.equal(result.ok, true);
  assert.equal(result.route.organizationId, fixture.tenantId);
  assert.equal(result.route.enterpriseId, fixture.enterpriseId);
  assert.equal(result.result.task.status, 'created');
  assert.equal(result.result.centralIntent, 'filing');
  assert.equal(result.result.businessCase.businessType, 'tax_filing');
  assert.equal(result.result.businessCase.source, 'dingtalk');
  assert.equal(result.result.entryProtocol.source, 'dingtalk');
  assert.equal(result.responseBody.success, true);
  assert.equal(JSON.stringify(fixture.store.auditLogs).includes(fixture.env.DINGTALK_CALLBACK_SECRET), false);
});

test('DingTalk rejects invalid signatures before creating tasks', async () => {
  const fixture = createEntryFixture();
  addMapping(fixture, 'dingtalk', fixture.dingtalkCorpId, fixture.dingtalkConversationId);
  await assert.rejects(processDingtalkCallback({
    store: fixture.store,
    rawBody: JSON.stringify({
      corpId: fixture.dingtalkCorpId,
      conversationId: fixture.dingtalkConversationId,
      senderStaffId: 'staff-dingtalk-user',
      msgId: 'msg-dingtalk-bad',
      msgtype: 'text',
      text: { content: '帮我申报' }
    }),
    headers: { timestamp: '1780000000000', sign: 'bad-sign' },
    query: new URLSearchParams(),
    env: fixture.env,
    orchestrate: orchestrateTaxAIMessage,
    fallbackHandler: fallbackChat
  }), /DINGTALK_SIGNATURE_INVALID/);
  assert.equal(fixture.store.taxTasks.length, 0);
});

test('T41 duplicate Feishu callback is acknowledged before AI, Task OS, BusinessCase or Accounting', async () => {
  const fixture = createEntryFixture();
  addMapping(fixture, 'feishu', fixture.feishuAppId, fixture.feishuChatId);
  let orchestrationCalls = 0;
  const before = businessRecordCounts(fixture.store);
  const event = {
    token: fixture.env.FEISHU_VERIFICATION_TOKEN,
    schema: '2.0',
    header: {
      app_id: fixture.feishuAppId,
      event_id: 'event-feishu-duplicate-001',
      create_time: String(Date.now())
    },
    event: {
      sender: { sender_id: { open_id: 'open-feishu-user' } },
      message: {
        message_id: 'msg-feishu-duplicate-001', chat_id: fixture.feishuChatId,
        message_type: 'text', content: JSON.stringify({ text: '帮我开票' })
      }
    }
  };
  const result = await processFeishuCallback({
    store: fixture.store,
    rawBody: JSON.stringify({ encrypt: encryptFeishuPayload(JSON.stringify(event), fixture.env.FEISHU_ENCRYPT_KEY) }),
    env: fixture.env,
    orchestrate: async () => { orchestrationCalls += 1; return {}; },
    fallbackHandler: fallbackChat,
    replayGuard: createTestReplayGuard({ duplicate: true })
  });
  assert.equal(result.duplicate, true);
  assert.equal(orchestrationCalls, 0);
  assert.deepEqual(businessRecordCounts(fixture.store), before);
});

test('T41 duplicate DingTalk callback is acknowledged before AI, Task OS, BusinessCase or Accounting', async () => {
  const fixture = createEntryFixture();
  addMapping(fixture, 'dingtalk', fixture.dingtalkCorpId, fixture.dingtalkConversationId);
  const timestamp = String(Date.now());
  const sign = createDingtalkSignature(timestamp, fixture.env.DINGTALK_CALLBACK_SECRET);
  let orchestrationCalls = 0;
  const before = businessRecordCounts(fixture.store);
  const result = await processDingtalkCallback({
    store: fixture.store,
    rawBody: JSON.stringify({
      corpId: fixture.dingtalkCorpId,
      conversationId: fixture.dingtalkConversationId,
      senderStaffId: 'staff-dingtalk-user',
      msgId: 'msg-dingtalk-duplicate-001',
      msgtype: 'text',
      text: { content: '帮我申报' }
    }),
    headers: { timestamp, sign: encodeURIComponent(sign) },
    query: new URLSearchParams(),
    env: fixture.env,
    orchestrate: async () => { orchestrationCalls += 1; return {}; },
    fallbackHandler: fallbackChat,
    replayGuard: createTestReplayGuard({ duplicate: true })
  });
  assert.equal(result.duplicate, true);
  assert.equal(orchestrationCalls, 0);
  assert.deepEqual(businessRecordCounts(fixture.store), before);
});

function createEntryFixture() {
  const store = createConfirmedStore();
  const tenantId = store.organizations[0].id;
  const enterpriseId = store.enterprises[0].id;
  const sessionId = store.sessions[0].id;
  const customerUserId = store.sessions[0].customerUserId;
  return {
    store,
    tenantId,
    enterpriseId,
    sessionId,
    customerUserId,
    feishuAppId: 'cli_feishu_fictional_app',
    feishuChatId: 'oc_feishu_fictional_chat',
    dingtalkCorpId: 'ding_fictional_corp',
    dingtalkConversationId: 'cid_dingtalk_fictional_group',
    env: {
      FEISHU_VERIFICATION_TOKEN: 'fictional-feishu-token',
      FEISHU_ENCRYPT_KEY: 'fictional-feishu-encrypt-key',
      DINGTALK_CALLBACK_SECRET: 'fictional-dingtalk-secret'
    }
  };
}

function createConfirmedStore() {
  const store = createInitialStore();
  store.enterprises[0].onboardingStatus = 'CONFIRMED';
  store.sessions[0].workflowState = 'CONFIRMED';
  return store;
}

function addMapping(fixture, platform, externalTenantId, channelId) {
  fixture.store.settings.platformOps.entryMappings.push({
    id: `entry_mapping_${platform}`,
    platform,
    externalTenantId,
    channelId,
    organizationId: fixture.tenantId,
    enterpriseId: fixture.enterpriseId,
    sessionId: fixture.sessionId,
    customerUserId: fixture.customerUserId,
    status: 'active',
    createdAt: '2026-07-02T00:00:00.000Z',
    updatedAt: '2026-07-02T00:00:00.000Z'
  });
}

function contextFor(store, userId) {
  const actor = store.users.find((item) => item.id === userId);
  const context = buildTrustedAccessContext(store, actor, store.sessions[0].id);
  return {
    ...context,
    enterpriseId: store.sessions[0].enterpriseId,
    requestId: `im-entry-test-${userId}`
  };
}

function fallbackChat(store, context, message) {
  return handleChatMessage(store, {
    actorId: context.actorUserId,
    sessionId: context.sessionId,
    enterpriseId: context.enterpriseId,
    message,
    accessContext: context
  });
}

function createTestReplayGuard({ duplicate = false } = {}) {
  return {
    async claim(input) {
      return duplicate
        ? { claimed: false, duplicate: true, status: 'completed' }
        : { claimed: true, id: `claim_${input.eventId}`, organizationId: input.organizationId, claimToken: 'test-claim-token' };
    },
    async complete() { return true; },
    async markUnknown() { return true; }
  };
}

function businessRecordCounts(store) {
  return {
    taxTasks: (store.taxTasks || []).length,
    businessCases: (store.businessCases || []).length,
    businessObjects: (store.businessObjects || []).length,
    accountingEntries: (store.accountingEntries || []).length
  };
}
