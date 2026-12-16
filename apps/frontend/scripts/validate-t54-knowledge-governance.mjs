import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (relative) => fs.readFileSync(path.join(root, relative), 'utf8');
const api = read('src/lib/knowledge-governance-api.ts');
const agency = read('src/components/admin/agency-knowledge-center.tsx');
const standardConfiguration = read('src/components/admin/agency-standard-configuration-center.tsx');
const platform = read('src/components/platform/platform-knowledge-center.tsx');
const e2e = read('e2e/t54-knowledge-governance-e2e.mjs');
const fourSpaceE2e = read('e2e/t38-four-space-e2e.mjs');
const packageJson = JSON.parse(read('package.json'));

const checks = [
  ['服务端知识治理写接口保持完整', () => {
    for (const endpoint of ['list', 'sources', 'versions', 'publish', 'rollback', 'deprecate']) assert.match(api, new RegExp(`/api/knowledge-governance/${endpoint}`));
  }],
  ['机构服务内容以示例和导入为主', () => {
    assert.match(agency, /data-knowledge-mode="catalog-only"/);
    assert.match(agency, /选择示例或导入文件/);
    assert.match(agency, /type="file"/);
    assert.match(agency, /确认发布/);
    assert.doesNotMatch(agency, /KnowledgeForm/);
  }],
  ['十类财税模块和九项服务能力保持可见', () => {
    for (const label of ['企业与纳税人基础', '增值税', '企业所得税', '个人所得税及附加税费', '发票管理', '凭证、科目、账簿与报表', '代理记账业务规范', '风险案例与人工确认', '客户沟通与资料催收', '年度任务与归档']) assert.match(platform, new RegExp(label));
    for (const label of ['客户服务', '资料管理', '做账准备', '开票办理', '申报准备', '审核中心', '风险监控', '服务协调', '收费管理']) assert.match(fourSpaceE2e, new RegExp(label));
  }],
  ['智能服务只从已发布机构知识选项勾选绑定', () => {
    assert.match(standardConfiguration, /listGovernedKnowledge\(\{ status: 'published' \}\)/);
    assert.match(standardConfiguration, /aria-label="已发布机构知识"/);
    assert.match(standardConfiguration, /type="checkbox"/);
    assert.doesNotMatch(standardConfiguration, /knowledge_version_org_xxx|organizationKnowledgeIds\.join/);
  }],
  ['加载失败空状态和只读事实均有表达', () => {
    for (const text of ['正在准备内容', '内容暂时无法读取', '暂无内容', '选择内容查看详情', 'aria-readonly="true"']) assert.match(agency, new RegExp(text));
    assert.match(api, /PERMISSION_DENIED/);
    assert.match(api, /KNOWLEDGE_SOURCE_VERSION_CONFLICT/);
  }],
  ['平台知识同样使用标准包和只读版本治理', () => {
    assert.match(platform, /平台统一更新通用财税知识/);
    assert.match(platform, /同步标准内容/);
    assert.match(platform, /更新记录/);
    assert.match(platform, /data-knowledge-mode="catalog-only"/);
    assert.doesNotMatch(platform, /<textarea|新增知识|编辑草稿/);
  }],
  ['浏览器专项验收仍纳入脚本', () => {
    assert.match(e2e, /chromium/);
    assert.match(e2e, /knowledge-governance/);
    assert.equal(packageJson.scripts['e2e:t54'], 'node e2e/t54-knowledge-governance-e2e.mjs');
    assert.match(packageJson.scripts.check, /validate:t54-knowledge-governance/);
  }]
];

const failures = [];
for (const [name, run] of checks) {
  try { run(); } catch (error) { failures.push(`${name}: ${error.message}`); }
}
if (failures.length) {
  console.error(`T54 knowledge governance validation failed: ${failures.length}/${checks.length}`);
  failures.forEach((failure) => console.error(`- ${failure}`));
  process.exitCode = 1;
} else console.log(`T54 knowledge governance validation passed: ${checks.length}/${checks.length}`);
