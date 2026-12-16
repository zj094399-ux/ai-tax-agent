import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clearMemory,
  changePassword,
  createCustomer,
  importCustomers,
  reviewImportedCustomer,
  createInitialStore,
  createOperator,
  removeOperator,
  createOrUpdateInvoice,
  createTicket,
  buildOfficialPolicyFactAnswer,
  getReadinessReport,
  handleChatMessage,
  ensureChatSession,
  login,
  logout,
  publicStoreForUser,
  ensureMonthlyPolicyTasks,
  reviewPolicyUpdateTask,
  runComplianceCheck,
  runInvoiceVerification,
  runKnowledgeSearch,
  updateKnowledgeBase,
  updateUsers,
  validateAuthToken
} from './logic.js';

test('official policy evidence answers an informational contribution-base question but not an execution request', () => {
  const sources = [{
    title: '浙江省2025年社会保险费缴费基数上下限标准是多少？',
    snippet: '2025年浙江省社会保险个人缴费基数下限为4986元/月。',
    source: '国家税务总局浙江省税务局',
    publishedAt: '2025-12-11'
  }];

  assert.match(
    buildOfficialPolicyFactAnswer('杭州市的社保最低缴纳基数是什么', sources),
    /4986元\/月/
  );
  assert.equal(
    buildOfficialPolicyFactAnswer('请帮我按4986元申报缴纳本月社保', sources),
    ''
  );

  assert.match(
    buildOfficialPolicyFactAnswer(
      '增值税小规模纳税人月销售额10万元以下免征增值税政策执行到哪一天？',
      [{
        title: '增值税小规模纳税人减免增值税政策',
        snippet: '对月销售额10万元以下的增值税小规模纳税人免征增值税，本公告执行至2027年12月31日。',
        source: '国家税务总局',
        publishedAt: '2023-08-01'
      }]
    ),
    /2027年12月31日/
  );
});

test('first customer session uses the authoritative enterprise grant without asking for binding', () => {
  const store = createInitialStore();
  store.sessions = [];
  store.enterprises.push({
    id: 'enterprise_bound_customer',
    organizationId: 'tenant_yunfan',
    tenantId: 'tenant_yunfan',
    name: '已绑定客户企业',
    status: 'active'
  });
  store.users.push({
    id: 'customer_bound',
    organizationId: 'tenant_yunfan',
    tenantId: 'tenant_yunfan',
    enterpriseId: 'legacy_wrong_enterprise',
    username: 'customer_bound',
    name: '客户联系人',
    role: 'customer',
    roles: ['enterprise_user'],
    status: 'active'
  });
  store.userEnterpriseAccess.push({
    organizationId: 'tenant_yunfan',
    userId: 'customer_bound',
    enterpriseId: 'enterprise_bound_customer',
    accessLevel: 'write'
  });

  const session = ensureChatSession(store, { actorId: 'customer_bound' });

  assert.equal(session.enterpriseId, 'enterprise_bound_customer');
  assert.equal(session.customerUserId, 'customer_bound');
  assert.doesNotMatch(session.messages[0].content, /企业名称|统一社会信用代码|绑定/);
});

test('routes small taxpayer tax question to knowledge workflow', async () => {
  const store = createInitialStore();
  const sessionId = store.sessions[0].id;
  const result = await handleChatMessage(store, { sessionId, message: '我想咨询小规模纳税人报税' });
  assert.equal(result.intent, 'faq');
  assert.equal(result.toolCalls[0].name, 'knowledge-search');
  assert.match(result.message.content, /小规模纳税人/);
});

test('invoice flow blocks missing required fields', async () => {
  const store = createInitialStore();
  const sessionId = store.sessions[0].id;
  const result = await handleChatMessage(store, { sessionId, message: '我要开发票' });
  assert.equal(result.intent, 'invoice');
  assert.equal(result.invoice.status, 'blocked');
  assert.match(result.message.content, /还需要补充/);
});

test('policy keywords use Policy Search Tool before fallback', async () => {
  const store = createInitialStore();
  const sessionId = store.sessions[0].id;
  const result = await handleChatMessage(store, { sessionId, message: '小规模增值税优惠政策是什么' });
  assert.equal(result.intent, 'policy_search');
  assert.equal(result.toolCalls[0].name, 'policy-search');
  assert.match(result.message.content, /来源/);
  assert.equal(result.ticket, null);
});

test('policy expiry question with a sales threshold is routed to official policy search', async () => {
  const store = createInitialStore();
  const result = await handleChatMessage(store, {
    sessionId: store.sessions[0].id,
    message: '请问增值税小规模纳税人月销售额10万元以下免征增值税的政策执行到哪一天？请给出官方依据。'
  });

  assert.equal(result.intent, 'policy_search');
  assert.equal(result.toolCalls[0].name, 'policy-search');
});

test('progress query returns mock business progress', async () => {
  const store = createInitialStore();
  const sessionId = store.sessions[0].id;
  const result = await handleChatMessage(store, { sessionId, message: '我要查看当前办理进度' });
  assert.equal(result.intent, 'progress');
  assert.match(result.message.content, /当前办理进度/);
});

test('enterprise FAQ V1 answers common customer questions', async () => {
  const store = createInitialStore();
  const sessionId = store.sessions[0].id;
  const result = await handleChatMessage(store, { sessionId, message: '发票作废怎么办' });
  assert.equal(result.intent, 'faq');
  assert.match(result.message.content, /发票作废需满足相关税务规定/);
  assert.ok(result.ticket);
  assert.match(result.message.content, /转交财税顾问/);
  assert.doesNotMatch(result.message.content, new RegExp(result.ticket.id));
});

