import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const root = process.cwd();
const reads = [
  'src/components/admin/agency-server-workspace.tsx',
  'src/components/workspace/workspace-navigation.ts',
  'src/components/admin/agency-standard-configuration-center.tsx',
  'src/components/admin/agency-knowledge-center.tsx',
  'src/components/platform/platform-workspace-shell.tsx',
  'src/components/platform/platform-service-template-center.tsx',
  'src/components/platform/platform-knowledge-center.tsx',
  'src/lib/configuration-api.ts',
  '../backend/server/configuration/postgres-service.js',
  '../backend/server/platform/service-templates.js',
  '../backend/server/platform/global-knowledge.js'
];

const content = reads.map((file) => {
  const absolute = path.join(root, file);
  if (!fs.existsSync(absolute)) throw new Error(`P1 缺少文件: ${file}`);
  return fs.readFileSync(absolute, 'utf8');
}).join('\n');

const required = [
  ['机构服务内容入口', '服务内容'],
  ['机构可用内容入口', '可用内容'],
  ['平台服务流程入口', '服务流程'],
  ['平台财税知识入口', '财税知识'],
  ['草稿状态', "status: 'draft'"],
  ['风险操作确认', '风险操作会在执行前要求确认'],
  ['发布确认', '确认发布'],
  ['历史方案恢复', '恢复上一版'],
  ['独立发布人约束', 'KNOWLEDGE_SELF_PUBLISH_FORBIDDEN'],
  ['租户级知识范围', "'tenant'"],
  ['客户级知识范围', "'enterprise'"],
  ['平台仅全局知识', "'global'"],
  ['PostgreSQL 原生配置服务', 'PostgresConfigurationService'],
  ['无生产外部调用', 'productionCall']
];

for (const [label, needle] of required) {
  if (!content.includes(needle)) throw new Error(`P1 验收缺失: ${label}`);
}

const forbidden = [
  ['前端技术模型词', /\b(?:Prompt|Router|LLM|Embedding|Temperature|System Prompt)\b/],
  ['伪成功文案', /模拟成功|假装成功|Mock 成功/]
];
for (const [label, pattern] of forbidden) {
  if (pattern.test(content)) throw new Error(`P1 验收失败: ${label}`);
}

console.log('P1 工作规则、服务模板与分层知识库静态验收通过。');
