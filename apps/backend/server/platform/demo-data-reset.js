import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  createCustomer,
  createInitialStore,
  createOperator,
  createTenantAdminForOrganization,
  normalizeStore
} from '../logic.js';
import { upsertPlan } from './admin.js';
import { ROLES } from '../db/statuses.js';
import { buildTrustedAccessContext } from '../security/access-context.js';

let runtime = {
  execute: false,
  timestamp: new Date().toISOString(),
  demoPassword: '',
  period: '2026-06'
};

export function isDemoDataResetAvailable(env = process.env) {
  return String(env.NODE_ENV || '').toLowerCase() !== 'production'
    && String(env.PRODUCTION_READINESS_REQUIRED || '').toLowerCase() !== 'true'
    && !['production', 'hongkong-gray', 'hk-gray'].includes(String(env.ZHANGLING_DEPLOYMENT_TARGET || '').toLowerCase());
}

export async function performDemoDataReset(store, options = {}) {
  const shouldExecute = options.execute === true;
  const workingStore = shouldExecute ? store : structuredClone(store);
  runtime = {
    execute: shouldExecute,
    timestamp: options.timestamp || new Date().toISOString(),
    demoPassword: String(options.initialPassword || '').trim() || strongPassword(),
    period: String(options.period || process.env.DEMO_SEED_PERIOD || '2026-06').slice(0, 7)
  };
  const before = summarize(store);
  const backupFile = shouldExecute && options.backupDir ? await writeBackup(store, options.backupDir, runtime.timestamp) : null;
  const result = resetDemoAgencies(workingStore);
  const after = summarize(workingStore);
  return {
    ok: true,
    mode: shouldExecute ? 'execute' : 'dry-run',
    backupFile,
    before,
    after,
    generated: result.generated,
    credentials: {
      organizationAdmins: result.credentials.organizationAdmins,
      financeOperators: result.credentials.financeOperators,
      customerPassword: runtime.demoPassword,
      note: '演示账号密码仅本次脚本输出；生产真实客户数据接入前请重新初始化或改密。'
    }
  };
}

function resetDemoAgencies(store) {
  ensureArrays(store);
  const actor = ensureSystemAdmin(store);
  const context = buildTrustedAccessContext(store, actor);
  const preservedOrganizationIds = new Set((store.users || [])
    .filter((user) => user.roles?.includes(ROLES.SYSTEM_ADMIN))
    .map((user) => user.organizationId || user.tenantId)
    .filter(Boolean));
  const preservedUserIds = new Set((store.users || [])
    .filter((user) => user.roles?.includes(ROLES.SYSTEM_ADMIN))
    .map((user) => user.id));

  clearVirtualBusinessData(store, { preservedOrganizationIds, preservedUserIds });
  renamePlatformOrganizations(store, preservedOrganizationIds);

  const plan = upsertPlan(store, context, {
    id: 'plan_demo_validation',
    name: '演示验证版',
    target: '功能验证代账机构',
    customerLimit: 100,
    monthlyPriceCents: 0,
    aiCallQuotaMonthly: 50000,
    enabledAgentIds: [
      'customer-agent',
      'invoice-agent',
      'bookkeeping-agent',
      'tax-filing-agent',
      'risk-agent',
      'collection-agent',
      'customer-success-agent',
      'tax-supervisor-agent'
    ],
    status: 'active'
  }).plan;

  const agencies = [
    {
      id: 'org_demo_huixin',
      name: '慧信代理记账有限公司',
      adminUsername: 'huixin_admin',
      adminName: '慧信主管理员',
      operatorUsername: 'huixin_ops',
      operatorName: '慧信财税运营'
    },
    {
      id: 'org_demo_jingcheng',
      name: '景程财税服务有限公司',
      adminUsername: 'jingcheng_admin',
      adminName: '景程主管理员',
      operatorUsername: 'jingcheng_ops',
      operatorName: '景程财税运营'
    }
  ];

  const credentials = { organizationAdmins: [], financeOperators: [] };
  const generated = [];
  agencies.forEach((agency, agencyIndex) => {
    const organization = {
      id: agency.id,
      name: agency.name,
      status: 'active',
      createdAt: runtime.timestamp,
      updatedAt: runtime.timestamp
    };
    store.organizations.push(organization);
    store.tenantPlanBindings.push({
      id: `tenant_plan_${agency.id}`,
      organizationId: agency.id,
      planId: plan.id,
      status: 'active',
      startedAt: runtime.timestamp,
      renewalAt: null,
      createdAt: runtime.timestamp,
      updatedAt: runtime.timestamp,
      updatedBy: actor.id
    });
    seedTenantAgents(store, agency.id);

    const adminResult = createTenantAdminForOrganization(store, {
      actorId: actor.id,
      accessContext: context,
      organizationId: agency.id,
      username: agency.adminUsername,
      name: agency.adminName,
      initialPassword: runtime.demoPassword
    });
    assertOk(adminResult, `创建机构管理员失败:${agency.id}`);
    credentials.organizationAdmins.push({
      organization: agency.name,
      username: agency.adminUsername,
      password: runtime.demoPassword,
      mustChangePassword: false
    });

    const admin = store.users.find((user) => user.username === agency.adminUsername);
    const adminContext = buildTrustedAccessContext(store, admin);
    const operatorResult = createOperator(store, {
      actorId: admin.id,
      accessContext: adminContext,
      username: agency.operatorUsername,
      name: agency.operatorName,
      company: agency.name,
      position: 'accountant',
      initialPassword: runtime.demoPassword
    });
    assertOk(operatorResult, `创建财税运营账号失败:${agency.id}`);
    const operator = store.users.find((user) => user.username === agency.operatorUsername);
    credentials.financeOperators.push({
      organization: agency.name,
      username: agency.operatorUsername,
      password: runtime.demoPassword,
      mustChangePassword: false
    });

    const customers = seedCustomers(store, {
      agency,
      agencyIndex,
      admin,
      adminContext,
      operator
    });
    generated.push({
      organizationId: agency.id,
      organizationName: agency.name,
      enterpriseCount: customers.length,
      firstCustomerUsername: customers[0]?.username,
      lastCustomerUsername: customers.at(-1)?.username
    });
  });

  store.auditLogs.push({
    id: `audit_demo_reset_${crypto.randomUUID()}`,
    actorUserId: actor.id,
    organizationId: actor.organizationId || actor.tenantId,
    action: 'demo_data:reset_two_agencies',
    resourceType: 'demo_dataset',
    resourceId: 'two_agencies_60_enterprises',
    result: runtime.execute ? 'success' : 'dry_run',
    detail: JSON.stringify({ agencyCount: agencies.length, enterpriseCount: 60, period: runtime.period }),
    requestId: `demo-reset-${Date.now()}`,
    createdAt: runtime.timestamp
  });

  return { credentials, generated };
}