test('unknown FAQ creates a human handoff ticket and records pending knowledge', async () => {
  const store = createInitialStore();
  const sessionId = store.sessions[0].id;
  const result = await handleChatMessage(store, { sessionId, message: '完全陌生的内部审批暗号是什么' });
  assert.equal(result.intent, 'faq');
  assert.match(result.message.content, /我暂时没有找到准确答案/);
  assert.ok(result.ticket);
  assert.equal(result.ticket.type, 'human_handoff');
  assert.match(result.message.content, /转交财税顾问/);
  assert.doesNotMatch(result.message.content, new RegExp(result.ticket.id));
  assert.equal(store.pendingKnowledge.length, 1);
  assert.equal(store.pendingKnowledge[0].question, '完全陌生的内部审批暗号是什么');
  assert.equal(store.pendingKnowledge[0].sessionId, sessionId);
  assert.equal(store.pendingKnowledge[0].enterpriseId, store.sessions[0].enterpriseId);
  assert.match(store.pendingKnowledge[0].createdAt, /^\d{4}-\d{2}-\d{2}T/);
  const handoffAudit = store.auditLogs.find((item) => {
    return item.action === 'manual_handoff:created' && item.resourceId === result.ticket.id;
  });
  assert.ok(handoffAudit);
  assert.equal(handoffAudit.result, 'success');
  const handoff = JSON.parse(handoffAudit.detail).manualHandoff;
  assert.equal(handoff.operatorId, 'user_customer_yunfan');
  assert.equal(handoff.reasonCode, 'KNOWLEDGE_NOT_CONFIRMED');
  assert.equal(handoff.originalRequest.requestType, 'customer_chat');
  assert.equal(handoff.originalRequest.resourceId, result.ticket.id);
  assert.match(handoff.occurredAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(handoff.finalStatus, 'pending_manual');
});

test('enterprise intent labels use six main intents', async () => {
  assert.equal((await handleChatMessage(createInitialStore(), { message: '上传流水' })).intent, 'upload');
  assert.equal((await handleChatMessage(createInitialStore(), { message: '风险检查' })).intent, 'risk');
  assert.equal((await handleChatMessage(createInitialStore(), { message: '找人工' })).intent, 'human');
});

test('calculation requests use calculation engine for social security tax and vat amounts', async () => {
  const store = createInitialStore();
  const result = await handleChatMessage(store, { message: '杭州社保基数工资8000怎么算' });
  assert.equal(result.intent, 'calculation');
  assert.equal(result.toolCalls[0].name, 'calculation-engine');

  const personal = await handleChatMessage(createInitialStore(), { message: '工资12000个税怎么算' });
  assert.equal(personal.intent, 'calculation');
  assert.equal(personal.toolCalls[0].name, 'calculation-engine');

  const vat = await handleChatMessage(createInitialStore(), { message: '月销售额50000小规模增值税多少' });
  assert.equal(vat.intent, 'calculation');
  assert.equal(vat.toolCalls[0].name, 'calculation-engine');
});

test('policy search falls back to web search then human ticket when no result exists', async () => {
  const store = createInitialStore();
  const result = await handleChatMessage(store, { message: '完全陌生的税率暗号XYZ是什么' });
  assert.equal(result.intent, 'policy_search');
  assert.equal(result.toolCalls[0].name, 'policy-search');
  assert.equal(result.toolCalls[1].name, 'web-search');
  assert.ok(result.ticket);
  assert.match(result.message.content, /转交财税顾问复核/);
  assert.doesNotMatch(result.message.content, /ticket_[a-z0-9_-]+/i);
});

test('calculation engine handles social security housing fund and personal tax', async () => {
  const result = await handleChatMessage(createInitialStore(), { message: '工资12000，计算社保公积金和个税' });
  assert.equal(result.intent, 'calculation');
  assert.equal(result.toolCalls[0].name, 'calculation-engine');
  assert.ok(result.toolCalls[0].output.results.social_security);
  assert.ok(result.toolCalls[0].output.results.housing_fund);
  assert.ok(result.toolCalls[0].output.results.personal_income_tax);
  assert.match(result.message.content, /社保测算/);
  assert.match(result.message.content, /公积金测算/);
  assert.match(result.message.content, /个税测算/);
});

test('calculation engine handles vat corporate income tax and service fee', async () => {
  const vat = await handleChatMessage(createInitialStore(), { message: '一般纳税人销售额200000进项税5000，计算增值税和附加税' });
  assert.equal(vat.intent, 'calculation');
  assert.equal(vat.toolCalls[0].name, 'calculation-engine');
  assert.ok(vat.toolCalls[0].output.results.vat);
  assert.match(vat.message.content, /增值税\/附加税测算/);

  const cit = await handleChatMessage(createInitialStore(), { message: '收入100万成本60万费用10万，计算企业所得税' });
  assert.equal(cit.intent, 'calculation');
  assert.ok(cit.toolCalls[0].output.results.corporate_income_tax);
  assert.match(cit.message.content, /企业所得税测算/);

  const fee = await handleChatMessage(createInitialStore(), { message: '合同金额12000，已服务3个月剩余9个月，已收款12000，计算服务费退款' });
  assert.equal(fee.intent, 'calculation');
  assert.ok(fee.toolCalls[0].output.results.service_fee);
  assert.match(fee.message.content, /服务费测算/);
});

test('housing fund target amount asks amount type and rate before final result', async () => {
  const result = await handleChatMessage(createInitialStore(), { message: '我需要交2000的公积金，工作地是在杭州，应该怎么做' });
  assert.equal(result.intent, 'calculation');
  assert.equal(result.toolCalls[0].name, 'calculation-engine');
  assert.equal(result.toolCalls[0].output.calculation_mode, 'clarification_required');
  assert.match(result.message.content, /个人缴纳、公司缴纳，还是公司和个人合计/);
  assert.match(result.message.content, /缴存比例/);
  assert.doesNotMatch(result.message.content, /319\.2/);
});

test('housing fund total reverse calculation uses combined rate', async () => {
  const result = await handleChatMessage(createInitialStore(), { message: '杭州公积金公司和个人合计交2000，双方各10%，基数是多少' });
  const housing = result.toolCalls[0].output.results.housing_fund;
  assert.equal(result.intent, 'calculation');
  assert.equal(result.toolCalls[0].output.calculation_mode, 'reverse_calculation');
  assert.equal(housing.base, 10000);
  assert.equal(housing.personal_amount, 1000);
  assert.equal(housing.company_amount, 1000);
  assert.equal(housing.total_amount, 2000);
});

test('personal tax target amount reverse calculation does not treat target as salary', async () => {
  const result = await handleChatMessage(createInitialStore(), { message: '我需要交100元每月的个税，工资申报应该是多少' });
  assert.equal(result.intent, 'calculation');
  assert.equal(result.toolCalls[0].output.calculation_mode, 'clarification_required');
  assert.match(result.message.content, /目标个税 100 元/);
  assert.match(result.message.content, /8333\.33/);
  assert.doesNotMatch(result.message.content, /工资100元/);
});

test('social security forward and reverse calculations validate base range', async () => {
  const forward = await handleChatMessage(createInitialStore(), { message: '杭州工资10000，社保公司和个人分别交多少' });
  assert.equal(forward.intent, 'calculation');
  assert.ok(forward.toolCalls[0].output.results.social_security.company_total > 0);
  assert.ok(forward.toolCalls[0].output.results.social_security.personal_total > 0);

  const reverse = await handleChatMessage(createInitialStore(), { message: '杭州社保个人想交500元，基数应该是多少' });
  assert.equal(reverse.intent, 'calculation');
  assert.equal(reverse.toolCalls[0].output.calculation_mode, 'reverse_calculation');
  assert.ok(reverse.toolCalls[0].output.results.social_security.reverse_base);
});

test('corporate income tax reverse asks preference before final single answer', async () => {
  const result = await handleChatMessage(createInitialStore(), { message: '我想企业所得税控制在5000元，利润应该是多少' });
  assert.equal(result.intent, 'calculation');
  assert.equal(result.toolCalls[0].output.calculation_mode, 'clarification_required');
  assert.match(result.message.content, /是否适用小型微利企业优惠/);
});

test('remaining service fee calculation uses served months', async () => {
  const result = await handleChatMessage(createInitialStore(), { message: '客户合同3600元，服务期12个月，已经服务5个月，剩余服务费多少' });
  assert.equal(result.intent, 'calculation');
  const fee = result.toolCalls[0].output.results.service_fee;
  assert.equal(fee.monthly_fee, 300);
  assert.equal(fee.remaining_months, 7);
  assert.equal(fee.remaining_fee, 2100);
});

test('policy-only social security base query uses policy search mode', async () => {
  const result = await handleChatMessage(createInitialStore(), { message: '2025年杭州社保最低基数是多少？' });
  assert.equal(result.intent, 'policy_search');
  assert.equal(result.toolCalls[0].name, 'policy-search');
});

test('social security contribution base synonym uses policy search mode', async () => {
  const result = await handleChatMessage(createInitialStore(), { message: '杭州社保最低缴纳基数是多少' });
  assert.equal(result.intent, 'policy_search');
  assert.equal(result.toolCalls[0].name, 'policy-search');
});

test('compliance check supports warning and passed states', () => {
  const warning = runComplianceCheck({
    title: '示例企业',
    taxId: '91310000MA1K000000',
    amount: 150000,
    item: '咨询费',
    email: 'finance@example.com'
  });
  assert.equal(warning.result.status, 'warning');

  const passed = runComplianceCheck({
    title: '示例企业',
    taxId: '91310000MA1K000000',
    amount: 5000,
    item: '咨询费',
    email: 'finance@example.com'
  });
  assert.equal(passed.result.status, 'passed');
});

test('invoice verification never presents local rules as a real verification result', () => {
  const result = runInvoiceVerification({ code: '123456', number: '000888', amount: 100 });
  assert.equal(result.result.status, 'manual_review_required');
  assert.equal(result.toolCall.status, 'handoff');
  assert.doesNotMatch(JSON.stringify(result), /真票|模拟查验库.*有效/);
});

test('invoice verification request creates a human work item instead of a fake success', async () => {
  const store = createInitialStore();
  const result = await handleChatMessage(store, {
    actorId: 'user_customer_yunfan',
    sessionId: store.sessions[0].id,
    message: '帮我查验发票代码123456，发票号码000888'
  });
  assert.equal(result.intent, 'invoice_verification');
  assert.equal(result.ticket?.type, 'human_handoff');
  assert.match(result.message.content, /人工查验/);
  assert.doesNotMatch(result.message.content, /真票|查验已完成/);
});

test('production customer calculation never returns demo tax rates as a formal result', async () => {
  const previous = process.env.PRODUCTION_READINESS_REQUIRED;
  process.env.PRODUCTION_READINESS_REQUIRED = 'true';
  try {
    const store = createInitialStore();
    const result = await handleChatMessage(store, {
      actorId: 'user_customer_yunfan',
      sessionId: store.sessions[0].id,
      message: '帮我计算本月增值税，收入100000元'
    });
    assert.equal(result.intent, 'calculation');
    assert.ok(result.ticket);
    assert.match(result.message.content, /人工复核/);
    assert.doesNotMatch(result.message.content, /税率|应纳税|演示测算/);
  } finally {
    if (previous === undefined) delete process.env.PRODUCTION_READINESS_REQUIRED;
    else process.env.PRODUCTION_READINESS_REQUIRED = previous;
  }
});

test('knowledge search marks unknown questions for human review', () => {
  const result = runKnowledgeSearch('这是一个完全陌生的跨境并购递延税问题');
  assert.equal(result.result.needsHuman, true);
});

test('session memory completes year-only follow-up', async () => {
  const store = createInitialStore();
  const sessionId = store.sessions[0].id;
  await handleChatMessage(store, { actorId: 'user_customer_yunfan', sessionId, message: '杭州市社保最低缴纳基数是多少？' });
  const result = await handleChatMessage(store, { actorId: 'user_customer_yunfan', sessionId, message: '2026年的？' });
  assert.equal(result.context.usedContext, true);
  assert.match(result.context.resolvedMessage, /杭州市社保最低缴纳基数是多少/);
  assert.match(result.context.resolvedMessage, /2026/);
  assert.equal(result.intent, 'policy_search');
});

test('user memory stores stable profile and enriches follow-up policy question', async () => {
  const store = createInitialStore();
  const sessionId = store.sessions[0].id;
  const profile = await handleChatMessage(store, { actorId: 'user_customer_yunfan', sessionId, message: '我是杭州的小规模纳税人' });
  assert.equal(profile.intent, 'profile_update');
  assert.equal(store.userMemories.user_customer_yunfan.profile.city, '杭州');
  assert.equal(store.userMemories.user_customer_yunfan.profile.taxpayerType, '小规模纳税人');

  const result = await handleChatMessage(store, { actorId: 'user_customer_yunfan', sessionId, message: '增值税优惠政策是什么？' });
  assert.equal(result.intent, 'policy_search');
  assert.match(result.toolCalls[0].input.query, /杭州/);
  assert.match(result.toolCalls[0].input.query, /小规模纳税人/);
});

test('session memory honors configured turn limit', async () => {
  const store = createInitialStore();
  store.settings.memoryConfig.sessionMemoryTurns = 3;
  const sessionId = store.sessions[0].id;
  await handleChatMessage(store, { actorId: 'user_customer_yunfan', sessionId, message: '杭州市社保最低缴纳基数是多少？' });
  for (let index = 0; index < 4; index += 1) {
    await handleChatMessage(store, { actorId: 'user_customer_yunfan', sessionId, message: `发票作废怎么办 ${index}` });
  }
  const result = await handleChatMessage(store, { actorId: 'user_customer_yunfan', sessionId, message: '2026年的？' });
  assert.equal(result.context.usedContext, true);
  assert.doesNotMatch(result.context.resolvedMessage, /社保最低缴纳基数/);
});

test('clearing session memory makes follow-up ask for clarification', async () => {
  const store = createInitialStore();
  const sessionId = store.sessions[0].id;
  await handleChatMessage(store, { actorId: 'user_customer_yunfan', sessionId, message: '杭州市社保最低缴纳基数是多少？' });
  clearMemory(store, { actorId: 'user_customer_yunfan', sessionId, scope: 'session' });
  const result = await handleChatMessage(store, { actorId: 'user_customer_yunfan', sessionId, message: '2026年的？' });
  assert.equal(result.context.needsClarification, true);
  assert.match(result.message.content, /补充要查询的事项和城市/);
});

test('readiness report highlights production configuration status', () => {
  const store = createInitialStore();
  const report = getReadinessReport(store);
  assert.equal(report.summary.total, report.checks.length);
  assert.equal(report.checks.find((item) => item.id === 'test_accounts')?.status, 'pass');
  assert.equal(report.checks.find((item) => item.id === 'customer_ai')?.status, 'pass');
  assert.equal(report.checks.find((item) => item.id === 'search_api')?.status, 'warn');
  assert.ok(report.summary.score > 0);
});

test('login uses a rotated password and returns a valid auth token', () => {
  const store = createInitialStore();
  updateUsers(store, {
    actorId: 'user_admin',
    users: [{ id: 'user_admin', username: 'admin', name: '系统管理员', company: '代理记账运营后台', role: 'admin', password: 'QuarterlySafe2026!' }]
  });
  const result = login(store, { username: 'admin', password: 'QuarterlySafe2026!' });
  assert.equal(result.ok, true);
  assert.ok(result.user.token);
  assert.equal(validateAuthToken(store, result.user.id, `Bearer ${result.user.token}`)?.role, 'admin');
  assert.equal(login(store, { username: 'admin', password: '123456' }).ok, false);
});

test('logout revokes the active auth token', () => {
  const store = createInitialStore();
  updateUsers(store, {
    actorId: 'user_admin',
    users: [{ id: 'user_admin', username: 'admin', name: '系统管理员', company: '代理记账运营后台', role: 'admin', password: 'QuarterlySafe2026!' }]
  });
  const result = login(store, { username: 'admin', password: 'QuarterlySafe2026!' });
  logout(store, result.user.id, result.user.token);
  assert.equal(validateAuthToken(store, result.user.id, result.user.token), null);
});

test('password hashes use salted PBKDF2 format', () => {
  const store = createInitialStore();
  assert.ok(store.users.every((user) => String(user.passwordHash).startsWith('pbkdf2$210000$')));
  assert.equal(new Set(store.users.map((user) => user.passwordHash)).size, store.users.length);
});

test('public store isolates records from another tenant', () => {
  const store = createInitialStore();
  store.users.push({
    id: 'user_other_customer',
    username: 'other',
    passwordHash: store.users[0].passwordHash,
    role: 'customer',
    roleLabel: '企业客户',
    name: '其他企业用户',
    company: '其他企业',
    tenantId: 'tenant_other'
  });
  store.sessions.push({
    id: 'session_other',
    tenantId: 'tenant_other',
    customerUserId: 'user_other_customer',
    customer: { name: '其他企业用户', company: '其他企业' },
    messages: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  });
  store.auditLogs.push({
    id: 'audit_other',
    tenantId: 'tenant_other',
    actorId: 'user_other_customer',
    action: 'other',
    detail: 'other tenant only',
    createdAt: new Date().toISOString()
  });
  const visible = publicStoreForUser(store, 'user_admin');
  assert.equal(visible.users.some((user) => user.tenantId === 'tenant_other'), false);
  assert.equal(visible.sessions.some((session) => session.id === 'session_other'), false);
  assert.equal(visible.auditLogs.some((log) => log.id === 'audit_other'), false);
});

test('cross-tenant invoice and ticket writes are rejected', () => {
  const store = createInitialStore();
  store.users.push({
    id: 'user_other_customer',
    username: 'other',
    passwordHash: store.users[0].passwordHash,
    role: 'customer',
    roleLabel: '企业客户',
    name: '其他企业用户',
    company: '其他企业',
    tenantId: 'tenant_other'
  });
  store.sessions.push({
    id: 'session_other',
    tenantId: 'tenant_other',
    customerUserId: 'user_other_customer',
    customer: { name: '其他企业用户', company: '其他企业' },
    messages: []
  });
  assert.equal(createOrUpdateInvoice(store, {
    actorId: 'user_customer_yunfan',
    sessionId: 'session_other'
  }).error, 'FORBIDDEN');
  assert.equal(createTicket(store, {
    actorId: 'user_customer_yunfan',
    sessionId: 'session_other'
  }).error, 'FORBIDDEN');
});

test('tenant knowledge updates preserve other tenant records', () => {
  const store = createInitialStore();
  store.knowledgeBase.push({
    id: 'kb_other',
    tenantId: 'tenant_other',
    scope: 'tenant',
    title: '其他租户知识',
    answer: '不可覆盖'
  });
  const result = updateKnowledgeBase(store, {
    actorId: 'user_admin',
    entries: [{ title: '当前租户知识', answer: '当前租户内容' }]
  });
  assert.equal(result.ok, true);
  assert.ok(store.knowledgeBase.some((entry) => entry.id === 'kb_other'));
  assert.ok(store.knowledgeBase.some((entry) => entry.title === '当前租户知识' && entry.tenantId === 'tenant_demo'));
});

test('audit details redact credentials and identifiers', async () => {
  const store = createInitialStore();
  await handleChatMessage(store, {
    actorId: 'user_customer_yunfan',
    sessionId: store.sessions[0].id,
    message: '邮箱 test@example.com 税号 91330100123456789X token aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
  });
  const log = store.auditLogs.find((item) => item.action.startsWith('chat:'));
  assert.doesNotMatch(log.detail, /test@example\.com|91330100123456789X|aaaaaaaa/);
});

test('monthly policy task requires structured evidence and independent publishing', () => {
  const store = createInitialStore();
  const task = store.policyUpdateTasks[0];
  const blocked = reviewPolicyUpdateTask(store, { actorId: 'user_admin', taskId: task.id, action: 'publish' });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error, 'POLICY_VERSION_CONFLICT');
  const publisher = {
    ...store.users.find((item) => item.id === 'user_admin'),
    id: 'user_policy_publisher',
    username: 'policy-publisher',
    roles: ['knowledge_publisher']
  };
  store.users.push(publisher);
  task.evidence = [{ title: '官方公告', snippet: '本月政策口径', url: 'https://example.gov.cn/policy' }];
  task.status = 'pending_review';
  task.collectedBy = 'user_admin';
  task.version = 2;
  const published = reviewPolicyUpdateTask(store, {
    actorId: publisher.id,
    taskId: task.id,
    version: task.version,
    action: 'publish',
    reviewNote: '已对照官网复核',
    region: '全国',
    taxTypes: ['增值税'],
    effectiveFrom: '2026-07-01',
    differenceSummary: '首次纳入结构化治理',
    candidateSummary: '仅供财税人员办理参考。'
  });
  assert.equal(published.ok, true);
  assert.equal(task.status, 'published');
  assert.ok(store.knowledgeBase.some((entry) => entry.policyTaskId === task.id));
});

