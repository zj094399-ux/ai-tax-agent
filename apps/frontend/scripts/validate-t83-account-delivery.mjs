import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const api = await fs.readFile(path.join(root, 'src/lib/agency-api.ts'), 'utf8');
const workspace = (await Promise.all([
  'src/components/admin/agency-server-workspace.tsx',
  'src/components/admin/agency-customer-create-wizard.tsx'
].map((file) => fs.readFile(path.join(root, file), 'utf8')))).join('\n');

const checks = [
  ['创建成员和客户允许系统生成密码',
    /initialPassword\?: string/.test(api)
      && workspace.includes('系统生成密码')],
  ['创建结果承接一次性凭证而不是丢弃接口返回值',
    api.includes('credentialDelivery')
      && workspace.includes('AccountCredentialDeliveryDialog')],
  ['一次性凭证同时展示账号和初始密码',
    workspace.includes('登录账号')
      && workspace.includes('初始密码')
      && workspace.includes('仅显示一次')],
  ['一次性凭证支持显示隐藏复制和下载', [
    '显示密码', '隐藏密码', '复制账号', '复制密码', '下载凭证'
  ].every((token) => workspace.includes(token))],
  ['机构创建客户时仍强制选择已存在负责人',
    workspace.includes('responsibleUserId: owner')
      && workspace.includes('!owner')],
  ['前端不把一次性凭证写入浏览器持久存储', ![
    'localStorage.setItem', 'sessionStorage.setItem'
  ].some((token) => workspace.includes(token))]
];

const failed = checks.filter(([, passed]) => !passed);
if (failed.length) {
  console.error('T83 account delivery frontend validation failed:');
  for (const [name] of failed) console.error(`- ${name}`);
  process.exit(1);
}

console.log(`T83 account delivery frontend validation passed: ${checks.length}/${checks.length}`);
await import('./validate-t83-lifecycle-entrypoints.mjs');
await import('./validate-t83-wecom-control.mjs');
await import('./validate-t83-platform-channel-readonly.mjs');