function seedCustomers(store, { agency, agencyIndex, admin, adminContext, operator }) {
  const industries = ['软件服务', '商贸零售', '供应链服务', '建筑装饰', '咨询服务', '餐饮管理'];
  const statuses = ['pending', 'processing', 'approved', 'done'];
  const customers = [];
  for (let index = 1; index <= 30; index += 1) {
    const serial = String(index).padStart(2, '0');
    const username = `${agency.id.replace('org_demo_', '')}_customer_${serial}`;
    const company = `${agency.name.slice(0, 2)}演示客户${serial}有限公司`;
    const contact = `${agency.name.slice(0, 2)}客户${serial}`;
    const result = createCustomer(store, {
      actorId: admin.id,
      accessContext: adminContext,
      username,
      name: contact,
      company,
      initialPassword: runtime.demoPassword,
      approvalMode: 'active'
    });
    assertOk(result, `创建企业客户失败:${username}`);
    const enterprise = result.enterprise;
    const customer = store.users.find((user) => user.username === username);
    enterprise.taxpayerIdentifier = `91${agencyIndex + 1}30000DEMO${serial.padStart(8, '0')}`;
    enterprise.creditCode = enterprise.taxpayerIdentifier;
    enterprise.industry = industries[(index + agencyIndex) % industries.length];
    enterprise.enterpriseType = index % 3 === 0 ? '一般纳税人' : '小规模纳税人';
    enterprise.hasAgent = true;
    enterprise.onboardingStatus = index % 5 === 0 ? 'CONFIRMED' : 'WAIT_OPERATOR';
    enterprise.taxConfig = { taxpayerType: enterprise.enterpriseType, period: runtime.period };
    grantOperatorAccess(store, { organizationId: agency.id, userId: operator.id, enterpriseId: enterprise.id });
    seedSession(store, { organizationId: agency.id, enterprise, customer });
    seedWorkbenchData(store, { organizationId: agency.id, enterprise, customer, operator, index, statuses });
    customers.push(customer);
  }
  return customers;
}