test('机构政策发布后保持 tenant scope,不成为跨机构全局规则', () => {
  const store = createInitialStore();
  const task = store.policyUpdateTasks[0];
  assert.equal(task.scope, 'global');
  assert.ok(task.category && task.category.startsWith('政策-'));

  const publisher = {
    ...store.users.find((item) => item.id === 'user_admin'),
    id: 'user_policy_publisher_scope',
    username: 'policy-publisher-scope',
    roles: ['knowledge_publisher']
  };
  store.users.push(publisher);
  task.evidence = [{ title: '官方公告', snippet: '本月政策口径', url: 'https://example.gov.cn/policy' }];
  task.status = 'pending_review';
  task.collectedBy = 'user_admin';
  task.version = 2;
  reviewPolicyUpdateTask(store, {
    actorId: publisher.id,
    taskId: task.id,
    version: task.version,
    action: 'publish',
    reviewNote: '已复核',
    region: '全国',
    taxTypes: ['社保'],
    effectiveFrom: '2026-07-01',
    differenceSummary: '首次纳入',
    candidateSummary: '仅作为机构内部办理参考。'
  });
  const entry = store.knowledgeBase.find((item) => item.policyTaskId === task.id);
  assert.equal(entry.scope, 'tenant');
  assert.ok(entry.category.startsWith('政策-'));
});

