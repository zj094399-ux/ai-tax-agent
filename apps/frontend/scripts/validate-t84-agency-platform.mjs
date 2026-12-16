import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const [agency, wizard, platformShell, platformWorkspaces, platformSections, planManager, creditCenter, e2e] = await Promise.all([
  read('src/components/admin/agency-server-workspace.tsx'),
  readOptional('src/components/admin/agency-customer-create-wizard.tsx'),
  read('src/components/platform/platform-workspace-shell.tsx'),
  read('src/components/platform/platform-workspaces.tsx'),
  read('src/components/platform/platform-workspace-sections.tsx'),
  read('src/components/platform/platform-plan-manager.tsx'),
  read('src/components/platform/platform-credit-center.tsx'),
  read('e2e/t38-four-space-e2e.mjs')
]);

const checks = [];
const check = (name, passed) => checks.push({ name, passed: Boolean(passed) });

check('机构创建客户使用三步输入加一次性交付完成页', [
  '基本信息', '账号与服务', '服务配置', '完成',
  'data-customer-wizard-step', 'AccountCredentialDelivery'
].every((token) => wizard.includes(token)) && !agency.includes('function CreateCustomerForm'));
check('客户详情聚合负责人账号和连接状态', [
  'data-customer-context', '账号与连接', '重置密码', '企业微信'
].every((token) => agency.includes(token)));
check('平台壳层持有唯一机构上下文', [
  'selectedPlatformTenantId', 'onSelectTenant', 'selectedTenantId'
].every((token) => platformShell.includes(token)));
check('机构详情可带上下文进入套餐与额度', [
  'platform-open-tenant-billing', "onWorkspaceChange('billing')", 'selectedTenantId'
].every((token) => platformWorkspaces.includes(token)));
check('套餐与额度页显示并保持当前机构上下文', [
  'platform-billing-tenant-context', 'selectedTenantId', 'onSelectTenant'
].every((token) => `${platformWorkspaces}\n${platformSections}`.includes(token)));
check('套餐维护和额度补充复用同一机构',
  planManager.includes('selectedTenantId')
  && platformWorkspaces.includes('organizationId={selectedTenantId}')
  && creditCenter.includes('organizationId: string')
  && !creditCenter.includes('<h3>机构积分</h3>'));
check('浏览器验收覆盖创建向导和跨页机构上下文', [
  'customer wizard should finish within three screens including credential delivery',
  'platform-open-tenant-billing',
  'platform billing should preserve selected tenant context'
].every((token) => e2e.includes(token)));
check('机构和平台主文件不增长',
  agency.split('\n').length <= 2019 && platformWorkspaces.split('\n').length <= 1843);

const failed = checks.filter((item) => !item.passed);
if (failed.length) {
  console.error('T84 agency/platform validation failed:');
  for (const item of failed) console.error(`- ${item.name}`);
  process.exit(1);
}
console.log(`T84 agency/platform validation passed: ${checks.length}/${checks.length}`);

function read(relativePath) {
  return fs.readFile(path.join(root, relativePath), 'utf8');
}

async function readOptional(relativePath) {
  try {
    return await read(relativePath);
  } catch (error) {
    if (error?.code === 'ENOENT') return '';
    throw error;
  }
}
