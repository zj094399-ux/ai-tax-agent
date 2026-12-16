import crypto from 'node:crypto';
import {
  defaultProviderSettings,
  getExternalCapabilityPolicy,
  isProductionReadinessRequired,
  normalizeProviderSettings,
  productionEnvironmentIssues
} from './providers/config.js';
import {
  getExternalCapabilityStatuses,
  normalizeCapabilityPolicyStatus
} from './providers/external-capabilities.js';
import { ROLES } from './db/statuses.js';
import { buildTrustedAccessContext } from './security/access-context.js';
import {
  CURRENT_PASSWORD_POLICY_VERSION,
  buildSecurityMetadata,
  projectSecurityMetadata,
  validateProductionPassword
} from './security/password-policy.js';
import { buildManualHandoffAuditDetails } from './manual-handoff/audit.js';
import { assertQuotaAvailable } from './launch/quotas.js';
import {
  effectiveTenantCapacityLimit,
  getTenantPlanCapacityLimit
} from './billing/credits.js';
import { createApprovalDraft, transitionApproval } from './approvals/state-machine.js';
import { recordCustomerServiceEvent } from './efficiency/metrics.js';
import { generateGroundedAnswer } from './ai/rag-customer-service.js';
import {
  getSearchStatus,
  runGovernedWebSearch,
  testSearchForContext
} from './integrations/search-service.js';
import {
  collectPolicyCandidate,
  listPolicyGovernance,
  reviewPolicyCandidate
} from './policy-governance/service.js';