test('政策采集主题可通过 settings.policyTopics 配置', () => {
  const store = createInitialStore();
  store.policyUpdateTasks = [];
  store.settings.policyTopics = [
    { topic: 'local_subsidy', title: '本地财政补贴', query: '本地补贴政策', category: '政策-本地补贴', scope: 'tenant' }
  ];
  ensureMonthlyPolicyTasks(store);
  const task = store.policyUpdateTasks.find((item) => item.topic === 'local_subsidy');
  assert.ok(task);
  assert.equal(task.category, '政策-本地补贴');
  assert.equal(task.scope, 'tenant');
  assert.equal(store.policyUpdateTasks.some((item) => item.topic === 'social_security_housing'), false);
});

test('readiness requires a recent successful search api connection test', () => {
  const store = createInitialStore();
  store.settings.integrations.searchApi = {
    provider: 'custom',
    customUrl: 'https://search.example.com/api',
    method: 'GET',
    apiKey: '',
    keyHeader: 'Authorization',
    braveApiKey: ''
  };
  const env = { SEARCH_EXECUTION_ENABLED: 'true' };
  let report = getReadinessReport(store, { env });
  assert.equal(report.checks.find((item) => item.id === 'search_api')?.status, 'warn');
  store.settings.integrations.searchApi.lastTest = {
    ok: true,
    testedAt: new Date().toISOString(),
    provider: 'Custom Search API',
    resultCount: 3
  };
  report = getReadinessReport(store, { env });
  assert.equal(report.checks.find((item) => item.id === 'search_api')?.status, 'pass');
});

