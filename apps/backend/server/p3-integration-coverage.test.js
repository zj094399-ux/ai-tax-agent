import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createInitialStore,
  createCustomer,
  createOrUpdateInvoice,
  createTicket,
  ensureMonthlyPolicyTasks,
  reviewPolicyUpdateTask,
  runWebSearch,
  testSearchIntegration,
  updateKnowledgeBase,
  updateUsers,
  runQualityCheck
} from './logic.js';
import { buildTrustedAccessContext } from './security/access-context.js';

test('search integrations normalize custom GET, custom POST, Brave and official RSS results', async () => {
  const originalFetch = globalThis.fetch;
  const originalEnabled = process.env.SEARCH_EXECUTION_ENABLED;
  process.env.SEARCH_EXECUTION_ENABLED = 'true';
  try {
    const requests = [];
    globalThis.fetch = async (url, options = {}) => {
      const target = String(url);
      requests.push({ target, options });
      if (target.includes('api.search.brave.com')) {
        return jsonResponse(200, {
          web: {
            results: [{
              title: 'Brave policy',
              description: 'Official policy summary',
              url: 'https://www.gov.cn/policy'
            }]
          }
        });
      }
      if (target.includes('bing.com/search')) {
        return new Response(`
          <rss><channel><item>
            <title><![CDATA[Official tax policy]]></title>
            <link>https://www.chinatax.gov.cn/policy/1</link>
            <description><![CDATA[<b>Policy</b> summary &amp; detail]]></description>
          </item><item>
            <title>Unsafe result</title>
            <link>https://example.com/not-official</link>
            <description>discard</description>
          </item></channel></rss>
        `, { status: 200, headers: { 'content-type': 'application/rss+xml' } });
      }
      if (target.includes('custom-search.example')) {
        return jsonResponse(200, {
          items: [{
            name: 'Custom policy',
            summary: 'Custom search result',
            link: 'https://www.gov.cn/custom'
          }]
        });
      }
      return jsonResponse(500, {});
    };

    const customGet = await runWebSearch('增值税政策', {}, {
      integrations: {
        searchApi: {
          provider: 'custom',
          customUrl: 'https://custom-search.example/search',
          method: 'GET',
          apiKey: 'test-key',
          keyHeader: 'X-API-Key',
          lastTest: verifiedSearchTest()
        }
      }
    });
    assert.equal(customGet.result.items[0].title, 'Custom policy');
    assert.match(requests[0].target, /q=/);
    assert.equal(requests[0].options.headers['X-API-Key'], 'test-key');

    const customPost = await runWebSearch('企业所得税政策', {}, {
      integrations: {
        searchApi: {
          provider: 'custom',
          customUrl: 'https://custom-search.example/search',
          method: 'POST',
          apiKey: 'test-key',
          keyHeader: 'Authorization',
          lastTest: verifiedSearchTest()
        }
      }
    });
    assert.equal(customPost.result.items.length, 1);
    assert.match(requests[1].options.body, /企业所得税政策/);
    assert.equal(requests[1].options.headers.Authorization, 'Bearer test-key');

    const brave = await runWebSearch('社保政策', {}, {
      integrations: {
        searchApi: {
          provider: 'brave',
          braveApiKey: 'test-brave-key',
          lastTest: verifiedSearchTest()
        }
      }
    });
    assert.equal(brave.result.items[0].title, 'Brave policy');

    const official = await runWebSearch('税收政策', {}, {
      integrations: { searchApi: { provider: 'official', lastTest: verifiedSearchTest() } }
    });
    assert.equal(official.result.items.length, 1);
    assert.equal(official.result.items[0].title, 'Official tax policy');
    assert.match(official.result.items[0].snippet, /Policy summary & detail/);
  } finally {
    globalThis.fetch = originalFetch;
    restoreEnv('SEARCH_EXECUTION_ENABLED', originalEnabled);
  }
});

