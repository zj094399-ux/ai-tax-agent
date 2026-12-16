import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const workspace = await fs.readFile(path.join(root, 'src/components/admin/agency-server-workspace.tsx'), 'utf8');
const api = await fs.readFile(path.join(root, 'src/lib/lifecycle-api.ts'), 'utf8');

const checks = [
  ['客户列表直接提供重置密码、停用和删除客户入口', [
    '客户账号操作', '重置密码', '停用账号', '删除客户'
  ].every((token) => workspace.includes(token))],
  ['团队列表直接提供重置、转移、停用和删除人员入口', [
    '人员账号操作', '转移责任', '停用账号', '删除人员'
  ].every((token) => workspace.includes(token))],
  ['客户账号通过 enterpriseId 匹配机构创建时的权威账号',
    api.includes('enterpriseId?: string')
      && workspace.includes('item.enterpriseId === customer.enterpriseId')],
  ['责任未清时删除人员进入责任转移向导',
    workspace.includes('responsibilityTotal > 0')
      && workspace.includes('setTransferOpen(true)')],
  ['高风险动作仍使用服务端版本和原因确认',
    workspace.includes('version: lifecycleTarget.account.lifecycle.version')
      && workspace.includes('<AccountLifecycleDialog')]
];

const failed = checks.filter(([, passed]) => !passed);
if (failed.length) {
  console.error('T83 lifecycle entrypoint validation failed:');
  for (const [name] of failed) console.error(`- ${name}`);
  process.exit(1);
}
console.log(`T83 lifecycle entrypoint validation passed: ${checks.length}/${checks.length}`);