test('readiness does not treat configured search credentials as available while search execution is disabled', () => {
  const store = createInitialStore();
  store.settings.integrations.searchApi.lastTest = {
    ok: true,
    testedAt: new Date().toISOString(),
    provider: '服务端搜索 API',
    resultCount: 2
  };
  const report = getReadinessReport(store, {
    env: {
      SEARCH_API_URL: 'https://search.example.cn/v1/search',
      SEARCH_EXECUTION_ENABLED: 'false'
    }
  });
  const search = report.checks.find((item) => item.id === 'search_api');
  assert.equal(search?.status, 'warn');
  assert.match(search?.detail || '', /安全停用/);
});

test('updating passwords hashes credentials and keeps readiness clear', () => {
  const store = createInitialStore();
  const result = updateUsers(store, {
    actorId: 'user_admin',
    users: store.users.map((user, index) => ({
      id: user.id,
      username: user.username,
      name: user.name,
      company: user.company,
      role: user.role,
      password: `Secure${index + 1}Pwd`
    }))
  });
  assert.equal(result.ok, true);
  assert.equal(store.users.some((user) => user.password), false);
  assert.equal(login(store, { username: 'admin', password: 'Secure3Pwd' }).ok, true);
  assert.equal(login(store, { username: 'admin', password: '***REVOKED***' }).ok, false);
  const report = getReadinessReport(store);
  assert.equal(report.checks.find((item) => item.id === 'test_accounts')?.status, 'pass');
});

test('password policy requires at least ten characters with letters and numbers', () => {
  const acceptedStore = createInitialStore();
  const accepted = changePassword(acceptedStore, {
    actorId: 'user_customer_yunfan',
    newPassword: 'Quarterly123',
    confirmPassword: 'Quarterly123'
  });
  assert.equal(accepted.ok, true);
  assert.equal(login(acceptedStore, { username: 'customer', password: 'Quarterly123' }).ok, true);

  for (const [password, expectedError] of [
    ['abc123', '新密码至少需要 10 位'],
    ['abcdefghij', '新密码需同时包含字母和数字'],
    ['1234567890', '新密码需同时包含字母和数字']
  ]) {
    const store = createInitialStore();
    const result = changePassword(store, {
      actorId: 'user_customer_yunfan',
      newPassword: password,
      confirmPassword: password
    });
    assert.equal(result.ok, false);
    assert.equal(result.error, expectedError);
  }
});

