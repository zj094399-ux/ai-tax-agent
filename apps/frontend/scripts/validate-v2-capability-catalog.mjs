import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const root = process.cwd();
const apiPath = path.join(root, 'src/lib/agent-capability-api.ts');
const agencyPath = path.join(root, 'src/components/admin/agency-server-workspace.tsx');
const planPath = path.join(root, 'src/components/platform/platform-plan-manager.tsx');

if (!fs.existsSync(apiPath)) {
  throw new Error('缺少业务辅助能力目录接口封装');
}

const api = fs.readFileSync(apiPath, 'utf8');
const agency = fs.readFileSync(agencyPath, 'utf8');
const plans = fs.readFileSync(planPath, 'utf8');

for (const needle of [
  '/api/agents/list',
  'businessCapabilities',
  'manual_available',
  'restricted_trial',
  'safely_disabled',
  'not_open'
]) {
  if (!api.includes(needle)) throw new Error(`业务辅助能力接口缺少: ${needle}`);
}

for (const needle of [
  'loadAgentCapabilityCatalog',
  'businessCapabilities',
  'capability.name',
  'capability.hasResponsibleHuman',
  'capabilityReadinessLabel(capability)'
]) {
  if (!agency.includes(needle)) throw new Error(`机构后台业务辅助能力缺少: ${needle}`);
}

for (const needle of [
  'loadAgentCapabilityCatalog',
  'businessCapabilities',
  'linkedAgentIds.length === 0',
  '基础能力',
  '人工办理'
]) {
  if (!plans.includes(needle)) throw new Error(`套餐业务辅助能力缺少: ${needle}`);
}

if (plans.includes("['collection-agent', '资料催收']")) {
  throw new Error('套餐仍在使用旧功能名称，不是后端业务辅助能力目录');
}

if (agency.includes('>{props.bootstrap.fixedAgents.map(')) {
  throw new Error('机构后台仍直接把运行单元当成面向用户的业务能力');
}

console.log('T49 前端业务辅助能力目录静态验收通过。');
