import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const agency = read('src/components/admin/agency-professional-governance-center.tsx');
const shell = read('src/components/admin/agency-server-workspace.tsx');
const navigation = read('src/components/workspace/workspace-navigation.ts');
const platform = read('src/components/platform/platform-workspaces.tsx');
const api = read('src/lib/professional-governance-api.ts');

const checks = [
  ['机构设置内保留受控的财税知识能力', navigation.includes("knowledge: '财税知识'") && shell.includes('AgencyProfessionalGovernanceCenter')],
  ['五类专业资产与反馈', ['行业知识包', '年度任务', '机构制度', '风险案例', '质量反馈'].every((value) => agency.includes(value))],
  ['三步受控发布', ['保存草稿', '提交确认', '确认发布'].every((value) => agency.includes(value))],
  ['脱敏与人工边界', ['完成脱敏', '不会自动修改正式账务', '不会自动修改知识', 'window.confirm'].every((value) => agency.includes(value))],
  ['平台仅聚合展示', platform.includes('只展示跨机构聚合结果') && platform.includes('不提供客户正式账务')],
  ['版本冲突和无权友好提示', api.includes('PROFESSIONAL_VERSION_CONFLICT') && api.includes('PERMISSION_DENIED')],
  ['无技术调试用语', !/\b(Prompt|Token|Temperature|Router|Embedding)\b/.test(agency)]
];

const failed = checks.filter(([, ok]) => !ok);
if (failed.length) {
  console.error('T60 专业治理前端验收失败：');
  for (const [label] of failed) console.error(`- ${label}`);
  process.exit(1);
}
console.log(`T60 专业治理前端静态验收通过：${checks.length}/${checks.length}`);

function read(relative) {
  return fs.readFileSync(path.join(root, relative), 'utf8');
}