test('organization admin creates accounts with one-time temporary passwords and no forced first-login change', () => {
  const store = createInitialStore();
  const admin = store.users.find((user) => user.role === 'admin');
  const customerResult = createCustomer(store, {
    actorId: admin.id,
    company: '新客户企业',
    name: '张经理',
    username: 'new_customer_demo'
  });
  assert.equal(customerResult.ok, true);
  assert.equal(customerResult.customer.role, 'customer');
  assert.equal(customerResult.customer.tenantId, admin.tenantId);
  assert.equal(customerResult.enterprise.responsibleUserId, 'user_service');
  assert.ok(customerResult.enterprise.assignmentEffectiveAt);
  assert.equal(customerResult.enterprise.assignmentHistory.length, 1);
  assert.equal(customerResult.customer.mustChangePassword, false);
  assert.match(customerResult.tempPassword, /^.{12,}$/);
  const storedCustomer = store.users.find((user) => user.username === 'new_customer_demo');
  assert.ok(storedCustomer.passwordHash);
  assert.equal(storedCustomer.password, undefined);
  assert.equal(storedCustomer.mustChangePassword, false);
  assert.equal(login(store, { username: 'new_customer_demo', password: customerResult.tempPassword }).user.mustChangePassword, false);
  const changed = changePassword(store, {
    actorId: storedCustomer.id,
    newPassword: 'NewCustomer2026!',
    confirmPassword: 'NewCustomer2026!'
  });
  assert.equal(changed.ok, true);
  assert.equal(storedCustomer.mustChangePassword, false);
  assert.equal(login(store, { username: 'new_customer_demo', password: customerResult.tempPassword }).ok, false);
  assert.equal(login(store, { username: 'new_customer_demo', password: 'NewCustomer2026!' }).ok, true);

  const operatorResult = createOperator(store, {
    actorId: admin.id,
    name: '李会计',
    username: 'operator_li'
  });
  assert.equal(operatorResult.ok, true);
  assert.equal(operatorResult.operator.role, 'service');
  assert.equal(operatorResult.operator.mustChangePassword, false);
  assert.match(operatorResult.tempPassword, /^.{12,}$/);
  assert.equal(store.users.find((user) => user.username === 'operator_li').organizationId, admin.organizationId);
  assert.ok(store.auditLogs.some((log) => log.action === 'customers:create'));
  assert.ok(store.auditLogs.some((log) => log.action === 'operators:create'));
});

test('邀请成员:管理员岗位授予机构管理员角色,自设初始密码可直接登录', () => {
  const store = createInitialStore();
  const admin = store.users.find((user) => user.role === 'admin');
  const result = createOperator(store, {
    actorId: admin.id,
    name: '赵管理',
    username: 'org_admin_invite',
    position: 'admin',
    initialPassword: 'TeamAdmin2026!'
  });
  assert.equal(result.ok, true);
  assert.equal(result.operator.role, 'admin');
  assert.ok(result.operator.roles.includes('organization_admin'));
  assert.equal(result.operator.position, 'admin');
  assert.equal(result.operator.positionLabel, '管理员');
  assert.equal(result.operator.mustChangePassword, false);
  assert.equal(result.initialPassword, 'TeamAdmin2026!');
  assert.equal(result.tempPassword, '');
  assert.equal(login(store, { username: 'org_admin_invite', password: 'TeamAdmin2026!' }).ok, true);
});

test('邀请成员:执行岗与自定义岗位标签,删除成员后无法登录', () => {
  const store = createInitialStore();
  const admin = store.users.find((user) => user.role === 'admin');
  const consultant = createOperator(store, {
    actorId: admin.id,
    name: '钱顾问',
    username: 'consultant_invite',
    position: 'consultant'
  });
  assert.equal(consultant.operator.role, 'service');
  assert.ok(consultant.operator.roles.includes('finance_operator'));
  assert.equal(consultant.operator.positionLabel, '顾问');

  const custom = createOperator(store, {
    actorId: admin.id,
    name: '孙专员',
    username: 'custom_invite',
    position: 'custom',
    positionLabel: '客户成功'
  });
  assert.equal(custom.operator.positionLabel, '客户成功');

  const removed = removeOperator(store, { actorId: admin.id, userId: custom.operator.id });
  assert.equal(removed.ok, true);
  assert.equal(store.users.some((user) => user.id === custom.operator.id), false);
  assert.equal(login(store, { username: 'custom_invite', password: 'whatever' }).ok, false);

  const service = store.users.find((user) => user.role === 'service' && user.username !== 'consultant_invite');
  assert.equal(removeOperator(store, { actorId: service.id, userId: consultant.operator.id }).error, 'FORBIDDEN');
});

test('超管账号无环境变量时不暴露固定凭据且不强制首次改密', () => {
  const store = createInitialStore();
  const superAdmin = store.users.find((user) => user.roles?.includes('system_admin'));
  assert.ok(superAdmin, '超管账号应被无条件种子');
  assert.equal(superAdmin.mustChangePassword, false);
  if (!process.env.PLATFORM_ADMIN_INITIAL_PASSWORD && !process.env.PLATFORM_ADMIN_USERNAME) {
    assert.equal(superAdmin.username, 'zhanglingai');
    assert.equal(login(store, { username: 'zhanglingai', password: 'Qwer1234' }).ok, false);
  }
});

test('新增客户:自设初始密码可直接登录,客户角色锁定企业客户', () => {
  const store = createInitialStore();
  const admin = store.users.find((user) => user.role === 'admin');
  const result = createCustomer(store, {
    actorId: admin.id,
    company: '新客户科技',
    name: '陈经理',
    username: 'new_client_pw',
    initialPassword: 'Client@2026A'
  });
  assert.equal(result.ok, true);
  assert.equal(result.customer.role, 'customer');
  assert.equal(result.initialPassword, 'Client@2026A');
  assert.equal(result.tempPassword, '');
  const created = store.users.find((user) => user.username === 'new_client_pw');
  assert.equal(created.mustChangePassword, false);
  assert.equal(login(store, { username: 'new_client_pw', password: 'Client@2026A' }).ok, true);
});

test('批量导入客户:逐行建号,重复账号计入失败', () => {
  const store = createInitialStore();
  const admin = store.users.find((user) => user.role === 'admin');
  const result = importCustomers(store, {
    actorId: admin.id,
    rows: [
      { company: '导入甲公司', name: '甲', username: 'import_a', initialPassword: 'Import@2026A' },
      { company: '导入乙公司', name: '乙', username: 'import_b' },
      { company: '导入丙公司', name: '丙', username: 'import_a' }
    ]
  });
  assert.equal(result.ok, true);
  assert.equal(result.created, 2);
  assert.equal(result.failed, 1);
  assert.equal(result.errors[0].line, 4);
  const importedEnterprise = store.enterprises.find((enterprise) => enterprise.name === '导入甲公司');
  assert.equal(importedEnterprise.responsibleUserId, 'user_service');
  assert.equal(login(store, { username: 'import_a', password: 'Import@2026A' }).ok, true);
  assert.ok(store.auditLogs.some((log) => log.action === 'customers:import'));
});

