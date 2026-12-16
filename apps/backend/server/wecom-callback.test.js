import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import path from 'node:path';
import {
  createInitialStore,
  handleChatMessage
} from './logic.js';
import { createPostgresPool, getPostgresConfig, hasPostgresConnectionConfig } from './db/postgres.js';
import { verifyPasswordHash } from './security/credentials.js';
import { buildTrustedAccessContext } from './security/access-context.js';
import { orchestrateTaxAIMessage } from './ai/tax-ai-orchestrator.js';
import {
  createWecomSignature,
  buildWecomAccessContext,
  decryptWecomPayload,
  encodingAesKeyToBuffer,
  encryptWecomPayload,
  processWecomCallback,
  resolveWecomRoute,
  verifyWecomUrl
} from './wecom/callback.js';

test('WeCom callback GET verifies signature and echoes decrypted challenge', () => {
  const fixture = createWecomFixture();
  const encrypted = encryptWecomPayload('wecom-url-ok', fixture.aesKey, fixture.corpId);
  const timestamp = '1780000000';
  const nonce = 'nonce-get';
  const signature = createWecomSignature({
    token: fixture.env.WECOM_CALLBACK_TOKEN,
    timestamp,
    nonce,
    encrypted
  });
  const echo = verifyWecomUrl(new URLSearchParams({
    msg_signature: signature,
    timestamp,
    nonce,
    echostr: encrypted
  }), fixture.env);

  assert.equal(echo, 'wecom-url-ok');
});

test('WeCom encrypted text callback maps tenant and company then registers central task', async () => {
  const fixture = createWecomFixture();
  fixture.store.tenantBranding = [{
    id: 'branding_wecom_test',
    organizationId: fixture.tenantId,
    botName: '星澜小账',
    logoAssetRef: 'asset://tenant-logo-secret',
    themeColor: '#2563EB',
    welcomeMessage: '您好，我是星澜小账',
    createdAt: '2026-06-20T00:00:00.000Z',
    updatedAt: '2026-06-20T00:00:00.000Z'
  }];
  const message = buildEncryptedCallback(fixture, {
    MsgType: 'text',
    Content: '帮我开票',
    MsgId: 'msg-invoice-001'
  });
  const result = await processWecomCallback({
    store: fixture.store,
    rawBody: message.rawBody,
    query: message.query,
    env: fixture.env,
    orchestrate: orchestrateTaxAIMessage,
    fallbackHandler: fallbackChat,
    replayGuard: createTestReplayGuard()
  });

  assert.equal(result.ok, true);
  assert.equal(result.route.organizationId, fixture.tenantId);
  assert.equal(result.route.enterpriseId, fixture.enterpriseId);
  assert.equal(result.result.task.status, 'created');
  assert.equal(result.result.task.organizationId, fixture.tenantId);
  assert.equal(result.result.task.enterpriseId, fixture.enterpriseId);
  assert.equal(result.result.centralIntent, 'invoice');
  assert.equal(result.result.businessCase.source, 'wecom');
  assert.equal(result.result.businessCase.organizationId, fixture.tenantId);
  assert.equal(result.result.businessCase.enterpriseId, fixture.enterpriseId);
  assert.equal(result.result.businessCase.sourceTaskId, result.result.task.id);
  assert.equal(result.result.entryProtocol.source, 'wecom');
  assert.equal(fixture.store.taxTasks.some((item) => item.id === result.result.task.id), true);
  assert.equal(fixture.store.businessCases.some((item) => item.id === result.result.businessCase.id), true);
  const reply = decryptResponseXml(result.responseBody, fixture.aesKey);
  assert.match(reply, /<MsgType><!\[CDATA\[markdown\]\]><\/MsgType>/);
  assert.match(reply, /星澜小账/);
  assert.match(reply, /任务编号/);
  assert.equal(JSON.stringify(fixture.store.auditLogs).includes(fixture.env.WECOM_CALLBACK_TOKEN), false);
  assert.equal(JSON.stringify(fixture.store.auditLogs).includes(fixture.env.WECOM_CALLBACK_ENCODING_AES_KEY), false);
});

