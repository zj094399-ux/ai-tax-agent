import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const center = read('src/components/platform/platform-external-governance-center.tsx');
const shell = read('src/components/platform/platform-workspace-shell.tsx');
const navigation = read('src/components/workspace/workspace-navigation.ts');
const workspaces = read('src/components/platform/platform-workspaces.tsx');
const api = read('src/lib/external-governance-api.ts');

const checks = [
  ['更多管理内可到达外部服务状态', navigation.includes("audit: '设置概览'") && workspaces.includes("onWorkspaceChange('imports')") && workspaces.includes('外部服务状态') && shell.includes('<WorkspacePrimaryNavigation')],
  ['四类业务管理', ['服务方', '准入审批', '限定开放', '地区政策'].every((value) => center.includes(value))],
  ['准入证据和人工接管', ['安全评估', '隐私评估', '容量验证', '回滚方案', '人工接管'].every((value) => center.includes(value))],
  ['独立审批与高风险确认', center.includes('独立审批并准入') && center.includes('独立审批并开放') && center.includes('ConfirmDialog')],
  ['部分失败重试和回滚', center.includes('重试失败机构') && center.includes('回滚政策分发')],
  ['安全边界可见', center.includes('密钥不在网页保存') && center.includes('不能查看或修改客户正式账务')],
  ['服务端真实接口', ['/admissions/validate', '/pilots/rollback', '/distributions/retry', '/distributions/rollback'].every((value) => api.includes(value))],
  ['版本冲突和无权提示', api.includes('EXTERNAL_ADMISSION_VERSION_CONFLICT') && api.includes('PERMISSION_DENIED')],
  ['不暴露技术调试用语', !/\b(Prompt|Token|Temperature|Router|Embedding)\b/.test(center)]
];

const failed = checks.filter(([, ok]) => !ok);
if (failed.length) {
  console.error('T61 外部服务治理前端验收失败：');
  for (const [label] of failed) console.error(`- ${label}`);
  process.exit(1);
}
console.log(`T61 外部服务治理前端静态验收通过：${checks.length}/${checks.length}`);

function read(relative) {
  return fs.readFileSync(path.join(root, relative), 'utf8');
}