test('search connection test records success and failure without exposing API credentials', async () => {
  const originalFetch = globalThis.fetch;
  const originalEnabled = process.env.SEARCH_EXECUTION_ENABLED;
  process.env.SEARCH_EXECUTION_ENABLED = 'true';
  const store = createInitialStore();
  store.settings.integrations.searchApi = {
    provider: 'custom',
    customUrl: 'https://custom-search.example/search',
    method: 'GET',
    apiKey: 'test-key',
    keyHeader: 'Authorization'
  };
  try {
    globalThis.fetch = async () => jsonResponse(200, {
      results: [{ title: 'Policy', snippet: 'Summary', url: 'https://www.gov.cn/policy' }]
    });
    const success = await testSearchIntegration(store, {
      actorId: 'user_admin',
      query: '政策'
    });
    assert.equal(success.ok, true);
    assert.equal(store.settings.integrations.searchApi.lastTest.resultCount, 1);

    globalThis.fetch = async () => new Response('', { status: 503 });
    const failed = await testSearchIntegration(store, {
      actorId: 'user_admin',
      query: '政策'
    });
    assert.equal(failed.ok, false);
    assert.equal(failed.error, 'SEARCH_PROVIDER_HTTP_ERROR');
    assert.equal(failed.message, '搜索服务返回异常状态。');
    assert.equal(JSON.stringify(store.auditLogs).includes('test-key'), false);
  } finally {
    globalThis.fetch = originalFetch;
    restoreEnv('SEARCH_EXECUTION_ENABLED', originalEnabled);
  }
});

test('admin account, customer, knowledge and policy controls preserve approval and evidence gates', () => {
  const store = createInitialStore();
  const admin = store.users.find((user) => user.role === 'admin');
  delete admin.permissions;
  const context = buildTrustedAccessContext(store, admin);

  assert.equal(updateKnowledgeBase(store, {
    actorId: 'missing',
    entries: []
  }).error, 'FORBIDDEN');
  assert.match(updateKnowledgeBase(store, {
    actorId: admin.id,
    entries: [{ title: '', answer: '' }]
  }).error, /至少需要一条/);
  const knowledge = updateKnowledgeBase(store, {
    actorId: admin.id,
    entries: [{
      keywords: '增值税,政策',
      title: 'P3 虚构政策',
      answer: '仅用于测试',
      source: 'P3 test',
      confidence: 0.9,
      documentMeta: { environment: 'fictional' }
    }]
  });
  assert.equal(knowledge.ok, true);
  assert.deepEqual(knowledge.knowledgeBase.at(-1).keywords, ['增值税', '政策']);

  const customer = store.users.find((user) => user.role === 'customer');
  const weak = updateUsers(store, {
    actorId: admin.id,
    accessContext: context,
    users: [{ id: customer.id, password: '123' }]
  });
  assert.equal(weak.ok, false);
  const roleChange = updateUsers(store, {
    actorId: admin.id,
    accessContext: context,
    users: [{
      id: customer.id,
      username: customer.username,
      name: customer.name,
      company: customer.company,
      role: 'service',
      password: 'RotatedP3Password!'
    }]
  });
  assert.equal(roleChange.ok, true);
  assert.equal(roleChange.pendingApprovals.length, 1);
  assert.equal(customer.role, 'customer');
  assert.equal(store.authSessions.some((session) => session.actorId === customer.id), false);

  assert.equal(createCustomer(store, {
    actorId: admin.id,
    username: '',
    name: '',
    company: ''
  }).ok, false);
  const created = createCustomer(store, {
    actorId: admin.id,
    username: 'p3-fictional-customer',
    name: '虚构联系人',
    company: 'P3 虚构企业'
  });
  assert.equal(created.ok, true);
  assert.match(created.tempPassword, /^.{12,}$/);
  assert.equal(created.customer.mustChangePassword, false);
  assert.equal(created.enterprise.organizationId, admin.organizationId);
  assert.equal(createCustomer(store, {
    actorId: admin.id,
    username: 'p3-fictional-customer',
    name: '虚构联系人',
    company: 'P3 虚构企业'
  }).error, '登录账号已存在');

  const tasks = ensureMonthlyPolicyTasks(store);
  assert.ok(tasks.length >= 3);
  const task = tasks[0];
  assert.equal(reviewPolicyUpdateTask(store, {
    actorId: admin.id,
    taskId: task.id,
    action: 'publish'
  }).error, 'POLICY_VERSION_CONFLICT');
  const publisher = {
    ...admin,
    id: 'user_p3_policy_publisher',
    username: 'p3-policy-publisher',
    roles: ['knowledge_publisher']
  };
  store.users.push(publisher);
  task.evidence = [{
    title: '虚构政策证据',
    snippet: '仅用于测试的政策摘要',
    url: 'https://www.gov.cn/fictional'
  }];
  task.provider = 'fictional-test';
  task.status = 'pending_review';
  task.collectedBy = admin.id;
  task.version = 2;
  assert.equal(reviewPolicyUpdateTask(store, {
    actorId: publisher.id,
    taskId: task.id,
    version: task.version,
    action: 'publish',
    reviewNote: '人工复核完成',
    region: '全国',
    taxTypes: ['增值税'],
    effectiveFrom: '2026-07-01',
    differenceSummary: '首次纳入结构化治理',
    candidateSummary: '仅用于虚构测试的政策参考。'
  }).task.status, 'published');
  const rejectedTask = tasks[1];
  rejectedTask.status = 'pending_review';
  rejectedTask.collectedBy = admin.id;
  rejectedTask.version = 2;
  assert.equal(reviewPolicyUpdateTask(store, {
    actorId: publisher.id,
    taskId: rejectedTask.id,
    version: rejectedTask.version,
    action: 'reject',
    reviewNote: '来源不完整'
  }).task.status, 'rejected');
});