test('WeCom file callback is routed as an attachment registration message', async () => {
  const fixture = createWecomFixture();
  const message = buildEncryptedCallback(fixture, {
    MsgType: 'file',
    FileName: 'invoice.pdf',
    MediaId: 'media-fictional',
    AesKey: 'download-aeskey-fictional',
    MsgId: 'msg-file-001'
  });
  const calls = [];
  const result = await processWecomCallback({
    store: fixture.store,
    rawBody: message.rawBody,
    query: message.query,
    env: fixture.env,
    orchestrate: async (store, context, centralMessage) => {
      calls.push({ store, context, centralMessage });
      return { ok: true, response: '已登记附件，等待后续下载处理。', task: { id: 'task_file_1' } };
    },
    fallbackHandler: fallbackChat,
    replayGuard: createTestReplayGuard()
  });

  assert.equal(result.ok, true);
  assert.match(calls[0].centralMessage, /企业微信群文件：invoice\.pdf/);
  assert.equal(calls[0].context.organizationId, fixture.tenantId);
  assert.equal(calls[0].context.enterpriseId, fixture.enterpriseId);
});

test('T41 duplicate WeCom callback acknowledges without touching orchestration or business records', async () => {
  const fixture = createWecomFixture();
  const message = buildEncryptedCallback(fixture, { MsgId: 'msg-wecom-duplicate-001' });
  let orchestrationCalls = 0;
  const before = businessRecordCounts(fixture.store);
  const result = await processWecomCallback({
    store: fixture.store,
    rawBody: message.rawBody,
    query: message.query,
    env: fixture.env,
    orchestrate: async () => { orchestrationCalls += 1; return {}; },
    fallbackHandler: fallbackChat,
    replayGuard: createTestReplayGuard({ duplicate: true })
  });
  assert.equal(result.duplicate, true);
  assert.equal(orchestrationCalls, 0);
  assert.deepEqual(businessRecordCounts(fixture.store), before);
});

test('WeCom callback safely rejects bad signatures and unbound groups', async () => {
  const fixture = createWecomFixture();
  const message = buildEncryptedCallback(fixture, {
    MsgType: 'text',
    Content: '帮我开票',
    MsgId: 'msg-reject-001'
  });
  await assert.rejects(processWecomCallback({
    store: fixture.store,
    rawBody: message.rawBody,
    query: new URLSearchParams({ ...Object.fromEntries(message.query), msg_signature: 'bad' }),
    env: fixture.env,
    orchestrate: orchestrateTaxAIMessage,
    fallbackHandler: fallbackChat
  }), /WECOM_SIGNATURE_INVALID/);

  const unbound = buildEncryptedCallback(fixture, {
    ChatId: 'chat_unbound',
    MsgType: 'text',
    Content: '帮我开票',
    MsgId: 'msg-reject-002'
  });
  await assert.rejects(processWecomCallback({
    store: fixture.store,
    rawBody: unbound.rawBody,
    query: unbound.query,
    env: fixture.env,
    orchestrate: orchestrateTaxAIMessage,
    fallbackHandler: fallbackChat
  }), /WECOM_GROUP_NOT_BOUND/);
  assert.equal(fixture.store.taxTasks.length, 0);
});

test('WeCom corpid tenant mapping is the isolation entry and cross-tenant groups are denied', async () => {
  const fixture = createWecomFixture();
  const otherTenantId = 'org_other';
  const otherEnterpriseId = 'enterprise_other';
  fixture.store.organizations.push({ id: otherTenantId, name: '虚构其他租户', status: 'active' });
  fixture.store.enterprises.push({
    id: otherEnterpriseId,
    organizationId: otherTenantId,
    name: '虚构其他企业',
    taxpayerIdentifier: '91330000FICTION002',
    status: 'active'
  });
  const env = {
    ...fixture.env,
    WECOM_GROUP_COMPANY_MAP: JSON.stringify({
      [fixture.chatId]: { tenantId: otherTenantId, enterpriseId: otherEnterpriseId }
    })
  };
  const message = buildEncryptedCallback(fixture, {
    MsgType: 'text',
    Content: '帮我申报',
    MsgId: 'msg-isolation-001'
  });

  await assert.rejects(processWecomCallback({
    store: fixture.store,
    rawBody: message.rawBody,
    query: message.query,
    env,
    orchestrate: orchestrateTaxAIMessage,
    fallbackHandler: fallbackChat
  }), /WECOM_GROUP_TENANT_MISMATCH/);
  assert.equal(fixture.store.taxTasks.some((item) => item.organizationId === otherTenantId), false);
});