function seedWorkbenchData(store, { organizationId, enterprise, customer, operator, index, statuses }) {
  const status = statuses[index % statuses.length];
  const amountCents = 800000 + index * 37000;
  const taxCents = Math.round(amountCents * 0.06);
  const taskId = `tax_task_${enterprise.id}`;
  const voucherId = `voucher_${enterprise.id}`;
  const documentId = `book_doc_${enterprise.id}`;
  const businessId = `business_${enterprise.id}`;

  store.taxTasks.push({
    id: taskId,
    organizationId,
    enterpriseId: enterprise.id,
    type: index % 4 === 0 ? 'risk' : 'tax',
    title: `${runtime.period} 增值税申报准备`,
    summary: index % 4 === 0 ? '进项抵扣偏高，需主管复核。' : '资料已收集，等待申报智能体生成草稿。',
    status,
    statusLabel: taxStatusLabel(status),
    source: 'demo_seed',
    sourceMessage: '演示验证数据',
    createdBy: operator.id,
    reviewedBy: status === 'approved' || status === 'done' ? operator.id : null,
    reviewedAt: status === 'approved' || status === 'done' ? runtime.timestamp : null,
    idempotencyKey: `demo:${taskId}`,
    version: 1,
    createdAt: runtime.timestamp,
    updatedAt: runtime.timestamp
  });

  store.bookkeepingDocuments.push({
    id: documentId,
    organizationId,
    enterpriseId: enterprise.id,
    attachmentId: `attach_${enterprise.id}`,
    fileName: `${enterprise.name}-${runtime.period}-进项发票.pdf`,
    mimeType: 'application/pdf',
    documentType: 'invoice',
    status: 'voucher_generated',
    ocrResultId: `ocr_${enterprise.id}`,
    voucherDraftId: voucherId,
    createdBy: operator.id,
    createdAt: runtime.timestamp,
    updatedAt: runtime.timestamp
  });
  store.bookkeepingOcrResults.push({
    id: `ocr_${enterprise.id}`,
    documentId,
    organizationId,
    enterpriseId: enterprise.id,
    provider: 'demo',
    status: 'succeeded',
    confidenceBasisPoints: 9100,
    extractedFields: { buyerName: enterprise.name, amountCents, taxCents, period: runtime.period },
    lineItems: [{ itemName: '信息技术服务', amountCents, taxAmountCents: taxCents }],
    createdAt: runtime.timestamp
  });
  store.voucherDrafts.push({
    id: voucherId,
    organizationId,
    enterpriseId: enterprise.id,
    documentId,
    ocrResultId: `ocr_${enterprise.id}`,
    status: index % 4 === 0 ? 'pending_review' : index % 6 === 0 ? 'approved' : 'draft',
    title: `${runtime.period} 服务费收入凭证`,
    summary: '根据识别票据生成凭证草稿',
    debitAccount: '应收账款',
    creditAccount: '主营业务收入',
    amountCents,
    taxAmountCents: taxCents,
    currency: 'CNY',
    occurredAt: `${runtime.period}-20T00:00:00.000Z`,
    reviewedBy: index % 6 === 0 ? operator.id : null,
    reviewedAt: index % 6 === 0 ? runtime.timestamp : null,
    version: 1,
    createdBy: operator.id,
    createdAt: runtime.timestamp,
    updatedAt: runtime.timestamp
  });
  store.declarations.push({
    id: `declaration_${enterprise.id}`,
    organizationId,
    enterpriseId: enterprise.id,
    createdBy: operator.id,
    declarationType: 'vat',
    period: runtime.period,
    status: status === 'done' ? 'completed' : status === 'approved' ? 'approved' : 'pending_review',
    idempotencyKey: `demo:declaration:${enterprise.id}`,
    inputSummary: { amountCents, taxCents, period: runtime.period },
    resultSummary: status === 'done' ? { statusLabel: '已完成', amountCents: taxCents } : null,
    version: 1,
    createdAt: runtime.timestamp,
    updatedAt: runtime.timestamp,
    completedAt: status === 'done' ? runtime.timestamp : null
  });
  store.businessObjects.push({
    id: businessId,
    organizationId,
    enterpriseId: enterprise.id,
    type: 'tax_filing',
    status: status === 'done' ? 'completed' : 'reviewing',
    sourceTaskId: taskId,
    payload: { title: `${runtime.period} 纳税申报`, customerName: enterprise.name, period: runtime.period },
    createdAt: runtime.timestamp,
    updatedAt: runtime.timestamp
  });
  store.businessInsights.push({
    id: `insight_${enterprise.id}`,
    organizationId,
    enterpriseId: enterprise.id,
    insightKey: `demo_${enterprise.id}`,
    type: index % 4 === 0 ? 'risk' : 'efficiency',
    title: index % 4 === 0 ? '进项抵扣比例需复核' : '资料收集进度正常',
    explanation: index % 4 === 0 ? '本期进项税额高于近三期均值，建议人工复核。' : '票据与申报资料已进入自动化处理队列。',
    severity: index % 4 === 0 ? 'high' : 'medium',
    suggestedActions: ['核对票据', '生成申报草稿', '主管复核'],
    relatedBusinessObjects: [businessId],
    createdAt: runtime.timestamp
  });
  if (index % 4 === 0) {
    store.businessAlerts.push({
      id: `alert_${enterprise.id}`,
      organizationId,
      enterpriseId: enterprise.id,
      ruleCode: 'demo_input_tax_risk',
      level: 'critical',
      title: '进项抵扣风险',
      message: '进项税额波动较大，需人工复核后再提交。',
      sourceType: 'business_insight',
      relatedId: `insight_${enterprise.id}`,
      status: 'open',
      createdAt: runtime.timestamp,
      updatedAt: runtime.timestamp
    });
  }
  store.efficiencyEvents.push({
    id: `eff_${enterprise.id}`,
    organizationId,
    enterpriseId: enterprise.id,
    eventType: 'ai_cost',
    aiProvider: 'deepseek',
    aiModel: index % 3 === 0 ? 'deepseek-r1' : 'deepseek-v4-flash',
    promptTokens: 1200 + index * 15,
    completionTokens: 400 + index * 7,
    totalTokens: 1600 + index * 22,
    estimatedCostCents: 8 + index,
    payload: { cacheHit: index % 2 === 0 },
    occurredAt: `${runtime.period}-20T09:00:00.000Z`
  });
}

