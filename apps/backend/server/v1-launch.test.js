import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInitialStore } from './logic.js';
import { buildTrustedAccessContext } from './security/access-context.js';
import { reviewOnboardingTask } from './onboarding/state-machine.js';
import { orchestrateTaxAIMessage } from './ai/tax-ai-orchestrator.js';
import {
  FIXED_AGENTS,
  listAgentInvocations,
  listFixedAgents,
  updateFixedAgent
} from './agents/fixed-agent-registry.js';
import { saveChatAttachment } from './attachments/chat-attachment-service.js';

test('1.0 exposes eight fixed agents with bounded capabilities', () => {
  const store = createInitialStore();
  assert.equal(FIXED_AGENTS.length, 8);
  assert.deepEqual(new Set(FIXED_AGENTS.map((agent) => agent.type)), new Set([
    'customer',
    'invoice',
    'bookkeeping',
    'tax',
    'risk',
    'finance_management',
    'customer_maintenance',
    'review_assistant'
  ]));
  assert.equal(listFixedAgents(store).every((agent) => agent.enabled), true);
  assert.equal(FIXED_AGENTS.every((agent) => ['auto', 'manual_review'].includes(agent.permission)), true);
  assert.deepEqual(FIXED_AGENTS.map((agent) => agent.name), [
    '智能客服 Agent',
    '开票 Agent',
    '做账 Agent',
    '申报 Agent',
    '风险 Agent',
    '财务管理 Agent',
    '客户维护 Agent',
    '审核辅助 Agent'
  ]);
});

test('Chat OS output is structured and Work OS completion writes back to the same chat', async () => {
  const store = createConfirmedStore();
  const customer = contextFor(store, 'user_customer_yunfan');
  const operator = contextFor(store, 'user_service');
  const result = await orchestrateTaxAIMessage(store, customer, '帮我开票', () => {
    throw new Error('fallback should not run');
  });
  const structured = JSON.parse(result.response);
  assert.equal(structured['任务类型'], '开票任务');
  assert.equal(Array.isArray(structured['风险提示']), true);
  assert.equal(structured['下一步操作'], '提交审批');
  assert.equal(result.agent.id, 'invoice-agent');

  const before = store.sessions[0].messages.length;
  makeTaskLegacy(store, result.task);
  reviewOnboardingTask(store, operator, {
    taskId: result.task.id,
    action: 'save',
    summary: '已核对开票资料，等待最终确认',
    businessData: {
      amount: '1000.50元',
      tax: '60.03',
      declaration: '2026-06 增值税',
      businessField: '技术服务合同'
    }
  });
  assert.equal(result.task.status, 'processing');
  assert.deepEqual(result.task.payload.businessData, {
    amount: '1000.50',
    tax: '60.03',
    declaration: '2026-06 增值税',
    businessField: '技术服务合同'
  });
  reviewOnboardingTask(store, operator, {
    taskId: result.task.id,
    action: 'confirm',
    summary: '开票资料已完成运营审核'
  });
  const writeback = store.sessions[0].messages.find((message) => message.taskResultId === result.task.id);
  assert.equal(result.task.status, 'approved_pending_manual_execution');
  assert.equal(store.sessions[0].messages.length, before + 1);
  assert.match(writeback.content, /【任务处理结果】/);
  assert.match(writeback.content, /开票资料已完成运营审核/);
});

test('Dev OS can disable an agent and invocation history remains auditable', async () => {
  const store = createConfirmedStore();
  const admin = contextFor(store, 'user_admin');
  const customer = contextFor(store, 'user_customer_yunfan');
  updateFixedAgent(store, admin, {
    agentId: 'risk-agent',
    enabled: false,
    permission: 'manual_review'
  });
  const result = await orchestrateTaxAIMessage(store, customer, '检查风险异常', () => {
    throw new Error('fallback should not run');
  });
  assert.equal(result.task, null);
  const disabledOutput = JSON.parse(result.response);
  assert.equal(disabledOutput['任务类型'], '咨询记录');
  assert.match(disabledOutput['风险提示'][0], /停用/);

  await orchestrateTaxAIMessage(store, customer, '帮我申报', () => {
    throw new Error('fallback should not run');
  });
  const invocations = listAgentInvocations(store, admin);
  assert.equal(invocations.some((item) => item.agentId === 'tax-filing-agent'), true);
});