test('新增客户:机构无可用财税人员时拒绝创建无负责人客户', () => {
  const store = createInitialStore();
  const admin = store.users.find((user) => user.role === 'admin');
  store.users = store.users.filter((user) => !user.roles?.includes('finance_operator'));
  const result = createCustomer(store, {
    actorId: admin.id,
    company: '缺负责人企业',
    name: '联系人',
    username: 'customer_without_owner'
  });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'SERVICE_OWNER_REQUIRED');
  assert.equal(store.users.some((user) => user.username === 'customer_without_owner'), false);
});

test('工作台批量导入客户:执行岗只能建待审批,管理员审批后生效', () => {
  const store = createInitialStore();
  const service = store.users.find((user) => user.role === 'service');
  const admin = store.users.find((user) => user.role === 'admin');
  const result = importCustomers(store, {
    actorId: service.id,
    approvalMode: 'pending',
    rows: [
      { company: '待审甲公司', name: '甲经理', username: 'pending_import_a', initialPassword: 'Import@2026A' }
    ]
  });
  assert.equal(result.ok, true);
  assert.equal(result.created, 1);
  assert.equal(result.accounts[0].approvalStatus, 'pending');
  const pendingUser = store.users.find((user) => user.username === 'pending_import_a');
  const pendingEnterprise = store.enterprises.find((enterprise) => enterprise.id === pendingUser.enterpriseId);
  assert.equal(pendingUser.approvalStatus, 'pending');
  assert.equal(pendingEnterprise.approvalStatus, 'pending');
  assert.equal(pendingEnterprise.responsibleUserId, service.id);
  assert.equal(store.userEnterpriseAccess.find((access) => (
    access.userId === service.id && access.enterpriseId === pendingEnterprise.id
  )).accessLevel, 'write');
  assert.equal(login(store, { username: 'pending_import_a', password: 'Import@2026A' }).ok, false);
  assert.equal(reviewImportedCustomer(store, {
    actorId: service.id,
    userId: pendingUser.id,
    decision: 'approve'
  }).error, 'FORBIDDEN');
  const approved = reviewImportedCustomer(store, {
    actorId: admin.id,
    userId: pendingUser.id,
    decision: 'approve'
  });
  assert.equal(approved.ok, true);
  assert.equal(pendingUser.approvalStatus, 'active');
  assert.equal(pendingEnterprise.approvalStatus, 'active');
  assert.equal(login(store, { username: 'pending_import_a', password: 'Import@2026A' }).ok, true);
  assert.ok(store.auditLogs.some((log) => log.action === 'customers:import_pending'));
  assert.ok(store.auditLogs.some((log) => log.action === 'customers:approve_import'));
});

test('工作台批量导入客户:管理员可拒绝待审批客户', () => {
  const store = createInitialStore();
  const service = store.users.find((user) => user.role === 'service');
  const admin = store.users.find((user) => user.role === 'admin');
  importCustomers(store, {
    actorId: service.id,
    approvalMode: 'pending',
    rows: [
      { company: '待拒公司', name: '乙经理', username: 'pending_reject_a', initialPassword: 'Import@2026A' }
    ]
  });
  const pendingUser = store.users.find((user) => user.username === 'pending_reject_a');
  const rejected = reviewImportedCustomer(store, {
    actorId: admin.id,
    userId: pendingUser.id,
    decision: 'reject',
    reason: '演示数据不完整'
  });
  assert.equal(rejected.ok, true);
  assert.equal(pendingUser.approvalStatus, 'rejected');
  assert.equal(pendingUser.status, 'disabled');
  assert.equal(login(store, { username: 'pending_reject_a', password: 'Import@2026A' }).ok, false);
  assert.ok(store.auditLogs.some((log) => log.action === 'customers:reject_import'));
});

test('finance operator cannot create accounts even when legacy permission exists', () => {
  const store = createInitialStore();
  const service = store.users.find((user) => user.role === 'service');
  assert.equal(createCustomer(store, {
    actorId: service.id,
    company: '新客户企业',
    name: '张经理',
    username: 'new_customer_denied'
  }).error, 'FORBIDDEN');
  assert.equal(createOperator(store, {
    actorId: service.id,
    name: '王会计',
    username: 'operator_denied'
  }).error, 'FORBIDDEN');
});

test('explicit limited profile rejects the 101st enterprise customer without mutating memory state', () => {
  const store = createInitialStore();
  const admin = store.users.find((user) => user.role === 'admin');
  const currentCustomers = store.users.filter((user) => user.organizationId === admin.organizationId
    && user.roles?.includes('enterprise_user')).length;
  for (let index = currentCustomers; index < 100; index += 1) {
    store.users.push({
      id: `quota_customer_${index}`,
      organizationId: admin.organizationId,
      username: `quota_customer_${index}`,
      status: 'active',
      roles: ['enterprise_user']
    });
  }
  const before = store.users.length;

  const result = createCustomer(store, {
    actorId: admin.id,
    productionCapacityProfile: 'limited_2vcpu',
    company: '超限客户',
    name: '联系人',
    username: 'customer_101'
  });

  assert.deepEqual(result, { ok: false, error: 'LAUNCH_CUSTOMER_LIMIT_REACHED' });
  assert.equal(store.users.length, before);
});

test('explicit limited profile counts organization administrator in five finance seats while ordinary development remains unchanged', () => {
  const store = createInitialStore();
  const admin = store.users.find((user) => user.role === 'admin');
  const financeUsers = store.users.filter((user) => user.organizationId === admin.organizationId
    && user.status !== 'disabled'
    && user.roles?.some((role) => ['organization_admin', 'finance_operator', 'reviewer'].includes(role))
    && !user.roles?.includes('system_admin'));
  for (let index = financeUsers.length; index < 5; index += 1) {
    store.users.push({
      id: `quota_finance_${index}`,
      organizationId: admin.organizationId,
      username: `quota_finance_${index}`,
      status: 'active',
      roles: ['finance_operator', 'reviewer']
    });
  }

  const blocked = createOperator(store, {
    actorId: admin.id,
    productionCapacityProfile: 'limited_2vcpu',
    name: '第六人',
    username: 'finance_6'
  });
  assert.deepEqual(blocked, { ok: false, error: 'LAUNCH_FINANCE_USER_LIMIT_REACHED' });

  const development = createOperator(store, {
    actorId: admin.id,
    name: '开发环境成员',
    username: 'finance_dev_unlimited'
  });
  assert.equal(development.ok, true);
});

