import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const read = (relativePath) => fs.readFile(path.join(root, relativePath), 'utf8');

const [
  styles,
  navigation,
  platformShell,
  agencyShell,
  operatorShell,
  serviceTemplates,
  standardConfiguration,
  agencyKnowledge,
  platformKnowledge,
  platformWorkspaces,
  professionalGovernance,
  policyGovernance
] = await Promise.all([
  read('app/workspace-foundation.css'),
  read('src/components/workspace/workspace-navigation.ts'),
  read('src/components/platform/platform-workspace-shell.tsx'),
  read('src/components/admin/agency-server-workspace.tsx'),
  read('src/components/workbench/operator-server-workspace.tsx'),
  read('src/components/platform/platform-service-template-center.tsx'),
  read('src/components/admin/agency-standard-configuration-center.tsx'),
  read('src/components/admin/agency-knowledge-center.tsx'),
  read('src/components/platform/platform-knowledge-center.tsx'),
  read('src/components/platform/platform-workspaces.tsx'),
  read('src/components/admin/agency-professional-governance-center.tsx'),
  read('src/components/admin/agency-policy-governance-center.tsx')
]);

const checks = [];
const check = (name, passed) => checks.push({ name, passed: Boolean(passed) });

check('三个后台使用白色主作业面与标准中性画布，浅蓝只用于选中态', [
  '--zl-canvas: #f5f7fa;',
  '--zl-surface: #ffffff;',
  '--zl-brand-soft: #eaf2ff;',
  '--zl-line: #dde3ea;',
  '--zl-muted: #667085;'
].every((token) => styles.toLowerCase().includes(token)));

check('三个后台品牌不是页面H1且当前页面标题是唯一H1',
  !platformShell.includes('<h1>帐灵</h1>')
  && platformShell.includes('className="management-console-brand-name"')
  && !agencyShell.includes('<h1 title={currentBootstrap.organization.name}>')
  && agencyShell.includes('<h1>{workspaceTargetLabel(workspace)}</h1>')
  && !operatorShell.includes('<h1>{serverBootstrap.organization.shortName || serverBootstrap.organization.name}</h1>')
  && operatorShell.includes('<h1>{workspaceTargetLabel(activeWorkspace)}</h1>'));

check('平台内部试点不在常规导航且只能从更多管理入口进入',
  !/targets:\s*\[[^\]]*'pilot'/.test(navigation)
  && platformWorkspaces.includes('data-action="platform-open-advanced-governance"')
  && platformWorkspaces.includes("onWorkspaceChange('pilot')"));

check('平台服务模板只允许选择版本化模板，不允许自由输入正文',
  !serviceTemplates.includes('<textarea')
  && !serviceTemplates.includes('onChange={(event) => patch')
  && serviceTemplates.includes('aria-readonly="true"')
  && serviceTemplates.includes('服务类型'));

check('机构工作流与Agent知识绑定使用已发布知识选项',
  standardConfiguration.includes('knowledgeOptions')
  && standardConfiguration.includes('type="checkbox"')
  && !standardConfiguration.includes("organizationKnowledgeIds.join('\\n')")
  && !standardConfiguration.includes('placeholder="knowledge_version_org_xxx"'));

check('机构内容以示例和导入为主，发布前需确认',
  !agencyKnowledge.includes('<KnowledgeForm')
  && agencyKnowledge.includes('选择示例或导入文件')
  && agencyKnowledge.includes('确认发布')
  && agencyKnowledge.includes('type="file"'));

check('平台知识页不提供自由正文新建与编辑入口',
  !platformKnowledge.includes('新增知识')
  && !platformKnowledge.includes('编辑草稿')
  && !platformKnowledge.includes('<textarea'));

check('机构专业资产使用标准套件选项而非自由录入',
  professionalGovernance.includes('data-configuration-mode="catalog-selection"')
  && professionalGovernance.includes('选择标准套件')
  && !professionalGovernance.includes('<textarea'));

check('机构政策复核仅选择受控结论与意见',
  policyGovernance.includes('data-review-mode="controlled-options"')
  && policyGovernance.includes('使用政府官网原文摘要')
  && !policyGovernance.includes('<textarea'));

check('统一控件层级覆盖输入、选择、按钮和紧凑表格操作', [
  '.management-console input:not([type="checkbox"]):not([type="radio"]):not([type="color"]),',
  'min-height: var(--zl-control-height);',
  '.management-data-grid select',
  'min-height: var(--zl-control-compact-height);'
].every((token) => styles.includes(token)));

check('大面积空状态收敛为局部内容且巡检区块标题保持18px',
  styles.includes('.platform-inspection-preview aside h2')
  && styles.includes('font-size: var(--zl-title-section-size);')
  && styles.includes('.zl-workspace-state')
  && styles.includes('min-height: 120px;'));

const failed = checks.filter((item) => !item.passed);
if (failed.length) {
  console.error('T85 three-console visual governance validation failed:');
  for (const item of failed) console.error(`- ${item.name}`);
  process.exit(1);
}

console.log(`T85 three-console visual governance validation passed: ${checks.length}/${checks.length}`);
