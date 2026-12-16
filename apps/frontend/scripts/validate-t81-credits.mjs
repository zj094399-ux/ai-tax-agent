import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (relative) => {
  const target = path.join(root, relative);
  return fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : '';
};

const api = read('src/lib/credit-api.ts');
const platformApi = read('src/lib/platform-api.ts');
const planManager = read('src/components/platform/platform-plan-manager.tsx');
const platformCenter = read('src/components/platform/platform-credit-center.tsx');
const platformWorkspaces = read('src/components/platform/platform-workspaces.tsx');
const orgCenter = read('src/components/admin/organization-credit-center.tsx');
const agencyWorkspace = read('src/components/admin/agency-server-workspace.tsx');
const operatorSummary = read('src/components/workbench/operator-credit-summary.tsx');
const operatorWorkspace = read('src/components/workbench/operator-server-workspace.tsx');
const customerApi = read('src/lib/customer-api.ts');
const customerView = read('src/lib/customer-view.ts');
const customerComponents = [
  read('src/components/client/client-conversation-panel.tsx'),
  read('src/components/client/customer-workspace.tsx')
].join('\n');
const openApi = read('../../packages/api-contract/openapi.yaml');
const packageJson = JSON.parse(read('package.json'));

const checks = [
  ['积分 API 客户端覆盖平台、机构和本人端点', () => {
    for (const endpoint of [
      '/api/platform/credits/summary',
      '/api/platform/credits/ledger',
      '/api/platform/credits/top-up',
      '/api/platform/credits/top-up/reverse',
      '/api/platform/credits/activate',
      '/api/platform/credits/disable',
      '/api/platform/credits/reverse',
      '/api/org/credits/summary',
      '/api/org/credits/ledger',
      '/api/org/credits/user-limit',
      '/api/workbench/credits/me'
    ]) assert.match(api, new RegExp(endpoint.replaceAll('/', '\\/')));
  }],
  ['套餐类型和提交契约包含冻结积分字段', () => {
    for (const field of ['cycleCredits', 'cycleRollover', 'staffLimit', 'enterpriseLimit']) {
      assert.match(platformApi, new RegExp(`\\b${field}\\b`));
    }
    assert.match(planManager, /每个滚动周期额度/);
    assert.match(planManager, /周期额度不结转/);
    assert.match(planManager, /财税人员上限/);
    assert.match(planManager, /企业客户上限/);
  }],
  ['正式套餐只能从固定档位和已创建机构中绑定选择', () => {
    for (const [name, credits] of [['Plus', 1000], ['Pro', 5000], ['Pro Max', 10000]]) {
      assert.match(planManager, new RegExp(`name:\\s*'${name.replace(' ', '\\s*')}'`));
      assert.match(planManager, new RegExp(`cycleCredits:\\s*${credits}`));
    }
    assert.match(planManager, /tenants:\s*PlatformTenant\[\]/);
    assert.match(planManager, /organizationId/);
    assert.match(planManager, /请选择已创建机构/);
    assert.doesNotMatch(planManager, /Field label="适用机构"><input/);
    assert.match(platformApi, /organizationId:\s*string/);
  }],
  ['积分启用请求传递真实请求体且补充操作重置跨机构幂等键', () => {
    const activateBlock = api.match(/export function activatePlatformCredits[\s\S]*?\n}\n/)?.[0] || '';
    assert.match(activateBlock, /creditRequest[\s\S]*?'\/api\/platform\/credits\/activate',\s*input\s*\)/);
    assert.doesNotMatch(activateBlock, /'\/api\/platform\/credits\/activate',\s*'\/api\/platform\/credits\/activate'/);
    assert.match(platformCenter, /topUpIdempotencyKey\.current = ''/);
  }],
  ['平台额度中心提供机构摘要、固定补充、启停、冲正、流水和外部成本', () => {
    for (const token of [
      'PlatformCreditCenter',
      '机构额度',
      '100',
      '500',
      '1000',
      '启用额度',
      '停用额度',
      '冲正已消费任务',
      '撤销补充批次',
      '额度流水',
      '外部供应商成本',
      '预占',
      '待人工核对'
    ]) assert.match(platformCenter, new RegExp(token));
    assert.match(platformWorkspaces, /<PlatformCreditCenter/);
  }],
  ['机构额度中心优先展示套餐和可用额度，多人机构可维护人员额度', () => {
    for (const token of [
      'OrganizationCreditCenter',
      '当前套餐',
      '滚动周期',
      '可用额度',
      '需要核对',
      '人员额度',
      '单人机构无需分配人员额度',
      '企业归属',
      '操作人',
      '额度',
      '联系平台补充额度'
    ]) assert.match(orgCenter, new RegExp(token));
    assert.doesNotMatch(orgCenter, /loadOrganizationProviderCosts|ProviderCostItem|providerCostMicros|外部供应商成本|机构成本事实/);
    assert.doesNotMatch(api, /loadOrganizationProviderCosts/);
    assert.match(agencyWorkspace, /<OrganizationCreditCenter/);
  }],
  ['供应商成本仅保留在平台契约，冲正以根任务和原因幂等', () => {
    assert.match(api, /export type PlatformCreditSummary/);
    assert.match(platformCenter, /PlatformCreditSummary/);
    assert.doesNotMatch(openApi, / {2}\/api\/org\/provider-costs\/list:/);
    assert.match(openApi, /T81PlatformCreditSummary:/);
    const reverseSchema = openApi.match(/ {4}T81CreditReverseRequest:\n[\s\S]*?(?=\n {4}T81UserLimitRequest:)/)?.[0] || '';
    assert.ok(reverseSchema, '缺少 T81CreditReverseRequest schema');
    assert.doesNotMatch(reverseSchema, /idempotencyKey/);
  }],
  ['财税工作台仅展示本人上限和本人消耗且额度不足安全失败', () => {
    for (const token of ['OperatorCreditSummary', '本周期本人任务上限', '本人已消耗', '本人剩余', '额度不足']) {
      assert.match(operatorSummary, new RegExp(token));
    }
    assert.doesNotMatch(operatorSummary, /机构余额|购买积分|补充积分|外部供应商成本/);
    assert.match(operatorWorkspace, /<OperatorCreditSummary/);
  }],
  ['企业客户组件和 API 不泄露积分语义并统一服务不可用文案', () => {
    const customerSurface = `${customerApi}\n${customerView}\n${customerComponents}`;
    for (const forbidden of ['credits', 'credit', '积分', '余额', '扣分', '购买']) {
      assert.doesNotMatch(customerSurface, new RegExp(forbidden, 'i'));
    }
    assert.match(customerApi, /当前服务暂不可用，请联系服务机构/);
    assert.match(customerApi, /TASK_TEMPORARILY_UNAVAILABLE/);
  }],
  ['T81 静态验收纳入前端总检查', () => {
    assert.equal(packageJson.scripts['validate:t81-credits'], 'node scripts/validate-t81-credits.mjs');
    assert.match(packageJson.scripts.check, /validate:t81-credits/);
  }]
];

const failures = [];
for (const [name, run] of checks) {
  try {
    run();
  } catch (error) {
    failures.push(`${name}: ${error.message}`);
  }
}

if (failures.length) {
  console.error(`T81 credits frontend validation failed: ${failures.length}/${checks.length}`);
  failures.forEach((failure) => console.error(`- ${failure}`));
  process.exitCode = 1;
} else {
  console.log(`T81 credits frontend validation passed: ${checks.length}/${checks.length}`);
}