test('active T81 package enforces enterprise and finance seat limits without relying on capacity-profile payloads', () => {
  const store = createInitialStore();
  const admin = store.users.find((user) => user.role === 'admin');
  store.platformPlans = [{
    id: 'plan_t81_capacity',
    status: 'active',
    enterpriseLimit: 1,
    staffLimit: 2
  }];
  store.tenantPlanBindings = [{
    id: 'binding_t81_capacity',
    organizationId: admin.organizationId,
    planId: 'plan_t81_capacity',
    status: 'active'
  }];

  const customer = createCustomer(store, {
    actorId: admin.id,
    company: '套餐外客户',
    name: '联系人',
    username: 'package_customer_over_limit'
  });
  assert.deepEqual(customer, { ok: false, error: 'LAUNCH_CUSTOMER_LIMIT_REACHED' });

  const operator = createOperator(store, {
    actorId: admin.id,
    name: '套餐外人员',
    username: 'package_finance_over_limit'
  });
  assert.deepEqual(operator, { ok: false, error: 'LAUNCH_FINANCE_USER_LIMIT_REACHED' });
});

test('知识检索:同义词扩展命中并返回 top-k', () => {
  const store = {
    knowledgeBase: [
      { id: 'kb_invoice', title: '开票指南', answer: '开票需提供抬头与税号。', source: '本所 SOP', keywords: ['开票', '抬头'], confidence: 0.85, scope: 'tenant', organizationId: 'org_a' },
      { id: 'kb_filing', title: '申报期限', answer: '按月申报。', source: '全国政策', keywords: ['申报'], confidence: 0.9, scope: 'global', organizationId: 'org_a' }
    ]
  };
  // "开发票" 含同义词 "发票",应命中 kb_invoice(原关键词 "开票" 直配匹配不到)
  const result = runKnowledgeSearch(store, '请问怎么开发票', { organizationId: 'org_a' });
  assert.equal(result.result.needsHuman, false);
  assert.equal(result.result.title, '开票指南');
  assert.ok(result.result.topMatches.length >= 1);
  assert.equal(result.result.topMatches[0].id, 'kb_invoice');
});

test('知识检索:无关 query 仍转人工(不误命中)', () => {
  const store = {
    knowledgeBase: [
      { id: 'kb_invoice', title: '开票指南', answer: 'x', source: 'SOP', keywords: ['开票'], confidence: 0.85, scope: 'tenant', organizationId: 'org_a' }
    ]
  };
  const result = runKnowledgeSearch(store, '完全无关的跨境并购递延税争议', { organizationId: 'org_a' });
  assert.equal(result.result.needsHuman, true);
  assert.equal(result.result.topMatches.length, 0);
});

test('知识检索:只有无租户归属的平台 global 可跨租户,机构 global 不可见', () => {
  const store = {
    knowledgeBase: [
      { id: 'kb_platform_global', title: '社保基数政策', answer: 'x', source: '全国政策', keywords: ['社保'], confidence: 0.9, scope: 'global' },
      { id: 'kb_tenant_global', title: '机构伪全局政策', answer: '不应命中', source: '机构知识', keywords: ['伪全局'], confidence: 0.9, scope: 'global', organizationId: 'org_a' },
      { id: 'kb_private', title: '本所开票口径', answer: 'y', source: 'SOP', keywords: ['开票'], confidence: 0.9, scope: 'tenant', organizationId: 'org_a' }
    ]
  };
  // org_b 能命中 global 社保政策
  const social = runKnowledgeSearch(store, '社保怎么缴', { organizationId: 'org_b' });
  assert.equal(social.result.title, '社保基数政策');
  const poisoned = runKnowledgeSearch(store, '伪全局', { organizationId: 'org_b' });
  assert.equal(poisoned.result.needsHuman, true);
  // org_b 看不到 org_a 的 tenant 私有口径
  const invoice = runKnowledgeSearch(store, '怎么开票', { organizationId: 'org_b' });
  assert.equal(invoice.result.needsHuman, true);
});

test('知识检索:发布状态、有效期、企业范围和能力绑定先于关键词匹配', () => {
  const store = {
    knowledgeBase: [
      { id: 'kb_draft', title: '开票指南', answer: '草稿不应命中', source: 'SOP', keywords: ['开票'], status: 'draft', scope: 'tenant', organizationId: 'org_a' },
      { id: 'kb_expired', title: '开票指南', answer: '过期不应命中', source: 'SOP', keywords: ['开票'], status: 'published', expiresAt: '2020-01-01T00:00:00.000Z', scope: 'tenant', organizationId: 'org_a' },
      { id: 'kb_other_enterprise', title: '开票指南', answer: '其他企业不应命中', source: 'SOP', keywords: ['开票'], status: 'published', scope: 'enterprise', organizationId: 'org_a', enterpriseId: 'enterprise_b' },
      { id: 'kb_unbound', title: '开票指南', answer: '未绑定能力不应命中', source: 'SOP', keywords: ['开票'], status: 'published', scope: 'tenant', organizationId: 'org_a', allowedCapabilityIds: ['bookkeeping_preparation'] },
      { id: 'kb_current', title: '开票指南', answer: '当前且绑定的开票口径', source: 'SOP', keywords: ['开票'], status: 'published', scope: 'enterprise', organizationId: 'org_a', enterpriseId: 'enterprise_a', allowedCapabilityIds: ['invoice_processing'], confidence: 0.9 }
    ]
  };
  const result = runKnowledgeSearch(store, '怎么开票', {
    organizationId: 'org_a',
    enterpriseId: 'enterprise_a',
    capabilityId: 'invoice_processing'
  });
  assert.equal(result.result.title, '开票指南');
  assert.equal(result.result.topMatches.length, 1);
  assert.equal(result.result.topMatches[0].id, 'kb_current');
});

test('知识检索:缺少组织上下文时不检索租户知识', () => {
  const store = {
    knowledgeBase: [
      { id: 'kb_private', title: '内部口径', answer: '不应跨租户暴露', source: 'SOP', keywords: ['内部'], status: 'published', scope: 'tenant', organizationId: 'org_a', confidence: 0.9 },
      { id: 'kb_global', title: '公共政策', answer: '可共享政策', source: '政策', keywords: ['政策'], status: 'published', scope: 'global', confidence: 0.9 }
    ]
  };
  const result = runKnowledgeSearch(store, '内部口径', {});
  assert.equal(result.result.topMatches.length, 0);
  assert.equal(result.result.needsHuman, true);
});
