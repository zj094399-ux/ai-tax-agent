import fs from 'node:fs';
import assert from 'node:assert/strict';

const read = (path) => fs.readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const navigation = read('src/components/workspace/workspace-navigation.ts');
const workspaces = read('src/components/platform/platform-workspaces.tsx');
const platformApi = read('src/lib/platform-api.ts');
const navigationShell = read('src/components/workspace/workspace-shell-primitives.tsx');
const settingsChoice = read('src/components/platform/platform-settings-choice.tsx');
const detailStyles = read('app/workspace-detail-system.css');
const auditPresentation = read('src/components/platform/platform-audit-presentation.ts');
const intelligence = read('src/components/platform/platform-overview-state.ts');

for (const label of ['设置概览', '机构页面', '服务标准', '财税知识', '通知']) {
  assert.match(navigation, new RegExp(label), `missing plain-language settings label: ${label}`);
}

for (const label of ['完成平台基础设置', '系统安全保护', '操作记录', '发生了什么', '影响范围']) {
  assert.match(workspaces, new RegExp(label), `missing plain-language settings content: ${label}`);
}

assert.match(workspaces, /onWorkspaceChange\('tenant_config'\)/);
assert.match(workspaces, /onWorkspaceChange\('templates'\)/);
assert.match(workspaces, /onWorkspaceChange\('knowledge'\)/);
assert.match(workspaces, /onWorkspaceChange\('health'\)/);
assert.match(workspaces, /active === 'pilot'[\s\S]*PlatformRolloutCenter/);
assert.doesNotMatch(workspaces, /<PlatformSettingsWorkspace[\s\S]{0,500}rolloutResource=/);
assert.match(platformApi, /pilot: \['tenants', 'rollouts'\]/);
assert.match(platformApi, /audit: \['tenants', 'policies', 'audit'\]/);
assert.doesNotMatch(navigationShell, /activeGroup = [^;]+\|\| items\[0\]/);
assert.match(settingsChoice, /data-visual-role="row"/);
assert.match(detailStyles, /data-settings-page="true"[\s\S]*management-workspace-metrics[\s\S]*display: none/);
assert.doesNotMatch(auditPresentation, /其他平台操作|其他设置|平台资源/);
assert.doesNotMatch(workspaces, /<PlatformWorkspaceIntelligence/);
assert.doesNotMatch(workspaces, /title !== '设置概览' \? <PlatformWorkspaceIntelligence/);
assert.match(intelligence, /attention === undefined \|\| governancePending === undefined/);
for (const label of ['修改机构状态', '保存服务入口', '发布通知', '查看财税知识', '运行内部检查']) {
  assert.match(auditPresentation, new RegExp(label.replace('发布通知', '通知').replace('查看财税知识', '财税知识').replace('运行内部检查', '内部检查')));
}

for (const confusingCopy of ['平台配置', '平台管理操作', '平台资源', '功能分批开放']) {
  const settingsBlock = workspaces.slice(
    workspaces.indexOf('function PlatformSettingsWorkspace'),
    workspaces.indexOf('function PolicyRestoreDialog')
  );
  assert.equal(settingsBlock.includes(confusingCopy), false, `confusing settings copy remains: ${confusingCopy}`);
}

console.log('T97 platform settings clarity validation passed.');