function clearVirtualBusinessData(store, { preservedOrganizationIds, preservedUserIds }) {
  store.organizations = (store.organizations || []).filter((organization) => preservedOrganizationIds.has(organization.id));
  store.users = (store.users || []).filter((user) => preservedUserIds.has(user.id));
  store.auditLogs = (store.auditLogs || []).filter((log) => preservedOrganizationIds.has(log.organizationId || log.tenantId));
  store.enterprises = [];
  store.userEnterpriseAccess = [];
  store.authSessions = (store.authSessions || []).filter((session) => preservedUserIds.has(session.actorId || session.userId));
  const clearKeys = [
    'sessions',
    'invoices',
    'tickets',
    'ticketEvents',
    'approvals',
    'approvalEvents',
    'approvalExecutionAttempts',
    'declarations',
    'businessExecutionAttempts',
    'executionAttemptEvents',
    'calculationAttempts',
    'memoryEvents',
    'executionEvidenceRecords',
    'bookkeepingDocuments',
    'bookkeepingOcrResults',
    'voucherDrafts',
    'voucherDraftEvents',
    'bookkeepingPeriodClosings',
    'taxTasks',
    'taxTaskEvents',
    'businessObjects',
    'businessObjectEvents',
    'businessCases',
    'businessCaseEvents',
    'businessInsights',
    'businessAlerts',
    'onboardingEvents',
    'domainEvents',
    'alerts',
    'alertEvents',
    'vendorCallbacks',
    'vendorCallbackNonces',
    'reconciliationRecords',
    'idempotencyRecords',
    'efficiencyEvents',
    'taskQueueJobs',
    'tenantPlanBindings',
    'tenantBranding',
    'tenantAgentConfigs',
    'platformBillingRecords',
    'platformImportJobs',
    'toolCalls',
    'qualityReports',
    'pendingKnowledge',
    'policyUpdateTasks'
  ];
  clearKeys.forEach((key) => {
    store[key] = [];
  });
  store.knowledgeBase = (store.knowledgeBase || []).filter((entry) => {
    return entry.scope === 'global' || (!entry.organizationId && !entry.tenantId && !entry.enterpriseId);
  });
}

function renamePlatformOrganizations(store, preservedOrganizationIds) {
  store.organizations.forEach((organization) => {
    if (preservedOrganizationIds.has(organization.id)) {
      organization.name = organization.name?.includes('平台') ? organization.name : '帐灵平台运营组织';
      organization.status = 'active';
      organization.updatedAt = runtime.timestamp;
    }
  });
}