test('configured DeepSeek intent classifier registers a created Task without executing actions', async () => {
  const previousProvider = process.env.MODEL_PROVIDER;
  const previousKey = process.env.DEEPSEEK_API_KEY;
  const previousModel = process.env.DEEPSEEK_MODEL;
  const previousFetch = globalThis.fetch;
  process.env.MODEL_PROVIDER = 'deepseek';
  process.env.DEEPSEEK_API_KEY = 'test-secret';
  process.env.DEEPSEEK_MODEL = 'deepseek-v4-flash';
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url, options });
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        choices: [{
          message: {
            content: JSON.stringify({
              intent: 'invoice',
              entities: {
                company: '杭州云帆科技有限公司',
                taxId: '91330000FICTION001',
                amount: '1000.50',
                period: '',
                subject: '技术服务'
              }
            })
          }
        }],
        usage: { prompt_tokens: 20, completion_tokens: 30 }
      })
    };
  };
  try {
    const store = createConfirmedStore();
    const customer = contextFor(store, 'user_customer_yunfan');
    const result = await orchestrateTaxAIMessage(store, customer, '帮我开票', () => {
      throw new Error('fallback should not run');
    });
    assert.equal(calls.length, 1);
    const requestBody = JSON.parse(calls[0].options.body);
    assert.equal(requestBody.response_format.type, 'json_object');
    assert.equal(requestBody.thinking.type, 'disabled');
    assert.match(requestBody.messages[0].content, /只做分类和实体抽取/);
    assert.equal(result.response, '已登记，已进入财税运营处理；AI 仅生成草稿和资料清单，正式办理需人工授权。');
    assert.equal(result.centralIntent, 'invoice');
    assert.equal(result.task.status, 'created');
    assert.equal(result.task.recognizedIntent, 'invoice');
    assert.deepEqual(result.task.entities, {
      company: '杭州云帆科技有限公司',
      taxId: '91330000FICTION001',
      amount: '1000.50',
      period: '',
      subject: '技术服务'
    });
    const usage = store.auditLogs.find((item) => item.action === 'deepseek_intent:usage');
    assert.equal(usage.organizationId, customer.organizationId);
    assert.equal(usage.details.usage.promptTokens, 20);
    assert.equal(JSON.stringify(store.auditLogs).includes('test-secret'), false);
    assert.equal(listAgentInvocations(store, contextFor(store, 'user_admin')).length, 0);
  } finally {
    if (previousProvider === undefined) delete process.env.MODEL_PROVIDER;
    else process.env.MODEL_PROVIDER = previousProvider;
    if (previousKey === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = previousKey;
    if (previousModel === undefined) delete process.env.DEEPSEEK_MODEL;
    else process.env.DEEPSEEK_MODEL = previousModel;
    globalThis.fetch = previousFetch;
  }
});

test('chat attachment storage validates type, signature, size and isolates scope', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'zhangling-upload-'));
  const previousRoot = process.env.UPLOAD_ROOT;
  process.env.UPLOAD_ROOT = directory;
  try {
    const store = createConfirmedStore();
    const context = contextFor(store, 'user_customer_yunfan');
    const attachment = await saveChatAttachment(context, {
      name: 'invoice.png',
      mimeType: 'image/png',
      contentBase64: Buffer.concat([
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
        Buffer.from('safe-test-content')
      ]).toString('base64')
    });
    assert.equal(attachment.ocrStatus, 'reserved');
    assert.equal(attachment.storageScope.includes(context.organizationId), true);
    await assert.rejects(() => saveChatAttachment(context, {
      name: 'bad.png',
      mimeType: 'image/png',
      contentBase64: Buffer.from('not-a-png').toString('base64')
    }), /ATTACHMENT_CONTENT_INVALID/);
  } finally {
    if (previousRoot === undefined) delete process.env.UPLOAD_ROOT;
    else process.env.UPLOAD_ROOT = previousRoot;
    await fs.rm(directory, { recursive: true, force: true });
  }
});

function createConfirmedStore() {
  const store = createInitialStore();
  store.enterprises[0].onboardingStatus = 'CONFIRMED';
  store.sessions[0].workflowState = 'CONFIRMED';
  return store;
}

function makeTaskLegacy(store, task) {
  delete task.configurationSnapshot;
  delete task.t80Execution;
  store.t80WorkflowExecutions = (store.t80WorkflowExecutions || [])
    .filter((execution) => execution.taxTaskId !== task.id);
}

function contextFor(store, userId) {
  const actor = store.users.find((item) => item.id === userId);
  const context = buildTrustedAccessContext(store, actor, store.sessions[0].id);
  return {
    ...context,
    enterpriseId: store.sessions[0].enterpriseId,
    requestId: `v1-${userId}`,
    ipAddress: '127.0.0.1',
    userAgent: 'node-test'
  };
}