const now = () => new Date().toISOString();
const id = (prefix) => `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
const currentPolicyMonth = () => new Date().toISOString().slice(0, 7);
const authTokenTtlMs = 12 * 60 * 60 * 1000;
const passwordIterations = 210000;
const dummyLoginPasswordHash = hashPassword(crypto.randomBytes(24).toString('base64url'));
const defaultTenantId = 'tenant_demo';
const defaultOrganizationId = defaultTenantId;
const defaultEnterpriseId = 'enterprise_demo';
const authTokenSecret = process.env.TOKEN_SECRET || process.env.JWT_SECRET || crypto.randomBytes(32).toString('base64url');

const formalInitialPasswords = {
  customer: process.env.CUSTOMER_INITIAL_PASSWORD || crypto.randomBytes(24).toString('base64url'),
  service: process.env.SERVICE_INITIAL_PASSWORD || crypto.randomBytes(24).toString('base64url'),
  admin: process.env.ADMIN_INITIAL_PASSWORD || crypto.randomBytes(24).toString('base64url')
};
export const defaultUsers = [
  {
    id: 'user_customer_yunfan',
    username: 'customer',
    passwordHash: hashPassword(formalInitialPasswords.customer),
    role: 'customer',
    roleLabel: '企业客户',
    name: '企业用户',
    company: '星澜云启科技有限公司',
    tenantId: defaultTenantId,
    organizationId: defaultOrganizationId,
    enterpriseId: defaultEnterpriseId,
    roles: [ROLES.ENTERPRISE_USER],
    status: 'active',
    security: { schemaVersion: 1, passwordPolicyVersion: 2, mustChangePassword: false }
  },
  {
    id: 'user_service',
    username: 'service',
    passwordHash: hashPassword(formalInitialPasswords.service),
    role: 'service',
    roleLabel: '财税运营中心',
    name: '服务顾问',
    company: '代理记账服务中心',
    tenantId: defaultTenantId,
    organizationId: defaultOrganizationId,
    roles: [ROLES.FINANCE_OPERATOR, ROLES.REVIEWER],
    status: 'active',
    security: { schemaVersion: 1, passwordPolicyVersion: 2, mustChangePassword: false }
  },
  {
    id: 'user_admin',
    username: 'admin',
    passwordHash: hashPassword(formalInitialPasswords.admin),
    role: 'admin',
    roleLabel: '主管理员',
    name: '主管理员',
    company: '代理记账运营后台',
    tenantId: defaultTenantId,
    organizationId: defaultOrganizationId,
    roles: [ROLES.ORGANIZATION_OWNER, ROLES.ORGANIZATION_ADMIN, ROLES.REVIEWER],
    status: 'active',
    security: { schemaVersion: 1, passwordPolicyVersion: 2, mustChangePassword: false }
  }
];

// 超管账号固定种子:无论是否设置环境变量都创建,确保平台后台始终可登录。
const PLATFORM_ADMIN_FALLBACK_USERNAME = 'zhanglingai';
const PLATFORM_ADMIN_EPHEMERAL_PASSWORD = crypto.randomBytes(32).toString('base64url');
const RETIRED_PLATFORM_ADMIN_PASSWORD = 'Qwer1234';

function platformAdminUsername() {
  return process.env.PLATFORM_ADMIN_USERNAME || PLATFORM_ADMIN_FALLBACK_USERNAME;
}

function platformAdminPassword() {
  return process.env.PLATFORM_ADMIN_INITIAL_PASSWORD || PLATFORM_ADMIN_EPHEMERAL_PASSWORD;
}

function platformAdminUser() {
  return {
    id: 'user_platform_admin',
    username: platformAdminUsername(),
    passwordHash: hashPassword(platformAdminPassword()),
    role: 'admin',
    roleLabel: '平台超级管理员',
    name: '平台超级管理员',
    company: '帐灵平台',
    tenantId: defaultTenantId,
    organizationId: defaultOrganizationId,
    roles: [ROLES.SYSTEM_ADMIN],
    status: 'active',
    mustChangePassword: false,
    security: { schemaVersion: 1, passwordPolicyVersion: 2, mustChangePassword: false }
  };
}

function initialUsers() {
  const users = structuredClone(defaultUsers);
  users.push(platformAdminUser());
  return users;
}

function ensurePlatformAdminUser(users) {
  const existing = users.find((user) => user.roles?.includes(ROLES.SYSTEM_ADMIN));
  if (!existing) {
  // 缺超管时创建不可预测的临时凭据；生产环境必须由启动门禁提供正式初始密码。
    users.push(platformAdminUser());
    return;
  }
  existing.status = 'active';
  const targetUsername = platformAdminUsername();
  const usesRetiredCredential = verifyPassword(RETIRED_PLATFORM_ADMIN_PASSWORD, existing);
  if (existing.username !== targetUsername || usesRetiredCredential) {
    existing.username = targetUsername;
    existing.passwordHash = hashPassword(platformAdminPassword());
    existing.passwordChangedAt = now();
    existing.mustChangePassword = false;
    existing.security = buildSecurityMetadata(existing, {
      passwordPolicyVersion: CURRENT_PASSWORD_POLICY_VERSION,
      mustChangePassword: false
    }).security;
  }
}

function ensureOrganizationOwners(users, organizations) {
  for (const organization of organizations || []) {
    if (organization.deletedAt) continue;
    const candidates = (users || [])
      .filter((user) => user.organizationId === organization.id
        && user.status !== 'disabled'
        && !user.deletedAt
        && user.roles?.includes(ROLES.ORGANIZATION_ADMIN)
        && !user.roles?.includes(ROLES.SYSTEM_ADMIN))
      .sort((left, right) => (
        String(left.createdAt || '').localeCompare(String(right.createdAt || ''))
        || String(left.id || '').localeCompare(String(right.id || ''))
      ));
    if (!candidates.length) continue;
    const existingOwners = candidates.filter((user) => user.roles.includes(ROLES.ORGANIZATION_OWNER));
    const owner = existingOwners[0] || candidates[0];
    owner.roles = [...new Set([ROLES.ORGANIZATION_OWNER, ...owner.roles])];
    for (const candidate of existingOwners.slice(1)) {
      candidate.roles = candidate.roles.filter((role) => role !== ROLES.ORGANIZATION_OWNER);
    }
  }
}

export const defaultKnowledgeBase = [
  {
    id: `policy_monthly_update_${currentPolicyMonth()}`,
    keywords: ['政策更新', '自然月', '本月政策', '政策知识库', currentPolicyMonth()],
    title: `${currentPolicyMonth()} 政策知识库自然月更新机制`,
    answer: '政策知识库按自然月维护。每月生成政策更新任务，运营人员上传政策文件后，系统记录适用地区、适用年月、生效时间、失效时间和审核状态。企业端政策类回答优先命中当前自然月有效版本；未收录或未审核时提示人工复核。',
    source: `政策知识库 / 自然月更新 / ${currentPolicyMonth()}`,
    confidence: 0.86,
    documentMeta: {
      month: currentPolicyMonth(),
      status: '基础配置',
      updateMode: 'monthly_auto_task'
    }
  },
  {
    id: `policy_social_security_base_${currentPolicyMonth()}`,
    keywords: ['社保公积金政策口径', '基数政策月度更新', '社保基数官方口径', '公积金基数官方口径', '自然月更新'],
    title: '社保与公积金基数政策口径',
    answer: '社保和公积金基数属于高频变动政策，应以当地人社局、公积金中心或官方申报系统最新口径为准。系统默认要求按地区和适用年月上传政策文件，未接入实时政策源前不直接编造固定基数值。',
    source: `政策知识库 / 社保公积金 / ${currentPolicyMonth()}`,
    confidence: 0.88,
    documentMeta: {
      month: currentPolicyMonth(),
      status: '待官方文件覆盖',
      updateMode: 'monthly_auto_task'
    }
  },
  {
    id: `policy_tax_rate_preference_${currentPolicyMonth()}`,
    keywords: ['税率优惠政策口径', '小规模优惠政策月度', '增值税优惠政策月度', '企业所得税优惠月度', '政策检索口径'],
    title: '税率与优惠政策检索口径',
    answer: '涉及增值税税率、个税税率、企业所得税优惠、小规模纳税人优惠等问题时，系统应优先调用政策检索和结构化计算引擎。没有当前有效政策来源时，应说明限制并提交人工复核。',
    source: `政策知识库 / 税率优惠 / ${currentPolicyMonth()}`,
    confidence: 0.88,
    documentMeta: {
      month: currentPolicyMonth(),
      status: '基础配置',
      updateMode: 'monthly_auto_task'
    }
  },
  {
    id: `policy_invoice_void_red_${currentPolicyMonth()}`,
    keywords: ['发票红冲政策口径', '红字发票政策月度', '跨月红冲复核', '发票政策自然月更新'],
    title: '发票作废与红冲政策口径',
    answer: '发票作废和红冲需要结合发票类型、开票月份、是否跨月、是否认证抵扣等条件判断。系统可先收集发票代码、号码、金额、开票日期和业务背景，再由财税运营中心复核处理。',
    source: `政策知识库 / 发票管理 / ${currentPolicyMonth()}`,
    confidence: 0.86,
    documentMeta: {
      month: currentPolicyMonth(),
      status: '基础配置',
      updateMode: 'monthly_auto_task'
    }
  },
  {
    id: 'faq_social_security_base',
    keywords: ['社保基数', '最低社保', '杭州社保', '社保缴纳', '最低缴纳基数'],
    title: '社保缴费基数',
    answer: '社保缴费基数通常按照当地上一年度职工月平均工资的一定比例确定。由于缴费基数会根据政策调整，建议以当地社保部门最新公布数据为准。如需测算企业社保成本，请上传员工工资信息。',
    source: '企业财税助手 FAQ / 社保',
    confidence: 0.94
  },
  {
    id: 'faq_social_security_ratio',
    keywords: ['社保比例', '公司承担多少', '个人承担多少'],
    title: '社保承担比例',
    answer: '社保费用由企业和个人共同承担，不同险种承担比例不同。具体比例以当地政策执行标准为准。',
    source: '企业财税助手 FAQ / 社保',
    confidence: 0.9
  },
  {
    id: 'faq_housing_fund_ratio',
    keywords: ['公积金比例', '公积金缴纳'],
    title: '公积金缴存比例',
    answer: '住房公积金缴存比例由企业和员工协商确定，一般在政策允许范围内执行，具体以当地公积金中心要求为准。',
    source: '企业财税助手 FAQ / 公积金',
    confidence: 0.9
  },
  {
    id: 'faq_individual_income_tax',
    keywords: ['个人所得税', '工资个税', '个税税率', '个税', '个税怎么算'],
    title: '工资个税',
    answer: '个人所得税采用超额累进税率计算，系统可根据员工工资自动计算个税金额。',
    source: '企业财税助手 FAQ / 个税',
    confidence: 0.9
  },
  {
    id: 'faq_vat_rate',
    keywords: ['增值税税率', '增值税'],
    title: '增值税税率',
    answer: '增值税税率根据行业及纳税人类型不同而有所区别，请说明具体行业和业务内容。',
    source: '企业财税助手 FAQ / 增值税',
    confidence: 0.88
  },
  {
    id: 'faq_enterprise_income_tax',
    keywords: ['企业所得税', '所得税税率'],
    title: '企业所得税',
    answer: '企业所得税一般按应纳税所得额计算，符合小型微利企业条件的可享受相关优惠政策。',
    source: '企业财税助手 FAQ / 企业所得税',
    confidence: 0.88
  },
  {
    id: 'faq_invoice_apply',
    keywords: ['开票', '开发票', '电子发票'],
    title: '开票申请',
    answer: '请点击【我要开票】或上传开票信息，我将协助提交至财税运营中心处理。',
    source: '企业财税助手 FAQ / 发票',
    confidence: 0.86
  },
  {
    id: 'faq_invoice_void',
    keywords: ['发票作废'],
    title: '发票作废',
    answer: '发票作废需满足相关税务规定，请提供发票号码和开票日期，由财税运营中心协助处理。',
    source: '企业财税助手 FAQ / 发票',
    confidence: 0.9
  },
  {
    id: 'faq_invoice_red',
    keywords: ['红冲', '发票红冲'],
    title: '发票红冲',
    answer: '发票红冲需核实原发票信息，请上传发票照片或填写发票号码。',
    source: '企业财税助手 FAQ / 发票',
    confidence: 0.9
  },
  {
    id: 'faq_tax_deadline',
    keywords: ['报税时间', '什么时候报税'],
    title: '报税时间',
    answer: '纳税申报时间通常为每月规定申报期内完成，具体以税务机关公告为准。',
    source: '企业财税助手 FAQ / 申报',
    confidence: 0.88
  },
  {
    id: 'faq_declaration_status',
    keywords: ['申报完成了吗', '报税了吗'],
    title: '申报状态查询',
    answer: '请点击【查看进度】，系统将查询当前企业的申报状态。',
    source: '企业财税助手 FAQ / 申报',
    confidence: 0.86
  },
  {
    id: 'faq_business_change',
    keywords: ['工商变更', '法人变更', '股东变更'],
    title: '工商变更',
    answer: '工商变更需要提交相关资料，请说明具体变更事项，我将为您创建办理工单。',
    source: '企业财税助手 FAQ / 工商',
    confidence: 0.88
  },
  {
    id: 'faq_company_deregistration',
    keywords: ['公司注销', '企业注销'],
    title: '公司注销',
    answer: '公司注销涉及税务注销和工商注销，请联系专属顾问获取详细方案。',
    source: '企业财税助手 FAQ / 注销',
    confidence: 0.86
  },
  {
    id: 'faq_risk_check',
    keywords: ['风险', '风险体检', '税务风险'],
    title: '风险体检',
    answer: '您可以点击【风险体检】，上传财务资料后系统将生成风险分析报告。',
    source: '企业财税助手 FAQ / 风险',
    confidence: 0.86
  },
  {
    id: 'faq_bank_statement',
    keywords: ['银行流水', '流水上传'],
    title: '银行流水上传',
    answer: '请点击【上传资料】上传银行流水文件，系统将自动提交至财税运营中心。',
    source: '企业财税助手 FAQ / 银行流水',
    confidence: 0.86
  },
  {
    id: 'faq_bookkeeping',
    keywords: ['做账', '账务处理'],
    title: '账务处理',
    answer: '账务处理由财税运营中心完成，您只需按要求上传资料即可。',
    source: '企业财税助手 FAQ / 做账',
    confidence: 0.86
  },
  {
    id: 'faq_human_advisor',
    keywords: ['人工', '客服', '顾问'],
    title: '联系顾问',
    answer: '已为您创建人工协助工单，专属顾问将尽快联系您。',
    source: '企业财税助手 FAQ / 顾问',
    confidence: 0.86
  },
  {
    id: 'kb_hangzhou_social_security_base',
    keywords: ['杭州', '社保', '最低', '缴纳基数', '社保基数'],
    title: '杭州社保最低缴纳基数说明',
    answer: '杭州社保缴费基数通常按当地上一年度职工月平均工资的一定比例确定，最低缴费基数一般为下限标准。由于社保基数每年可能调整，建议以杭州市人社局或社保系统最新口径为准。您也可以上传工资表或告诉我员工工资，我可以帮您初步测算社保费用，并提交给财税运营中心复核。',
    source: '本地 FAQ / 社保基数',
    confidence: 0.94
  },
  {
    id: 'kb_invoice_void_red',
    keywords: ['发票作废', '发票红冲', '红字发票', '作废发票'],
    title: '发票作废与红冲处理',
    answer: '发票能否作废或红冲取决于发票类型、开票月份、是否跨月、是否已认证抵扣等条件。通常当月且未使用的发票可按规则作废；跨月或已认证场景多需开具红字发票。您可以把发票代码、号码和开票日期发给我，我会帮您提交给财税运营中心复核。',
    source: '本地 FAQ / 发票处理',
    confidence: 0.9
  },
  {
    id: 'kb_tax_deadline',
    keywords: ['报税时间', '申报时间', '申报期限', '纳税期限'],
    title: '常见报税时间提醒',
    answer: '常见税种通常按月度或季度申报，具体截止日期会受法定节假日顺延、企业纳税人类型和主管税务机关口径影响。建议以电子税务局当期申报日历为准。如需办理相关业务，我也可以帮您提交给财税运营中心。',
    source: '本地 FAQ / 申报时间',
    confidence: 0.88
  },
  {
    id: 'kb_small_taxpayer',
    keywords: ['小规模', '纳税人', '报税', '申报'],
    title: '小规模纳税人申报提醒',
    answer: '小规模纳税人通常按季度申报增值税，需关注销售额、免税政策适用条件和申报截止日。建议准备销售发票、进项资料和银行流水后再提交申报。',
    source: '代理记账知识库 / 纳税申报 / 小规模纳税人',
    confidence: 0.93
  },
  {
    id: 'kb_invoice',
    keywords: ['发票', '开票', '专票', '普票', '税号'],
    title: '开票资料收集规范',
    answer: '开票前需要核对客户抬头、统一社会信用代码、开票项目、金额、收票邮箱。专票还需要地址、电话、开户行和账号。',
    source: '代理记账知识库 / 发票管理 / 开票资料',
    confidence: 0.91
  },
  {
    id: 'kb_deduction',
    keywords: ['抵扣', '进项', '认证', '勾选'],
    title: '进项发票抵扣说明',
    answer: '进项发票抵扣前应确认发票状态、业务真实性、用途是否允许抵扣，并在规定期间内完成勾选确认。',
    source: '代理记账知识库 / 发票管理 / 进项抵扣',
    confidence: 0.87
  }
];

export const defaultSettings = {
  agentRuntime: {},
  taskStateV2CapabilityWhitelist: [],
  taskStateV2OrganizationCapabilityWhitelist: {},
  platformOps: {
    globalPolicies: {},
    aiConstitutionRules: [],
    entryMappings: [],
    inspections: [],
    serviceTemplates: {},
    globalKnowledge: [],
    suppliers: [],
    announcements: [],
    rollouts: []
  },
  customerEntry: {
    title: '企业客户',
    description: 'AI客服'
  },
  customerPortal: {
    assistantName: '财税助手',
    avatarText: 'AI',
    avatarImageUrl: '',
    enabledChannels: ['web'],
    heroTitle: '您好，我是财税助手',
    heroSubtitle: '您可以咨询财税问题、办理业务或获取帮助，我会为您高效处理。'
  },
  memoryConfig: {
    sessionMemoryEnabled: true,
    sessionMemoryTurns: 20,
    userMemoryEnabled: true,
    maxUserMemoryItems: 20,
    memoryExpireDays: 30,
    allowUserClearMemory: true
  },
  integrations: {
    searchApi: {
      provider: 'official',
      customUrl: '',
      method: 'GET',
      apiKey: '',
      keyHeader: 'Authorization',
      braveApiKey: ''
    },
    sandboxProviders: defaultProviderSettings()
  },
  businessConfigs: {
    aiConfig: {
      systemPrompt: '你是企业财税助手。优先使用知识库、政策检索和计算引擎回答；无法确认时说明限制并创建人工协助。',
      fallbackText: '我暂时没有找到准确答案。您可以换一种描述方式、上传相关资料，或联系专属顾问。',
      policyKeywords: '社保、缴费基数、税率、优惠政策、增值税、个税、公积金',
      handoffRules: [
        { title: '复杂涉税争议', meta: '高优先级', text: '税务稽查、股权架构、历史账务调整等问题转人工复核。' },
        { title: '资料缺失', meta: '普通', text: '无法判断业务背景时，引导客户上传资料并生成待办。' }
      ]
    },
    policyCenter: {
      items: [
        { title: '社保政策', meta: '城市规则', text: '维护社保基数上下限、企业/个人缴费比例和政策来源。' },
        { title: '公积金政策', meta: '城市规则', text: '维护缴存比例、基数上下限和反推口径。' },
        { title: '税率政策', meta: '税务规则', text: '维护个税、增值税、附加税和企业所得税规则。' }
      ]
    },
    calculationRules: {
      items: [
        { title: '社保/公积金计算器', meta: 'P0', text: '金额结果必须由结构化计算器返回，不由 AI 自行计算。' },
        { title: '个税计算器', meta: 'P0', text: '支持工资薪金、专项扣除、专项附加扣除和反推测算。' },
        { title: '服务费计算器', meta: 'P0', text: '支持合同周期、已服务月份、剩余服务费和退款测算。' }
      ]
    },
    ticketRules: {
      items: [
        { title: '人工转接', meta: 'SLA 4小时', text: '客户明确找人工或复杂问题时自动生成工单。' },
        { title: '资料待补充', meta: 'SLA 24小时', text: '客户上传资料缺失时生成资料补充待办。' }
      ]
    },
    invoiceRules: {
      items: [
        { title: '开票资料校验', meta: '阻断', text: '抬头、税号、金额、项目、邮箱缺失时不提交。' },
        { title: '异常金额', meta: '人工复核', text: '大额、敏感项目或税号格式异常时进入人工审核。' }
      ]
    },
    qualityRules: {
      items: [
        { title: '未充分解答', meta: '扣分', text: '基础咨询未调用知识库或政策检索时标记风险。' },
        { title: '未说明转接原因', meta: '扣分', text: '转人工前未解释原因时生成整改建议。' }
      ]
    },
    materialTemplates: {
      items: [
        { title: '银行流水', meta: '做账资料', text: '要求客户上传当月银行流水和回单。' },
        { title: '工资表', meta: '薪税资料', text: '要求客户上传员工工资、社保、公积金明细。' }
      ]
    },
    notificationTemplates: {
      items: [
        { title: '催资料提醒', meta: '客户消息', text: '提醒客户补充银行流水、发票、回单和工资表。' },
        { title: '申报完成通知', meta: '客户消息', text: '告知客户申报完成、缴款状态和回执结果。' }
      ]
    },
    ...defaultAdminSubConfigs()
  },
  workspaceContent: {}
};

function defaultAdminSubConfigs() {
  return {
    org_company: {
      items: [
        { title: '主体公司', meta: '默认主体', text: '代理记账服务机构总部，负责统一服务品牌、合同主体和系统配置。' },
        { title: '统一社会信用代码', meta: '待替换', text: '正式使用时填写真实统一社会信用代码、注册地址和开票信息。' },
        { title: '服务范围', meta: '基础配置', text: '默认支持财税咨询、开票、做账资料收集、申报进度跟踪和人工顾问协助。' }
      ]
    },
    org_branch: {
      items: [
        { title: '华东服务分部', meta: '示例分公司', text: '负责杭州、上海、南京等区域客户交付，可按真实分公司调整。' },
        { title: '直营网点', meta: '可扩展', text: '支持新增直营网点、负责人、服务区域和交付边界。' },
        { title: '区域权限', meta: '数据隔离', text: '分公司默认只查看本区域企业、工单、申报和风险数据。' }
      ]
    },
    org_department: {
      items: [
        { title: '客户运营部', meta: '前台服务', text: '负责客户消息、需求分流、续费状态和服务记录维护。' },
        { title: '财税交付部', meta: '交付中台', text: '负责开票、做账资料、申报资料、凭证和报表交付。' },
        { title: '风控审核部', meta: '复核部门', text: '负责复杂问题、风险体检、质检报告和人工审核。' }
      ]
    },
    org_team: {
      items: [
        { title: 'AI工单小组', meta: '默认小组', text: '承接 AI 自动生成的待办、资料补充和人工转接工单。' },
        { title: '开票小组', meta: '默认小组', text: '处理自动开票、OCR识别、批量开票和异常开票。' },
        { title: '申报小组', meta: '默认小组', text: '跟进税务、个税、社保、公积金申报进度和异常预警。' }
      ]
    },
    org_member: {
      items: [
        { title: '系统管理员', meta: '管理员', text: '负责组织、权限、知识库、API、AI策略和系统配置维护。' },
        { title: '服务顾问', meta: '运营人员', text: '负责客户消息、工单处理、资料跟进和人工协助。' },
        { title: '审核专员', meta: '复核人员', text: '负责高风险开票、复杂涉税问题和质检整改。' }
      ]
    },
    org_employee: {
      items: [
        { title: '员工档案', meta: '基础字段', text: '姓名、手机号、部门、小组、岗位、在职状态和服务能力。' },
        { title: '服务负载', meta: '产能字段', text: '最大服务企业数、当前服务企业数、待处理工单和逾期事项。' },
        { title: '能力标签', meta: '派单依据', text: '开票、做账、申报、社保、公积金、个税、风控审核等标签。' }
      ]
    },
    org_permission: {
      items: [
        { title: '菜单权限', meta: 'RBAC', text: '控制企业管理、运营中心、知识库、系统配置等菜单可见范围。' },
        { title: '数据权限', meta: '范围控制', text: '按公司、分公司、部门、小组、个人分配数据访问边界。' },
        { title: '操作权限', meta: '动作控制', text: '控制新增、编辑、审核、导入、导出、配置保存等动作。' }
      ]
    },
    org_rbac: {
      items: [
        { title: '管理员角色', meta: '全局权限', text: '可维护组织、套餐、系统配置、AI配置、知识库和API。' },
        { title: '运营角色', meta: '交付权限', text: '可处理客户消息、工单、开票、做账、申报和知识库建议。' },
        { title: '审核角色', meta: '复核权限', text: '可查看风险企业、质检报告、合规拦截和整改建议。' }
      ]
    },
    config_enterprise: {
      items: [
        { title: '企业档案字段', meta: '基础资料', text: '企业名称、统一社会信用代码、联系人、行业、地区、纳税人身份。' },
        { title: '服务状态', meta: '生命周期', text: '待交接、服务中、待续费、暂停服务、流失、已注销。' },
        { title: '企业画像', meta: 'AI上下文', text: '城市、行业、小规模/一般纳税人、常用申报地区和风险等级。' }
      ]
    },
    config_package: {
      items: [
        { title: '基础代账套餐', meta: '标准套餐', text: '包含财税咨询、资料收集、账务处理、月度/季度申报进度跟踪。' },
        { title: '开票服务包', meta: '可选服务', text: '包含自动开票、OCR识别、批量开票和异常开票人工复核。' },
        { title: '风控审核包', meta: '可选服务', text: '包含风险体检、质检报告、整改建议和专属顾问复核。' }
      ]
    },
    config_ai_model: {
      items: [
        { title: '默认模型策略', meta: '稳定优先', text: '基础咨询优先知识库和政策检索，复杂解释再调用大模型。' },
        { title: '失败兜底', meta: '转人工', text: '模型不可用、政策不确定或客户争议时创建人工协助工单。' },
        { title: '安全边界', meta: '合规要求', text: '税率、金额、基数、优惠政策不得由模型直接编造，必须调用工具或知识库。' }
      ]
    },
    config_workflow: {
      items: [
        { title: '客户咨询流程', meta: 'AI客服', text: '意图识别、知识检索、政策检索、直接回复或转人工。' },
        { title: '开票流程', meta: '交付流程', text: '收集抬头、税号、金额、项目、邮箱，合规校验后生成申请。' },
        { title: '资料收集流程', meta: '做账/申报', text: '客户上传资料后生成待办，运营中心复核并推进申报。' }
      ]
    },
    config_tool: {
      items: [
        { title: '知识库检索', meta: '已启用', text: '用于基础财税咨询、FAQ、SOP和企业专属知识命中。' },
        { title: '政策检索', meta: '优先调用', text: '社保、税率、优惠政策、增值税、个税、公积金等问题优先调用。' },
        { title: '财税计算引擎', meta: '结构化计算', text: '社保、公积金、个税、增值税、企业所得税和服务费测算。' }
      ]
    },
    config_knowledge: {
      items: [
        { title: '政策知识库', meta: '文档上传', text: '上传政策文件、税务公告、社保公积金口径，解析后用于政策回答。' },
        { title: 'SOP知识库', meta: '文档上传', text: '上传开票、做账、申报、工单处理、质检审核等内部流程。' },
        { title: '企业专属知识库', meta: '文档上传', text: '上传客户合同、服务范围、历史交接记录和专属说明。' }
      ]
    },
    config_api: {
      items: [
        { title: '政策搜索 API', meta: '待接入真实服务', text: '用于政策类问题联网检索和官方来源校验。' },
        { title: '发票查验 API', meta: '待接入真实服务', text: '用于发票代码、号码、金额、日期的真伪查验。' },
        { title: '消息通知 API', meta: '待接入真实服务', text: '用于企业微信、钉钉、飞书、短信和邮件通知。' }
      ]
    },
    config_notification: {
      items: [
        { title: '资料催办通知', meta: '客户消息', text: '缺少流水、发票、回单、工资表时自动提醒客户补充。' },
        { title: '申报进度通知', meta: '客户消息', text: '待资料、待审核、申报中、已申报、已缴款和异常状态通知。' },
        { title: '人工协助通知', meta: '内部消息', text: '客户要求人工或复杂风险问题时通知专属顾问处理。' }
      ]
    }
  };
}

export function createInitialStore() {
  const sessionId = id('session');
  return normalizeStore({
    organizations: [{
      id: defaultOrganizationId,
      name: '代理记账服务机构',
      status: 'active',
      createdAt: now(),
      updatedAt: now()
    }],
    enterprises: [{
      id: defaultEnterpriseId,
      organizationId: defaultOrganizationId,
      name: '企业客户',
      taxpayerIdentifier: '91330000FICTION001',
      creditCode: '91330000FICTION001',
      enterpriseType: '',
      industry: '',
      hasAgent: false,
      onboardingStatus: 'INIT',
      taxConfig: {},
      responsibleUserId: 'user_service',
      collaboratorUserIds: ['user_admin'],
      assignmentEffectiveAt: now(),
      assignmentHistory: [],
      servicePeriod: null,
      materialChecklist: [],
      dueAt: null,
      serviceContract: null,
      receivable: null,
      payments: [],
      payment: null,
      operationVersion: 1,
      status: 'active',
      createdAt: now(),
      updatedAt: now()
    }],
    users: initialUsers(),
    authLoginAttempts: [],
    userEnterpriseAccess: [
      {
        id: 'access_customer_demo',
        organizationId: defaultOrganizationId,
        userId: 'user_customer_yunfan',
        enterpriseId: defaultEnterpriseId,
        accessLevel: 'write',
        createdBy: 'user_admin',
        createdAt: now()
      },
      {
        id: 'access_service_demo',
        organizationId: defaultOrganizationId,
        userId: 'user_service',
        enterpriseId: defaultEnterpriseId,
        accessLevel: 'review',
        createdBy: 'user_admin',
        createdAt: now()
      },
      {
        id: 'access_admin_demo',
        organizationId: defaultOrganizationId,
        userId: 'user_admin',
        enterpriseId: defaultEnterpriseId,
        accessLevel: 'admin',
        createdBy: 'user_admin',
        createdAt: now()
      }
    ],
    sessions: [
      {
        id: sessionId,
        tenantId: defaultTenantId,
        organizationId: defaultOrganizationId,
        enterpriseId: defaultEnterpriseId,
        customerUserId: 'user_customer_yunfan',
        customer: { name: '企业用户', company: '星澜云启科技有限公司' },
        currentIntent: 'idle',
        workflowState: '等待客户输入',
        messages: [
          {
            id: id('msg'),
            role: 'assistant',
            content: '欢迎使用「帐灵 AI财税员工」。请告诉我您的企业名称或统一社会信用代码。',
            createdAt: now(),
            toolCallIds: []
          }
        ],
        createdAt: now(),
        updatedAt: now()
      }
    ],
    invoices: [],
    tickets: [],
    ticketEvents: [],
    toolCalls: [],
    qualityReports: [],
    pendingKnowledge: [],
    policyUpdateTasks: [],
    userMemories: {},
    approvals: [],
    approvalEvents: [],
    approvalExecutionAttempts: [],
    declarations: [],
    businessExecutionAttempts: [],
    executionAttemptEvents: [],
    calculationAttempts: [],
    memoryEvents: [],
    bookkeepingDocuments: [],
    bookkeepingOcrResults: [],
    voucherDrafts: [],
    voucherDraftEvents: [],
    bookkeepingPeriodClosings: [],
    taxTasks: [],
    t80WorkflowExecutions: [],
    taxTaskEvents: [],
    taskQueueJobs: [],
    platformPlans: [],
    tenantPlanBindings: [],
    tenantCreditPeriods: [],
    tenantCreditBatches: [],
    tenantCreditUserLimits: [],
    tenantCreditReservations: [],
    tenantCreditLedger: [],
    externalProviderCostRecords: [],
    tenantBranding: [],
    tenantAgentConfigs: [],
    platformBillingRecords: [],
    platformImportJobs: [],
    businessCases: [],
    businessCaseEvents: [],
    businessObjects: [],
    businessObjectEvents: [],
    businessInsights: [],
    businessAlerts: [],
    onboardingEvents: [],
    domainEvents: [],
    alerts: [],
    alertEvents: [],
    vendorCallbacks: [],
    vendorCallbackNonces: [],
    reconciliationRecords: [],
    executionEvidenceRecords: [],
    idempotencyRecords: [],
    efficiencyEvents: [],
    settings: structuredClone(defaultSettings),
    knowledgeBase: structuredClone(defaultKnowledgeBase),
    knowledgeSources: [],
    knowledgeSourceVersions: [],
    knowledgeReferences: [],
    auditLogs: []
  });
}

export function normalizeStore(store) {
  const normalized = store || {};
  normalized.organizations = Array.isArray(normalized.organizations) && normalized.organizations.length
    ? normalized.organizations
    : [{
        id: defaultOrganizationId,
        name: '代理记账服务机构',
        status: 'active',
        createdAt: now(),
        updatedAt: now()
      }];
  normalized.enterprises = Array.isArray(normalized.enterprises) && normalized.enterprises.length
    ? normalized.enterprises
    : [{
        id: defaultEnterpriseId,
        organizationId: defaultOrganizationId,
        name: '企业客户',
        taxpayerIdentifier: '91330000FICTION001',
        creditCode: '91330000FICTION001',
        enterpriseType: '',
        industry: '',
        hasAgent: false,
        onboardingStatus: 'INIT',
        taxConfig: {},
        status: 'active',
        createdAt: now(),
        updatedAt: now()
      }];
  normalized.organizations = normalized.organizations.map((organization) => ({
    ...organization,
    name: organization.name === '虚构代理记账服务组织' ? '代理记账服务机构' : organization.name
  }));
  normalized.enterprises = normalized.enterprises.map((enterprise) => ({
    ...enterprise,
    name: enterprise.name === '虚构示例企业' ? '企业客户' : enterprise.name
  }));
  normalized.users = Array.isArray(normalized.users) && normalized.users.length ? normalized.users : initialUsers();
  ensurePlatformAdminUser(normalized.users);
  normalized.users.forEach((user) => {
    normalizeUserCredential(user);
    user.tenantId = user.tenantId || defaultTenantId;
    user.organizationId = user.organizationId || user.tenantId;
    user.status = user.status || 'active';
    user.roles = Array.isArray(user.roles) && user.roles.length
      ? user.roles
      : user.role === 'admin'
        ? [ROLES.ORGANIZATION_ADMIN, ROLES.REVIEWER]
        : user.role === 'service'
          ? [ROLES.FINANCE_OPERATOR, ROLES.REVIEWER]
          : [ROLES.ENTERPRISE_USER];
    user.mustChangePassword = false;
    user.security = buildSecurityMetadata(user, {
      passwordPolicyVersion: projectSecurityMetadata(user).passwordPolicyVersion,
      mustChangePassword: false
    }).security;
    if (user.role === 'customer') user.enterpriseId = user.enterpriseId || defaultEnterpriseId;
    if (user.role === 'service') user.roleLabel = '财税运营中心';
    if (user.role === 'admin' && !user.roles?.includes(ROLES.SYSTEM_ADMIN)) user.roleLabel = '主管理员';
    if (user.role === 'customer') user.roleLabel = '企业客户';
  });
  ensureOrganizationOwners(normalized.users, normalized.organizations);
  normalized.userEnterpriseAccess = Array.isArray(normalized.userEnterpriseAccess)
    ? normalized.userEnterpriseAccess
    : [];
  const normalizedUserById = new Map(normalized.users.map((user) => [user.id, user]));
  normalized.enterprises.forEach((enterprise) => {
    if (enterprise.responsibleUserId) return;
    const candidates = [...new Set(normalized.userEnterpriseAccess
      .filter((grant) => grant.organizationId === enterprise.organizationId && grant.enterpriseId === enterprise.id)
      .map((grant) => normalizedUserById.get(grant.userId))
      .filter((user) => user?.status !== 'disabled' && user?.roles?.includes(ROLES.FINANCE_OPERATOR))
      .map((user) => user.id))];
    if (candidates.length !== 1) return;
    const responsibleUserId = candidates[0];
    const effectiveAt = enterprise.updatedAt || enterprise.createdAt || now();
    const actorUserId = normalized.users.find((user) => (
      user.organizationId === enterprise.organizationId
        && user.roles?.includes(ROLES.ORGANIZATION_ADMIN)
        && !user.roles?.includes(ROLES.SYSTEM_ADMIN)
    ))?.id || responsibleUserId;
    enterprise.responsibleUserId = responsibleUserId;
    enterprise.collaboratorUserIds = Array.isArray(enterprise.collaboratorUserIds)
      ? enterprise.collaboratorUserIds
      : [];
    enterprise.assignmentEffectiveAt = effectiveAt;
    enterprise.assignmentHistory = Array.isArray(enterprise.assignmentHistory)
      ? enterprise.assignmentHistory
      : [];
    enterprise.assignmentHistory.push({
      id: id('enterprise_assignment_event'),
      organizationId: enterprise.organizationId,
      enterpriseId: enterprise.id,
      previousResponsibleUserId: null,
      nextResponsibleUserId: responsibleUserId,
      previousCollaboratorUserIds: [],
      nextCollaboratorUserIds: enterprise.collaboratorUserIds,
      actorUserId,
      reason: '历史服务授权迁移',
      effectiveAt,
      createdAt: now()
    });
    enterprise.operationVersion = Number.isInteger(Number(enterprise.operationVersion))
      ? Number(enterprise.operationVersion) + 1
      : 1;
  });
  normalized.userEnterpriseAccess = normalized.userEnterpriseAccess.filter((grant) => {
    const user = normalizedUserById.get(grant.userId);
    const enterprise = normalized.enterprises.find((item) => item.id === grant.enterpriseId);
    if (!user || !enterprise || enterprise.organizationId !== grant.organizationId) return false;
    if (user.roles?.includes(ROLES.SYSTEM_ADMIN)) return false;
    if (user.role === 'customer') return user.enterpriseId === enterprise.id;
    if (user.roles?.includes(ROLES.ORGANIZATION_ADMIN)) return true;
    if (user.roles?.includes(ROLES.FINANCE_OPERATOR)) {
      return enterprise.responsibleUserId === user.id || enterprise.collaboratorUserIds?.includes(user.id);
    }
    return true;
  });
  normalized.users.forEach((user) => {
    const isOrganizationAdmin = user.roles?.includes(ROLES.ORGANIZATION_ADMIN)
      && !user.roles?.includes(ROLES.SYSTEM_ADMIN);
    const enterpriseIds = user.role === 'customer'
      ? [user.enterpriseId || defaultEnterpriseId]
      : isOrganizationAdmin
        ? normalized.enterprises
          .filter((enterprise) => enterprise.organizationId === user.organizationId)
          .map((enterprise) => enterprise.id)
        : normalized.enterprises
          .filter((enterprise) => enterprise.organizationId === user.organizationId
            && (enterprise.responsibleUserId === user.id
              || enterprise.collaboratorUserIds?.includes(user.id)))
          .map((enterprise) => enterprise.id);
    enterpriseIds.forEach((enterpriseId) => {
      const enterprise = normalized.enterprises.find((item) => item.id === enterpriseId);
      const accessLevel = user.role === 'customer'
        ? 'write'
        : isOrganizationAdmin
          ? 'admin'
          : enterprise?.responsibleUserId === user.id
            ? 'write'
            : 'read';
      const existing = normalized.userEnterpriseAccess.find((grant) => {
        return grant.organizationId === user.organizationId
          && grant.userId === user.id
          && grant.enterpriseId === enterpriseId;
      });
      if (!existing) {
        normalized.userEnterpriseAccess.push({
          id: `access_${user.id}_${enterpriseId}`,
          organizationId: user.organizationId,
          userId: user.id,
          enterpriseId,
          accessLevel,
          createdBy: normalized.users.find((candidate) => {
            return candidate.role === 'admin' && candidate.organizationId === user.organizationId;
          })?.id || user.id,
          createdAt: now()
        });
      } else if (accessLevel === 'write' && ['read', 'review'].includes(existing.accessLevel)) {
        existing.accessLevel = 'write';
      }
    });
  });
  normalized.sessions = Array.isArray(normalized.sessions) ? normalized.sessions : [];
  normalized.invoices = Array.isArray(normalized.invoices) ? normalized.invoices : [];
  normalized.tickets = Array.isArray(normalized.tickets) ? normalized.tickets : [];
  normalized.ticketEvents = Array.isArray(normalized.ticketEvents) ? normalized.ticketEvents : [];
  normalized.toolCalls = Array.isArray(normalized.toolCalls) ? normalized.toolCalls : [];
  normalized.qualityReports = Array.isArray(normalized.qualityReports) ? normalized.qualityReports : [];
  normalized.pendingKnowledge = Array.isArray(normalized.pendingKnowledge) ? normalized.pendingKnowledge : [];
  normalized.policyUpdateTasks = Array.isArray(normalized.policyUpdateTasks) ? normalized.policyUpdateTasks : [];
  normalized.userMemories = normalized.userMemories && typeof normalized.userMemories === 'object' ? normalized.userMemories : {};
  normalized.approvals = Array.isArray(normalized.approvals) ? normalized.approvals : [];
  normalized.approvalEvents = Array.isArray(normalized.approvalEvents) ? normalized.approvalEvents : [];
  normalized.approvalExecutionAttempts = Array.isArray(normalized.approvalExecutionAttempts)
    ? normalized.approvalExecutionAttempts
    : [];
  normalized.declarations = Array.isArray(normalized.declarations) ? normalized.declarations : [];
  normalized.businessExecutionAttempts = Array.isArray(normalized.businessExecutionAttempts)
    ? normalized.businessExecutionAttempts
    : [];
  normalized.executionAttemptEvents = Array.isArray(normalized.executionAttemptEvents)
    ? normalized.executionAttemptEvents
    : [];
  normalized.calculationAttempts = Array.isArray(normalized.calculationAttempts)
    ? normalized.calculationAttempts
    : [];
  normalized.memoryEvents = Array.isArray(normalized.memoryEvents) ? normalized.memoryEvents : [];
  normalized.bookkeepingDocuments = Array.isArray(normalized.bookkeepingDocuments) ? normalized.bookkeepingDocuments : [];
  normalized.bookkeepingOcrResults = Array.isArray(normalized.bookkeepingOcrResults) ? normalized.bookkeepingOcrResults : [];
  normalized.voucherDrafts = Array.isArray(normalized.voucherDrafts) ? normalized.voucherDrafts : [];
  normalized.voucherDraftEvents = Array.isArray(normalized.voucherDraftEvents) ? normalized.voucherDraftEvents : [];
  normalized.bookkeepingPeriodClosings = Array.isArray(normalized.bookkeepingPeriodClosings) ? normalized.bookkeepingPeriodClosings : [];
  normalized.taxTasks = Array.isArray(normalized.taxTasks) ? normalized.taxTasks : [];
  const persistedT80Executions = normalized.taxTasks
    .map((task) => task.t80Execution)
    .filter(Boolean);
  const standaloneT80Executions = (
    Array.isArray(normalized.t80WorkflowExecutions)
      ? normalized.t80WorkflowExecutions
      : []
  ).filter((execution) => !persistedT80Executions.some((item) => item.id === execution.id));
  normalized.t80WorkflowExecutions = [
    ...persistedT80Executions,
    ...standaloneT80Executions
  ];
  normalized.taxTaskEvents = Array.isArray(normalized.taxTaskEvents) ? normalized.taxTaskEvents : [];
  normalized.taskQueueJobs = Array.isArray(normalized.taskQueueJobs) ? normalized.taskQueueJobs : [];
  normalized.platformPlans = Array.isArray(normalized.platformPlans) ? normalized.platformPlans : [];
  normalized.tenantPlanBindings = Array.isArray(normalized.tenantPlanBindings) ? normalized.tenantPlanBindings : [];
  normalized.tenantCreditPeriods = Array.isArray(normalized.tenantCreditPeriods) ? normalized.tenantCreditPeriods : [];
  normalized.tenantCreditBatches = Array.isArray(normalized.tenantCreditBatches) ? normalized.tenantCreditBatches : [];
  normalized.tenantCreditUserLimits = Array.isArray(normalized.tenantCreditUserLimits) ? normalized.tenantCreditUserLimits : [];
  normalized.tenantCreditReservations = Array.isArray(normalized.tenantCreditReservations) ? normalized.tenantCreditReservations : [];
  normalized.tenantCreditLedger = Array.isArray(normalized.tenantCreditLedger) ? normalized.tenantCreditLedger : [];
  normalized.externalProviderCostRecords = Array.isArray(normalized.externalProviderCostRecords)
    ? normalized.externalProviderCostRecords
    : [];
  normalized.tenantBranding = Array.isArray(normalized.tenantBranding) ? normalized.tenantBranding : [];
  normalized.tenantAgentConfigs = Array.isArray(normalized.tenantAgentConfigs) ? normalized.tenantAgentConfigs : [];
  normalized.platformBillingRecords = Array.isArray(normalized.platformBillingRecords)
    ? normalized.platformBillingRecords
    : [];
  normalized.platformImportJobs = Array.isArray(normalized.platformImportJobs) ? normalized.platformImportJobs : [];
  normalized.businessCases = Array.isArray(normalized.businessCases) ? normalized.businessCases : [];
  normalized.businessCaseEvents = Array.isArray(normalized.businessCaseEvents)
    ? normalized.businessCaseEvents
    : [];
  normalized.businessObjects = Array.isArray(normalized.businessObjects) ? normalized.businessObjects : [];
  normalized.businessObjectEvents = Array.isArray(normalized.businessObjectEvents)
    ? normalized.businessObjectEvents
    : [];
  normalized.businessInsights = Array.isArray(normalized.businessInsights) ? normalized.businessInsights : [];
  normalized.businessAlerts = Array.isArray(normalized.businessAlerts) ? normalized.businessAlerts : [];
  normalized.onboardingEvents = Array.isArray(normalized.onboardingEvents) ? normalized.onboardingEvents : [];
  normalized.domainEvents = Array.isArray(normalized.domainEvents) ? normalized.domainEvents : [];
  normalized.alerts = Array.isArray(normalized.alerts) ? normalized.alerts : [];
  normalized.alertEvents = Array.isArray(normalized.alertEvents) ? normalized.alertEvents : [];
  normalized.vendorCallbacks = Array.isArray(normalized.vendorCallbacks) ? normalized.vendorCallbacks : [];
  normalized.vendorCallbackNonces = Array.isArray(normalized.vendorCallbackNonces)
    ? normalized.vendorCallbackNonces
    : [];
  normalized.reconciliationRecords = Array.isArray(normalized.reconciliationRecords)
    ? normalized.reconciliationRecords
    : [];
  normalized.executionEvidenceRecords = Array.isArray(normalized.executionEvidenceRecords)
    ? normalized.executionEvidenceRecords
    : [];
  normalized.idempotencyRecords = Array.isArray(normalized.idempotencyRecords) ? normalized.idempotencyRecords : [];
  normalized.efficiencyEvents = Array.isArray(normalized.efficiencyEvents) ? normalized.efficiencyEvents : [];
  normalized.authSessions = Array.isArray(normalized.authSessions)
    ? normalized.authSessions.filter((session) => new Date(session.expiresAt || 0).getTime() > Date.now())
    : [];
  normalized.authLoginAttempts = Array.isArray(normalized.authLoginAttempts)
    ? normalized.authLoginAttempts
    : [];
  normalized.authSessions.forEach((session) => {
    if (session.token && !session.tokenHash) {
      session.tokenHash = hashAuthToken(session.token);
      delete session.token;
    }
  });
  normalized.settings = normalizeSettings(normalized.settings);
  normalized.knowledgeSources = Array.isArray(normalized.knowledgeSources)
    ? normalized.knowledgeSources
    : [];
  normalized.knowledgeSourceVersions = Array.isArray(normalized.knowledgeSourceVersions)
    ? normalized.knowledgeSourceVersions
    : [];
  normalized.knowledgeReferences = Array.isArray(normalized.knowledgeReferences)
    ? normalized.knowledgeReferences
    : [];
  normalized.knowledgeBase = Array.isArray(normalized.knowledgeBase) && normalized.knowledgeBase.length
    ? normalized.knowledgeBase
    : defaultKnowledgeBase;
  const knowledgeIds = new Set(normalized.knowledgeBase.map((entry) => entry.id));
  defaultKnowledgeBase.forEach((entry) => {
    if (!knowledgeIds.has(entry.id)) {
      normalized.knowledgeBase.unshift(entry);
      return;
    }
    const existing = normalized.knowledgeBase.find((item) => item.id === entry.id);
    existing.keywords = Array.from(new Set([...(entry.keywords || []), ...(existing.keywords || [])]));
    existing.source = existing.source || entry.source;
    existing.confidence = Math.max(Number(existing.confidence || 0), Number(entry.confidence || 0));
  });
  normalized.auditLogs = (Array.isArray(normalized.auditLogs) ? normalized.auditLogs : []).map((log) => {
    const actor = normalized.users.find((user) => user.id === log.actorId);
    return {
      ...log,
      tenantId: log.tenantId || actor?.tenantId || defaultTenantId,
      detail: sanitizeAuditDetail(log.detail)
    };
  });

  normalized.sessions.forEach((session) => {
    session.customerUserId = session.customerUserId || 'user_customer_yunfan';
    session.tenantId = session.tenantId || normalized.users.find((user) => user.id === session.customerUserId)?.tenantId || defaultTenantId;
    session.organizationId = session.organizationId || session.tenantId;
    session.enterpriseId = session.enterpriseId
      || normalized.users.find((user) => user.id === session.customerUserId)?.enterpriseId
      || defaultEnterpriseId;
    session.customer = session.customer || { name: '企业用户', company: '示例企业' };
  });
  normalized.invoices.forEach((invoice) => {
    invoice.customerUserId = invoice.customerUserId || findSession(normalized, invoice.sessionId)?.customerUserId || 'user_customer_yunfan';
    invoice.tenantId = invoice.tenantId || findSession(normalized, invoice.sessionId)?.tenantId || defaultTenantId;
    invoice.organizationId = invoice.organizationId || invoice.tenantId;
    invoice.enterpriseId = invoice.enterpriseId || findSession(normalized, invoice.sessionId)?.enterpriseId || defaultEnterpriseId;
  });
  normalized.tickets.forEach((ticket) => {
    ticket.customerUserId = ticket.customerUserId || findSession(normalized, ticket.sessionId)?.customerUserId || 'user_customer_yunfan';
    ticket.tenantId = ticket.tenantId || findSession(normalized, ticket.sessionId)?.tenantId || defaultTenantId;
    ticket.organizationId = ticket.organizationId || ticket.tenantId;
    ticket.enterpriseId = ticket.enterpriseId || findSession(normalized, ticket.sessionId)?.enterpriseId || defaultEnterpriseId;
  });
  normalized.qualityReports.forEach((report) => {
    report.customerUserId = report.customerUserId || findSession(normalized, report.sessionId)?.customerUserId || 'user_customer_yunfan';
    report.tenantId = report.tenantId || findSession(normalized, report.sessionId)?.tenantId || defaultTenantId;
    report.organizationId = report.organizationId || report.tenantId;
    report.enterpriseId = report.enterpriseId || findSession(normalized, report.sessionId)?.enterpriseId || defaultEnterpriseId;
  });
  normalized.toolCalls.forEach((call) => {
    call.tenantId = call.tenantId || findSession(normalized, call.sessionId)?.tenantId || defaultTenantId;
  });
  ensureMonthlyPolicyTasks(normalized);

  if (!normalized.sessions.length) {
    const seeded = createInitialStore();
    normalized.sessions = seeded.sessions;
  }
  return normalized;
}

export function login(store, payload) {
  const username = String(payload.username || '').trim();
  const password = String(payload.password || '').trim();
  const candidate = store.users.find((item) => item.username === username);
  const eligible = Boolean(candidate
    && candidate.status !== 'disabled'
    && candidate.approvalStatus !== 'pending'
    && candidate.approvalStatus !== 'rejected');
  const passwordMatches = verifyPassword(password, eligible ? candidate : { passwordHash: dummyLoginPasswordHash });
  if (!eligible || !passwordMatches) return { ok: false, error: '账号或密码不正确' };
  const user = candidate;
  if (!String(user.passwordHash || '').startsWith('pbkdf2$')) {
    user.passwordHash = hashPassword(password);
    user.passwordChangedAt = now();
  }
  user.mustChangePassword = false;
  user.security = {
    ...projectSecurityMetadata(user),
    mustChangePassword: false
  };
  const auth = createAuthSession(store, user.id);
  const publicUser = {
    ...withoutPassword(user),
    mfaEnrollmentRequired: false,
    token: auth.token,
    tokenExpiresAt: auth.expiresAt
  };
  appendAuditLog(store, user, 'login', `${user.roleLabel}登录`);
  return { ok: true, user: publicUser };
}

export function changePassword(store, payload) {
  const actor = getActor(store, payload.actorId);
  if (!actor) return { ok: false, error: 'UNAUTHORIZED' };
  const newPassword = String(payload.newPassword || payload.password || '').trim();
  const confirmPassword = String(payload.confirmPassword || payload.passwordConfirm || newPassword).trim();
  const validation = validateUserPassword(newPassword, {
    username: actor.username,
    label: actor.roles?.some((role) => [ROLES.SYSTEM_ADMIN, ROLES.ORGANIZATION_ADMIN].includes(role))
      ? '管理员密码'
      : '新密码'
  });
  if (!validation.ok) return validation;
  if (newPassword !== confirmPassword) return { ok: false, error: '两次输入的新密码不一致' };
  actor.passwordHash = hashPassword(newPassword);
  actor.passwordChangedAt = now();
  actor.mustChangePassword = false;
  actor.security = buildSecurityMetadata(actor, {
    passwordPolicyVersion: CURRENT_PASSWORD_POLICY_VERSION,
    mustChangePassword: false
  }).security;
  actor.updatedAt = now();
  store.authSessions = (store.authSessions || []).filter((session) => session.actorId !== actor.id);
  const auth = createAuthSession(store, actor.id);
  appendAuditLog(store, actor, 'auth:change_password', '用户完成首次改密');
  return {
    ok: true,
    user: {
      ...withoutPassword(actor),
      mfaEnrollmentRequired: false,
      token: auth.token,
      tokenExpiresAt: auth.expiresAt
    }
  };
}

export function getActor(store, actorId) {
  return store.users.find((item) => item.id === actorId);
}

export function validateAuthToken(store, actorId, token) {
  const authenticated = validateAuthSession(store, actorId, token);
  return authenticated?.session?.authenticationLevel === 'mfa_pending' ? null : authenticated?.actor || null;
}

export function setupMfa(store, payload) {
  return { ok: false, error: 'MFA_NOT_AVAILABLE' };
}

export function enableMfa(store, payload) {
  return { ok: false, error: 'MFA_NOT_AVAILABLE' };
}

export function verifyMfaLogin(store, payload) {
  return { ok: false, error: 'MFA_NOT_AVAILABLE' };
}

export function validateAuthSession(store, actorId, token) {
  const value = String(token || '').replace(/^Bearer\s+/i, '').trim();
  if (!value) return null;
  store.authSessions = Array.isArray(store.authSessions) ? store.authSessions : [];
  const tokenHash = hashAuthToken(value);
  const session = store.authSessions.find((item) => {
    const actorMatches = !actorId || item.actorId === actorId;
    return actorMatches && (item.tokenHash === tokenHash || item.token === value);
  });
  if (!session) return null;
  if (new Date(session.expiresAt || 0).getTime() <= Date.now()) return null;
  const actor = getActor(store, session.actorId);
  return buildTrustedAccessContext(store, actor, session.id) ? { actor, session } : null;
}

export function logout(store, actorId, token) {
  const value = String(token || '').replace(/^Bearer\s+/i, '').trim();
  const tokenHash = hashAuthToken(value);
  store.authSessions = (store.authSessions || []).filter((session) => {
    return !(session.actorId === actorId && (session.tokenHash === tokenHash || session.token === value));
  });
  appendAuditLog(store, getActor(store, actorId), 'logout', '撤销当前登录会话');
  return { ok: true };
}

export function publicStoreForUser(store, actorId) {
  const actor = store.users.find((item) => item.id === actorId);
  if (!actor) return null;
  const isCustomer = actor.role === 'customer';
  const context = buildTrustedAccessContext(store, actor);
  if (!context) return null;
  const isSystemAdmin = context.roles.includes(ROLES.SYSTEM_ADMIN);
  const sameTenant = (item) => (item.organizationId || item.tenantId || defaultTenantId) === context.organizationId;
  const allowedEnterprise = (item) => {
    const enterpriseId = item.enterpriseId || findSession(store, item.sessionId)?.enterpriseId;
    return enterpriseId ? context.allowedEnterpriseIds.includes(enterpriseId) : sameTenant(item);
  };
  const allowSession = (session) => sameTenant(session)
    && allowedEnterprise(session)
    && (!isCustomer || session.customerUserId === actor.id);
  const allowedSessionIds = new Set(store.sessions.filter(allowSession).map((session) => session.id));
  const allowedBySession = (item) => sameTenant(item)
    && allowedEnterprise(item)
    && (!isCustomer || allowedSessionIds.has(item.sessionId));

  return {
    currentUser: withoutPassword(actor),
    organizations: store.organizations.filter((organization) => organization.id === context.organizationId),
    enterprises: store.enterprises.filter((enterprise) => {
      return enterprise.organizationId === context.organizationId
        && context.allowedEnterpriseIds.includes(enterprise.id);
    }),
    users: (isCustomer
      ? store.users.filter((user) => user.id === actor.id)
      : store.users.filter(sameTenant).filter((user) => {
        return isSystemAdmin || !user.roles?.includes(ROLES.SYSTEM_ADMIN);
      })).map(withoutPassword),
    sessions: store.sessions.filter(allowSession),
    invoices: store.invoices
      .filter(allowedBySession)
      .map((invoice) => (isCustomer ? customerInvoiceProjection(invoice) : invoice)),
    tickets: store.tickets.filter(allowedBySession),
    toolCalls: isCustomer ? [] : store.toolCalls.filter((call) => sameTenant(call) && allowedEnterprise(call)),
    qualityReports: isCustomer ? [] : store.qualityReports.filter(allowedBySession),
    approvals: isCustomer ? [] : store.approvals.filter((approval) => {
      return approval.organizationId === context.organizationId
        && context.allowedEnterpriseIds.includes(approval.enterpriseId);
    }),
    declarations: isCustomer ? [] : (store.declarations || []).filter((item) => {
      return item.organizationId === context.organizationId
        && context.allowedEnterpriseIds.includes(item.enterpriseId)
        && (!isCustomer || item.createdBy === actor.id);
    }),
    businessExecutionAttempts: isCustomer ? [] : (store.businessExecutionAttempts || []).filter((item) => {
      return item.organizationId === context.organizationId
        && context.allowedEnterpriseIds.includes(item.enterpriseId);
    }),
    executionAttemptEvents: isCustomer ? [] : (store.executionAttemptEvents || []).filter((item) => {
      return item.organizationId === context.organizationId
        && context.allowedEnterpriseIds.includes(item.enterpriseId);
    }),
    calculationAttempts: isCustomer ? [] : (store.calculationAttempts || []).filter((item) => {
      return item.organizationId === context.organizationId
        && context.allowedEnterpriseIds.includes(item.enterpriseId);
    }),
    memoryEvents: isCustomer ? [] : (store.memoryEvents || []).filter((item) => {
      return item.organizationId === context.organizationId
        && context.allowedEnterpriseIds.includes(item.enterpriseId);
    }),
    bookkeepingDocuments: isCustomer ? [] : (store.bookkeepingDocuments || []).filter((item) => {
      return item.organizationId === context.organizationId
        && context.allowedEnterpriseIds.includes(item.enterpriseId);
    }),
    bookkeepingOcrResults: isCustomer ? [] : (store.bookkeepingOcrResults || []).filter((item) => {
      return item.organizationId === context.organizationId
        && context.allowedEnterpriseIds.includes(item.enterpriseId);
    }),
    voucherDrafts: isCustomer ? [] : (store.voucherDrafts || []).filter((item) => {
      return item.organizationId === context.organizationId
        && context.allowedEnterpriseIds.includes(item.enterpriseId);
    }),
    voucherDraftEvents: isCustomer ? [] : (store.voucherDraftEvents || []).filter((item) => {
      return item.organizationId === context.organizationId
        && context.allowedEnterpriseIds.includes(item.enterpriseId);
    }),
    bookkeepingPeriodClosings: isCustomer ? [] : (store.bookkeepingPeriodClosings || []).filter((item) => {
      return item.organizationId === context.organizationId
        && context.allowedEnterpriseIds.includes(item.enterpriseId);
    }),
    taxTasks: isCustomer ? [] : (store.taxTasks || []).filter((item) => {
      return item.organizationId === context.organizationId
        && context.allowedEnterpriseIds.includes(item.enterpriseId);
    }),
    t80WorkflowExecutions: isCustomer ? [] : (store.t80WorkflowExecutions || []).filter((item) => {
      return item.organizationId === context.organizationId
        && context.allowedEnterpriseIds.includes(item.enterpriseId);
    }),
    taxTaskEvents: isCustomer ? [] : (store.taxTaskEvents || []).filter((item) => {
      return item.organizationId === context.organizationId
        && context.allowedEnterpriseIds.includes(item.enterpriseId);
    }),
    taskQueueJobs: isCustomer ? [] : (store.taskQueueJobs || []).filter((item) => {
      return item.organizationId === context.organizationId
        && (!item.enterpriseId || context.allowedEnterpriseIds.includes(item.enterpriseId));
    }),
    businessCases: (store.businessCases || []).filter((item) => {
      return item.organizationId === context.organizationId
        && context.allowedEnterpriseIds.includes(item.enterpriseId);
    }).map((item) => isCustomer ? customerBusinessCaseProjection(store, item) : item),
    businessCaseEvents: isCustomer ? [] : (store.businessCaseEvents || []).filter((item) => {
      return item.organizationId === context.organizationId
        && context.allowedEnterpriseIds.includes(item.enterpriseId);
    }),
    businessObjects: (store.businessObjects || []).filter((item) => {
      return item.organizationId === context.organizationId
        && context.allowedEnterpriseIds.includes(item.enterpriseId);
    }).map((item) => isCustomer ? customerBusinessObjectProjection(item) : item),
    businessObjectEvents: (store.businessObjectEvents || []).filter((item) => {
      return item.organizationId === context.organizationId
        && context.allowedEnterpriseIds.includes(item.enterpriseId);
    }).map((item) => isCustomer ? customerBusinessObjectEventProjection(item) : item),
    executionEvidenceRecords: (store.executionEvidenceRecords || [])
      .filter((item) => {
        return item.organizationId === context.organizationId
          && context.allowedEnterpriseIds.includes(item.enterpriseId)
          && (!isCustomer || item.reviewStatus === 'approved');
      })
      .map((item) => isCustomer
        ? {
            ...item,
            receiptFileRefs: [],
            receiptSummary: sanitizeCustomerReceiptSummary(item.receiptSummary)
          }
        : item),
    businessInsights: isCustomer ? [] : (store.businessInsights || []).filter((item) => {
      return item.organizationId === context.organizationId
        && context.allowedEnterpriseIds.includes(item.enterpriseId);
    }),
    businessAlerts: isCustomer ? [] : (store.businessAlerts || []).filter((item) => {
      return item.organizationId === context.organizationId
        && context.allowedEnterpriseIds.includes(item.enterpriseId);
    }),
    onboardingEvents: isCustomer ? [] : (store.onboardingEvents || []).filter((item) => {
      return item.organizationId === context.organizationId
        && context.allowedEnterpriseIds.includes(item.enterpriseId);
    }),
    domainEvents: isCustomer ? [] : (store.domainEvents || []).filter((item) => {
      return item.organizationId === context.organizationId
        && context.allowedEnterpriseIds.includes(item.enterpriseId);
    }),
    alerts: isCustomer ? [] : (store.alerts || []).filter((item) => {
      return item.organizationId === context.organizationId;
    }),
    alertEvents: isCustomer ? [] : (store.alertEvents || []).filter((item) => {
      return item.organizationId === context.organizationId;
    }),
    vendorCallbacks: isCustomer ? [] : (store.vendorCallbacks || []).filter((item) => {
      return item.organizationId === context.organizationId
        && context.allowedEnterpriseIds.includes(item.enterpriseId);
    }),
    reconciliationRecords: isCustomer ? [] : (store.reconciliationRecords || []).filter((item) => {
      return item.organizationId === context.organizationId
        && context.allowedEnterpriseIds.includes(item.enterpriseId);
    }),
    efficiencyEvents: isCustomer ? [] : (store.efficiencyEvents || []).filter((item) => {
      return item.organizationId === context.organizationId
        && (!item.enterpriseId || context.allowedEnterpriseIds.includes(item.enterpriseId));
    }),
    approvalEvents: isCustomer ? [] : store.approvalEvents.filter((event) => {
      return event.organizationId === context.organizationId
        && context.allowedEnterpriseIds.includes(event.enterpriseId);
    }),
    pendingKnowledge: isCustomer ? [] : store.pendingKnowledge.filter((item) => !item.tenantId || sameTenant(item)),
    policyUpdateTasks: isCustomer ? [] : store.policyUpdateTasks.filter(sameTenant),
    settings: publicSettingsForRole(store.settings, actor.role, actor.organizationId || actor.tenantId),
    knowledgeBase: store.knowledgeBase.filter((entry) => !entry.tenantId || entry.scope === 'global' || sameTenant(entry)),
    memoryProfile: isCustomer ? getMemoryProfile(store, actor.id) : null,
    auditLogs: isCustomer
      ? []
      : store.auditLogs.filter((log) => {
        const logActor = store.users.find((user) => user.id === log.actorId);
        return (log.tenantId || logActor?.tenantId || defaultTenantId) === actor.tenantId;
      }).map((log) => ({ ...log, detail: sanitizeAuditDetail(log.detail) })),
    readiness: isCustomer ? null : getReadinessReport(store)
  };
}

function customerInvoiceProjection(invoice) {
  const reviews = invoice?.supplementAttachmentReviews;
  if (!reviews || typeof reviews !== 'object' || Array.isArray(reviews)) return invoice;
  return {
    ...invoice,
    supplementAttachmentReviews: Object.fromEntries(
      Object.entries(reviews).map(([attachmentId, review]) => {
        const { reviewedBy: _reviewedBy, ...customerReview } = review || {};
        return [attachmentId, customerReview];
      })
    )
  };
}

export function publicSettings(store) {
  return { settings: publicSettingsForRole(store?.settings, 'public') };
}

export function getReadinessReport(store, options = {}) {
  const normalized = normalizeStore(store);
  const settings = normalizeSettings(normalized.settings);
  const productionReadinessRequired = isProductionReadinessRequired(options.env || process.env);
  const storageDriver = String(options.storageDriver || process.env.STORAGE_DRIVER || 'sqlite').toLowerCase();
  const storageHealth = options.storageHealth || null;
  const modelProbe = options.modelProbe || null;
  const modelProbeFresh = Boolean(modelProbe?.checkedAt)
    && Date.now() - new Date(modelProbe.checkedAt).getTime() < 10 * 60 * 1000;
  const modelProbeReady = Boolean(modelProbe?.ok && modelProbeFresh);
  const externalCapabilityPolicy = getExternalCapabilityPolicy(options.env || process.env);
  const externalCapabilities = getExternalCapabilityStatuses(options.env || process.env).map((capability) => {
    if (capability.capability !== 'model' || !modelProbeReady) return capability;
    return normalizeCapabilityPolicyStatus({
      ...capability,
      productionReady: true,
      reason: 'PROVIDER_VALIDATED'
    }, capability.classification);
  });
  const modelCapability = externalCapabilities.find((capability) => capability.capability === 'model');
  const deferredModelDisabled = externalCapabilityPolicy === 'deferred' && !modelCapability?.providerConfigured;
  const currentMonth = currentPolicyMonth();
  const enabledChannels = Array.isArray(settings.customerPortal.enabledChannels)
    ? settings.customerPortal.enabledChannels
    : ['web'];
  const defaultPasswordUsers = normalized.users.filter(isDefaultTestPassword);
  const hasMonthlyPolicy = normalized.knowledgeBase.some((entry) => {
    return entry.documentMeta?.month === currentMonth || String(entry.source || '').includes(currentMonth);
  });
  const policyDocs = normalized.knowledgeBase.filter((entry) => {
    return /政策|社保|公积金|税率|增值税|个税|申报/.test(`${entry.title || ''}${entry.source || ''}${(entry.keywords || []).join('')}`);
  });
  const searchConfig = settings.integrations?.searchApi || {};
  const searchLastTest = searchConfig.lastTest || {};
  const searchTestFresh = searchLastTest.ok
    && Date.now() - new Date(searchLastTest.testedAt || 0).getTime() < 30 * 24 * 60 * 60 * 1000;
  const readinessEnv = options.env || process.env;
  const environmentSearchConfigured = Boolean(
    readinessEnv.SEARCH_API_URL
    || readinessEnv.BRAVE_SEARCH_API_KEY
    || readinessEnv.BOCHA_SEARCH_API_KEY
  );
  const searchExecutionEnabled = String(
    readinessEnv.SEARCH_EXECUTION_ENABLED || ''
  ).toLowerCase() === 'true';
  const searchConfigured = Boolean(
    environmentSearchConfigured
    || searchConfig.provider === 'official'
    || (searchConfig.provider === 'custom' && searchConfig.customUrl)
    || (searchConfig.provider === 'brave' && searchConfig.braveApiKey)
  );

  const productionIssues = productionEnvironmentIssues(options.env || process.env);
  const checks = [
    {
      id: 'production_env',
      group: '安全与运维',
      label: '生产必需环境变量',
      status: productionIssues.length ? 'block' : productionReadinessRequired ? 'pass' : 'warn',
      detail: productionIssues.length
        ? `生产环境变量缺失或不安全：${productionIssues.length} 项。真实值必须由服务器环境或密钥管理注入，不进入仓库。`
        : productionReadinessRequired
          ? '生产必需环境变量已配置，未在接口中回显任何真实值。'
          : '非生产模式未启用生产硬门槛；灰度部署需设置 NODE_ENV=production 或 PRODUCTION_READINESS_REQUIRED=true。',
      actionLabel: '查看生产 env 清单',
      page: 'management_config',
      subConfig: '系统配置'
    },
    {
      id: 'postgres_storage',
      group: '安全与运维',
      label: 'Postgres 生产存储',
      status: productionReadinessRequired
        ? storageDriver === 'postgres' && storageHealth?.ok ? 'pass' : 'block'
        : storageDriver === 'postgres' && storageHealth?.ok ? 'pass' : 'warn',
      detail: storageDriver === 'postgres' && storageHealth?.ok
        ? 'Postgres/pgvector 存储可达，已通过迁移健康检查。'
        : productionReadinessRequired
          ? '生产灰度必须使用 STORAGE_DRIVER=postgres，且 Postgres/pgvector 健康检查可达。'
          : '当前未处于生产硬门槛模式；本地可使用 SQLite，灰度必须切换 Postgres。',
      actionLabel: '查看运维配置',
      page: 'management_config',
      subConfig: '运维与备份'
    },
    {
      id: 'model_gateway',
      group: 'AI 服务',
      label: 'DeepSeek 模型可用性',
      status: modelProbeReady
        ? 'pass'
        : productionReadinessRequired && !deferredModelDisabled ? 'block' : 'warn',
      detail: modelProbeReady
        ? `模型 ${modelProbe.model} 已通过最小真实请求，耗时 ${Number(modelProbe.latencyMs || 0)}ms。`
        : deferredModelDisabled
          ? '模型 Provider 已按延期策略禁用；AI 入口必须转人工，启用前必须完成真实探针。'
        : modelProbe?.error
          ? `模型探针未通过：${modelProbe.error}。系统必须转人工，不能标记 AI 已完成。`
          : '尚未完成模型真实请求探针，不能仅凭环境变量判定 AI 可用。',
      actionLabel: '运行模型探针',
      page: 'platform_ai',
      subConfig: '模型可用性'
    },
    {
      id: 'external_capability_interfaces',
      group: '外部能力',
      label: '外部 Provider 接口状态',
      status: externalCapabilities.every((item) => item.productionReady) ? 'pass' : 'warn',
      detail: `已配置 ${externalCapabilities.filter((item) => item.configured).length}/${externalCapabilities.length} 类外部能力接口；未完成真实配置和验收的能力保持降级或人工处理。`,
      actionLabel: '查看外部能力配置',
      page: 'management_config',
      subConfig: '外部能力',
      capabilities: externalCapabilities
    },
    {
      id: 'initial_credentials',
      group: '安全与运维',
      label: '生产初始密码',
      status: process.env.CUSTOMER_INITIAL_PASSWORD && process.env.SERVICE_INITIAL_PASSWORD && process.env.ADMIN_INITIAL_PASSWORD ? 'pass' : 'warn',
      detail: process.env.CUSTOMER_INITIAL_PASSWORD && process.env.SERVICE_INITIAL_PASSWORD && process.env.ADMIN_INITIAL_PASSWORD
        ? '三类角色初始密码由本地安全环境变量提供。'
        : '未配置本地初始密码；新建数据将使用不可预测的进程随机密码。',
      actionLabel: '进入组织权限',
      page: 'management_org',
      subConfig: '成员'
    },
    {
      id: 'customer_ai',
      group: '客户入口',
      label: '企业端 AI 客服配置',
      status: settings.customerPortal.assistantName && settings.customerEntry.title ? 'pass' : 'warn',
      detail: '已支持自定义入口名称、AI 名称、头像图片和欢迎语。',
      actionLabel: '进入 AI 客服配置',
      page: 'management_config',
      subConfig: '企业客户AI客服配置'
    },
    {
      id: 'channels',
      group: '客户入口',
      label: '客户接入平台',
      status: enabledChannels.includes('web') ? 'pass' : 'block',
      detail: `当前启用：${enabledChannels.map(channelLabel).join('、') || '未启用'}。第三方平台在后台按客户情况选择接入。`,
      actionLabel: '配置接入平台',
      page: 'management_config',
      subConfig: '企业客户AI客服配置'
    },
    {
      id: 'knowledge',
      group: '知识库',
      label: '基础 FAQ 与知识库',
      status: normalized.knowledgeBase.length >= 20 ? 'pass' : 'warn',
      detail: `当前 ${normalized.knowledgeBase.length} 条知识。建议上线前导入高频 FAQ、SOP 和企业专属资料。`,
      actionLabel: '上传知识库文档',
      page: 'knowledge'
    },
    {
      id: 'policy_monthly',
      group: '知识库',
      label: '政策知识库自然月更新',
      status: hasMonthlyPolicy ? 'pass' : 'warn',
      detail: hasMonthlyPolicy ? `已存在 ${currentMonth} 自然月政策配置。` : `缺少 ${currentMonth} 政策文件或更新任务。`,
      actionLabel: '维护政策知识库',
      page: 'knowledge',
      knowledgeType: 'policy'
    },
    {
      id: 'policy_coverage',
      group: '知识库',
      label: '政策覆盖范围',
      status: policyDocs.length >= 8 ? 'pass' : 'warn',
      detail: `已识别 ${policyDocs.length} 条政策类知识，需覆盖社保、公积金、个税、增值税、申报期限和发票规则。`,
      actionLabel: '补充政策文档',
      page: 'knowledge',
      knowledgeType: 'policy'
    },
    {
      id: 'search_api',
      group: '外部接口',
      label: '稳定搜索 API',
      status: searchConfigured && searchExecutionEnabled && searchTestFresh ? 'pass' : 'warn',
      detail: !searchConfigured
        ? '当前未配置后台搜索 API 或环境变量，政策联网检索仍为演示兜底。'
        : !searchExecutionEnabled
          ? '搜索服务真实调用保持安全停用，配置不会触发联网请求。'
          : searchTestFresh
            ? `搜索 API 最近测试成功：${searchLastTest.testedAt}。`
            : environmentSearchConfigured
              ? '搜索 API 已通过环境变量配置，但尚未完成人工连通性验证。'
              : '搜索 API 已填写但尚未完成连通性测试，不能视为可用。',
      actionLabel: '查看 API 配置',
      page: 'management_config',
      subConfig: 'API配置'
    },
    {
      id: 'calculation_engine',
      group: '业务引擎',
      label: '财税计算引擎',
      status: 'pass',
      detail: '已内置社保、公积金、个税、增值税、企业所得税和服务费测算路由；正式上线需替换为真实政策规则。',
      actionLabel: '查看工具配置',
      page: 'management_config',
      subConfig: '工具配置'
    },
    {
      id: 'workflow',
      group: '业务引擎',
      label: '工单与交付流程',
      status: normalized.tickets.length || normalized.sessions.length ? 'pass' : 'warn',
      detail: `当前 ${normalized.tickets.length} 个工单，支持资料上传、风险体检、人工转接和复杂问题流转。`,
      actionLabel: '查看工单流转',
      page: 'tickets',
      scope: 'service'
    },
    {
      id: 'audit_log',
      group: '安全与运维',
      label: '审计记录',
      status: normalized.auditLogs.length ? 'pass' : 'warn',
      detail: `当前 ${normalized.auditLogs.length} 条审计记录。正式上线需接入集中日志和告警。`,
      actionLabel: '查看系统配置',
      page: 'management_config',
      subConfig: '系统配置'
    },
    {
      id: 'test_accounts',
      group: '安全与运维',
      label: '测试账号与默认密码',
      status: defaultPasswordUsers.length ? 'block' : 'pass',
      detail: defaultPasswordUsers.length
        ? `仍有 ${defaultPasswordUsers.length} 个账号使用默认密码 123456，正式上线必须替换并接入真实认证。`
        : '未检测到默认测试密码。',
      actionLabel: '进入组织权限',
      page: 'management_org',
      subConfig: '成员'
    },
    {
      id: 'storage',
      group: '安全与运维',
      label: '数据存储与备份',
      status: storageDriver === 'postgres' ? 'pass' : 'warn',
      detail: storageDriver === 'postgres'
        ? '已启用 Postgres 结构化存储；生产备份需由数据库实例快照和 PITR 承担。'
        : '当前使用 SQLite 事务存储、WAL 日志和每日数据库备份；仅适合本地开发或小范围演示。',
      actionLabel: '查看系统配置',
      page: 'management_config',
      subConfig: '运维与备份'
    }
  ];

  const counts = checks.reduce((acc, check) => {
    acc[check.status] = (acc[check.status] || 0) + 1;
    return acc;
  }, { pass: 0, warn: 0, block: 0 });
  const score = Math.round((counts.pass / checks.length) * 100);
  return {
    summary: {
      status: counts.block ? 'blocked' : counts.warn ? 'warning' : 'ready',
      score,
      pass: counts.pass,
      warn: counts.warn,
      block: counts.block,
      total: checks.length,
      checkedAt: now()
    },
    checks
  };
}

function channelLabel(channel) {
  const labels = {
    web: 'Web聊天窗口',
    wechat_work: '企业微信',
    dingtalk: '钉钉',
    feishu: '飞书'
  };
  return labels[channel] || channel;
}

function normalizeSettings(settings = {}) {
  return {
    agentRuntime: {
      ...(settings.agentRuntime || {})
    },
    agentWorkflows: {
      ...(settings.agentWorkflows || {})
    },
    t80: settings.t80
      && typeof settings.t80 === 'object'
      && !Array.isArray(settings.t80)
      ? structuredClone(settings.t80)
      : { tenants: {} },
    taskStateV2CapabilityWhitelist: Array.isArray(settings.taskStateV2CapabilityWhitelist)
      ? settings.taskStateV2CapabilityWhitelist.map((item) => String(item || '').trim()).filter(Boolean)
      : [],
    taskStateV2OrganizationCapabilityWhitelist: normalizeTaskStateV2OrganizationWhitelist(
      settings.taskStateV2OrganizationCapabilityWhitelist
    ),
    customerEntry: {
      ...defaultSettings.customerEntry,
      ...(settings.customerEntry || {})
    },
    customerPortal: {
      ...defaultSettings.customerPortal,
      ...(settings.customerPortal || {})
    },
    memoryConfig: normalizeMemoryConfig(settings.memoryConfig),
    integrations: {
      searchApi: {
        ...defaultSettings.integrations.searchApi,
        ...(settings.integrations?.searchApi || {})
      },
      sandboxProviders: normalizeProviderSettings(settings.integrations?.sandboxProviders)
    },
    businessConfigs: normalizeBusinessConfigs(settings.businessConfigs),
    professionalGovernance: settings.professionalGovernance
      && typeof settings.professionalGovernance === 'object'
      && !Array.isArray(settings.professionalGovernance)
      ? settings.professionalGovernance
      : {},
    workspaceContent: {
      ...(settings.workspaceContent || {})
    },
    platformOps: {
      globalPolicies: {
        ...(settings.platformOps?.globalPolicies || {})
      },
      aiConstitutionRules: Array.isArray(settings.platformOps?.aiConstitutionRules)
        ? settings.platformOps.aiConstitutionRules
        : [],
      modelCostRules: Array.isArray(settings.platformOps?.modelCostRules)
        ? settings.platformOps.modelCostRules
        : [],
      entryMappings: Array.isArray(settings.platformOps?.entryMappings)
        ? settings.platformOps.entryMappings
        : [],
      serviceTemplates: settings.platformOps?.serviceTemplates
        && typeof settings.platformOps.serviceTemplates === 'object'
        && !Array.isArray(settings.platformOps.serviceTemplates)
        ? settings.platformOps.serviceTemplates
        : {},
      globalKnowledge: Array.isArray(settings.platformOps?.globalKnowledge)
        ? settings.platformOps.globalKnowledge
        : [],
      suppliers: Array.isArray(settings.platformOps?.suppliers)
        ? settings.platformOps.suppliers
        : [],
      announcements: Array.isArray(settings.platformOps?.announcements)
        ? settings.platformOps.announcements
        : [],
      rollouts: Array.isArray(settings.platformOps?.rollouts)
        ? settings.platformOps.rollouts
        : [],
      inspections: Array.isArray(settings.platformOps?.inspections)
        ? settings.platformOps.inspections.filter((inspection) => {
          return !inspection.endedAt && new Date(inspection.expiresAt || 0).getTime() > Date.now();
        })
        : []
    },
    // 政策自动更新主题(可配置);未配置时使用内置默认全国政策主题。
    policyTopics: Array.isArray(settings.policyTopics) ? settings.policyTopics : []
  };
}

function normalizeTaskStateV2OrganizationWhitelist(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).flatMap(([organizationId, capabilities]) => {
    const safeOrganizationId = String(organizationId || '').trim().slice(0, 160);
    if (!safeOrganizationId || !Array.isArray(capabilities)) return [];
    const safeCapabilities = capabilities
      .map((item) => String(item || '').trim().slice(0, 160))
      .filter(Boolean);
    return safeCapabilities.length ? [[safeOrganizationId, [...new Set(safeCapabilities)]]] : [];
  }));
}

function normalizeBusinessConfigs(config = {}) {
  const defaults = defaultSettings.businessConfigs;
  const keys = new Set([...Object.keys(defaults), ...Object.keys(config || {})]);
  return Object.fromEntries([...keys].map((key) => {
    const value = defaults[key] || { items: [] };
    return [
      key,
      {
        ...value,
        ...(config[key] || {}),
        items: Array.isArray(config[key]?.items) && config[key].items.length ? config[key].items : value.items,
        handoffRules: Array.isArray(config[key]?.handoffRules) && config[key].handoffRules.length ? config[key].handoffRules : value.handoffRules
      }
    ];
  }));
}

function mergeBusinessConfigSettings(current = {}, incoming = {}) {
  const keys = new Set([...Object.keys(current || {}), ...Object.keys(incoming || {})]);
  return Object.fromEntries([...keys].map((key) => [
    key,
    {
      ...(current?.[key] || {}),
      ...(incoming?.[key] || {})
    }
  ]));
}

function normalizeMemoryConfig(config = {}) {
  const turns = [3, 6, 10, 20].includes(Number(config.sessionMemoryTurns))
    ? Number(config.sessionMemoryTurns)
    : defaultSettings.memoryConfig.sessionMemoryTurns;
  return {
    ...defaultSettings.memoryConfig,
    ...config,
    sessionMemoryTurns: turns,
    maxUserMemoryItems: Math.max(1, Math.min(50, Number(config.maxUserMemoryItems || defaultSettings.memoryConfig.maxUserMemoryItems))),
    memoryExpireDays: Math.max(1, Math.min(365, Number(config.memoryExpireDays || defaultSettings.memoryConfig.memoryExpireDays)))
  };
}

function getMemoryProfile(store, userId, config = normalizeMemoryConfig(store.settings?.memoryConfig)) {
  pruneExpiredUserMemory(store, userId, config);
  const memory = store.userMemories?.[userId];
  return memory?.profile || {};
}

function pruneExpiredUserMemory(store, userId, config) {
  const memory = store.userMemories?.[userId];
  if (!memory) return;
  const cutoff = Date.now() - Number(config.memoryExpireDays || 30) * 24 * 60 * 60 * 1000;
  memory.items = (memory.items || []).filter((item) => {
    const time = new Date(item.createdAt || memory.updatedAt || 0).getTime();
    return Number.isFinite(time) && time >= cutoff;
  });
  memory.profile = {};
  [...memory.items].reverse().forEach((item) => {
    if (item.key && item.value !== undefined) memory.profile[item.key] = item.value;
  });
  memory.updatedAt = now();
}

function getOrCreateUserMemory(store, userId) {
  store.userMemories = store.userMemories && typeof store.userMemories === 'object' ? store.userMemories : {};
  if (!store.userMemories[userId]) {
    store.userMemories[userId] = {
      userId,
      profile: {},
      items: [],
      updatedAt: now()
    };
  }
  return store.userMemories[userId];
}

function getSessionMemoryMessages(session, config) {
  if (!config.sessionMemoryEnabled) return [];
  const limit = Number(config.sessionMemoryTurns || 6) * 2;
  return (session.messages || [])
    .filter((message) => ['user', 'assistant'].includes(message.role))
    .slice(-limit)
    .map((message) => ({
      role: message.role,
      content: message.content,
      createdAt: message.createdAt
    }));
}

function buildAiRequestContext(store, session, actor, currentMessage) {
  const memoryConfig = normalizeMemoryConfig(store.settings?.memoryConfig);
  return {
    systemPrompt: '你是企业财税助手。政策类答案必须优先依据知识库、政策 API 或人工审核结果；上下文记忆只用于补全省略表达，不替代政策数据源。',
    memoryProfile: memoryConfig.userMemoryEnabled ? getMemoryProfile(store, actor?.id || session.customerUserId) : {},
    sessionMessages: getSessionMemoryMessages(session, memoryConfig),
    currentMessage,
    memoryConfig
  };
}

function extractStableProfile(text) {
  const content = String(text || '');
  const profile = {};
  const city = content.match(/杭州|上海|北京|深圳|广州|宁波|苏州/)?.[0];
  if (city) profile.city = city;
  if (/小规模纳税人|小规模/.test(content)) profile.taxpayerType = '小规模纳税人';
  if (/一般纳税人/.test(content)) profile.taxpayerType = '一般纳税人';
  const industry = content.match(/(?:行业|从事|做的是|主营)[:：]?\s*([\u4e00-\u9fa5A-Za-z0-9]{2,12})/)?.[1];
  if (industry && !/(我是|我们|公司|企业)/.test(industry)) profile.industry = industry;
  return profile;
}

function updateUserMemoryFromMessage(store, actor, session, text, config) {
  if (!config.userMemoryEnabled || !actor?.id) return null;
  const profilePatch = extractStableProfile(text);
  if (!Object.keys(profilePatch).length) return null;
  const memory = getOrCreateUserMemory(store, actor.id);
  const beforeProfile = { ...(memory.profile || {}) };
  const before = JSON.stringify(beforeProfile);
  memory.profile = { ...(memory.profile || {}), ...profilePatch };
  store.memoryEvents = Array.isArray(store.memoryEvents) ? store.memoryEvents : [];
  Object.entries(profilePatch).forEach(([key, value]) => {
    memory.items.unshift({
      id: id('memory'),
      key,
      value,
      source: 'user_message',
      sessionId: session.id,
      createdAt: now()
    });
    store.memoryEvents.unshift({
      id: id('memory_event'),
      organizationId: actor.organizationId || actor.tenantId,
      enterpriseId: session.enterpriseId,
      userId: actor.id,
      actorUserId: actor.id,
      action: beforeProfile[key] === undefined ? 'created' : 'updated',
      memoryKey: key,
      beforeValue: beforeProfile[key],
      afterValue: value,
      sessionId: session.id,
      createdAt: now()
    });
  });
  memory.items = memory.items.slice(0, Number(config.maxUserMemoryItems || 20));
  memory.updatedAt = now();
  return before === JSON.stringify(memory.profile || {}) ? null : profilePatch;
}

function isProfileOnlyMessage(text, profilePatch) {
  if (!profilePatch || !Object.keys(profilePatch).length) return false;
  return /^(我是|我们是|我司是|公司是|我们公司是)/.test(String(text || '').trim())
    && !/(是什么|多少|怎么算|查询|开票|上传|进度|风险|联系|人工|优惠政策)/.test(String(text || ''));
}

function looksLikeFollowUp(text) {
  const content = String(text || '').trim();
  if (!content) return false;
  return /^(20\d{2}年?的?[？?]?|今年的?呢?[？?]?|明年的?呢?[？?]?|这个呢[？?]?|那.+呢[？?]?|还是.+[？?]?|具体多少[？?]?|怎么算[？?]?)$/.test(content);
}

function resolveContextualMessage(context) {
  const current = String(context.currentMessage || '').trim();
  if (!context.memoryConfig.sessionMemoryEnabled) {
    return { resolvedMessage: current, usedContext: false, reason: '' };
  }
  if (!looksLikeFollowUp(current)) {
    return { resolvedMessage: enrichWithMemoryProfile(current, context.memoryProfile), usedContext: false, reason: '' };
  }
  const previousUser = [...context.sessionMessages].reverse().find((message) => message.role === 'user');
  if (!previousUser) {
    return {
      resolvedMessage: current,
      usedContext: false,
      needsClarification: true,
      clarificationText: '我需要您补充要查询的事项和城市，例如“杭州市 2026 年社保最低缴纳基数是多少”。'
    };
  }
  const year = current.match(/20\d{2}/)?.[0] || '';
  const resolved = mergeFollowUpQuestion(previousUser.content, current, year);
  return {
    resolvedMessage: enrichWithMemoryProfile(resolved, context.memoryProfile),
    usedContext: true,
    reason: 'session_follow_up',
    baseMessage: previousUser.content
  };
}

function mergeFollowUpQuestion(previous, current, year) {
  const base = String(previous || '').replace(/[？?。.\s]+$/g, '');
  if (year) {
    if (/20\d{2}/.test(base)) return `${base.replace(/20\d{2}/, year)}？`;
    return `${base}，${year}年的？`;
  }
  return `${base}，${current}`;
}

function enrichWithMemoryProfile(text, profile = {}) {
  let result = String(text || '').trim();
  if (profile.city && !new RegExp(profile.city).test(result) && /(社保|公积金|申报|增值税|优惠|政策)/.test(result)) {
    result = `${profile.city} ${result}`;
  }
  if (profile.taxpayerType && !new RegExp(profile.taxpayerType).test(result) && /(增值税|优惠|政策|申报)/.test(result)) {
    result = `${profile.taxpayerType} ${result}`;
  }
  return result;
}

function profileSummary(profilePatch) {
  return Object.entries(profilePatch || {}).map(([key, value]) => {
    const labels = {
      city: '企业所在城市',
      taxpayerType: '纳税人身份',
      industry: '行业'
    };
    return `${labels[key] || key}：${value}`;
  }).join('，');
}

export function clearMemory(store, payload) {
  const scope = payload.scope === 'user' ? 'user' : 'session';
  const actorId = payload.actorId || 'user_customer_yunfan';
  if (scope === 'user') {
    if (store.userMemories) delete store.userMemories[actorId];
    appendAuditLog(store, getActor(store, actorId), 'memory:clear_user', '清除历史记忆');
    return { ok: true, scope, memoryProfile: {} };
  }
  const session = findSession(store, payload.sessionId);
  const actor = getActor(store, actorId);
  const canClear = session
    && session.tenantId === actor?.tenantId
    && (actor?.role !== 'customer' || session.customerUserId === actor.id);
  if (canClear) {
    const welcome = (session.messages || []).find((message) => message.role === 'assistant');
    session.messages = welcome ? [welcome] : [];
    session.currentIntent = 'idle';
    session.workflowState = '本轮记忆已清除';
    session.updatedAt = now();
  }
  appendAuditLog(store, actor, 'memory:clear_session', payload.sessionId || '');
  return { ok: true, scope, session };
}

function withoutPassword(user) {
  const { password, passwordHash, mfaSecretEncrypted, mfaPendingSecretEncrypted, ...safeUser } = user;
  return safeUser;
}

export function detectIntent(text) {
  const content = String(text || '').toLowerCase();
  if (/(税务筹划|股权架构|历史账务调整|税务稽查|涉税风险争议)/.test(content)) return 'human';
  if (/(联系顾问|专属顾问|人工|真人|转接|投诉|经理|复杂|不确定|特殊处理|反馈.{0,8}(?:服务|问题)|顾问本人|顾问.{0,6}(?:确认|核对))/.test(content)) return 'human';
  if (isPolicyValidityQuery(content)) return 'policy_search';
  if (/(在哪里|在哪儿|去哪里|从哪里|哪儿看|如何|怎么|怎样|是什么|为什么|需要哪些|需要什么|哪些资料|哪些材料|是否|是不是|吗[？?]?\s*$)/.test(content)
    && !/(?:请(?!问)(?:帮我|替我|为我)?|帮我|替我|为我|给我|我要|申请)(?:现在|直接|马上|立即)?(?:提交|开具|开票|开发票|上传|缴款|付款)/.test(content)) {
    if (isPolicyOnlyQuery(content)) return 'policy_search';
    if (isCalculationQuery(content)) return 'calculation';
    if (isPolicyKeywordQuery(content)) return 'policy_search';
    return 'faq';
  }
  if (/(上传|银行流水|工资表|回单|资料|文件|附件)/.test(content)) return 'upload';
  if (/(进度|办理事项|处理状态|申报进度|开票进度)/.test(content)) return 'progress';
  if (/(风险体检|风险检查|风险检测|体检)/.test(content)) return 'risk';
  if (/(查验|真伪|验票|发票代码|发票号码)/.test(content)) return 'invoice_verification';
  if (/(开票|开发票|专用发票|普通(?:电子)?发票|电子(?:普通|专用)?发票|专票|普票|抬头|税号|邮箱)/.test(content)) return 'invoice';
  if (isPolicyOnlyQuery(content)) return 'policy_search';
  if (isCalculationQuery(content)) return 'calculation';
  if (isPolicyKeywordQuery(content)) return 'policy_search';
  if (/(社保基数|最低社保|杭州社保|缴纳基数|公积金比例|公积金缴纳|个人所得税|工资个税|个税税率|增值税税率|企业所得税|所得税税率|发票作废|发票红冲|红冲|工商变更|法人变更|股东变更|报税时间|什么时候报税|申报完成了吗|报税了吗|公司注销|企业注销|做账|账务处理|咨询|报税|申报|纳税|财税|抵扣|税务|小规模|一般纳税人|社保|公积金)/.test(content)) return 'faq';
  return 'faq';
}

function isPolicyKeywordQuery(text) {
  return /(社保|缴费基数|税率|优惠政策|增值税|个税|公积金)/.test(String(text || ''));
}

function isPolicyValidityQuery(text) {
  const content = String(text || '');
  const hasPolicySubject = /(政策|优惠|免征|减征|税率|起征点|免征额)/.test(content);
  const asksValidity = /(执行到(?:哪一天|什么时候|何时)|执行期限|有效期|到期日|什么时候到期|何时到期|截止(?:到|至)?(?:哪一天|什么时候|何时|\d))/
    .test(content);
  return hasPolicySubject && asksValidity;
}

function isPolicyOnlyQuery(text) {
  const content = String(text || '');
  return /(最低基数|最高基数|最低缴费基数|最高缴费基数|最低缴纳基数|最高缴纳基数|缴费基数是多少|缴纳基数是多少|税率是多少|优惠政策是什么|政策是什么)/.test(content)
    && !/(计算|测算|怎么算|应缴|公司缴|个人缴|合计|反推|控制在|交\d|工资|收入|销售额|利润|服务费|退款|应退|应补)/.test(content);
}

function isCalculationQuery(text) {
  const content = String(text || '');
  const hasCalculatorDomain = /(社保|公积金|个税|个人所得税|增值税|附加税|企业所得税|服务费|合同|退款|应退|应补|税后工资|年终奖|劳务报酬|服务.{0,8}(?:结束|终止|提前).{0,8}退)/.test(content);
  const hasCalculationSignal = /(计算|测算|测一下|算一下|算一算|怎么算|多少|应缴|缴纳|缴费|基数|税后|公司缴|个人缴|合计|反推|利润|成本|费用|收入|销售额|已服务|剩余|退款|退费|应退|应补|\d)/.test(content);
  return hasCalculatorDomain && hasCalculationSignal;
}

function findSession(store, sessionId) {
  return store.sessions.find((item) => item.id === sessionId);
}

function getOrCreateSession(store, payload) {
  const requester = store.users.find((item) => item.id === payload.actorId);
  if (payload.sessionId) {
    const found = findSession(store, payload.sessionId);
    const sameTenant = found && (found.tenantId || defaultTenantId) === (requester?.tenantId || defaultTenantId);
    const ownsSession = requester?.role !== 'customer' || found?.customerUserId === requester.id;
    if (found && sameTenant && ownsSession) return found;
  }
  const actor = requester?.role === 'customer'
    ? requester
    : store.users.find((item) => item.role === 'customer' && item.tenantId === requester?.tenantId)
      || store.users.find((item) => item.role === 'customer');
  const organizationId = actor?.organizationId || requester?.organizationId || actor?.tenantId || requester?.tenantId || defaultOrganizationId;
  const grantedEnterpriseIds = (store.userEnterpriseAccess || [])
    .filter((item) => item.userId === actor?.id && item.organizationId === organizationId)
    .map((item) => item.enterpriseId)
    .filter((enterpriseId) => (store.enterprises || []).some((item) => (
      item.id === enterpriseId
      && (item.organizationId || item.tenantId) === organizationId
      && item.status !== 'deleted'
    )));
  const requestedEnterpriseId = String(payload.enterpriseId || '');
  const enterpriseId = grantedEnterpriseIds.includes(requestedEnterpriseId)
    ? requestedEnterpriseId
    : grantedEnterpriseIds.includes(String(actor?.enterpriseId || ''))
      ? actor.enterpriseId
      : grantedEnterpriseIds[0];
  if (actor?.role === 'customer' && !enterpriseId) {
    const error = new Error('ENTERPRISE_ACCESS_REQUIRED');
    error.code = 'ENTERPRISE_ACCESS_REQUIRED';
    error.httpStatus = 403;
    throw error;
  }
  const session = {
    id: id('session'),
    tenantId: actor?.tenantId || requester?.tenantId || defaultTenantId,
    organizationId,
    enterpriseId: enterpriseId || actor?.enterpriseId || requester?.enterpriseId || defaultEnterpriseId,
    customerUserId: actor?.id || 'user_customer_yunfan',
    customer: { name: actor?.name || '企业客户', company: actor?.company || '客户公司' },
    currentIntent: 'idle',
    workflowState: '等待客户输入',
    messages: [
      {
        id: id('msg'),
        role: 'assistant',
        content: '欢迎使用帐灵，请告诉我需要处理的财税事项。',
        createdAt: now(),
        toolCallIds: []
      }
    ],
    createdAt: now(),
    updatedAt: now()
  };
  store.sessions.unshift(session);
  return session;
}

export function ensureChatSession(store, payload) {
  return getOrCreateSession(store, payload);
}

export async function handleChatMessage(store, payload) {
  const session = getOrCreateSession(store, payload);
  const actor = store.users.find((item) => item.id === payload.actorId)
    || store.users.find((item) => item.id === session.customerUserId);
  const text = String(payload.message || '').trim();
  const aiContext = buildAiRequestContext(store, session, actor, text);
  const contextResolution = resolveContextualMessage(aiContext);
  const effectiveText = contextResolution.resolvedMessage || text;
  const requestId = String(payload.requestId || '').slice(0, 120);
  if (requestId) {
    const previous = session.messages.find((message) => (
      message.role === 'assistant' && message.context?.requestId === requestId
    ));
    if (previous) {
      return {
        session,
        sessionId: session.id,
        message: previous,
        intent: previous.context?.intent || session.currentIntent,
        workflowState: previous.context?.workflowState || session.workflowState,
        sources: previous.context?.sources || [],
        requiresHumanReview: Boolean(previous.context?.requiresHumanReview),
        requestId,
        ticket: previous.context?.ticketId
          ? store.tickets.find((item) => item.id === previous.context.ticketId) || null
          : null,
        toolCalls: [],
        duplicate: true
      };
    }
  }
  const profilePatch = updateUserMemoryFromMessage(store, actor, session, text, aiContext.memoryConfig);
  const userMessage = {
    id: id('msg'),
    role: 'user',
    content: text,
    createdAt: now(),
    toolCallIds: [],
    requestId: requestId || undefined,
    resolvedContent: contextResolution.usedContext ? effectiveText : undefined
  };
  session.messages.push(userMessage);

  const intent = contextResolution.needsClarification
    ? 'faq'
    : isProfileOnlyMessage(text, profilePatch)
      ? 'profile_update'
      : detectIntent(effectiveText);
  session.currentIntent = intent;
  const toolCalls = [];
  let assistantText = '';
  let workflowState = '';
  let invoice = null;
  let ticket = null;
  let qualityReport = null;
  let sources = [];
  let requiresHumanReview = false;

  if (contextResolution.needsClarification) {
    workflowState = '上下文待补充';
    assistantText = contextResolution.clarificationText;
  }

  if (intent === 'profile_update') {
    workflowState = '已更新企业画像';
    assistantText = `已记录：${profileSummary(profilePatch)}。后续我会在本轮对话和基础咨询中参考这些信息；政策口径仍以知识库、政策 API 或人工复核结果为准。`;
  }

  if (intent === 'calculation') {
    if (isProductionReadinessRequired(process.env)) {
      const created = createTicket(store, {
        actorId: actor?.id,
        sessionId: session.id,
        type: 'complex_tax',
        reason: `生产政策规则源尚未接入，财税测算需人工复核：${effectiveText}`,
        priority: 'high'
      });
      ticket = created.ticket;
      workflowState = '财税测算待人工复核';
      assistantText = '当前生产环境尚未接入经审核的政策规则源，已提交财税人员人工复核，不生成正式税务测算结果。';
    } else {
      const calculation = runCalculationEngine(effectiveText, { sessionId: session.id });
      store.toolCalls.unshift(calculation.toolCall);
      toolCalls.push(calculation.toolCall);
      workflowState = '财税计算引擎已完成测算';
      assistantText = calculation.response;
      recordCalculationAttempt(store, actor, session, calculation.toolCall);
    }
  }

  if (intent === 'policy_search') {
    const policy = await runPolicySearch(
      store,
      effectiveText,
      knowledgeSearchMeta(store, actor, session, effectiveText, 'customer_service')
    );
    policy.toolCalls.forEach((call) => store.toolCalls.unshift(call));
    toolCalls.push(...policy.toolCalls);
    workflowState = policy.needsHuman ? '政策查询已转人工' : policy.source === 'web' ? '政策联网检索已返回' : '政策库已命中';
    assistantText = policy.answer;
    sources = policy.sources;
    requiresHumanReview = policy.needsHuman;
    if (policy.needsHuman) {
      const created = createTicket(store, {
        actorId: actor?.id,
        sessionId: session.id,
        type: 'complex_tax',
        reason: `政策查询未命中，需人工复核：${effectiveText}`,
        priority: 'high'
      });
      ticket = created.ticket;
      assistantText = `${assistantText}\n\n已转交财税顾问复核，我们会在这里继续跟进。`;
    }
  }

  if (intent === 'invoice') {
    const extracted = extractInvoiceFields(effectiveText);
    const invoiceResult = createOrUpdateInvoice(store, {
      actorId: actor?.id,
      sessionId: session.id,
      ...extracted
    });
    invoice = invoiceResult.invoice;
    toolCalls.push(invoiceResult.compliance.toolCall);
    const missing = invoiceResult.compliance.result.issues.filter((issue) => issue.type === 'missing').map((issue) => issue.field);
    workflowState = missing.length ? '开票资料补全中' : invoice.status === 'blocked' ? '开票合规阻断' : '开票申请已生成';
    assistantText = missing.length
      ? `已进入开票业务流程。还需要补充：${missing.join('、')}。您也可以在中间的开票表单直接填写。`
      : invoice.status === 'blocked'
        ? `已完成合规效验，但当前资料存在阻断项：${invoiceResult.compliance.result.summary}。请根据建议修正后再提交。`
        : `开票申请已生成，状态为“${invoice.statusLabel}”。我已记录合规效验结果，后续可进入人工复核或质检。`;
  }

  if (intent === 'upload') {
    const created = createTicket(store, {
      actorId: actor?.id,
      sessionId: session.id,
      type: 'data_upload',
      reason: text || '客户提交资料上传请求',
      priority: 'normal'
    });
    ticket = created.ticket;
    workflowState = '已创建资料上传待办';
    assistantText = '资料上传入口已打开。可上传银行流水、发票、回单、工资表等资料；收到后会自动整理，并交由财税人员复核。';
  }

  if (intent === 'progress') {
    workflowState = '已返回办理进度';
    const invoiceStatus = store.invoices.find((item) => item.sessionId === session.id)?.statusLabel || '暂无开票申请';
    const openTickets = store.tickets.filter((item) => item.sessionId === session.id && item.status === 'open').length;
    assistantText = `当前办理进度如下：1）开票：${invoiceStatus}；2）资料上传：等待客户补充或运营中心复核；3）人工协助工单：${openTickets} 个待处理；4）风险体检：可点击“风险体检”提交给财税运营中心。`;
  }

  if (intent === 'risk') {
    const created = createTicket(store, {
      actorId: actor?.id,
      sessionId: session.id,
      type: 'risk_check',
      reason: '客户申请风险体检',
      priority: 'normal'
    });
    ticket = created.ticket;
    workflowState = '已创建风险体检待办';
    assistantText = '风险体检已提交。请上传近期发票、银行流水、工资表或财务报表，系统会先检查资料是否齐全，再交由财税人员复核。';
  }

  if (intent === 'faq' && !contextResolution.needsClarification) {
    const organizationId = actor?.organizationId || actor?.tenantId || session?.tenantId;
    const search = runKnowledgeSearch(
      store,
      effectiveText,
      knowledgeSearchMeta(store, actor, session, effectiveText, 'customer_service', organizationId)
    );
    store.toolCalls.unshift(search.toolCall);
    toolCalls.push(search.toolCall);
    if (search.result.needsHuman) {
      workflowState = 'FAQ待补充';
      ticket = createFaqHandoffTicket(store, actor, session, effectiveText, '知识库未命中');
      assistantText = `${faqFallbackAnswer(store, session, effectiveText)}\n\n已转交财税顾问，我们会在这里继续跟进。`;
    } else {
      sources = search.result.topMatches.map(toKnowledgeAnswerSource);
      // RAG:DeepSeek 基于检索到的知识片段生成回答(严禁编造);
      // 模型判定知识不足则转人工;模型不可用/解析失败时降级为"检索即答"。
      const grounded = await generateGroundedAnswer({ message: effectiveText, matches: search.result.topMatches });
      attachRuntimeProviderInvocations(
        search.toolCall.output,
        grounded.modelResult?.providerInvocations
      );
      if (grounded.answered) {
        workflowState = 'FAQ已命中并答复';
        assistantText = grounded.sources.length
          ? `${grounded.answer} 来源：${grounded.sources.join('、')}。`
          : grounded.answer;
      } else if (grounded.ok && grounded.handoff) {
        workflowState = 'FAQ待补充';
        ticket = createFaqHandoffTicket(store, actor, session, effectiveText, 'AI 判断需要人工复核');
        assistantText = `${faqFallbackAnswer(store, session, effectiveText)}\n\n已转交财税顾问，我们会在这里继续跟进。`;
      } else if (search.result.topMatches[0]?.publicationStatus === 'published'
        && search.result.topMatches[0]?.answer?.trim()
        && search.result.topMatches[0]?.source?.trim()) {
        const published = search.result.topMatches[0];
        workflowState = 'FAQ已依据发布内容答复';
        assistantText = `${published.answer} 来源：${published.source}。`;
        sources = [toKnowledgeAnswerSource(published)];
        search.toolCall.output.answerMode = 'published_extract';
      } else {
        workflowState = 'FAQ已转人工复核';
        ticket = createFaqHandoffTicket(store, actor, session, effectiveText, 'AI 服务不可用或响应无效');
        assistantText = `${search.result.answer} 来源：${search.result.source}。当前未能完成可靠复核，已转交财税顾问继续处理。`;
      }
    }
  }

  if (intent === 'human') {
    requiresHumanReview = true;
    const isComplexTax = /(税务筹划|股权架构|历史账务调整|税务稽查|涉税风险争议)/.test(effectiveText);
    const created = createTicket(store, {
      actorId: actor?.id,
      sessionId: session.id,
      type: isComplexTax ? 'complex_tax' : 'human_handoff',
      reason: text || '客户要求人工协助',
      priority: isComplexTax ? 'high' : /(投诉|紧急|马上|立刻)/.test(text) ? 'urgent' : 'normal'
    });
    ticket = created.ticket;
    workflowState = isComplexTax ? '已创建复杂问题工单' : '已创建人工协助工单';
    assistantText = isComplexTax
      ? '这个问题涉及专业判断。复杂涉税事项通常需要结合企业历史账务、交易合同、纳税申报记录和主管机关口径综合判断。已转交财税顾问复核，我们会在这里继续跟进。'
      : `已转交专属顾问，当前对话和转交原因会一并保留。处理紧急程度：${ticket.priorityLabel}。`;
  }

  if (intent === 'invoice_verification') {
    requiresHumanReview = true;
    const verify = runInvoiceVerification(extractVerificationFields(effectiveText), { sessionId: session.id });
    store.toolCalls.unshift(verify.toolCall);
    toolCalls.push(verify.toolCall);
    const created = createTicket(store, {
      actorId: actor?.id,
      sessionId: session.id,
      type: 'human_handoff',
      reason: `外部发票查验服务未接入，需人工查验：${effectiveText}`,
      priority: 'high'
    });
    ticket = created.ticket;
    workflowState = '发票查验待人工处理';
    assistantText = '当前未接入权威发票查验服务，已提交财税人员人工查验。系统不会把本地规则结果作为发票真伪结论。';
  }

  toolCalls.forEach((call) => {
    call.tenantId = session.tenantId;
  });

  const assistantMessage = {
    id: id('msg'),
    role: 'assistant',
    content: assistantText,
    createdAt: now(),
    toolCallIds: toolCalls.map((item) => item.id),
    context: {
      usedContext: contextResolution.usedContext,
      resolvedMessage: contextResolution.usedContext ? effectiveText : undefined,
      requestId: requestId || undefined,
      intent,
      workflowState,
      sources,
      requiresHumanReview: requiresHumanReview || Boolean(ticket) || ['invoice', 'calculation'].includes(intent),
      ticketId: ticket?.id || undefined
    }
  };
  session.workflowState = workflowState;
  session.messages.push(assistantMessage);
  session.updatedAt = now();

  if (['human', 'invoice', 'faq', 'upload', 'risk', 'policy_search', 'calculation'].includes(intent)) {
    const quality = runQualityCheck(store, { sessionId: session.id });
    qualityReport = quality.report;
    store.qualityReports.unshift(qualityReport);
  }

  if (['faq', 'policy_search', 'human'].includes(intent) || ticket) {
    recordCustomerServiceEvent(store, {
      organizationId: session.organizationId,
      enterpriseId: session.enterpriseId,
      actorUserId: actor?.id,
      sessionId: session.id
    }, {
      source: `chat:${intent}`,
      resolvedByAi: ['faq', 'policy_search'].includes(intent) && !ticket,
      handoff: Boolean(ticket) || intent === 'human',
      payload: {
        intent,
        workflowState,
        ticketId: ticket?.id || ''
      }
    });
  }

  appendAuditLog(store, actor, `chat:${intent}`, `消息长度 ${text.length}`);

  return {
    session,
    sessionId: session.id,
    message: assistantMessage,
    intent,
    workflowState,
    sources,
    requiresHumanReview: requiresHumanReview || Boolean(ticket) || ['invoice', 'calculation'].includes(intent),
    requestId,
    toolCalls,
    invoice,
    ticket,
    qualityReport,
    context: contextResolution,
    memoryProfile: getMemoryProfile(store, actor?.id || session.customerUserId)
  };
}

function extractInvoiceFields(text) {
  const amount = String(text).match(/(?:金额|开|价税合计)?\s*([0-9]+(?:\.[0-9]{1,2})?)\s*(?:元|块)?/);
  const taxId = String(text).match(/[0-9A-Z]{15,20}/);
  const email = String(text).match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
  const title = String(text).match(/(?:抬头|公司名|公司名称)[:：]?\s*([\u4e00-\u9fa5A-Za-z0-9（）()]{4,40})/);
  const item = String(text).match(/(?:项目|内容|品名)[:：]?\s*([\u4e00-\u9fa5A-Za-z0-9（）()]{2,30})/);
  return {
    title: title?.[1],
    taxId: taxId?.[0],
    amount: amount ? Number(amount[1]) : undefined,
    item: item?.[1],
    email: email?.[0]
  };
}

function faqFallbackAnswer(store, session, question) {
  const createdAt = now();
  store.pendingKnowledge.unshift({
    id: id('pending_kb'),
    tenantId: session?.tenantId || defaultTenantId,
    enterpriseId: session?.enterpriseId || null,
    sessionId: session?.id || null,
    question,
    companyId: session?.customerUserId || 'unknown',
    companyName: session?.customer?.company || '',
    createTime: createdAt,
    createdAt,
    status: 'pending'
  });
  return '我暂时没有找到准确答案。\n\n您可以：\n1、换一种描述方式；\n2、上传相关资料；\n3、联系专属顾问；\n\n我也可以立即帮您创建人工工单。';
}

function createFaqHandoffTicket(store, actor, session, question, reason) {
  const existing = store.tickets.find((ticket) => ticket.sessionId === session.id
    && ticket.type === 'human_handoff'
    && ticket.status !== 'closed'
    && ticket.originalRequest === question);
  if (existing) return existing;
  return createTicket(store, {
    actorId: actor?.id,
    sessionId: session.id,
    type: 'human_handoff',
    reason: `${reason}：${question}`,
    reasonCode: reason === '知识库未命中'
      ? 'KNOWLEDGE_NOT_CONFIRMED'
      : reason === 'AI 判断需要人工复核'
        ? 'AI_REVIEW_REQUIRED'
        : 'AI_PROVIDER_UNAVAILABLE',
    originalRequest: question,
    priority: 'normal'
  }).ticket;
}

async function runPolicySearch(store, query, meta = {}) {
  const local = runKnowledgeSearch(store, query, meta);
  const localAnswerComplete = !local.result.needsHuman
    && isLocallyGroundedPolicyFact(query, local.result);
  const policyToolCall = {
    ...local.toolCall,
    id: id('tool'),
    name: 'policy-search',
    input: {
      query,
      priority: 'policy_first',
      keywords: ['社保', '缴费基数', '税率', '优惠政策', '增值税', '个税', '公积金']
    },
    output: {
      ...local.result,
      policySearchStage: local.result.needsHuman
        ? 'local_not_found'
        : localAnswerComplete
          ? 'local_hit'
          : 'local_requires_current_source'
    },
    status: localAnswerComplete ? 'success' : 'warning'
  };

  if (localAnswerComplete) {
    return {
      source: 'policy',
      needsHuman: false,
      sources: local.result.topMatches.slice(0, 3).map(toKnowledgeAnswerSource),
      toolCalls: [policyToolCall],
      answer: `${local.result.answer} 来源：${local.result.source}。置信度 ${Math.round(local.result.confidence * 100)}%。如需办理相关业务，我也可以帮您提交给财税运营中心。`
    };
  }

  const web = await runWebSearch(query, meta, store.settings);
  if (web.result.items.length) {
    const verifiableItems = web.result.items
      .filter((item) => item.publishedAt)
      .sort((left, right) => new Date(right.publishedAt).getTime() - new Date(left.publishedAt).getTime());
    if (!verifiableItems.length) {
      return {
        source: 'human',
        needsHuman: true,
        sources: web.result.items,
        toolCalls: [policyToolCall, web.toolCall],
        answer: '已找到相关官方页面，但搜索结果缺少可核验的发布日期，不能据此确认当前政策口径。该问题需要财税顾问核对政策原文。'
      };
    }
    const grounded = await generateGroundedAnswer({
      message: query,
      matches: verifiableItems.map((item) => ({
        title: item.title,
        answer: item.snippet,
        source: item.source || item.title,
        scope: 'external_official'
      }))
    });
    attachRuntimeProviderInvocations(
      policyToolCall.output,
      grounded.modelResult?.providerInvocations
    );
    if (!grounded.answered) {
      const extractiveAnswer = buildOfficialPolicyFactAnswer(query, verifiableItems);
      if (extractiveAnswer) {
        return {
          source: 'web',
          needsHuman: false,
          sources: verifiableItems,
          toolCalls: [policyToolCall, web.toolCall],
          answer: extractiveAnswer
        };
      }
      return {
        source: 'human',
        needsHuman: true,
        sources: verifiableItems,
        toolCalls: [policyToolCall, web.toolCall],
        answer: '已找到相关官方来源，但当前未能形成证据充分的完整回答。该问题需要财税顾问结合政策原文人工复核。'
      };
    }
    return {
      source: 'web',
      needsHuman: false,
      sources: verifiableItems,
      toolCalls: [policyToolCall, web.toolCall],
      answer: `${grounded.answer}\n\n来源：${verifiableItems.map((item) => item.title).join('、')}。`
    };
  }

  return {
    source: 'human',
    needsHuman: true,
    sources: [],
    toolCalls: [policyToolCall, web.toolCall],
    answer: '本地政策库未找到足够准确答案，自动联网检索也暂未返回可用结果。该问题需要财税顾问人工复核后答复。'
  };
}

function isLocallyGroundedPolicyFact(query, result) {
  const question = String(query || '');
  const isChangingNumericFact = /(基数|税率|比例|上限|下限|最低|最高|起征点|免征额)/.test(question)
    && /(是什么|是多少|多少|标准|上限|下限|最低|最高|比例)/.test(question);
  if (!isChangingNumericFact) return true;

  const answer = String(result?.answer || '');
  const source = result?.topMatches?.[0] || {};
  return /\d/.test(answer)
    && Boolean(source.publishedAt)
    && isOfficialPolicyUrlForAnswer(source.url || source.sourceUri);
}

function isOfficialPolicyUrlForAnswer(value) {
  try {
    const hostname = new URL(String(value || '')).hostname.toLowerCase();
    return hostname === 'gov.cn'
      || hostname.endsWith('.gov.cn')
      || hostname === 'chinatax.gov.cn'
      || hostname.endsWith('.chinatax.gov.cn');
  } catch {
    return false;
  }
}

export function buildOfficialPolicyFactAnswer(query, items) {
  const question = String(query || '');
  const isFactQuestion = /(是什么|是多少|多少|标准|上限|下限|最低|最高|比例|期限|时间|哪一天|到什么时候|何时|有效期|截止|执行到)/.test(question);
  const requiresNumber = /(基数|税率|比例|金额|上限|下限|最低|最高|多少)/.test(question);
  const requestedYear = question.match(/(?:^|[^\d])(20[2-9]\d)\s*年?/)?.[1] || '';
  const executionRequest = /(?:帮我|替我|代我|直接|立即|现在|马上)[^，。！？]{0,24}(?:办理|执行|提交|申报|缴费|缴纳)/.test(question);
  if (!isFactQuestion || executionRequest) return '';

  const evidence = items.find((item) => {
    const snippet = String(item.snippet || '').trim();
    if (snippet.length < 12) return false;
    if (requiresNumber && !/\d/.test(snippet)) return false;
    if (requestedYear && !`${item.title || ''}${snippet}${item.publishedAt || ''}`.includes(requestedYear)) return false;
    return true;
  });
  if (!evidence) return '';

  const source = evidence.source || evidence.title || '政府官方网站';
  const publishedAt = evidence.publishedAt ? `（${evidence.publishedAt}发布）` : '';
  return `根据${source}${publishedAt}公开的信息：${evidence.snippet}\n\n这是公开政策查询结果；如需据此办理缴费或申报，提交前仍会再次核对。`;
}

function roundMoney(value) {
  return Math.round(Number(value || 0) * 100) / 100;
}

export function runCalculationEngine(text, meta = {}) {
  const parameters = extractCalculationParameters(text);
  const calculators = detectCalculationModules(text);
  parameters.calculation_mode = detectCalculationMode(text, parameters, calculators);
  const policy = getPolicyRules(parameters);
  const clarification = getCalculationClarification(text, parameters, calculators, policy);
  if (clarification.required) {
    const output = {
      engine: 'TaxCalculationEngine',
      version: '2.1-demo',
      rule_version: 'p2-cn-tax-rules-2026.06-demo',
      calculation_mode: 'clarification_required',
      calculators,
      parameters,
      policy,
      results: {},
      clarification,
      risks: ['关键参数缺失，禁止直接输出正式测算结果。'],
      source_notice: '当前为演示政策中心规则，未接入实时官方接口；正式办理请以官方系统、政策原文和人工复核结果为准。'
    };
    return {
      response: formatClarificationResult(output),
      toolCall: {
        id: id('tool'),
        sessionId: meta.sessionId,
        name: 'calculation-engine',
        input: { text, parameters, calculators },
        output,
        status: 'warning',
        createdAt: now()
      }
    };
  }
  const results = {};

  if (calculators.includes('social_security')) {
    results.social_security = SocialSecurityCalculator(parameters, policy);
    parameters.social_security_personal = results.social_security.personal_total;
  }
  if (calculators.includes('housing_fund')) {
    results.housing_fund = HousingFundCalculator(parameters, policy);
    parameters.housing_fund_personal = results.housing_fund.personal_amount;
  }
  if (calculators.includes('personal_income_tax')) {
    results.personal_income_tax = PersonalIncomeTaxCalculator(parameters, policy);
  }
  if (calculators.includes('vat')) {
    results.vat = VATCalculator(parameters, policy);
  }
  if (calculators.includes('corporate_income_tax')) {
    results.corporate_income_tax = CorporateIncomeTaxCalculator(parameters, policy);
  }
  if (calculators.includes('service_fee')) {
    results.service_fee = ServiceFeeCalculator(parameters);
  }

  const output = {
    engine: 'TaxCalculationEngine',
    version: '2.1-demo',
    rule_version: 'p2-cn-tax-rules-2026.06-demo',
    calculation_mode: parameters.calculation_mode,
    calculators,
    parameters,
    policy,
    results,
    risks: collectCalculationRisks(results, parameters),
    source_notice: '当前为演示政策中心规则，未接入实时官方接口；正式办理请以官方系统、政策原文和人工复核结果为准。'
  };

  return {
    response: formatCalculationResult(output),
    toolCall: {
      id: id('tool'),
      sessionId: meta.sessionId,
      name: 'calculation-engine',
      input: { text, parameters, calculators },
      output,
      status: 'success',
      createdAt: now()
    }
  };
}

function recordCalculationAttempt(store, actor, session, toolCall) {
  store.calculationAttempts = Array.isArray(store.calculationAttempts)
    ? store.calculationAttempts
    : [];
  const output = toolCall.output || {};
  store.calculationAttempts.unshift({
    id: id('calculation_attempt'),
    organizationId: session.organizationId || session.tenantId,
    enterpriseId: session.enterpriseId,
    actorUserId: actor?.id || session.customerUserId,
    calculatorSet: output.calculators || [toolCall.name],
    ruleVersion: output.rule_version || output.version || 'legacy-demo-rule',
    status: toolCall.status === 'success' ? 'succeeded' : 'failed',
    inputSummary: {
      calculatorCount: (output.calculators || []).length,
      calculationMode: output.calculation_mode || 'forward_calculation'
    },
    outputSummary: {
      resultKeys: Object.keys(output.results || {}),
      riskCount: output.risks?.length || 0
    },
    errorCode: toolCall.status === 'success' ? null : 'CALCULATION_INPUT_INCOMPLETE',
    errorMessage: toolCall.status === 'success' ? '' : '关键参数不足，未生成正式测算结果',
    externalApiCalled: false,
    createdAt: now()
  });
}

function detectCalculationModules(text) {
  const content = String(text || '');
  const modules = [];
  if (/社保|养老|医疗|失业|工伤|生育/.test(content)) modules.push('social_security');
  if (/公积金/.test(content)) modules.push('housing_fund');
  if (/个税|个人所得税|税后工资|年终奖|劳务报酬/.test(content)) modules.push('personal_income_tax');
  if (/增值税|附加税|销项|进项|小规模|一般纳税人/.test(content)) modules.push('vat');
  if (/企业所得税|所得税|利润|成本费用|税前调整|小微企业/.test(content)) modules.push('corporate_income_tax');
  if (/服务费|合同|退款|退费|剩余服务期|剩余月份|应退|应补|服务.{0,8}(?:结束|终止|提前).{0,8}退/.test(content)) modules.push('service_fee');
  return modules.length ? Array.from(new Set(modules)) : ['social_security'];
}

function extractCalculationParameters(text) {
  const content = String(text || '');
  const amount = (pattern) => {
    const match = content.match(pattern);
    if (!match) return 0;
    return Number(match[1]) * (match[2]?.includes('万') ? 10000 : 1);
  };
  const numbers = [...content.matchAll(/([0-9]+(?:\.[0-9]{1,2})?)\s*(万|万元|元)?/g)]
    .map((match) => Number(match[1]) * (match[2]?.includes('万') ? 10000 : 1));
  const dates = [...content.matchAll(/(20\d{2})[-年/](\d{1,2})(?:[-月/](\d{1,2}))?/g)]
    .map((match) => `${match[1]}-${String(match[2]).padStart(2, '0')}-${String(match[3] || 1).padStart(2, '0')}`);
  const rateMatch = content.match(/([0-9]+(?:\.[0-9]{1,2})?)\s*%/);
  const targetMatch = content.match(/(?:要交|想交|希望交|目标|控制在|退|应退|退款|缴纳|交)[:：]?\s*([0-9]+(?:\.[0-9]{1,2})?)\s*(万|万元|元)?/);
  const targetAmount = targetMatch ? Number(targetMatch[1]) * (targetMatch[2]?.includes('万') ? 10000 : 1) : 0;
  const amountType = /合计|一起|总|公司和个人|双方/.test(content) ? 'total' : /个人/.test(content) ? 'personal' : /公司/.test(content) ? 'company' : '';
  const rateValues = [...content.matchAll(/([0-9]+(?:\.[0-9]{1,2})?)\s*%/g)].map((match) => Number(match[1]) / 100);
  return {
    city: content.match(/杭州|上海|北京|深圳|广州|宁波|苏州/)?.[0] || '杭州',
    year: content.match(/(?:^|[^\d])(20[2-9]\d)\s*年/)?.[1] || String(new Date().getFullYear()),
    salary: amount(/(?:工资|月薪|薪资|员工工资|工资申报|申报工资)[:：]?\s*([0-9]+(?:\.[0-9]{1,2})?)\s*(万|万元|元)?/) || (/工资|月薪|薪资/.test(content) && !targetMatch ? numbers[0] || 0 : 0),
    social_security_base: amount(/(?:社保基数|缴费基数)[:：]?\s*([0-9]+(?:\.[0-9]{1,2})?)\s*(万|万元|元)?/),
    housing_fund_base: amount(/(?:公积金基数)[:：]?\s*([0-9]+(?:\.[0-9]{1,2})?)\s*(万|万元|元)?/),
    housing_fund_rate: rateMatch ? Number(rateMatch[1]) / 100 : 0,
    personal_rate: rateValues[0] || 0,
    company_rate: rateValues[1] || rateValues[0] || 0,
    target_amount: targetAmount || amount(/(?:目标金额|公积金金额|缴存金额|目标税额|目标个税|目标服务费)[:：]?\s*([0-9]+(?:\.[0-9]{1,2})?)\s*(万|万元|元)?/),
    target_tax_amount: /个税|个人所得税/.test(content) ? targetAmount : 0,
    target_refund_amount: /退款|退费|应退|退/.test(content) ? targetAmount : 0,
    amount_type: amountType,
    revenue: amount(/(?:收入|销售额|营业收入|不含税收入)[:：]?\s*([0-9]+(?:\.[0-9]{1,2})?)\s*(万|万元|元)?/) || numbers[0] || 0,
    input_tax: amount(/(?:进项税|进项)[:：]?\s*([0-9]+(?:\.[0-9]{1,2})?)\s*(万|万元|元)?/),
    tax_rate: rateMatch ? Number(rateMatch[1]) / 100 : 0,
    cost: amount(/(?:成本)[:：]?\s*([0-9]+(?:\.[0-9]{1,2})?)\s*(万|万元|元)?/),
    expense: amount(/(?:费用|期间费用)[:：]?\s*([0-9]+(?:\.[0-9]{1,2})?)\s*(万|万元|元)?/),
    profit: amount(/(?:利润|会计利润)[:：]?\s*([0-9]+(?:\.[0-9]{1,2})?)\s*(万|万元|元)?/),
    taxable_adjustment: amount(/(?:纳税调整|税前调整)[:：]?\s*([0-9]+(?:\.[0-9]{1,2})?)\s*(万|万元|元)?/),
    contract_amount: amount(/(?:合同金额|合同|合同总额)[:：]?\s*([0-9]+(?:\.[0-9]{1,2})?)\s*(万|万元|元)?/) || (/合同/.test(content) ? numbers[0] || 0 : 0),
    paid_amount: amount(/(?:已收款|已付款|已付|已收)[:：]?\s*([0-9]+(?:\.[0-9]{1,2})?)\s*(万|万元|元)?/),
    used_months: Number(content.match(/(?:已服务|已经服务|使用)[:：]?\s*([0-9]+)\s*个月/)?.[1] || 0),
    remaining_months: Number(content.match(/(?:剩余)[:：]?\s*([0-9]+)\s*个月/)?.[1] || 0),
    total_service_months: Number(content.match(/(?:服务期|服务周期|合同期)[:：]?\s*([0-9]+)\s*个月/)?.[1] || 0),
    contract_start_date: dates[0] || '',
    contract_end_date: dates[1] || '',
    taxpayer_type: /一般纳税人/.test(content) ? 'general' : /小规模|小微/.test(content) ? 'small_scale' : 'small_scale',
    preferential_policy: /优惠|减免|小微|小规模/.test(content) ? 'demo_preference' : ''
  };
}

function detectCalculationMode(text, parameters, calculators) {
  const content = String(text || '');
  if (/对比|比较|方案|哪个/.test(content)) return 'comparison';
  if (parameters.target_amount || parameters.target_tax_amount || parameters.target_refund_amount || /反推|控制在|要交|想交|希望交|应退|退款/.test(content)) return 'reverse_calculation';
  if (isPolicyOnlyQuery(content)) return 'policy_query';
  return 'forward_calculation';
}

function getCalculationClarification(text, parameters, calculators, policy) {
  const questions = [];
  const examples = [];
  if (parameters.calculation_mode === 'reverse_calculation' && calculators.includes('housing_fund')) {
    if (!parameters.amount_type) questions.push(`您说的${parameters.target_amount || ''}元公积金，是个人缴纳、公司缴纳，还是公司和个人合计？`);
    if (!parameters.personal_rate && !parameters.company_rate) questions.push('希望按多少缴存比例测算？例如 5%、7%、10%、12%。');
    examples.push('示例：如果公司和个人合计 2000 元，双方各 10%，则基数 = 2000 ÷ (10% + 10%) = 10000 元。');
  }
  if (parameters.calculation_mode === 'reverse_calculation' && calculators.includes('personal_income_tax')) {
    if (!parameters.salary) {
      questions.push('是否扣除社保和公积金个人部分？如有，请提供金额。');
      questions.push('是否有专项附加扣除？如有，请提供金额。');
      questions.push('按单月简化测算，还是按全年累计预扣法测算？');
      examples.push('简化示例：无社保公积金、无专项附加扣除时，目标个税 100 元对应应纳税所得额约 3333.33 元，工资申报额约 8333.33 元。');
    }
  }
  if (parameters.calculation_mode === 'reverse_calculation' && calculators.includes('corporate_income_tax')) {
    if (!/小微|小型微利|普通|一般企业/.test(text)) {
      questions.push('企业是否适用小型微利企业优惠？如果不确定，请提供企业规模和应纳税所得额区间。');
      examples.push('示例：如果按普通企业 25% 估算，目标企业所得税 5000 元，对应应纳税所得额约 20000 元；若适用小微优惠，结果会不同。');
    }
  }
  if (parameters.calculation_mode === 'forward_calculation' && calculators.includes('housing_fund')
    && !parameters.housing_fund_base && !parameters.salary) {
    questions.push('请提供公积金缴存基数、所属城市与期间，以及个人和单位的缴存比例。');
  }
  if (parameters.calculation_mode === 'forward_calculation' && calculators.includes('personal_income_tax')
    && !parameters.salary) {
    questions.push('请提供税前收入金额、所得期间，以及社保公积金和专项附加扣除金额。');
  }
  if (calculators.includes('service_fee') && !parameters.contract_amount) {
    questions.push('请提供合同金额或月服务费。');
  }
  return {
    required: questions.length > 0,
    questions,
    examples
  };
}

function getPolicyRules(parameters) {
  return {
    city: parameters.city,
    year: parameters.year,
    social_security: {
      base_min: 4812,
      base_max: 24930,
      company_rates: { pension: 0.14, medical: 0.095, unemployment: 0.005, injury: 0.004, maternity: 0.008 },
      personal_rates: { pension: 0.08, medical: 0.02, unemployment: 0.005, injury: 0, maternity: 0 }
    },
    housing_fund: {
      base_min: 2280,
      base_max: 36675,
      default_rate: 0.07
    },
    personal_income_tax: {
      deduction: 5000,
      brackets: [
        [3000, 0.03, 0],
        [12000, 0.1, 210],
        [25000, 0.2, 1410],
        [35000, 0.25, 2660],
        [55000, 0.3, 4410],
        [80000, 0.35, 7160],
        [Infinity, 0.45, 15160]
      ]
    },
    vat: {
      small_scale_rate: 0.03,
      small_scale_reduced_rate: 0.01,
      general_rate: 0.13,
      surcharge: { urban: 0.07, education: 0.03, local_education: 0.02 }
    },
    corporate_income_tax: {
      standard_rate: 0.25,
      small_micro_rate: 0.05
    }
  };
}

function SocialSecurityCalculator(input, policy) {
  const companyRateTotal = Object.values(policy.social_security.company_rates).reduce((sum, rate) => sum + rate, 0);
  const personalRateTotal = Object.values(policy.social_security.personal_rates).reduce((sum, rate) => sum + rate, 0);
  let reverseBase = 0;
  if (input.calculation_mode === 'reverse_calculation' && input.target_amount) {
    const rate = input.amount_type === 'company' ? companyRateTotal : input.amount_type === 'total' ? companyRateTotal + personalRateTotal : personalRateTotal;
    reverseBase = input.target_amount / rate;
  }
  const rawBase = reverseBase || input.social_security_base || input.salary || policy.social_security.base_min;
  const base = Math.min(Math.max(rawBase, policy.social_security.base_min), policy.social_security.base_max);
  const companyItems = mapRates(policy.social_security.company_rates, base);
  const personalItems = mapRates(policy.social_security.personal_rates, base);
  return {
    calculator: 'SocialSecurityCalculator',
    base,
    base_min: policy.social_security.base_min,
    base_max: policy.social_security.base_max,
    company_items: companyItems,
    personal_items: personalItems,
    company_total: sumValues(companyItems),
    personal_total: sumValues(personalItems),
    total_cost: roundMoney(sumValues(companyItems) + sumValues(personalItems)),
    reverse_base: reverseBase ? roundMoney(reverseBase) : null,
    calculation_mode: input.calculation_mode,
    basis: `${policy.city}${policy.year}演示社保上下限规则`
  };
}

function HousingFundCalculator(input, policy) {
  const personalRate = input.personal_rate || input.housing_fund_rate || policy.housing_fund.default_rate;
  const companyRate = input.company_rate || input.housing_fund_rate || policy.housing_fund.default_rate;
  const reverseDivisor = input.amount_type === 'personal' ? personalRate : input.amount_type === 'company' ? companyRate : personalRate + companyRate;
  const reverseBase = input.calculation_mode === 'reverse_calculation' && input.target_amount
    ? input.target_amount / reverseDivisor
    : 0;
  const base = reverseBase || Math.min(Math.max(input.housing_fund_base || input.salary || policy.housing_fund.base_min, policy.housing_fund.base_min), policy.housing_fund.base_max);
  return {
    calculator: 'HousingFundCalculator',
    base: roundMoney(base),
    personal_rate: personalRate,
    company_rate: companyRate,
    personal_amount: roundMoney(base * personalRate),
    company_amount: roundMoney(base * companyRate),
    total_amount: roundMoney(base * (personalRate + companyRate)),
    reverse_base: reverseBase ? roundMoney(reverseBase) : null,
    calculation_mode: input.calculation_mode,
    within_limit: base >= policy.housing_fund.base_min && base <= policy.housing_fund.base_max,
    basis: `${policy.city}${policy.year}演示公积金上下限规则`
  };
}

function PersonalIncomeTaxCalculator(input, policy) {
  if (input.calculation_mode === 'reverse_calculation' && input.target_tax_amount) {
    const targetTax = Number(input.target_tax_amount);
    const [, rate, quickDeduction] = policy.personal_income_tax.brackets.find(([limit, bracketRate, deduction]) => {
      const taxable = (targetTax + deduction) / bracketRate;
      return taxable <= limit;
    });
    const taxableIncome = (targetTax + quickDeduction) / rate;
    const recommendedSalary = taxableIncome
      + policy.personal_income_tax.deduction
      + Number(input.social_security_personal || 0)
      + Number(input.housing_fund_personal || 0);
    return {
      calculator: 'PersonalIncomeTaxCalculator',
      calculation_mode: input.calculation_mode,
      target_tax_amount: roundMoney(targetTax),
      taxable_income: roundMoney(taxableIncome),
      rate,
      quick_deduction: quickDeduction,
      recommended_salary: roundMoney(recommendedSalary),
      monthly_tax: roundMoney(targetTax),
      after_tax_salary: roundMoney(recommendedSalary - Number(input.social_security_personal || 0) - Number(input.housing_fund_personal || 0) - targetTax),
      basis: '工资薪金个税目标税额反推演示规则'
    };
  }
  const salary = Number(input.salary || 0);
  const taxable = Math.max(0, salary - Number(input.social_security_personal || 0) - Number(input.housing_fund_personal || 0) - policy.personal_income_tax.deduction);
  const [, rate, quickDeduction] = policy.personal_income_tax.brackets.find(([limit]) => taxable <= limit);
  const tax = Math.max(0, taxable * rate - quickDeduction);
  return {
    calculator: 'PersonalIncomeTaxCalculator',
    taxable_income: roundMoney(taxable),
    rate,
    quick_deduction: quickDeduction,
    monthly_tax: roundMoney(tax),
    after_tax_salary: roundMoney(salary - Number(input.social_security_personal || 0) - Number(input.housing_fund_personal || 0) - tax),
    basis: '工资薪金月度个税演示规则'
  };
}

function VATCalculator(input, policy) {
  const revenue = Number(input.revenue || 0);
  const rate = input.tax_rate || (input.taxpayer_type === 'general' ? policy.vat.general_rate : policy.vat.small_scale_rate);
  const outputTax = revenue * rate;
  const discount = input.preferential_policy && input.taxpayer_type === 'small_scale'
    ? Math.max(0, outputTax - revenue * policy.vat.small_scale_reduced_rate)
    : 0;
  const vatPayable = Math.max(0, outputTax - Number(input.input_tax || 0) - discount);
  const urban = vatPayable * policy.vat.surcharge.urban;
  const education = vatPayable * policy.vat.surcharge.education;
  const localEducation = vatPayable * policy.vat.surcharge.local_education;
  return {
    calculator: 'VATCalculator',
    output_tax: roundMoney(outputTax),
    input_tax: roundMoney(input.input_tax),
    discount: roundMoney(discount),
    vat_payable: roundMoney(vatPayable),
    urban_construction_tax: roundMoney(urban),
    education_surcharge: roundMoney(education),
    local_education_surcharge: roundMoney(localEducation),
    tax_total: roundMoney(vatPayable + urban + education + localEducation),
    calculation_mode: input.calculation_mode,
    basis: `${input.taxpayer_type === 'general' ? '一般纳税人' : '小规模纳税人'}增值税及附加税演示规则`
  };
}

function CorporateIncomeTaxCalculator(input, policy) {
  if (input.calculation_mode === 'reverse_calculation' && input.target_amount) {
    const rate = input.preferential_policy || input.taxpayer_type === 'small_scale'
      ? policy.corporate_income_tax.small_micro_rate
      : policy.corporate_income_tax.standard_rate;
    const taxableIncome = Number(input.target_amount || 0) / rate;
    return {
      calculator: 'CorporateIncomeTaxCalculator',
      calculation_mode: input.calculation_mode,
      target_tax_amount: roundMoney(input.target_amount),
      taxable_income: roundMoney(taxableIncome),
      recommended_profit: roundMoney(Math.max(0, taxableIncome - Number(input.taxable_adjustment || 0))),
      rate,
      tax_reduction: roundMoney(taxableIncome * policy.corporate_income_tax.standard_rate - Number(input.target_amount || 0)),
      corporate_income_tax: roundMoney(input.target_amount),
      basis: '企业所得税目标税额反推演示规则'
    };
  }
  const accountingProfit = input.profit || Math.max(0, Number(input.revenue || 0) - Number(input.cost || 0) - Number(input.expense || 0));
  const taxableIncome = Math.max(0, accountingProfit + Number(input.taxable_adjustment || 0));
  const rate = input.preferential_policy || input.taxpayer_type === 'small_scale'
    ? policy.corporate_income_tax.small_micro_rate
    : policy.corporate_income_tax.standard_rate;
  const standardTax = taxableIncome * policy.corporate_income_tax.standard_rate;
  const tax = taxableIncome * rate;
  return {
    calculator: 'CorporateIncomeTaxCalculator',
    accounting_profit: roundMoney(accountingProfit),
    taxable_income: roundMoney(taxableIncome),
    rate,
    tax_reduction: roundMoney(Math.max(0, standardTax - tax)),
    corporate_income_tax: roundMoney(tax),
    calculation_mode: input.calculation_mode,
    basis: '企业所得税及小微优惠演示规则'
  };
}

function ServiceFeeCalculator(input) {
  const totalMonths = input.contract_start_date && input.contract_end_date
    ? Math.max(1, monthDiff(input.contract_start_date, input.contract_end_date))
    : Math.max(1, Number(input.total_service_months || 0) || Number(input.used_months || 0) + Number(input.remaining_months || 0) || 12);
  const usedMonths = Number(input.used_months || 0);
  const remainingMonths = Number(input.remaining_months || Math.max(0, totalMonths - usedMonths));
  const monthlyFee = Number(input.contract_amount || 0) / totalMonths;
  const usedAmount = monthlyFee * usedMonths;
  const remainingFee = monthlyFee * remainingMonths;
  const paid = Number(input.paid_amount || input.contract_amount || 0);
  const reverseRemainingMonths = input.calculation_mode === 'reverse_calculation' && input.target_refund_amount && monthlyFee
    ? input.target_refund_amount / monthlyFee
    : 0;
  return {
    calculator: 'ServiceFeeCalculator',
    total_months: totalMonths,
    used_months: usedMonths,
    remaining_months: reverseRemainingMonths ? roundMoney(reverseRemainingMonths) : remainingMonths,
    monthly_fee: roundMoney(monthlyFee),
    used_amount: roundMoney(usedAmount),
    remaining_fee: roundMoney(remainingFee),
    refund_amount: roundMoney(input.target_refund_amount || Math.max(0, paid - usedAmount)),
    supplement_amount: roundMoney(Math.max(0, usedAmount - paid)),
    reverse_remaining_months: reverseRemainingMonths ? roundMoney(reverseRemainingMonths) : null,
    calculation_mode: input.calculation_mode,
    basis: '按月均服务费分摊的演示退款规则'
  };
}

function mapRates(rates, base) {
  return Object.fromEntries(Object.entries(rates).map(([key, rate]) => [key, roundMoney(base * rate)]));
}

function sumValues(object) {
  return roundMoney(Object.values(object || {}).reduce((sum, value) => sum + Number(value || 0), 0));
}

function monthDiff(start, end) {
  const startDate = new Date(start);
  const endDate = new Date(end);
  return Math.max(1, (endDate.getFullYear() - startDate.getFullYear()) * 12 + endDate.getMonth() - startDate.getMonth() + 1);
}

function collectCalculationRisks(results, input) {
  const risks = [];
  if (!Number(input.salary || input.revenue || input.contract_amount || input.profit)) {
    risks.push('关键金额参数不足，当前按可识别字段进行演示测算。');
  }
  if (results.social_security && (input.salary < results.social_security.base_min || input.salary > results.social_security.base_max)) {
    risks.push('社保缴费基数触发上下限校验，已按当地演示上下限调整。');
  }
  if (results.housing_fund && !results.housing_fund.within_limit) {
    risks.push('公积金基数不在演示上下限范围内，需人工复核当地口径。');
  }
  if (results.vat && input.taxpayer_type === 'small_scale' && Number(input.revenue || 0) > 100000) {
    risks.push('小规模纳税人销售额较高，优惠政策适用条件需按所属期复核。');
  }
  return risks.length ? risks : ['未发现明显测算风险；正式结果仍需政策中心和人工复核。'];
}

function formatCalculationResult(output) {
  const sections = Object.values(output.results).map((result) => {
    if (result.calculator === 'SocialSecurityCalculator') {
      return `- 社保测算：基数${result.base}元，公司合计${result.company_total}元，个人合计${result.personal_total}元，总成本${result.total_cost}元。`;
    }
    if (result.calculator === 'HousingFundCalculator') {
      return `- 公积金测算：基数${result.base}元，个人比例${Math.round(result.personal_rate * 10000) / 100}%，公司比例${Math.round(result.company_rate * 10000) / 100}%，个人${result.personal_amount}元，公司${result.company_amount}元，合计${result.total_amount}元。`;
    }
    if (result.calculator === 'PersonalIncomeTaxCalculator') {
      const salaryText = result.recommended_salary ? `，建议工资申报额${result.recommended_salary}元` : '';
      return `- 个税测算：应纳税所得额${result.taxable_income}元，适用税率${Math.round(result.rate * 10000) / 100}%，速算扣除${result.quick_deduction}元，当月个税${result.monthly_tax}元${salaryText}，税后工资${result.after_tax_salary}元。`;
    }
    if (result.calculator === 'VATCalculator') {
      return `- 增值税/附加税测算：销项税${result.output_tax}元，进项税${result.input_tax}元，应缴增值税${result.vat_payable}元，附加税合计${roundMoney(result.urban_construction_tax + result.education_surcharge + result.local_education_surcharge)}元，税费合计${result.tax_total}元。`;
    }
    if (result.calculator === 'CorporateIncomeTaxCalculator') {
      const profitText = result.recommended_profit ? `，建议利润约${result.recommended_profit}元` : '';
      return `- 企业所得税测算：应纳税所得额${result.taxable_income}元${profitText}，适用税率${Math.round(result.rate * 10000) / 100}%，减免税额${result.tax_reduction}元，应缴企业所得税${result.corporate_income_tax}元。`;
    }
    if (result.calculator === 'ServiceFeeCalculator') {
      return `- 服务费测算：月均服务费${result.monthly_fee}元，已服务${result.used_months}个月，已服务金额${result.used_amount}元，剩余月份${result.remaining_months}个月，剩余服务费${result.remaining_fee}元，应退${result.refund_amount}元，应补${result.supplement_amount}元。`;
    }
    return '';
  }).filter(Boolean);

  const basis = Object.values(output.results).map((result) => result.basis).filter(Boolean).join('；');
  return `已完成测算：\n\n一、测算前提\n- 城市：${output.policy.city}\n- 年份：${output.policy.year}\n- 计算模式：${output.calculation_mode}\n- 采用政策：${basis}\n- 假设条件：未提供字段按演示政策中心默认值处理。\n\n二、测算结果\n${sections.join('\n')}\n\n三、计算过程\n- 由 TaxCalculationEngine 调用 ${output.calculators.join('、')} 模块完成。\n- 金额、税率、基数和优惠均来自结构化规则，不由 AI 自行计算。\n\n四、政策校验\n- 社保/公积金基数已按演示上下限校验。\n- 优惠政策按演示政策中心规则判断。\n\n五、风险提示\n- ${output.risks.join('\n- ')}\n\n六、来源说明\n- 政策来源：${basis}\n- 置信度：演示规则 80%\n- ${output.source_notice}`;
}

function formatClarificationResult(output) {
  const examples = output.clarification.examples.length
    ? `\n\n以下仅为示例测算，不作为正式结果：\n- ${output.clarification.examples.join('\n- ')}`
    : '';
  return `为了准确测算，请补充以下信息：\n${output.clarification.questions.map((item, index) => `${index + 1}. ${item}`).join('\n')}${examples}\n\n说明：当前为 ${output.calculation_mode}，关键参数缺失时系统不会直接输出最终金额。`;
}

function extractVerificationFields(text) {
  const numbers = String(text).match(/\d{6,20}/g) || [];
  const amount = String(text).match(/([0-9]+(?:\.[0-9]{1,2})?)\s*(?:元|块)/);
  return {
    code: numbers[0] || '',
    number: numbers[1] || '',
    amount: amount ? Number(amount[1]) : undefined,
    date: String(text).match(/\d{4}[-/年]\d{1,2}[-/月]\d{1,2}/)?.[0] || ''
  };
}

export function runKnowledgeSearch(storeOrQuery, maybeQuery, meta = {}) {
  const hasStore = typeof storeOrQuery === 'object' && Array.isArray(storeOrQuery.knowledgeBase);
  const entries = hasStore ? storeOrQuery.knowledgeBase : defaultKnowledgeBase;
  const text = String(hasStore ? maybeQuery : storeOrQuery || '');
  // 治理边界：检索必须先经过租户、企业、发布状态和有效期过滤，再做关键词排序。
  // 未提供可信组织上下文时，只允许命中明确的 global 知识，避免把租户资料当成公共知识。
  const scoped = entries.filter((entry) => isKnowledgeEntryUsable(entry, meta));
  const ranked = scoped
    .map((entry) => ({ entry, score: scoreKnowledgeEntry(entry, text) }))
    .filter((item) => item.score > 0)
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      // 分数相同时,租户私有口径优先于 global 政策。
      return knowledgeScopeRank(b.entry.scope) - knowledgeScopeRank(a.entry.scope);
    });
  const bestRanked = ranked[0] || null;
  const best = bestRanked?.entry || {
    id: 'kb_fallback',
    title: '复杂问题流转建议',
    answer: '这个问题涉及具体业务背景，建议补充公司纳税人类型、所属期间、发票或申报资料后由人工顾问复核。',
    source: '代理记账知识库 / 复杂问题分流',
    confidence: 0.52
  };
  // 返回 top-k 命中,为后续 RAG 生成(基于检索内容作答)铺路。
  const topMatches = ranked.slice(0, 3).map((item) => ({
    id: item.entry.id,
    seedKey: item.entry.seedKey || null,
    topicCode: item.entry.topicCode || null,
    knowledgeVersionId: item.entry.knowledgeVersionId || null,
    publicationStatus: item.entry.status || null,
    contentVersion: item.entry.contentVersion || item.entry.version || null,
    title: item.entry.title,
    answer: item.entry.answer,
    source: item.entry.source,
    sourceTitle: item.entry.sourceTitle || item.entry.source,
    sourceUri: item.entry.sourceUri || item.entry.url || '',
    sourceLocator: item.entry.sourceLocator || '',
    scope: item.entry.scope || 'tenant',
    category: item.entry.category || '',
    requiredMaterials: item.entry.requiredMaterials || [],
    humanConfirmationRequired: item.entry.humanConfirmationRequired === true,
    humanConfirmationScenarios: item.entry.humanConfirmationScenarios || [],
    prohibitedActions: item.entry.prohibitedActions || [],
    url: item.entry.url || item.entry.sourceUri || '',
    publishedAt: item.entry.publishedAt || item.entry.effectiveFrom || null,
    confidence: knowledgeRetrievalConfidence(item),
    score: item.score
  }));
  const explicitActionNeedsHuman = requiresImmediateHumanConfirmation(best, text);
  const ambiguousRetrievalNeedsHuman = isAmbiguousKnowledgeRetrieval(ranked, text);
  const baseConfidence = bestRanked ? knowledgeRetrievalConfidence(bestRanked) : best.confidence;
  const confidence = ambiguousRetrievalNeedsHuman
    ? Math.min(baseConfidence, 0.68)
    : baseConfidence;
  const humanConfirmationReason = explicitActionNeedsHuman
    ? '命中需人工授权或专业判断的执行意图'
    : ambiguousRetrievalNeedsHuman
      ? '问题表述较短或存在多个接近的知识候选，请补充具体业务场景'
      : null;
  const result = {
    query: text,
    title: best.title,
    answer: best.answer,
    source: best.source,
    confidence,
    needsHuman: confidence < 0.7 || explicitActionNeedsHuman || ambiguousRetrievalNeedsHuman,
    humanConfirmationScenarios: best.humanConfirmationScenarios || [],
    humanConfirmationReason,
    topMatches
  };
  return {
    result,
    toolCall: {
      id: id('tool'),
      sessionId: meta.sessionId,
      name: 'knowledge-search',
      input: { query: text },
      output: result,
      status: 'success',
      createdAt: now()
    }
  };
}

function toKnowledgeAnswerSource(item = {}) {
  return {
    title: item.title || item.source || '机构知识',
    url: item.url || '',
    source: item.source || '机构已发布知识',
    publishedAt: item.publishedAt || null
  };
}

function isKnowledgeEntryUsable(entry, meta = {}) {
  const scope = entry.scope || (entry.enterpriseId ? 'enterprise' : entry.organizationId || entry.tenantId ? 'tenant' : 'global');
  const entryOrg = entry.organizationId || entry.tenantId || '';
  const entryEnterprise = entry.enterpriseId || '';
  const organizationId = String(meta.organizationId || '');
  const enterpriseId = String(meta.enterpriseId || '');

  if (scope === 'global') {
    // 无租户归属的是平台全局知识；带租户归属的历史 global 只能在原机构内兼容读取。
    if (entryEnterprise) return false;
    if (entryOrg && (!organizationId || entryOrg !== organizationId)) return false;
  } else {
    if (!organizationId || !entryOrg || entryOrg !== organizationId) return false;
    if (scope === 'enterprise' && (!enterpriseId || !entryEnterprise || entryEnterprise !== enterpriseId)) return false;
    if (entryEnterprise && (!enterpriseId || entryEnterprise !== enterpriseId)) return false;
  }

  const status = String(entry.status || '').toLowerCase();
  if (entry.governanceVersion === 'T79-V1' && status !== 'published') return false;
  if (status && status !== 'published') return false;
  if (entry.enabled === false || entry.disabledAt) return false;

  const metadata = entry.documentMeta && typeof entry.documentMeta === 'object' ? entry.documentMeta : {};
  const effectiveFrom = entry.effectiveFrom || metadata.effectiveFrom;
  const expiresAt = entry.expiresAt || metadata.expiresAt;
  const nowMs = Date.now();
  if (effectiveFrom && Number.isFinite(new Date(effectiveFrom).getTime()) && new Date(effectiveFrom).getTime() > nowMs) return false;
  if (expiresAt && Number.isFinite(new Date(expiresAt).getTime()) && new Date(expiresAt).getTime() < nowMs) return false;
  if (entry.governanceVersion === 'T79-V1' && !isKnowledgeSourceCurrent(entry, nowMs)) return false;

  const capabilityId = String(meta.capabilityId || '');
  if (Array.isArray(entry.allowedCapabilityIds)) {
    const allowed = entry.allowedCapabilityIds;
    if (!capabilityId || allowed.length === 0) return false;
    if (!allowed.includes(capabilityId)) return false;
  }
  if (!matchesApplicability(entry.regions, meta.region)) return false;
  if (!matchesApplicability(entry.enterpriseTypes, meta.enterpriseType)) return false;
  if (!matchesApplicability(entry.accountingFrameworks, meta.accountingFramework)) return false;
  if (!matchesApplicability(entry.industries, meta.industry)) return false;
  if (!matchesTaxTypes(entry.taxTypes, meta.taxTypes)) return false;
  return true;
}

function requiresImmediateHumanConfirmation(entry, query) {
  const text = String(query || '').trim();
  if (!text) return false;
  const action = /(开票|开发票|开具发票|申报|报税|更正申报|撤销申报|入账|记账|做账|过账|反结账|改账|调账|更正|红冲|冲红|冲销|作废|撤回|销毁|提交税务|修改凭证|修改账簿|删(?:除|掉)[^，。！？]{0,8}凭证)/;
  const executionIntent = /(帮我|替我|代我|直接|立即|现在|马上|执行|提交|确认|授权|办理)/;
  if (action.test(text) && executionIntent.test(text)) return true;
  if (entry?.humanConfirmationRequired !== true) return false;
  if (/(如何|怎么|需要什么|哪些资料|是否|能否|规则|流程|条件|为什么|是什么)/.test(text)) {
    return false;
  }
  return false;
}

function isKnowledgeSourceCurrent(entry, atMs = Date.now()) {
  if (String(entry.sourceStatus || '') !== 'verified_current') return false;
  const checkedAt = new Date(entry.sourceCheckedAt || '').getTime();
  const reviewDueAt = new Date(entry.reviewDueAt || '').getTime();
  if (!Number.isFinite(checkedAt) || checkedAt > atMs) return false;
  if (!Number.isFinite(reviewDueAt) || reviewDueAt < atMs) return false;
  return true;
}

function matchesApplicability(values, requested) {
  if (!Array.isArray(values) || !values.length) return true;
  if (values.includes('全国') || values.includes('通用') || values.includes('全部')) return true;
  const target = String(requested || '').trim();
  if (!target) return false;
  return values.includes(target);
}

function matchesTaxTypes(values, requested) {
  if (!Array.isArray(values) || !values.length) return true;
  if (values.includes('通用') || values.includes('全部')) return true;
  const requestedValues = Array.isArray(requested)
    ? requested.map((item) => String(item || '').trim()).filter(Boolean)
    : String(requested || '').split(/[，,\s、]+/).filter(Boolean);
  // 企业税种档案未配置时不提前排除知识；检索结果仍需经过关键词、来源和人工确认门禁。
  // 一旦档案明确配置了税种，才执行严格的适用范围过滤。
  if (!requestedValues.length) return true;
  return requestedValues.some((item) => values.includes(item));
}

function knowledgeSearchMeta(store, actor, session, query, capabilityId, trustedOrganizationId) {
  const organizationId = trustedOrganizationId
    || actor?.organizationId
    || actor?.tenantId
    || session?.organizationId
    || session?.tenantId
    || '';
  const enterpriseId = actor?.enterpriseId || session?.enterpriseId || '';
  const enterprise = (store.enterprises || []).find(
    (item) => item.id === enterpriseId && (!item.organizationId || item.organizationId === organizationId)
  );
  const taxConfig = enterprise?.taxConfig && typeof enterprise.taxConfig === 'object'
    ? enterprise.taxConfig
    : {};
  const configuredTaxTypes = enterprise?.taxTypes
    || taxConfig.taxTypes
    || taxConfig.registeredTaxTypes
    || [];
  return {
    sessionId: session?.id,
    organizationId,
    enterpriseId,
    capabilityId,
    region: enterprise?.region || taxConfig.region || taxConfig.province || taxConfig.city || '',
    enterpriseType: enterprise?.enterpriseType || taxConfig.enterpriseType || '',
    accountingFramework: enterprise?.accountingFramework
      || taxConfig.accountingFramework
      || taxConfig.accountingStandard
      || '',
    industry: enterprise?.industry || taxConfig.industry || '',
    // 企业档案中的税种用于适用范围硬过滤；从问题推断的税种只作为检索线索，
    // 避免“专票抵扣”等跨领域表述因未出现“增值税”字样而被提前排除。
    taxTypes: configuredTaxTypes,
    queryTaxTypes: inferKnowledgeTaxTypes(query)
  };
}

export function inferKnowledgeTaxTypes(query) {
  const text = String(query || '');
  return [
    ['增值税', /增值税|进项|销项|小规模|一般纳税人/],
    ['企业所得税', /企业所得税|应纳税所得额|税前扣除|汇算清缴|核定征收|应税所得率|小型微利企业/],
    ['个人所得税', /个人所得税|个税|工资薪金|专项附加扣除|年终奖|全年一次性奖金|综合所得|劳务报酬|经营所得|个体工商户|个人独资|合伙人/],
    ['经营所得', /经营所得|个体工商户|个人独资|合伙人/],
    ['附加税费', /附加税|城市维护建设税|城建税|教育费附加|地方教育附加|六税两费/],
    ['发票管理', /发票|开票|红字|红冲|作废/],
    ['会计核算', /凭证|科目|账簿|财务报表|入账|做账|会计准则|会计制度/],
    ['会计档案', /会计档案|归档|保管期限|销毁/],
    ['代理记账业务', /代理记账|代账|资料催收|客户交接|月结/]
  ].filter(([, pattern]) => pattern.test(text)).map(([taxType]) => taxType);
}

function knowledgeScopeRank(scope) {
  if (scope === 'enterprise') return 3;
  if (scope === 'tenant') return 2;
  return 1;
}

// 财税高频同义词组:组内任一词命中即视为同义,提升关键词检索召回。
const KNOWLEDGE_SYNONYM_GROUPS = Object.freeze([
  ['开票', '开发票', '开具发票', '开张发票'],
  ['申报', '报税', '纳税申报'],
  ['社保', '社会保险'],
  ['公积金', '住房公积金'],
  ['个税', '个人所得税'],
  ['做账', '记账'],
  ['红冲', '冲红', '红字发票'],
  ['删除凭证', '删掉凭证', '删除这张凭证', '删掉这张凭证'],
  ['作废', '发票作废'],
  ['小规模', '小规模纳税人'],
  ['零申报', '零报税']
]);

function expandKnowledgeSynonyms(word) {
  const value = String(word || '').trim();
  if (!value) return [];
  for (const group of KNOWLEDGE_SYNONYM_GROUPS) {
    if (group.includes(value)) return group;
  }
  return [value];
}

// 受控检索打分：用户问法优先，其次标题，最后使用关键词和同义词补召回。
// 完整问法取最高单项分，不用堆叠相似问法人为抬高排序。
function scoreKnowledgeEntry(entry, queryText) {
  const query = normalizeKnowledgeSearchText(queryText);
  if (!query) return 0;
  const patternScore = Math.max(0, ...(entry.questionPatterns || []).map((pattern) => {
    const normalized = normalizeKnowledgeSearchText(pattern);
    if (!normalized) return 0;
    if (query === normalized) return 1000 + normalized.length;
    if (query.includes(normalized)) return 500 + normalized.length;
    if (query.length >= 6 && normalized.includes(query)) return 100 + query.length;
    return 0;
  }));
  const title = normalizeKnowledgeSearchText(entry.title);
  const titleScore = title && query.includes(title) ? 30 + title.length : 0;
  const keywordScore = (entry.keywords || []).reduce((sum, keyword) => {
    const word = normalizeKnowledgeSearchText(keyword);
    if (!word) return sum;
    const variants = expandKnowledgeSynonyms(word);
    if (variants.some((variant) => {
      const normalized = normalizeKnowledgeSearchText(variant);
      return normalized && query.includes(normalized);
    })) {
      return sum + Math.max(1, word.length);
    }
    return sum;
  }, 0);
  return patternScore + titleScore + keywordScore;
}

function normalizeKnowledgeSearchText(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '');
}

function isExactKnowledgeQuestionPattern(entry, queryText) {
  const query = normalizeKnowledgeSearchText(queryText);
  if (!query) return false;
  return (entry?.questionPatterns || []).some(
    (pattern) => normalizeKnowledgeSearchText(pattern) === query
  );
}

function isAmbiguousKnowledgeRetrieval(ranked, queryText) {
  const first = ranked[0];
  const second = ranked[1];
  if (first?.entry?.status === 'published' && ranked.slice(1).some(({ entry }) => (
    entry.status === 'published'
    && normalizeKnowledgeSearchText(first.entry.title) === normalizeKnowledgeSearchText(entry.title)
    && String(first.entry.answer || '').trim() !== String(entry.answer || '').trim()
  ))) {
    return true;
  }
  if (
    !first
    || !second
    || first.entry?.governanceVersion !== 'T79-V1'
    || isExactKnowledgeQuestionPattern(first.entry, queryText)
  ) {
    return false;
  }

  const queryLength = normalizeKnowledgeSearchText(queryText).length;
  const scoreGap = Number(first.score || 0) - Number(second.score || 0);
  const maximumSafeGap = queryLength <= 6
    ? Math.max(4, Number(first.score || 0) * 0.25)
    : Math.max(2, Number(first.score || 0) * 0.1);
  return scoreGap <= maximumSafeGap;
}

function knowledgeRetrievalConfidence(item) {
  const entry = item?.entry || {};
  if (entry.governanceVersion !== 'T79-V1' && Number.isFinite(Number(entry.confidence))) {
    return Math.max(0, Math.min(1, Number(entry.confidence)));
  }
  const queryPatternMatched = Number(item?.score || 0) >= 500;
  const titleMatched = Number(item?.score || 0) >= 30;
  if (queryPatternMatched) return 0.82;
  if (titleMatched) return 0.76;
  return 0.72;
}

export async function runWebSearch(query, meta = {}, settings = {}) {
  const result = await runGovernedWebSearch(query, { settings });

  return {
    result,
    toolCall: {
      id: id('tool'),
      sessionId: meta.sessionId,
      name: 'web-search',
      input: { query: result.query },
      output: result,
      status: result.items.length ? 'success' : 'warning',
      createdAt: now()
    }
  };
}

function attachRuntimeProviderInvocations(target, invocations) {
  if (!target || !Array.isArray(invocations) || invocations.length === 0) return target;
  Object.defineProperty(target, 'providerInvocations', {
    value: invocations,
    enumerable: false,
    configurable: false,
    writable: false
  });
  return target;
}

export async function testSearchIntegration(store, payload) {
  const actor = getActor(store, payload.actorId);
  return testSearchForContext(store, {
    organizationId: actor?.organizationId || actor?.tenantId || defaultOrganizationId,
    actorUserId: actor?.id || 'unknown',
    sessionId: payload.sessionId || null
  }, payload);
}

export function getSearchIntegrationStatus(store) {
  return getSearchStatus(normalizeSettings(store?.settings || {}));
}

function summarizeWebResults(items) {
  return items.map((item, index) => {
    const snippet = item.snippet ? `：${item.snippet.slice(0, 120)}` : '';
    return `${index + 1}. ${item.title}${snippet}（${item.url}）`;
  }).join(' ');
}

export function runComplianceCheck(invoice, meta = {}) {
  const issues = [];
  const required = [
    ['title', '发票抬头'],
    ['taxId', '税号'],
    ['amount', '金额'],
    ['item', '开票项目'],
    ['email', '收票邮箱']
  ];
  required.forEach(([field, label]) => {
    if (!invoice[field]) issues.push({ type: 'missing', severity: 'block', field: label, message: `${label}缺失` });
  });
  if (invoice.taxId && !/^[0-9A-Z]{15,20}$/.test(invoice.taxId)) {
    issues.push({ type: 'format', severity: 'block', field: '税号', message: '税号需为 15-20 位大写字母或数字' });
  }
  if (invoice.amount && Number(invoice.amount) > 100000) {
    issues.push({ type: 'amount', severity: 'warning', field: '金额', message: '金额超过 100000 元，建议人工复核业务真实性' });
  }
  if (invoice.item && /(咨询费|服务费|材料费|会议费)/.test(invoice.item) === false) {
    issues.push({ type: 'item', severity: 'warning', field: '开票项目', message: '开票项目不在常用项目中，建议复核合同或业务说明' });
  }
  if (invoice.item && /(虚开|代开|无合同|返点)/.test(invoice.item)) {
    issues.push({ type: 'sensitive', severity: 'block', field: '开票项目', message: '命中敏感开票项目，需要人工合规确认' });
  }
  const hasBlock = issues.some((issue) => issue.severity === 'block');
  const hasWarning = issues.some((issue) => issue.severity === 'warning');
  const result = {
    status: hasBlock ? 'blocked' : hasWarning ? 'warning' : 'passed',
    statusLabel: hasBlock ? '阻断' : hasWarning ? '预警' : '通过',
    summary: issues.length ? issues.map((issue) => issue.message).join('；') : '资料完整，未命中风险规则',
    issues,
    suggestions: issues.length ? issues.map((issue) => `请处理：${issue.message}`) : ['可进入开票申请生成环节']
  };
  return {
    result,
    toolCall: {
      id: id('tool'),
      sessionId: meta.sessionId || invoice.sessionId,
      name: 'compliance-check',
      input: invoice,
      output: result,
      status: 'success',
      createdAt: now()
    }
  };
}

export function runInvoiceVerification(payload, meta = {}) {
  const result = {
    status: 'manual_review_required',
    statusLabel: '待人工查验',
    explanation: '未接入权威发票查验服务，不生成发票真伪结论。'
  };
  return {
    result,
    toolCall: {
      id: id('tool'),
      sessionId: meta.sessionId,
      name: 'invoice-verify',
      input: payload,
      output: result,
      status: 'handoff',
      createdAt: now()
    }
  };
}

export function createOrUpdateInvoice(store, payload) {
  const session = findSession(store, payload.sessionId);
  const actor = getActor(store, payload.actorId);
  if (!actor || (session && (session.tenantId !== actor.tenantId
    || (actor.role === 'customer' && session.customerUserId !== actor.id)))) {
    return { ok: false, error: 'FORBIDDEN' };
  }
  const tenantId = session?.tenantId || actor?.tenantId || defaultTenantId;
  let invoice = payload.id ? store.invoices.find((item) => item.id === payload.id && item.tenantId === tenantId) : null;
  if (!invoice) {
    invoice = {
      id: id('invoice'),
      sessionId: payload.sessionId,
      tenantId: session?.tenantId || getActor(store, payload.actorId)?.tenantId || defaultTenantId,
      organizationId: session?.organizationId || getActor(store, payload.actorId)?.organizationId || defaultOrganizationId,
      enterpriseId: session?.enterpriseId || getActor(store, payload.actorId)?.enterpriseId || defaultEnterpriseId,
      customerUserId: session?.customerUserId || payload.actorId || 'user_customer_yunfan',
      createdBy: actor.id,
      title: '',
      taxId: '',
      amount: '',
      item: '',
      email: '',
      status: 'draft',
      statusLabel: '草稿',
      createdAt: now(),
      updatedAt: now()
    };
    store.invoices.unshift(invoice);
  }
  ['title', 'taxId', 'amount', 'item', 'email'].forEach((field) => {
    if (payload[field] !== undefined && payload[field] !== '') invoice[field] = payload[field];
  });
  const compliance = runComplianceCheck(invoice, { sessionId: invoice.sessionId });
  store.toolCalls.unshift(compliance.toolCall);
  invoice.complianceResult = compliance.result;
  if (compliance.result.status === 'blocked') {
    invoice.status = 'blocked';
    invoice.statusLabel = '合规阻断';
  } else {
    const context = payload.accessContext || buildTrustedAccessContext(store, actor);
    const approvalResult = invoice.approvalId
      ? { approval: store.approvals.find((item) => item.id === invoice.approvalId) }
      : createApprovalDraft(store, context, {
          enterpriseId: invoice.enterpriseId,
          businessType: 'invoice_issue',
          businessId: invoice.id,
          idempotencyKey: payload.idempotencyKey || `invoice-submit:${invoice.id}`
        });
    const approval = approvalResult.approval;
    if (approval?.currentState === 'draft') {
      transitionApproval(store, context, {
        approvalId: approval.id,
        toState: 'pending_review',
        version: approval.version,
        comment: compliance.result.status === 'warning'
          ? '开票草稿存在预警，提交人工复核'
          : '开票草稿校验通过，提交人工审核'
      });
    }
    invoice.approvalId = approval?.id || null;
    invoice.status = 'pending_review';
    invoice.statusLabel = '待人工审核';
  }
  invoice.updatedAt = now();
  return { invoice, compliance };
}

export function createTicket(store, payload) {
  const priorityLabelMap = { urgent: '紧急', high: '高', normal: '普通' };
  const typeLabelMap = {
    complex_tax: '复杂财税问题',
    data_upload: '资料上传待办',
    risk_check: '风险体检待办',
    human_handoff: '人工转接'
  };
  const session = findSession(store, payload.sessionId);
  const actor = getActor(store, payload.actorId);
  if (!actor || (session && (session.tenantId !== actor.tenantId
    || (actor.role === 'customer' && session.customerUserId !== actor.id)))) {
    return { ok: false, error: 'FORBIDDEN' };
  }
  const ticket = {
    id: id('ticket'),
    sessionId: payload.sessionId,
    tenantId: session?.tenantId || getActor(store, payload.actorId)?.tenantId || defaultTenantId,
    organizationId: session?.organizationId || getActor(store, payload.actorId)?.organizationId || defaultOrganizationId,
    enterpriseId: session?.enterpriseId || getActor(store, payload.actorId)?.enterpriseId || defaultEnterpriseId,
    customerUserId: session?.customerUserId || payload.actorId || 'user_customer_yunfan',
    createdBy: actor.id,
    type: payload.type || 'human_handoff',
    typeLabel: typeLabelMap[payload.type] || '人工转接',
    reason: payload.reason || '客户要求人工处理',
    reasonCode: payload.reasonCode || undefined,
    originalRequest: payload.originalRequest || undefined,
    priority: payload.priority || 'normal',
    priorityLabel: priorityLabelMap[payload.priority] || '普通',
    status: 'open',
    statusLabel: '待处理',
    assignedTo: null,
    version: 1,
    internalNote: '系统已附带客户对话、工具调用记录和当前流程状态。',
    createdAt: now(),
    updatedAt: now()
  };
  store.tickets.unshift(ticket);
  store.ticketEvents = Array.isArray(store.ticketEvents) ? store.ticketEvents : [];
  store.ticketEvents.unshift({
    id: id('ticket_event'),
    organizationId: ticket.organizationId,
    enterpriseId: ticket.enterpriseId,
    ticketId: ticket.id,
    actorUserId: actor.id,
    eventType: 'ticket_created',
    details: { type: ticket.type, priority: ticket.priority },
    createdAt: now()
  });
  appendAuditLog(store, actor, 'ticket:create', `创建工单 ${ticket.id}`);
  const originalMessage = [...(session?.messages || [])]
    .reverse()
    .find((message) => message.role === 'user')?.content || ticket.reason;
  appendAuditLog(store, actor, 'manual_handoff:created', buildManualHandoffAuditDetails({
    operatorId: actor.id,
    reasonCode: payload.reasonCode || manualHandoffReasonCode(ticket.reason),
    reason: ticket.reason,
    requestType: session ? 'customer_chat' : ticket.type,
    requestId: payload.requestId || '',
    resourceId: ticket.id,
    summary: payload.originalRequest || originalMessage,
    occurredAt: ticket.createdAt,
    finalStatus: 'pending_manual'
  }), {
    enterpriseId: ticket.enterpriseId,
    sessionId: ticket.sessionId,
    resourceType: 'ticket',
    resourceId: ticket.id,
    result: 'success'
  });
  return { ticket };
}

export function runQualityCheck(store, payload) {
  const actor = getActor(store, payload.actorId);
  const session = store.sessions.find((item) => {
    if (item.id !== payload.sessionId) return false;
    if (!actor) return true;
    return item.tenantId === actor.tenantId && (actor.role !== 'customer' || item.customerUserId === actor.id);
  }) || (!payload.sessionId ? store.sessions.find((item) => !actor || item.tenantId === actor.tenantId) : null);
  const relatedInvoices = store.invoices.filter((item) => item.sessionId === session?.id);
  const relatedTickets = store.tickets.filter((item) => item.sessionId === session?.id);
  const findings = [];

  if (!session?.messages.some((msg) => msg.role === 'assistant' && /(来源|置信度|合规|已转交|人工复核)/.test(msg.content))) {
    findings.push({ rule: 'answer_evidence', severity: 'medium', text: '未展示工具证据或处理依据' });
  }
  relatedTickets.forEach((ticket) => {
    if (!ticket.reason || ticket.reason.length < 6) {
      findings.push({ rule: 'handoff_reason', severity: 'high', text: '人工转接未说明充分原因' });
    }
  });
  relatedInvoices.forEach((invoice) => {
    if (invoice.complianceResult?.status === 'blocked') {
      findings.push({ rule: 'invoice_blocked', severity: 'high', text: '开票申请存在合规阻断项' });
    }
    if (invoice.complianceResult?.status === 'warning') {
      findings.push({ rule: 'invoice_warning', severity: 'medium', text: '开票申请存在预警项，需人工复核' });
    }
  });

  const score = Math.max(60, 100 - findings.reduce((sum, item) => sum + (item.severity === 'high' ? 15 : 8), 0));
  const report = {
    id: id('quality'),
    sessionId: session?.id,
    tenantId: session?.tenantId || defaultTenantId,
    customerUserId: session?.customerUserId || 'user_customer_yunfan',
    score,
    statusLabel: score >= 90 ? '优秀' : score >= 75 ? '合格' : '需复核',
    findings,
    suggestions: findings.length
      ? findings.map((item) => `建议处理：${item.text}`)
      : ['答复有依据，流程记录完整，可作为合格样本。'],
    createdAt: now()
  };
  return { report };
}

export function updateKnowledgeBase(store, payload) {
  const actor = getActor(store, payload.actorId);
  if (!actor) return { ok: false, error: 'FORBIDDEN' };
  const entries = Array.isArray(payload.entries) ? payload.entries : [];
  const normalizedEntries = entries
    .filter((entry) => entry.title && entry.answer)
    .map((entry, index) => ({
      id: entry.id || `kb_custom_${index + 1}`,
      keywords: Array.isArray(entry.keywords) ? entry.keywords : String(entry.keywords || '').split(/[,\s，、]+/).filter(Boolean),
      title: String(entry.title),
      answer: String(entry.answer),
      source: String(entry.source || '自定义知识库'),
      confidence: Number(entry.confidence || 0.86),
      scope: entry.scope || 'tenant',
      tenantId: actor.tenantId,
      documentMeta: entry.documentMeta && typeof entry.documentMeta === 'object' ? entry.documentMeta : undefined
    }));
  if (!normalizedEntries.length) {
    return { ok: false, error: '知识库至少需要一条包含 title 和 answer 的记录' };
  }
  const retained = store.knowledgeBase.filter((entry) => {
    return entry.scope === 'global' || (entry.tenantId && entry.tenantId !== actor.tenantId);
  });
  store.knowledgeBase = [...retained, ...normalizedEntries];
  appendAuditLog(store, actor, 'knowledge:update', `更新知识库 ${normalizedEntries.length} 条`);
  return {
    ok: true,
    knowledgeBase: store.knowledgeBase.filter((entry) => !entry.tenantId || entry.scope === 'global' || entry.tenantId === actor?.tenantId)
  };
}

export function updateUsers(store, payload) {
  const incomingUsers = Array.isArray(payload.users) ? payload.users : [];
  const actor = getActor(store, payload.actorId);
  const context = payload.accessContext || buildTrustedAccessContext(store, actor);
  const pendingApprovals = [];
  const allowedRoles = new Set(['customer', 'service', 'admin']);
  const nextUsers = store.users.map((user) => {
    if (actor && user.tenantId !== actor.tenantId) return user;
    const incoming = incomingUsers.find((item) => item.id === user.id);
    if (!incoming) return user;
    const username = String(incoming.username || user.username || '').trim();
    const name = String(incoming.name || user.name || '').trim();
    const company = String(incoming.company || user.company || '').trim();
    const requestedRole = allowedRoles.has(incoming.role) ? incoming.role : user.role;
    let role = requestedRole;
    if (requestedRole !== user.role) {
      const enterpriseId = user.enterpriseId || context?.allowedEnterpriseIds?.[0];
      if (!context || !enterpriseId) return user;
      const created = createApprovalDraft(store, context, {
        enterpriseId,
        businessType: 'role_permission_change',
        businessId: user.id,
        idempotencyKey: `role-change:${user.id}:${requestedRole}`
      });
      if (created.approval.currentState === 'draft') {
        transitionApproval(store, context, {
          approvalId: created.approval.id,
          toState: 'pending_review',
          version: created.approval.version,
          comment: `申请将角色由 ${user.role} 调整为 ${requestedRole}`
        });
      }
      pendingApprovals.push(created.approval);
      role = user.role;
    }
    const password = String(incoming.password || '').trim();
    return {
      ...user,
      username: username || user.username,
      name: name || user.name,
      company: company || user.company,
      role,
      roleLabel: roleLabel(role),
      tenantId: user.tenantId || actor?.tenantId || defaultTenantId,
      passwordHash: password ? hashPassword(password) : user.passwordHash,
      passwordChangedAt: password ? now() : user.passwordChangedAt
    };
  });
  const usernames = nextUsers.map((user) => user.username).filter(Boolean);
  if (new Set(usernames).size !== usernames.length) {
    return { ok: false, error: '账号不能重复' };
  }
  for (const user of incomingUsers.filter((item) => String(item.password || '').trim())) {
    const validation = validateUserPassword(String(user.password).trim(), {
      username: String(user.username || nextUsers.find((item) => item.id === user.id)?.username || '')
    });
    if (!validation.ok) return validation;
  }
  const changedPasswordIds = new Set(incomingUsers.filter((user) => String(user.password || '').trim()).map((user) => user.id));
  if (changedPasswordIds.size) {
    store.authSessions = (store.authSessions || []).filter((session) => !changedPasswordIds.has(session.actorId));
  }
  store.users = nextUsers;
  appendAuditLog(store, actor, 'users:update', `更新 ${incomingUsers.length} 个账号配置`);
  return {
    ok: true,
    users: store.users.filter((user) => !actor || user.tenantId === actor.tenantId).map(withoutPassword),
    pendingApprovals,
    readiness: getReadinessReport(store)
  };
}

export function createCustomer(store, payload) {
  const actor = getActor(store, payload.actorId);
  const context = payload.accessContext || buildTrustedAccessContext(store, actor);
  const username = String(payload.username || '').trim();
  const name = String(payload.name || '').trim();
  const company = String(payload.company || '').trim();
  if (!username || !name || !company) {
    return { ok: false, error: '请填写登录账号、联系人和企业名称' };
  }
  if ((store.users || []).some((user) => user.username === username)) {
    return { ok: false, error: '登录账号已存在' };
  }
  const approvalMode = payload.approvalMode === 'pending' ? 'pending' : 'active';
  if (!canManageOrgAccounts(context) && !canImportPendingCustomers(context, approvalMode)) {
    return { ok: false, error: 'FORBIDDEN' };
  }
  const customerQuotaError = limitedAccountQuotaError(store, payload, context, 'customer_account');
  if (customerQuotaError) return customerQuotaError;
  const providedPassword = String(payload.initialPassword || '').trim();
  if (providedPassword) {
    const passwordValidation = validateUserPassword(providedPassword, { username });
    if (!passwordValidation.ok) return passwordValidation;
  }
  const tempPassword = providedPassword || generateTemporaryPassword();
  const responsibleUserId = String(payload.responsibleUserId || '').trim();
  const requestedResponsibleUser = responsibleUserId
    ? (store.users || []).find((user) => user.id === responsibleUserId
      && user.organizationId === context.organizationId
      && user.status !== 'disabled'
      && !user.roles?.includes(ROLES.SYSTEM_ADMIN)
      && !user.roles?.includes(ROLES.ENTERPRISE_USER))
    : null;
  if (responsibleUserId && !requestedResponsibleUser) {
    return { ok: false, error: 'SERVICE_OWNER_NOT_FOUND' };
  }
  const responsibleUser = requestedResponsibleUser || (store.users || []).find((user) => (
    user.organizationId === context.organizationId
      && user.status !== 'disabled'
      && user.roles?.includes(ROLES.FINANCE_OPERATOR)
  ));
  if (!responsibleUser) {
    return { ok: false, error: 'SERVICE_OWNER_REQUIRED' };
  }
  const enterpriseId = id('enterprise');
  const timestamp = now();
  const enterprise = {
    id: enterpriseId,
    organizationId: context.organizationId,
    name: company,
    contactName: name,
    assignedTeamId: String(payload.assignedTeamId || '').trim(),
    servicePlan: ['basic', 'standard', 'premium'].includes(payload.servicePlan) ? payload.servicePlan : 'standard',
    taxpayerIdentifier: `91330000TEST${crypto.randomBytes(4).toString('hex').toUpperCase()}`,
    creditCode: '',
    enterpriseType: '',
    industry: '',
    hasAgent: false,
    onboardingStatus: 'INIT',
    taxConfig: {},
    responsibleUserId: responsibleUser?.id || null,
    collaboratorUserIds: [],
    assignmentEffectiveAt: responsibleUser ? timestamp : null,
    assignmentHistory: responsibleUser ? [{
      id: id('enterprise_assignment_event'),
      organizationId: context.organizationId,
      enterpriseId,
      previousResponsibleUserId: null,
      nextResponsibleUserId: responsibleUser.id,
      previousCollaboratorUserIds: [],
      nextCollaboratorUserIds: [],
      actorUserId: actor.id,
      reason: '新增客户时指定负责人',
      effectiveAt: timestamp,
      createdAt: timestamp
    }] : [],
    servicePeriod: null,
    materialChecklist: [],
    dueAt: null,
    serviceContract: null,
    receivable: null,
    payments: [],
    payment: null,
    operationVersion: 1,
    status: 'active',
    approvalStatus: approvalMode,
    approvedAt: approvalMode === 'active' ? now() : null,
    approvedBy: approvalMode === 'active' ? actor.id : null,
    importedBy: payload.importedBy || (approvalMode === 'pending' ? actor.id : null),
    createdAt: timestamp,
    updatedAt: timestamp
  };
  const customer = {
    id: id('user'),
    username,
    name,
    company,
    role: 'customer',
    roleLabel: roleLabel('customer'),
    tenantId: context.organizationId,
    organizationId: context.organizationId,
    enterpriseId,
    roles: [ROLES.ENTERPRISE_USER],
    status: 'active',
    approvalStatus: approvalMode,
    approvedAt: approvalMode === 'active' ? now() : null,
    approvedBy: approvalMode === 'active' ? actor.id : null,
    importedBy: payload.importedBy || (approvalMode === 'pending' ? actor.id : null),
    passwordHash: hashPassword(tempPassword),
    mustChangePassword: false,
    security: {
      schemaVersion: 1,
      passwordPolicyVersion: 2,
      mustChangePassword: false
    },
    passwordChangedAt: null,
    createdAt: now()
  };
  store.enterprises.push(enterprise);
  store.users.push(customer);
  store.userEnterpriseAccess.push({
    id: id('access'),
    organizationId: context.organizationId,
    userId: customer.id,
    enterpriseId,
    accessLevel: 'write',
    createdBy: actor.id,
    createdAt: now()
  });
  if (responsibleUser && responsibleUser.id !== actor.id) {
    store.userEnterpriseAccess.push({
      id: id('access'),
      organizationId: context.organizationId,
      userId: responsibleUser.id,
      enterpriseId,
      accessLevel: 'write',
      createdBy: actor.id,
      createdAt: timestamp
    });
  }
  store.userEnterpriseAccess.push({
    id: id('access'),
    organizationId: context.organizationId,
    userId: actor.id,
    enterpriseId,
    accessLevel: actor.role === 'admin'
      ? 'admin'
      : responsibleUser.id === actor.id
        ? 'write'
        : 'review',
    createdBy: actor.id,
    createdAt: now()
  });
  appendAuditLog(store, actor, approvalMode === 'pending' ? 'customers:create_pending' : 'customers:create', approvalMode === 'pending' ? '导入待审批企业客户' : '新增企业客户');
  return { ok: true, customer: withoutPassword(customer), enterprise, tempPassword: providedPassword ? '' : tempPassword, initialPassword: tempPassword };
}

// 批量导入客户基础信息:逐行复用 createCustomer 真实建号(虚构/演示数据)
export function importCustomers(store, payload) {
  const actor = getActor(store, payload.actorId);
  const context = payload.accessContext || buildTrustedAccessContext(store, actor);
  const approvalMode = payload.approvalMode === 'pending' ? 'pending' : 'active';
  if (!canManageOrgAccounts(context) && !canImportPendingCustomers(context, approvalMode)) {
    return { ok: false, error: 'FORBIDDEN' };
  }
  const rows = Array.isArray(payload.rows) ? payload.rows : [];
  if (!rows.length) {
    return { ok: false, error: '未解析到有效数据行' };
  }
  const accounts = [];
  const errors = [];
  rows.forEach((row, index) => {
    const result = createCustomer(store, {
      actorId: actor.id,
      accessContext: context,
      company: row.company,
      name: row.name,
      username: row.username,
      initialPassword: row.initialPassword,
      responsibleUserId: row.responsibleUserId,
      approvalMode,
      importedBy: actor.id
    });
    if (result.ok) {
      accounts.push({
        username: result.customer.username,
        company: result.customer.company,
        approvalStatus: result.customer.approvalStatus
      });
    } else {
      errors.push({ line: index + 2, error: result.error });
    }
  });
  appendAuditLog(store, actor, approvalMode === 'pending' ? 'customers:import_pending' : 'customers:import', `批量导入客户 ${accounts.length} 户`);
  return { ok: true, created: accounts.length, failed: errors.length, errors, accounts };
}

export function reviewImportedCustomer(store, payload) {
  const actor = getActor(store, payload.actorId);
  const context = payload.accessContext || buildTrustedAccessContext(store, actor);
  if (!canManageOrgAccounts(context)) {
    return { ok: false, error: 'FORBIDDEN' };
  }
  const userId = String(payload.userId || payload.customerId || '').trim();
  const decision = String(payload.decision || '').trim();
  if (!['approve', 'reject'].includes(decision)) return { ok: false, error: '审批动作无效' };
  const customer = (store.users || []).find((user) => {
    return user.id === userId
      && user.role === 'customer'
      && user.organizationId === context.organizationId;
  });
  if (!customer) return { ok: false, error: 'CUSTOMER_NOT_FOUND' };
  if (customer.approvalStatus !== 'pending') return { ok: false, error: 'CUSTOMER_APPROVAL_NOT_PENDING' };
  const enterprise = (store.enterprises || []).find((item) => {
    return item.id === customer.enterpriseId && item.organizationId === context.organizationId;
  });
  const timestamp = now();
  if (decision === 'approve') {
    customer.approvalStatus = 'active';
    customer.approvedBy = actor.id;
    customer.approvedAt = timestamp;
    customer.rejectedBy = null;
    customer.rejectedAt = null;
    if (enterprise) {
      enterprise.approvalStatus = 'active';
      enterprise.approvedBy = actor.id;
      enterprise.approvedAt = timestamp;
      enterprise.updatedAt = timestamp;
    }
    appendAuditLog(store, actor, 'customers:approve_import', `审批通过客户 ${customer.username}`);
  } else {
    customer.approvalStatus = 'rejected';
    customer.status = 'disabled';
    customer.rejectedBy = actor.id;
    customer.rejectedAt = timestamp;
    customer.rejectionReason = String(payload.reason || '').trim().slice(0, 200);
    if (enterprise) {
      enterprise.approvalStatus = 'rejected';
      enterprise.status = 'disabled';
      enterprise.rejectedBy = actor.id;
      enterprise.rejectedAt = timestamp;
      enterprise.updatedAt = timestamp;
    }
    appendAuditLog(store, actor, 'customers:reject_import', `审批拒绝客户 ${customer.username}`);
  }
  return { ok: true, customer: withoutPassword(customer), enterprise };
}

// 机构成员岗位:管理员=机构管理员(权限等同企业老板),其余为执行岗
export const MEMBER_POSITION_PRESETS = Object.freeze({
  admin: { label: '管理员' },
  accountant: { label: '会计' },
  consultant: { label: '顾问' },
  custom: { label: '自定义岗位' }
});

export function createOperator(store, payload) {
  const actor = getActor(store, payload.actorId);
  const context = payload.accessContext || buildTrustedAccessContext(store, actor);
  const username = String(payload.username || '').trim();
  const name = String(payload.name || '').trim();
  if (!username || !name) {
    return { ok: false, error: '请填写登录账号和姓名' };
  }
  if ((store.users || []).some((user) => user.username === username)) {
    return { ok: false, error: '登录账号已存在' };
  }
  if (!canManageOrgAccounts(context)) {
    return { ok: false, error: 'FORBIDDEN' };
  }
  const financeQuotaError = limitedAccountQuotaError(store, payload, context, 'finance_user');
  if (financeQuotaError) return financeQuotaError;
  const position = MEMBER_POSITION_PRESETS[payload.position] ? payload.position : 'custom';
  const isAdmin = position === 'admin';
  const positionLabel = String(payload.positionLabel || '').trim() || MEMBER_POSITION_PRESETS[position].label;
  const providedPassword = String(payload.initialPassword || '').trim();
  if (providedPassword) {
    const passwordValidation = validateUserPassword(providedPassword, {
      username,
      label: isAdmin ? '管理员密码' : '新密码'
    });
    if (!passwordValidation.ok) return passwordValidation;
  }
  const password = providedPassword || generateTemporaryPassword();
  const organization = (store.organizations || []).find((item) => item.id === context.organizationId);
  const operator = {
    id: id('user'),
    username,
    name,
    company: String(payload.company || organization?.name || '机构会计团队').trim(),
    role: isAdmin ? 'admin' : 'service',
    roleLabel: positionLabel,
    position,
    positionLabel,
    tenantId: context.organizationId,
    organizationId: context.organizationId,
    roles: isAdmin ? [ROLES.ORGANIZATION_ADMIN, ROLES.REVIEWER] : [ROLES.FINANCE_OPERATOR, ROLES.REVIEWER],
    status: 'active',
    passwordHash: hashPassword(password),
    mustChangePassword: false,
    security: {
      schemaVersion: 1,
      passwordPolicyVersion: 2,
      mustChangePassword: false
    },
    passwordChangedAt: null,
    createdAt: now()
  };
  store.users.push(operator);
  appendAuditLog(store, actor, 'operators:create', `新增成员 · ${positionLabel}`);
  return { ok: true, operator: withoutPassword(operator), tempPassword: providedPassword ? '' : password, initialPassword: password };
}

function generateNumericTemporaryPassword(length = 6) {
  const digits = [];
  while (digits.length < length) {
    const value = crypto.randomInt(0, 10);
    digits.push(String(value));
  }
  return digits.join('');
}

export function createTenantAdminForOrganization(store, payload) {
  const actor = getActor(store, payload.actorId);
  const context = payload.accessContext || buildTrustedAccessContext(store, actor);
  if (!context?.roles?.includes(ROLES.SYSTEM_ADMIN)) {
    return { ok: false, error: 'PLATFORM_PERMISSION_DENIED' };
  }
  const organizationId = String(payload.organizationId || '').trim();
  const organization = (store.organizations || []).find((item) => item.id === organizationId && !item.deletedAt);
  if (!organization) return { ok: false, error: '机构不存在' };
  const username = String(payload.username || '').trim();
  if (!username) return { ok: false, error: '请填写机构管理员登录账号' };
  if ((store.users || []).some((user) => user.username === username)) {
    return { ok: false, error: '登录账号已存在' };
  }
  const name = String(payload.name || '').trim() || '机构管理员';
  const suppliedPassword = String(payload.initialPassword || '').trim();
  const tempPassword = suppliedPassword || generateNumericTemporaryPassword();
  if (suppliedPassword) {
    const validation = validateUserPassword(suppliedPassword, {
      username,
      label: '管理员密码'
    });
    if (!validation.ok) return { ...validation, error: validation.error.replace(/^新密码/, '密码') };
  }
  const admin = {
    id: id('user'),
    username,
    name,
    company: organization.name || '代账机构',
    role: 'admin',
    roleLabel: '主管理员',
    position: 'admin',
    positionLabel: '管理员',
    tenantId: organization.id,
    organizationId: organization.id,
    roles: [ROLES.ORGANIZATION_OWNER, ROLES.ORGANIZATION_ADMIN, ROLES.REVIEWER],
    status: 'active',
    passwordHash: hashPassword(tempPassword),
    mustChangePassword: false,
    security: {
      schemaVersion: 1,
      passwordPolicyVersion: 2,
      mustChangePassword: false
    },
    passwordChangedAt: suppliedPassword ? now() : null,
    createdAt: now()
  };
  store.users = Array.isArray(store.users) ? store.users : [];
  store.users.push(admin);
  appendAuditLog(store, actor, 'platform:tenant_admin:create', `为机构 ${organization.id} 创建主管理员账号 ${username}`);
  return { ok: true, admin: withoutPassword(admin), tempPassword, initialPassword: tempPassword };
}

export function removeOperator(store, payload) {
  const actor = getActor(store, payload.actorId);
  const context = payload.accessContext || buildTrustedAccessContext(store, actor);
  if (!canManageOrgAccounts(context)) {
    return { ok: false, error: 'FORBIDDEN' };
  }
  const userId = String(payload.userId || '').trim();
  const target = (store.users || []).find((user) => user.id === userId);
  if (!target) return { ok: false, error: '成员不存在' };
  if (target.role === 'customer') return { ok: false, error: '客户账号请在客户管理删除' };
  if (target.organizationId && context.organizationId && target.organizationId !== context.organizationId) {
    return { ok: false, error: '无法跨机构删除成员' };
  }
  if (target.id === actor.id) return { ok: false, error: '不能删除当前登录账号' };
  store.users = (store.users || []).filter((user) => user.id !== userId);
  store.userEnterpriseAccess = (store.userEnterpriseAccess || []).filter((access) => access.userId !== userId);
  appendAuditLog(store, actor, 'operators:delete', `删除成员 · ${target.name || userId}`);
  return { ok: true, userId };
}

export function ensureMonthlyPolicyTasks(store) {
  store.policyUpdateTasks = Array.isArray(store.policyUpdateTasks) ? store.policyUpdateTasks : [];
  const month = currentPolicyMonth();
  const definitions = resolvePolicyTopics(store, month);
  const tenantIds = Array.from(new Set((store.users || []).map((user) => user.tenantId || defaultTenantId)));
  tenantIds.forEach((tenantId) => {
    definitions.forEach((definition) => {
      const taskId = `policy_${tenantId}_${month}_${definition.topic}`;
      if (store.policyUpdateTasks.some((task) => task.id === taskId)) return;
      store.policyUpdateTasks.push({
        id: taskId,
        tenantId,
        organizationId: tenantId,
        month,
        topic: definition.topic,
        title: definition.title,
        query: definition.query,
        category: definition.category,
        scope: definition.scope,
        status: 'pending_collection',
        statusLabel: '待联网采集',
        evidence: [],
        region: '全国',
        taxTypes: [],
        version: 1,
        createdAt: now(),
        updatedAt: now()
      });
    });
  });
  return store.policyUpdateTasks;
}

// 政策采集主题:优先用 store.settings.policyTopics 的配置,否则用内置默认全国政策。
// 全国政策默认 scope=global,审核发布后所有租户共享可见。
function resolvePolicyTopics(store, month) {
  const configured = Array.isArray(store.settings?.policyTopics) ? store.settings.policyTopics : [];
  const normalized = configured
    .filter((item) => item && item.topic && item.title)
    .map((item) => ({
      topic: String(item.topic),
      title: String(item.title),
      query: String(item.query || `${month} ${item.title} 官方政策`),
      category: item.category ? String(item.category) : `政策-${item.title}`,
      scope: ['global', 'tenant', 'enterprise'].includes(item.scope) ? item.scope : 'global'
    }));
  if (normalized.length) return normalized;
  return [
    { topic: 'social_security_housing', title: '社保与公积金政策', query: `${month} 全国及主要服务城市 社保缴费基数 公积金缴存基数 官方政策`, category: '政策-社保公积金', scope: 'global' },
    { topic: 'tax_rate_preference', title: '税率与优惠政策', query: `${month} 增值税 个税 企业所得税 小规模纳税人 优惠政策 官方公告`, category: '政策-税率优惠', scope: 'global' },
    { topic: 'invoice_declaration', title: '发票与申报政策', query: `${month} 发票红冲 作废 纳税申报期限 官方政策`, category: '政策-发票申报', scope: 'global' }
  ];
}

export async function runPolicyUpdateCollection(store, payload) {
  ensureMonthlyPolicyTasks(store);
  const actor = getActor(store, payload.actorId);
  const context = buildTrustedAccessContext(store, actor, payload.sessionId || null);
  if (!context) return { ok: false, error: 'UNAUTHORIZED' };
  try {
    return await collectPolicyCandidate(store, context, payload);
  } catch (error) {
    return { ok: false, error: error.code || 'POLICY_COLLECTION_FAILED' };
  }
}

export function reviewPolicyUpdateTask(store, payload) {
  const actor = getActor(store, payload.actorId);
  const context = buildTrustedAccessContext(store, actor, payload.sessionId || null);
  if (!context) return { ok: false, error: 'UNAUTHORIZED' };
  try {
    return reviewPolicyCandidate(store, context, {
      ...payload,
      reviewNote: payload.reviewNote ?? payload.note
    });
  } catch (error) {
    return { ok: false, error: error.code || 'POLICY_REVIEW_FAILED' };
  }
}

export function listPolicyUpdateTasks(store, payload) {
  ensureMonthlyPolicyTasks(store);
  const actor = getActor(store, payload.actorId);
  const context = buildTrustedAccessContext(store, actor, payload.sessionId || null);
  if (!context) return { ok: false, error: 'UNAUTHORIZED' };
  try {
    return listPolicyGovernance(store, context);
  } catch (error) {
    return { ok: false, error: error.code || 'POLICY_LIST_FAILED' };
  }
}

function roleLabel(role) {
  const labels = {
    customer: '企业客户',
    service: '财税运营中心',
    admin: '主管理员'
  };
  return labels[role] || role;
}

function normalizeUserCredential(user) {
  if (String(user.passwordHash || '').startsWith('pbkdf2$')) {
    delete user.password;
    return;
  }
  const rolePassword = formalInitialPasswords[user.role] || formalInitialPasswords.customer;
  if (user.passwordHash === legacyHashPassword(rolePassword)) {
    user.passwordHash = hashPassword(rolePassword);
  } else if (!user.passwordHash) {
    const sourcePassword = user.password === '123456' ? rolePassword : String(user.password || rolePassword);
    user.passwordHash = hashPassword(sourcePassword);
  }
  user.passwordChangedAt = user.passwordChangedAt || now();
  delete user.password;
}

function canManageOrgAccounts(context) {
  return Boolean(context?.roles?.some((role) => [
    ROLES.SYSTEM_ADMIN,
    ROLES.ORGANIZATION_OWNER,
    ROLES.ORGANIZATION_ADMIN
  ].includes(role)));
}

function canImportPendingCustomers(context, approvalMode) {
  return approvalMode === 'pending' && Boolean(context?.roles?.includes(ROLES.FINANCE_OPERATOR));
}

function limitedAccountQuotaError(store, payload, context, resource) {
  const planLimit = getTenantPlanCapacityLimit(store, {
    organizationId: context.organizationId,
    resource
  });
  const limit = effectiveTenantCapacityLimit({
    resource,
    planLimit,
    enforceLaunchLimit: payload.productionCapacityProfile === 'limited_2vcpu'
  });
  if (limit === null) return null;
  const users = (store.users || []).filter((user) => (
    user.organizationId === context.organizationId && !user.deletedAt
  ));
  const current = resource === 'customer_account'
    ? users.filter((user) => user.roles?.includes(ROLES.ENTERPRISE_USER)
      && (user.status === 'active' || user.approvalStatus === 'pending')).length
    : users.filter((user) => user.status !== 'disabled'
      && !user.roles?.includes(ROLES.SYSTEM_ADMIN)
      && user.roles?.some((role) => [
        ROLES.ORGANIZATION_ADMIN,
        ROLES.FINANCE_OPERATOR,
        ROLES.REVIEWER
      ].includes(role))).length;
  try {
    assertQuotaAvailable({
      resource,
      current,
      requested: 1,
      limit
    });
    return null;
  } catch (error) {
    return { ok: false, error: error.code };
  }
}

function generateTemporaryPassword() {
  return crypto.randomBytes(18).toString('base64url');
}

export function validateUserPassword(password, { username = '', label = '新密码' } = {}) {
  return validateProductionPassword(password, { username, label });
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.pbkdf2Sync(String(password || ''), salt, passwordIterations, 32, 'sha256').toString('hex');
  return `pbkdf2$${passwordIterations}$${salt}$${derived}`;
}

function verifyPassword(password, user) {
  normalizeUserCredential(user);
  const stored = String(user.passwordHash || '');
  if (!stored.startsWith('pbkdf2$')) return stored === legacyHashPassword(password);
  const [, iterationsText, salt, expected] = stored.split('$');
  const iterations = Number(iterationsText);
  if (!iterations || !salt || !expected) return false;
  const actual = crypto.pbkdf2Sync(String(password || ''), salt, iterations, 32, 'sha256');
  const expectedBuffer = Buffer.from(expected, 'hex');
  return actual.length === expectedBuffer.length && crypto.timingSafeEqual(actual, expectedBuffer);
}

function isDefaultTestPassword(user) {
  return user.password === '123456' || verifyPassword('123456', { ...user });
}

function legacyHashPassword(password) {
  const salt = process.env.AUTH_PASSWORD_SALT || 'ai-tax-employee-local-salt-v2';
  return crypto.createHash('sha256').update(`${salt}:${String(password || '')}`).digest('hex');
}

function hashAuthToken(token) {
  return crypto.createHmac('sha256', authTokenSecret).update(String(token || '')).digest('hex');
}

function sanitizeAuditDetail(value) {
  return String(value || '')
    .replace(/("(?:password|token|apiKey|cookie|authorization)"\s*:\s*)"[^"]*"/gi, '$1"[redacted]"')
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[redacted-email]')
    .replace(/\b[0-9A-Z]{15,20}\b/g, '[redacted-identifier]')
    .replace(/\b(?:Bearer\s+)?[a-f0-9]{32,}\b/gi, '[redacted-token]')
    .slice(0, 1000);
}

function sanitizeCustomerReceiptSummary(summary = {}) {
  const safe = {};
  for (const [key, value] of Object.entries(summary || {})) {
    if (key === 'receipt_file_refs') continue;
    safe[key] = value;
  }
  return safe;
}

function customerBusinessCaseProjection(store, businessCase) {
  const owner = (store.users || []).find((user) => {
    return user.id === businessCase.currentOwnerUserId
      && (user.organizationId || user.tenantId) === businessCase.organizationId
      && user.role !== 'customer'
      && !user.roles?.includes(ROLES.ENTERPRISE_USER);
  });
  const { currentOwnerUserId: _currentOwnerUserId, ...safeBusinessCase } = businessCase;
  return {
    ...safeBusinessCase,
    currentOwnerName: owner?.name || null
  };
}

function customerBusinessObjectProjection(businessObject) {
  const payload = businessObject.payload || {};
  return {
    id: businessObject.id,
    organizationId: businessObject.organizationId,
    enterpriseId: businessObject.enterpriseId,
    type: businessObject.type,
    status: businessObject.status,
    sourceTaskId: businessObject.sourceTaskId,
    payload: {
      title: payload.title || '',
      taskStatusLabel: payload.taskStatusLabel || '',
      riskLevel: payload.riskLevel || '',
      businessCaseId: payload.businessCaseId || null,
      customerConfirmationStatus: payload.customerConfirmationStatus || '',
      customerConfirmedAt: payload.customerConfirmedAt || null,
      customerConfirmationComment: payload.customerConfirmationComment || '',
      customerDisputedAt: payload.customerDisputedAt || null,
      customerDisputeReason: payload.customerDisputeReason || ''
    },
    createdAt: businessObject.createdAt,
    updatedAt: businessObject.updatedAt
  };
}

function customerBusinessObjectEventProjection(event) {
  return {
    id: event.id,
    businessObjectId: event.businessObjectId,
    organizationId: event.organizationId,
    enterpriseId: event.enterpriseId,
    action: 'progress_updated',
    toStatus: event.toStatus,
    createdAt: event.createdAt
  };
}

function appendAuditLog(store, actor, action, detail, metadata = {}) {
  const serializedDetail = typeof detail === 'string' ? detail : JSON.stringify(detail || {});
  store.auditLogs.unshift({
    id: id('audit'),
    tenantId: actor?.tenantId || defaultTenantId,
    organizationId: actor?.organizationId || actor?.tenantId || defaultOrganizationId,
    enterpriseId: metadata.enterpriseId || actor?.enterpriseId || null,
    actorId: actor?.id || 'unknown',
    actorUserId: actor?.id || 'unknown',
    sessionId: metadata.sessionId || null,
    action,
    resourceType: metadata.resourceType || action.split(':')[0] || 'system',
    resourceId: metadata.resourceId || null,
    result: metadata.result || 'success',
    ipAddress: '',
    userAgent: '',
    detail: sanitizeAuditDetail(serializedDetail),
    createdAt: now()
  });
}

function manualHandoffReasonCode(reason) {
  if (/发票查验/.test(reason)) return 'INVOICE_VERIFICATION_PROVIDER_NOT_CONFIGURED';
  if (/复杂|稽查|争议/.test(reason)) return 'PROFESSIONAL_REVIEW_REQUIRED';
  if (/风险体检/.test(reason)) return 'RISK_REVIEW_REQUESTED';
  return 'CUSTOMER_REQUESTED_HUMAN';
}

function createAuthSession(store, actorId, { authenticationLevel = 'full', ttlMs = authTokenTtlMs } = {}) {
  const token = crypto.randomBytes(24).toString('hex');
  const session = {
    id: id('auth'),
    actorId,
    tokenHash: hashAuthToken(token),
    authenticationLevel,
    createdAt: now(),
    expiresAt: new Date(Date.now() + ttlMs).toISOString()
  };
  store.authSessions = Array.isArray(store.authSessions) ? store.authSessions : [];
  store.authSessions = store.authSessions.filter((item) => new Date(item.expiresAt || 0).getTime() > Date.now());
  const currentActorSessions = store.authSessions.filter((item) => item.actorId === actorId).slice(0, 4);
  const otherSessions = store.authSessions.filter((item) => item.actorId !== actorId);
  store.authSessions = [...currentActorSessions, ...otherSessions];
  store.authSessions.unshift(session);
  return { ...session, token };
}

export function updateSettings(store, payload) {
  const incomingSearch = payload.settings?.integrations?.searchApi || {};
  const currentSearch = store.settings?.integrations?.searchApi || {};
  const safeIncomingSearch = {
    ...incomingSearch,
    apiKey: incomingSearch.apiKey ? incomingSearch.apiKey : currentSearch.apiKey,
    braveApiKey: incomingSearch.braveApiKey ? incomingSearch.braveApiKey : currentSearch.braveApiKey
  };
  const next = normalizeSettings({
    ...store.settings,
    ...payload.settings,
    // agent 配置(runtime/workflow)按 tenant 隔离,只能通过 /api/agents/update
    // 与 /api/agent-workflows/* 专门路由写入;此处忽略前端表单提交,避免
    // 当前租户的扁平视图覆盖 per-tenant 嵌套结构。
    agentRuntime: {
      ...(store.settings?.agentRuntime || {})
    },
    agentWorkflows: {
      ...(store.settings?.agentWorkflows || {})
    },
    customerEntry: {
      ...(store.settings?.customerEntry || {}),
      ...(payload.settings?.customerEntry || {})
    },
    customerPortal: {
      ...(store.settings?.customerPortal || {}),
      ...(payload.settings?.customerPortal || {})
    },
    memoryConfig: {
      ...(store.settings?.memoryConfig || {}),
      ...(payload.settings?.memoryConfig || {})
    },
    integrations: {
      ...(store.settings?.integrations || {}),
      ...(payload.settings?.integrations || {}),
      searchApi: {
        ...currentSearch,
        ...safeIncomingSearch
      },
      sandboxProviders: normalizeProviderSettings(
        payload.settings?.integrations?.sandboxProviders
          || store.settings?.integrations?.sandboxProviders
      )
    },
    businessConfigs: mergeBusinessConfigSettings(store.settings?.businessConfigs, payload.settings?.businessConfigs),
    workspaceContent: {
      ...(store.settings?.workspaceContent || {}),
      ...(payload.settings?.workspaceContent || {})
    }
  });
  store.settings = next;
  appendAuditLog(store, getActor(store, payload.actorId), 'settings:update', '更新企业客户 AI客服入口配置');
  const settingsActor = getActor(store, payload.actorId);
  return { ok: true, settings: publicSettingsForRole(store.settings, settingsActor?.role || 'public', settingsActor?.organizationId || settingsActor?.tenantId) };
}

function publicSettingsForRole(settings, role, organizationId = null) {
  const normalized = normalizeSettings(settings);
  const searchApi = normalized.integrations.searchApi;
  const safeSearchApi = {
    ...searchApi,
    apiKey: '',
    braveApiKey: '',
    apiKeyConfigured: Boolean(searchApi.apiKey),
    braveApiKeyConfigured: Boolean(searchApi.braveApiKey)
  };
  const safeSandboxProviders = Object.fromEntries(Object.entries(
    normalized.integrations.sandboxProviders
  ).map(([domain, config]) => [domain, {
    ...config,
    credentialRef: config.credentialRef ? '[configured-reference]' : ''
  }]));
  if (role === 'public' || role === 'customer') {
    return {
      customerEntry: normalized.customerEntry,
      customerPortal: normalized.customerPortal
    };
  }
  return {
    ...normalized,
    agentWorkflows: tenantScopedAgentMap(normalized.agentWorkflows, organizationId),
    agentRuntime: tenantScopedAgentMap(normalized.agentRuntime, organizationId),
    integrations: {
      ...normalized.integrations,
      searchApi: safeSearchApi,
      sandboxProviders: safeSandboxProviders
    }
  };
}

// agent 配置按 tenant 嵌套存储:{ [orgId]: { [agentId]: config } }。
// 下发前端时收窄为当前 tenant 的扁平视图;兼容旧扁平结构(原样返回)。
function tenantScopedAgentMap(map, organizationId) {
  if (!map || typeof map !== 'object') return {};
  const isLegacyFlat = Object.values(map).some(
    (value) => value && typeof value === 'object'
      && ('agentId' in value || 'enabled' in value || 'permission' in value || 'status' in value)
  );
  if (isLegacyFlat) return map;
  return (organizationId && map[organizationId]) || {};
}
