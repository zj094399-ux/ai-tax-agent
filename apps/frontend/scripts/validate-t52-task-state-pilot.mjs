import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const [api, shell, navigation, workspaces, pilot, browserE2e] = await Promise.all([
  readText('src/lib/platform-api.ts'),
  readText('src/components/platform/platform-workspace-shell.tsx'),
  readText('src/components/workspace/workspace-navigation.ts'),
  readText('src/components/platform/platform-workspaces.tsx'),
  readText('src/components/platform/platform-task-state-pilot.tsx'),
  readText('e2e/t52-task-state-pilot-e2e.mjs')
]);
const checks = [];

check('平台 API 只暴露聚合报告与安全演练', [
  'PlatformTaskStatePilotReport',
  'loadTaskStatePilotReport',
  'runTaskStatePilotRehearsal',
  '/api/platform/task-state-pilot/report',
  '/api/platform/task-state-pilot/rehearse'
].every((token) => api.includes(token)));

check('平台设置通过更多管理到达内部安全演练',
  !navigation.includes("targets: ['tenant_config', 'templates', 'knowledge', 'lifecycle', 'health', 'audit', 'pilot']")
  && navigation.includes("pilot: '内部演练记录'")
  && workspaces.includes('data-action="platform-open-advanced-governance"')
  && workspaces.includes("onWorkspaceChange('pilot')")
  && shell.includes('<WorkspacePrimaryNavigation'));

check('内部试点复用平台工作区且不提供生产启用动作', [
  "active === 'pilot'",
  'PlatformTaskStatePilot'
].every((token) => workspaces.includes(token))
  && !pilot.includes('启用生产')
  && !pilot.includes('扩大白名单'));

check('页面覆盖选择、加载、空状态、失败、无权限与成功结果', [
  '选择试点机构',
  '正在生成状态体检',
  '尚未生成状态体检',
  '当前账号无权查看内部试点',
  '状态体检未完成',
  '准入检查'
].every((token) => pilot.includes(token)));

check('页面明确内部演练不等于生产启用', [
  '不代表允许生产启用',
  '不发起外部服务',
  '不写入正式账务',
  '只显示机构级聚合数量'
].every((token) => pilot.includes(token)));

check('真实浏览器验收覆盖成功、阻断、失败、无权限和两个桌面宽度', [
  't52-pilot-blocked-1440x900.png',
  't52-pilot-rehearsal-1280x720.png',
  '状态体检未完成',
  '当前账号无权查看内部试点',
  'width: 1440, height: 900',
  'width: 1280, height: 720'
].every((token) => browserE2e.includes(token)));

const failed = checks.filter((item) => !item.passed);
if (failed.length) {
  console.error('T52 task state pilot validation failed:');
  for (const item of failed) console.error(`- ${item.name}`);
  process.exit(1);
}

console.log(`T52 task state pilot validation passed: ${checks.length}/${checks.length}`);

function readText(relativePath) {
  return fs.readFile(path.join(root, relativePath), 'utf8').catch((error) => {
    if (error?.code === 'ENOENT') return '';
    throw error;
  });
}

function check(name, passed) {
  checks.push({ name, passed: Boolean(passed) });
}