test('self-hosted initialization creates customer, grant and session for WeCom group routing', async (t) => {
  if (!hasPostgresConnectionConfig(getPostgresConfig())) {
    t.skip('postgres connection is not configured');
    return;
  }
  const pool = await createPostgresPool(process.env);
  const env = {
    ...process.env,
    STORAGE_DRIVER: 'postgres',
    SELF_HOSTED_TENANT_ID: 'tenant_self_wecom',
    SELF_HOSTED_TENANT_NAME: '自营企微测试租户',
    SELF_HOSTED_ENTERPRISE_ID: 'enterprise_self_wecom',
    SELF_HOSTED_ENTERPRISE_NAME: '自营企微测试企业',
    SELF_HOSTED_ADMIN_USERNAME: 'self_admin_wecom',
    SELF_HOSTED_ADMIN_INITIAL_PASSWORD: randomSecret(),
    SELF_HOSTED_CUSTOMER_USERNAME: 'self_customer_wecom',
    SELF_HOSTED_CUSTOMER_INITIAL_PASSWORD: randomSecret(),
    PLATFORM_ADMIN_ID: 'user_platform_admin_wecom',
    PLATFORM_ADMIN_USERNAME: 'platform_admin_wecom',
    PLATFORM_ADMIN_INITIAL_PASSWORD: randomSecret()
  };

  try {
    await cleanupSelfHostedWecom(pool);
    const first = await runSelfHostedInit(env);
    const second = await runSelfHostedInit(env);
    assert.equal(first.tenantId, env.SELF_HOSTED_TENANT_ID);
    assert.equal(first.enterpriseId, env.SELF_HOSTED_ENTERPRISE_ID);
    assert.equal(first.customerUserId, `user_${env.SELF_HOSTED_TENANT_ID}_customer`);
    assert.equal(first.sessionId, `session_${env.SELF_HOSTED_TENANT_ID}_wecom`);
    assert.deepEqual(second.wecomGroupCompanyMapSnippet['<REPLACE_WITH_CHATID>'], {
      tenantId: first.tenantId,
      enterpriseId: first.enterpriseId,
      sessionId: first.sessionId,
      customerUserId: first.customerUserId
    });
    assert.equal(JSON.stringify(first).includes(env.SELF_HOSTED_CUSTOMER_INITIAL_PASSWORD), false);
    const facts = await pool.query(`
      SELECT
        (SELECT COUNT(*)::integer FROM users WHERE organization_id=$1) AS users,
        (SELECT COUNT(*)::integer FROM user_enterprise_access WHERE organization_id=$1 AND user_id=$2 AND enterprise_id=$3) AS grants,
        (SELECT COUNT(*)::integer FROM conversations WHERE organization_id=$1 AND id=$4) AS conversations
    `, [first.tenantId, first.customerUserId, first.enterpriseId, first.sessionId]);
    assert.deepEqual(facts.rows[0], { users: 3, grants: 1, conversations: 1 });
    const passwords = await pool.query(
      'SELECT username,password_hash FROM users WHERE organization_id=$1 ORDER BY username',
      [first.tenantId]
    );
    assert.equal(verifyPasswordHash(
      env.SELF_HOSTED_ADMIN_INITIAL_PASSWORD,
      passwords.rows.find((row) => row.username === env.SELF_HOSTED_ADMIN_USERNAME).password_hash
    ), true);
    assert.equal(verifyPasswordHash(
      env.SELF_HOSTED_CUSTOMER_INITIAL_PASSWORD,
      passwords.rows.find((row) => row.username === env.SELF_HOSTED_CUSTOMER_USERNAME).password_hash
    ), true);

    const store = {
      organizations: [{ id: first.tenantId, status: 'active' }],
      enterprises: [{ id: first.enterpriseId, organizationId: first.tenantId, status: 'active' }],
      users: [{
        id: first.customerUserId,
        organizationId: first.tenantId,
        tenantId: first.tenantId,
        enterpriseId: first.enterpriseId,
        role: 'customer',
        roles: ['enterprise_user'],
        status: 'active'
      }],
      userEnterpriseAccess: [{
        organizationId: first.tenantId,
        enterpriseId: first.enterpriseId,
        userId: first.customerUserId,
        accessLevel: 'write'
      }],
      sessions: [{
        id: first.sessionId,
        organizationId: first.tenantId,
        tenantId: first.tenantId,
        enterpriseId: first.enterpriseId,
        customerUserId: first.customerUserId,
        messages: []
      }],
      taxTasks: [],
      auditLogs: []
    };

    const corpId = 'ww_self_hosted_wecom';
    const chatId = 'wrchat_self_hosted_group';
    const encodingAesKey = crypto.randomBytes(32).toString('base64').replace(/=$/, '');
    const wecomEnv = {
      WECOM_CALLBACK_TOKEN: randomSecret(),
      WECOM_CALLBACK_ENCODING_AES_KEY: encodingAesKey,
      WECOM_CORP_TENANT_MAP: JSON.stringify({ [corpId]: first.tenantId }),
      WECOM_GROUP_COMPANY_MAP: JSON.stringify({
        [chatId]: {
          tenantId: first.tenantId,
          enterpriseId: first.enterpriseId,
          sessionId: first.sessionId,
          customerUserId: first.customerUserId
        }
      })
    };
    const payload = {
      corpId,
      chatId,
      senderId: 'wecom_user_self_hosted',
      messageId: 'msg-self-hosted-route',
      messageType: 'text',
      chatType: 'group',
      content: '帮我查询申报进度'
    };
    const route = resolveWecomRoute(store, payload, wecomEnv);
    assert.equal(route.actorUserId, first.customerUserId);
    const context = buildWecomAccessContext(store, route, payload);
    assert.equal(context.organizationId, first.tenantId);
    assert.equal(context.enterpriseId, first.enterpriseId);
    assert.equal(context.allowedEnterpriseIds.includes(first.enterpriseId), true);

    const fixture = {
      store,
      corpId,
      chatId,
      aesKey: encodingAesKeyToBuffer(encodingAesKey),
      env: wecomEnv
    };
    const message = buildEncryptedCallback(fixture, {
      MsgType: 'text',
      Content: '帮我查询申报进度',
      MsgId: 'msg-self-hosted-callback'
    });
    const result = await processWecomCallback({
      store,
      rawBody: message.rawBody,
      query: message.query,
      env: wecomEnv,
      orchestrate: async () => ({ ok: true, response: '已收到自营企微消息。', task: { id: 'task_self_hosted_wecom' } }),
      fallbackHandler: fallbackChat,
      replayGuard: createTestReplayGuard()
    });
    assert.equal(result.route.sessionId, first.sessionId);
    assert.equal(result.route.actorUserId, first.customerUserId);
    assert.match(decryptResponseXml(result.responseBody, fixture.aesKey), /markdown/);
  } finally {
    await cleanupSelfHostedWecom(pool);
    await pool.end();
  }
});

