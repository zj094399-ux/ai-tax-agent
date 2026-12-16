import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const root = new URL('../', import.meta.url);
const read = (path) => readFile(new URL(path, root), 'utf8');

const [
  accountSettings,
  agency,
  platformShell,
  operator,
  customer,
  agencyKnowledge,
  standardConfiguration,
  platformKnowledge,
  configurationStyles,
  fourSpaceE2e,
  packageJson
] = await Promise.all([
  read('src/components/workspace/workspace-account-settings.tsx'),
  read('src/components/admin/agency-server-workspace.tsx'),
  read('src/components/platform/platform-workspace-shell.tsx'),
  read('src/components/workbench/operator-server-workspace.tsx'),
  read('src/components/client/customer-workspace.tsx'),
  read('src/components/admin/agency-knowledge-center.tsx'),
  read('src/components/admin/agency-standard-configuration-center.tsx'),
  read('src/components/platform/platform-knowledge-center.tsx'),
  read('app/workspace-configuration-system.css'),
  read('e2e/t38-four-space-e2e.mjs'),
  read('package.json')
]);

for (const [name, source] of [
  ['agency', agency],
  ['platform', platformShell],
  ['operator', operator],
  ['customer', customer]
]) {
  assert.match(source, /WorkspaceAccountSettings/, `${name} must use the shared top-right settings menu`);
}

assert.match(accountSettings, />设置</);
assert.match(accountSettings, />\s*切换账号\s*</);
assert.match(accountSettings, /data-account-settings="top-right"/);
assert.doesNotMatch(accountSettings, /onRefresh|刷新当前页面/);
assert.doesNotMatch(agency, /management-console-account/);
assert.doesNotMatch(platformShell, /management-console-account/);
assert.doesNotMatch(agency, /退出并切换账号/);
assert.doesNotMatch(platformShell, /退出并切换账号/);

assert.match(agencyKnowledge, /listKnowledge/);
assert.match(agencyKnowledge, /平台标准/);
assert.match(agencyKnowledge, /机构补充/);
assert.match(agencyKnowledge, /data-knowledge-catalog/);
for (const label of ['项目与价格', '合同', '服务流程', '常用知识']) assert.match(agencyKnowledge, new RegExp(label));
assert.match(standardConfiguration, /listKnowledge/);
assert.match(standardConfiguration, /data-config-section="responsibility"/);
assert.match(standardConfiguration, /data-config-section="knowledge"/);
assert.match(standardConfiguration, /data-config-section="assistance"/);
assert.match(standardConfiguration, /data-config-section="handoff"/);
assert.match(standardConfiguration, />\s*智能服务\s*</);
assert.doesNotMatch(standardConfiguration, />\s*知识与额度\s*</);
assert.match(standardConfiguration, /businessServiceName\(agent\.name\)/);
assert.match(platformKnowledge, /pageSize/);
assert.match(configurationStyles, /--zl-config-brand:\s*var\(--zl-brand/);
assert.match(configurationStyles, /--zl-config-ink:\s*var\(--zl-ink/);
assert.match(configurationStyles, /--zl-config-line:\s*var\(--zl-line/);
const configurationRules = configurationStyles.slice(configurationStyles.indexOf('\n}') + 2);
assert.doesNotMatch(
  configurationRules,
  /#(?:246bfd|1f2937|667085|dde3ea|eaf2ff)\b/i,
  'T93 component rules must consume shared design variables instead of repeating foundation colors'
);

const ordinaryUi = [agency, platformShell, operator, customer, agencyKnowledge, standardConfiguration];
for (const prohibited of [
  'Accounting Service',
  'Agent 配置',
  '工作流和 Agent',
  '低风险内部节点',
  '实现版本',
  '高级审计',
  '治理事实'
]) {
  assert.ok(
    ordinaryUi.every((source) => !source.includes(`>${prohibited}<`)
      && !source.includes(`"${prohibited}"`)
      && !source.includes(`'${prohibited}'`)),
    `ordinary UI must not expose technical wording: ${prohibited}`
  );
}

assert.doesNotMatch(
  fourSpaceE2e,
  /\.fill\([^\n]*(?:Agent|SLA|API|PostgreSQL|Accounting Service|工作流|流程节点|治理|灰度|白名单|生命周期)/,
  'production browser validation must not inject technical wording that the ordinary-UI audit forbids'
);

assert.match(packageJson, /validate:t93-account-language-knowledge/);
console.log('T93 account, business language, knowledge catalog and intelligent service checks passed');