test('legacy business entry points preserve tenant checks, compliance blocks and quality evidence', () => {
  const store = createInitialStore();
  const session = store.sessions[0];
  const customer = store.users.find((user) => user.role === 'customer');
  assert.equal(createTicket(store, {
    actorId: 'missing',
    sessionId: session.id
  }).error, 'FORBIDDEN');
  const ticket = createTicket(store, {
    actorId: customer.id,
    sessionId: session.id,
    type: 'human_handoff',
    reason: '短',
    priority: 'urgent'
  }).ticket;
  assert.equal(ticket.priorityLabel, '紧急');
  assert.equal(store.ticketEvents[0].eventType, 'ticket_created');

  assert.equal(createOrUpdateInvoice(store, {
    actorId: 'missing',
    sessionId: session.id
  }).error, 'FORBIDDEN');
  const blocked = createOrUpdateInvoice(store, {
    actorId: customer.id,
    sessionId: session.id,
    title: '',
    taxId: '',
    amount: '',
    item: '',
    email: ''
  });
  assert.equal(blocked.invoice.status, 'blocked');
  const warningInvoice = {
    id: 'warning-invoice',
    sessionId: session.id,
    tenantId: customer.tenantId,
    organizationId: customer.organizationId,
    enterpriseId: customer.enterpriseId,
    complianceResult: { status: 'warning' }
  };
  store.invoices.push(warningInvoice);
  const report = runQualityCheck(store, {
    actorId: customer.id,
    sessionId: session.id
  }).report;
  assert.ok(report.findings.some((item) => item.rule === 'handoff_reason'));
  assert.ok(report.findings.some((item) => item.rule === 'invoice_blocked'));
  assert.ok(report.findings.some((item) => item.rule === 'invoice_warning'));
  assert.equal(report.statusLabel, '需复核');
});

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  });
}

function restoreEnv(name, value) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function verifiedSearchTest() {
  return {
    ok: true,
    testedAt: new Date().toISOString(),
    provider: '合成搜索服务',
    resultCount: 1
  };
}