function createWecomFixture() {
  const store = createConfirmedStore();
  const tenantId = store.organizations[0].id;
  const enterpriseId = store.enterprises[0].id;
  const sessionId = store.sessions[0].id;
  const customerUserId = store.sessions[0].customerUserId;
  const corpId = 'ww_fictional_corp';
  const chatId = 'wrchat_fictional_internal_group';
  const encodingAesKey = crypto.randomBytes(32).toString('base64').replace(/=$/, '');
  return {
    store,
    tenantId,
    enterpriseId,
    sessionId,
    customerUserId,
    corpId,
    chatId,
    aesKey: encodingAesKeyToBuffer(encodingAesKey),
    env: {
      WECOM_CALLBACK_TOKEN: 'fictional-wecom-token',
      WECOM_CALLBACK_ENCODING_AES_KEY: encodingAesKey,
      WECOM_CORP_TENANT_MAP: JSON.stringify({ [corpId]: tenantId }),
      WECOM_GROUP_COMPANY_MAP: JSON.stringify({
        [chatId]: { tenantId, enterpriseId, sessionId, customerUserId }
      })
    }
  };
}

function createConfirmedStore() {
  const store = createInitialStore();
  store.enterprises[0].onboardingStatus = 'CONFIRMED';
  store.sessions[0].workflowState = 'CONFIRMED';
  return store;
}