function seedTenantAgents(store, organizationId) {
  const agentIds = [
    'customer-agent',
    'invoice-agent',
    'bookkeeping-agent',
    'tax-filing-agent',
    'risk-agent',
    'collection-agent',
    'customer-success-agent',
    'tax-supervisor-agent'
  ];
  agentIds.forEach((agentId) => {
    store.tenantAgentConfigs.push({
      id: `tenant_agent_${organizationId}_${agentId}`,
      organizationId,
      agentId,
      enabled: true,
      model: agentId === 'risk-agent' ? 'deepseek-r1' : 'deepseek-v4-flash',
      workflow: '识别需求 -> 生成草稿 -> 人工复核 -> 交付',
      knowledgeBaseIds: [],
      knowledgeBaseReindexRequired: false,
      updatedAt: runtime.timestamp,
      updatedBy: 'demo_seed'
    });
  });
}

function seedSession(store, { organizationId, enterprise, customer }) {
  store.sessions.push({
    id: `session_${enterprise.id}`,
    tenantId: organizationId,
    organizationId,
    enterpriseId: enterprise.id,
    customerUserId: customer.id,
    customer: { name: customer.name, company: enterprise.name },
    currentIntent: 'idle',
    workflowState: '演示数据已初始化',
    messages: [
      {
        id: `msg_${enterprise.id}_welcome`,
        role: 'assistant',
        content: `您好，${enterprise.name} 的演示账套已就绪，可以验证票据、申报、风险和客服流程。`,
        createdAt: runtime.timestamp,
        toolCallIds: []
      }
    ],
    createdAt: runtime.timestamp,
    updatedAt: runtime.timestamp
  });
}

function grantOperatorAccess(store, { organizationId, userId, enterpriseId }) {
  const existing = store.userEnterpriseAccess.find((access) => (
    access.organizationId === organizationId
      && access.userId === userId
      && access.enterpriseId === enterpriseId
  ));
  if (existing) {
    if (existing.accessLevel === 'read') existing.accessLevel = 'review';
    return existing;
  }
  store.userEnterpriseAccess.push({
    id: `access_${userId}_${enterpriseId}`,
    organizationId,
    userId,
    enterpriseId,
    accessLevel: 'review',
    createdBy: userId,
    createdAt: runtime.timestamp
  });
  return store.userEnterpriseAccess.at(-1);
}

function ensureArrays(store) {
  [
    'organizations', 'enterprises', 'users', 'userEnterpriseAccess', 'authSessions', 'sessions',
    'platformPlans', 'tenantPlanBindings', 'tenantBranding', 'tenantAgentConfigs', 'auditLogs'
  ].forEach((key) => {
    store[key] = Array.isArray(store[key]) ? store[key] : [];
  });
}

function ensureSystemAdmin(store) {
  let actor = (store.users || []).find((user) => user.roles?.includes(ROLES.SYSTEM_ADMIN) && user.status !== 'disabled');
  if (!actor) {
    const fallback = normalizeStore(createInitialStore());
    actor = fallback.users.find((user) => user.roles?.includes(ROLES.SYSTEM_ADMIN));
    store.users.push(actor);
    if (!store.organizations.some((organization) => organization.id === actor.organizationId)) {
      store.organizations.push(fallback.organizations.find((organization) => organization.id === actor.organizationId));
    }
  }
  return actor;
}

function summarize(store) {
  const customerUsers = (store.users || []).filter((user) => user.role === 'customer').length;
  const operators = (store.users || []).filter((user) => user.role === 'service').length;
  const orgAdmins = (store.users || []).filter((user) => user.role === 'admin' && !user.roles?.includes(ROLES.SYSTEM_ADMIN)).length;
  return {
    organizations: (store.organizations || []).length,
    enterprises: (store.enterprises || []).length,
    customerUsers,
    financeOperators: operators,
    organizationAdmins: orgAdmins,
    taxTasks: (store.taxTasks || []).length,
    voucherDrafts: (store.voucherDrafts || []).length,
    declarations: (store.declarations || []).length,
    businessInsights: (store.businessInsights || []).length,
    businessAlerts: (store.businessAlerts || []).length
  };
}

async function writeBackup(store, backupDir, timestamp) {
  await fs.mkdir(backupDir, { recursive: true });
  const file = path.join(backupDir, `store-before-demo-reset-${timestamp.replaceAll(':', '-')}.json`);
  await fs.writeFile(file, JSON.stringify(store, null, 2), { mode: 0o600 });
  return file;
}

function strongPassword() {
  return `${crypto.randomBytes(9).toString('base64url')}Aa1!`;
}

function taxStatusLabel(status) {
  return {
    pending: '待处理',
    processing: '处理中',
    approved: '已复核',
    done: '已完成'
  }[status] || '待处理';
}

function assertOk(result, message) {
  if (!result?.ok) throw new Error(`${message}:${result?.error || 'unknown'}`);
}
