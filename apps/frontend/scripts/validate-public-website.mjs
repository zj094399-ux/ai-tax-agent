import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const frontendRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const componentPath = path.join(frontendRoot, 'src/components/public/public-website-home.tsx');
const workflowPath = path.join(frontendRoot, 'src/components/public/public-workflow-motion.tsx');
const loginPath = path.join(frontendRoot, 'app/login/page.tsx');
const cssPath = path.join(frontendRoot, 'app/globals.css');

const [componentHomeSource, workflowSource, loginSource, cssSource] = await Promise.all([
  fs.readFile(componentPath, 'utf8'),
  fs.readFile(workflowPath, 'utf8'),
  fs.readFile(loginPath, 'utf8'),
  fs.readFile(cssPath, 'utf8')
]);
const componentSource = `${componentHomeSource}\n${workflowSource}`;

const requiredSourceTokens = [
  'AI 财税员工，',
  '处理日常财税工作',
  'AI 财税员工',
  '财税任务，自动流转',
  '财税工作台',
  '开始使用',
  'AI 财税辅助工具',
  'public-site-v4',
  'public-v4-mobile-menu',
  'public-v4-agent-network',
  'public-v4-agent-ribbon',
  'public-v4-flow-stage',
  'public-v4-flow-path',
  'public-v4-flow-packet',
  'public-v4-shot-copy-mask',
  'demo-queue',
  'public-v4-heading',
  'PublicWorkflowMotion',
  'const heroAgents = publicAgents;',
  '今日工作 · 示例数据',
  '/login',
  'id="agents"',
  'id="workflow"',
  'id="product-preview"',
  'id="trust"'
];

const forbiddenSourceTokens = [
  'AI Agent 协同工作，帮助代理记账机构提升客户服务、账务处理和风险管理效率。',
  'Agent 协同',
  'AI DIGITAL TEAM',
  'HUMAN + AI WORKFLOW',
  'PRODUCT INTERFACE',
  'ENTERPRISE TRUST',
  'PILOT ACCESS',
  '申请试点',
  '人工受理中',
  '人工接管',
  'id="pilot"',
  'public-site-boundary-note',
  'public-site-network-halo',
  'public-site-flow-chip',
  '已记录试点意向',
  '提交后我们会尽快联系你',
  '<form',
  'fetch(',
  '输出需人工复核',
  '关键财税动作由授权人员确认',
  'titleLines={',
  '当前试点申请由人工受理。我们不会在官网收集企业或联系人信息，也不会伪装提交成功。',
  '让 AI 成为财税团队的数字员工',
  '在人工审核下协同完成',
  'AI 负责效率，人负责决策',
  '人工审核',
  '人工复核',
  '人工确认',
  '服务顾问',
  'public-site-grid-bg',
  'public-site-orbit',
  'agent-orbit',
  '/product-previews/result-feedback.png',
  '/product-previews/agency-customer-lifecycle.png'
];

const requiredCssTokens = [
  '.public-site-v4',
  '--public-v4-blue',
  '.public-v4-nav',
  '.public-v4-nav-menu',
  '.public-v4-hero',
  '.public-v4-agent-network',
  '.public-v4-agent-ribbon',
  '.public-v4-flow-stage',
  '.public-v4-flow-packet',
  '.public-v4-product',
  '.demo-queue',
  '.public-v4-trust-grid',
  '.public-v4-cta',
  '@media (max-width: 900px)',
  '@keyframes public-v4-logo-wave',
  '@keyframes public-v4-node-glow',
  '@keyframes public-v4-mobile-packet',
  '@keyframes login-brand-wave',
  '@media (prefers-reduced-motion: reduce)'
];

const violations = [];

for (const token of requiredSourceTokens) {
  if (!componentSource.includes(token)) {
    violations.push(`public website component is missing required contract: ${token}`);
  }
}

for (const token of forbiddenSourceTokens) {
  if (componentSource.includes(token)) {
    violations.push(`public website component contains forbidden fake or external behavior: ${token}`);
  }
}

for (const token of requiredCssTokens) {
  if (!cssSource.includes(token)) {
    violations.push(`public website styles are missing required namespace: ${token}`);
  }
}

if (!loginSource.includes('login-brand-bar')) {
  violations.push('login page must render the brand mark as animated bars');
}

if (loginSource.includes('src="/brand/zhangling-mark.png"')) {
  violations.push('login page must not use the static brand-mark image');
}

const loginLinks = componentSource.match(/href="\/login"/g) || [];
if (loginLinks.length !== 3) {
  violations.push('public website must expose workspace login links in the navigation, hero, and final call to action');
}

if ((componentSource.match(/heroAgents\.map/g) || []).length !== 1) {
  violations.push('public website hero must render the eight agent nodes from the shared registry');
}

if ((componentSource.match(/className="public-v4-heading"/g) || []).length !== 5) {
  violations.push('public website must apply the shared heading contract to the hero and all four primary sections');
}

if (!cssSource.includes('.public-v4-heading {')) {
  violations.push('public website styles must define one shared primary heading rule');
}

if (!cssSource.includes('min-height: calc(100svh - 80px)')) {
  violations.push('public website hero must fit inside the desktop viewport below the navigation');
}

if (violations.length > 0) {
  console.error('Public website validation failed:');
  for (const violation of violations) console.error(`- ${violation}`);
  process.exit(1);
}

console.log('Public website validation passed');
