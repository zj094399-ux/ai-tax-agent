import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const api = await fs.readFile(path.join(root, 'src/lib/lifecycle-api.ts'), 'utf8');
const agency = await fs.readFile(path.join(root, 'src/components/admin/agency-server-workspace.tsx'), 'utf8');
const platform = await fs.readFile(path.join(root, 'src/components/platform/platform-workspaces.tsx'), 'utf8');
const platformApi = await fs.readFile(path.join(root, 'src/lib/platform-api.ts'), 'utf8');
const shell = await fs.readFile(path.join(root, 'src/components/platform/platform-workspace-shell.tsx'), 'utf8');

const checks = [
  ['前端使用真实生命周期接口', [
    '/api/lifecycle/accounts/list',
    '/api/lifecycle/accounts/transition',
    '/api/lifecycle/responsibilities/create',
    '/api/lifecycle/organizations/transition',
    '/api/lifecycle/exports/request',
    '/api/lifecycle/cleanup/run'
  ].every((token) => api.includes(token))],
  ['账号删除前展示责任并提供转移入口', [
    '当前责任', '转移责任', 'ACCOUNT_RESPONSIBILITIES_REMAIN',
    '高风险转移需接收人确认，并在生效前再次确认'
  ].every((token) => `${api}\n${agency}`.includes(token))],
  ['机构侧明确七天恢复和正式记录保留', [
    '7 天恢复窗口', '正式账务事实', '历史经办记录不会被改写'
  ].every((token) => agency.includes(token))],
  ['平台侧提供冻结、删除窗口和清理中心', [
    '冻结机构', '申请删除机构', '撤销删除并恢复', '扫描到期数据',
    '数据保存与清理'
  ].every((token) => `${platform}\n${shell}`.includes(token))],
  ['平台机构列表和详情统一使用服务端生命周期状态',
    platform.includes('tenantLifecycleState(tenant)')
      && platform.includes('platformOrganizationLifecycleTone')],
  ['平台前端不再暴露绕过生命周期的直接停用接口',
    !platformApi.includes("'/api/platform/tenants/status'")],
  ['平台明确不能读取机构导出内容', [
    '不能预览或下载机构内容', '不能预览机构导出内容'
  ].every((token) => platform.includes(token))],
  ['清理界面展示避免重复、失败重试和证据摘要', [
    '避免重复处理相同到期数据', '失败项目可以单独重试', '证据摘要'
  ].every((token) => platform.includes(token))],
  ['导出文件等待浏览器建立下载后再释放临时地址',
    api.includes('document.body.appendChild(link)')
      && api.includes('window.setTimeout(() => URL.revokeObjectURL(url), 1_000)')],
  ['生命周期前端不保存业务事实到浏览器', ![
    'localStorage.setItem', 'sessionStorage.setItem'
  ].some((token) => `${api}\n${agency}\n${platform}`.includes(token))],
  ['前端没有生命周期假成功分支', ![
    'mockLifecycle', 'fakeSuccess', '模拟删除成功'
  ].some((token) => `${api}\n${agency}\n${platform}`.includes(token))]
];

const failed = checks.filter(([, passed]) => !passed);
if (failed.length) {
  console.error('Account lifecycle V2 frontend validation failed:');
  for (const [name] of failed) console.error(`- ${name}`);
  process.exit(1);
}

console.log(`Account lifecycle V2 frontend validation passed: ${checks.length}/${checks.length}`);