function contextFor(store, userId) {
  const actor = store.users.find((item) => item.id === userId);
  const context = buildTrustedAccessContext(store, actor, store.sessions[0].id);
  return {
    ...context,
    enterpriseId: store.sessions[0].enterpriseId,
    requestId: `wecom-test-${userId}`
  };
}

function buildEncryptedCallback(fixture, overrides = {}) {
  const fields = {
    ToUserName: fixture.corpId,
    FromUserName: 'wecom_user_fictional',
    ChatId: fixture.chatId,
    ChatType: 'group',
    MsgType: 'text',
    Content: '帮我开票',
    MsgId: 'msg-fictional-001',
    ...overrides
  };
  const plainXml = buildPlainXml(fields);
  const encrypted = encryptWecomPayload(plainXml, fixture.aesKey, fixture.corpId);
  const timestamp = '1780000001';
  const nonce = `nonce-${fields.MsgId}`;
  const msgSignature = createWecomSignature({
    token: fixture.env.WECOM_CALLBACK_TOKEN,
    timestamp,
    nonce,
    encrypted
  });
  return {
    rawBody: `<xml><Encrypt><![CDATA[${encrypted}]]></Encrypt></xml>`,
    query: new URLSearchParams({ msg_signature: msgSignature, timestamp, nonce })
  };
}

function buildPlainXml(fields) {
  const body = Object.entries(fields)
    .map(([key, value]) => `<${key}><![CDATA[${value}]]></${key}>`)
    .join('');
  return `<xml>${body}</xml>`;
}

function decryptResponseXml(responseBody, aesKey) {
  const encrypted = /<Encrypt><!\[CDATA\[([\s\S]*?)\]\]><\/Encrypt>/.exec(responseBody)?.[1];
  assert.ok(encrypted);
  return decryptWecomPayload(encrypted, aesKey).message;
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

async function runSelfHostedInit(env) {
  const child = spawn(process.execPath, ['scripts/init-self-hosted-tenant.mjs'], {
    cwd: path.resolve('.'),
    env,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => {
    stdout += chunk.toString('utf8');
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString('utf8');
  });
  const code = await new Promise((resolve) => child.once('exit', resolve));
  if (code !== 0) throw new Error(`init self-hosted failed: ${stderr || stdout}`);
  return JSON.parse(stdout);
}

async function cleanupSelfHostedWecom(pool) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.system_scope','migration',true)");
    await client.query("DELETE FROM audit_logs WHERE organization_id='tenant_self_wecom'");
    await client.query("DELETE FROM knowledge_entry_profiles WHERE organization_id='tenant_self_wecom'");
    await client.query("DELETE FROM knowledge_entries WHERE organization_id='tenant_self_wecom'");
    await client.query("DELETE FROM conversation_profiles WHERE organization_id='tenant_self_wecom'");
    await client.query("DELETE FROM conversations WHERE organization_id='tenant_self_wecom'");
    await client.query("DELETE FROM user_enterprise_access WHERE organization_id='tenant_self_wecom'");
    await client.query("DELETE FROM rbac_user_roles WHERE organization_id='tenant_self_wecom'");
    await client.query("DELETE FROM user_profiles WHERE organization_id='tenant_self_wecom'");
    await client.query("DELETE FROM enterprise_profiles WHERE organization_id='tenant_self_wecom'");
    await client.query("DELETE FROM users WHERE organization_id='tenant_self_wecom'");
    await client.query("DELETE FROM enterprises WHERE organization_id='tenant_self_wecom'");
    await client.query("DELETE FROM organizations WHERE id='tenant_self_wecom'");
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

function restoreEnv(name, value) {
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}

function randomSecret() {
  return crypto.randomBytes(24).toString('base64url');
}
