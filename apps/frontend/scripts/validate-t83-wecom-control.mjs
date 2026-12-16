import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const workspace = await fs.readFile(path.join(root, 'src/components/admin/agency-server-workspace.tsx'), 'utf8');
const api = await fs.readFile(path.join(root, 'src/lib/agency-api.ts'), 'utf8');
const navigation = await fs.readFile(path.join(root, 'src/components/workspace/workspace-navigation.ts'), 'utf8');

const checks = [
  ['机构后台设置内可到达企业微信连接', navigation.includes("targets: ['settings_home', 'ai', 'rules', 'knowledge', 'wecom', 'data']") && workspace.includes('是否需要连接企业微信？')],
  ['连接由机构创建并可真实测试', [
    '/api/agency/wecom/connections/create', '/api/agency/wecom/connections/test', '检查连接'
  ].every((token) => `${api}\n${workspace}`.includes(token))],
  ['客户路由只从已创建客户选择且不要求会话', [
    '/api/agency/wecom/routes/upsert', 'enterpriseId', 'customerUserId'
  ].every((token) => api.includes(token)) && !api.includes('sessionId: string')],
  ['未开放的外部客户群模式不进入常规设置', !workspace.includes('external_group') && workspace.includes("externalChannelType: 'direct_user'")],
  ['页面不持久化企业微信密钥', !['localStorage.setItem', 'sessionStorage.setItem'].some((token) => workspace.includes(token))]
];
const failed = checks.filter(([, passed]) => !passed);
if (failed.length) {
  console.error('T83 WeCom control validation failed:');
  for (const [name] of failed) console.error(`- ${name}`);
  process.exit(1);
}
console.log(`T83 WeCom control validation passed: ${checks.length}/${checks.length}`);
