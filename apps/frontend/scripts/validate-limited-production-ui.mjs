import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const relativeFiles = [
  'src/lib/agency-api.ts',
  'src/lib/customer-api.ts',
  'src/lib/workflow-api.ts',
  'src/lib/org-operations-api.ts',
  'src/lib/platform-api.ts'
];
const sources = Object.fromEntries(await Promise.all(relativeFiles.map(async (file) => (
  [file, await fs.readFile(path.join(root, file), 'utf8')]
))));
const capacity = await readOptional('src/lib/capacity-fetch.ts');
const workspace = await readOptional('src/components/platform/platform-workspaces.tsx');
const landing = await readOptional('src/components/public/public-website-home.tsx');
const login = await readOptional('app/login/page.tsx');
const formalSurfaces = [
  landing,
  login,
  workspace,
  await readOptional('src/components/platform/platform-plan-manager.tsx'),
  await readOptional('src/components/platform/platform-service-template-center.tsx'),
  await readOptional('src/components/admin/agency-standard-configuration-center.tsx'),
  await readOptional('src/components/admin/agency-search-integration-center.tsx'),
  await readOptional('src/components/admin/agency-professional-governance-center.tsx'),
  await readOptional('src/components/admin/agency-policy-governance-center.tsx')
].join('\n');
const packageJson = await readOptional('package.json');
const checkScript = JSON.parse(packageJson).scripts?.check || '';
const checks = [];

check('容量请求最多仅重试一次且等待限制为 1 至 5 秒',
  capacity.includes('fetchWithCapacityRetry')
  && capacity.includes('options.idempotent')
  && /Math\.min\(5,\s*Math\.max\(1,/.test(capacity)
  && (capacity.match(/fetch\(input, init\)/g) || []).length === 2);

check('所有正式 API 包装器使用统一容量请求',
  Object.values(sources).every((source) => source.includes('fetchWithCapacityRetry')));

check('繁忙与上传禁用文案固定',
  capacity.includes('系统繁忙，请稍后重试')
  && sources['src/lib/customer-api.ts'].includes('资料上传暂未开放，请联系财税人员人工提交。'));

const idempotentBlocks = Object.values(sources)
  .flatMap((source) => source.match(/const IDEMPOTENT_[A-Z_]+\s*=\s*new Set\([\s\S]*?\);/g) || [])
  .join('\n');
for (const route of [
  '/api/auth/login', '/api/auth/change-password', '/api/auth/mfa/setup',
  '/api/auth/mfa/enable', '/api/auth/mfa/verify', '/api/approval/action',
  '/api/approvals/review', '/api/accounting/voucher-drafts/approve',
  '/api/accounting/voucher-drafts/review', '/api/accounting/posting-requests/review',
  '/api/accounting/vouchers/post', '/api/customers', '/api/operators'
]) {
  check(`高风险路由不自动重试: ${route}`, !idempotentBlocks.includes(route));
}

check('普通平台运营页不展示服务端容量与资源字段', [
  '活动请求', '排队请求', '5 分钟拒绝率', 'P95 等待',
  'CPU', '可用内存', '可用磁盘', '数据库连接池耗尽',
  '数据库错误', '就绪状态'
].every((token) => !workspace.includes(token)));

check('今日经营只展示已有真实机构与运营数据',
  ['机构总数', '企业客户', '待跟进机构', '运营待办', 'governancePending']
    .every((token) => workspace.includes(token)));

check('正式启用界面不再展示灰度预约、演示、测试或未接入说明',
  ['预约灰度体验', '观看演示', '数据示意值以实际灰度为准', '安全测试', '测试公开政策问题', '演示内容', '数据口径说明', '订单数据源未接入', '退款与补偿数据源未接入']
    .every((token) => !formalSurfaces.includes(token)));

check('正式首页提供直接登录入口且不预填示例账号',
  landing.includes('进入系统')
  && login.includes("const [account, setAccount] = useState('')")
  && !login.includes("useState('customer')")
  && !login.includes('placeholder="customer / service / admin"'));

check('受限生产 UI 验证已纳入前端 check 且早于类型检查',
  checkScript.includes('validate:limited-production')
  && checkScript.indexOf('validate:limited-production') < checkScript.indexOf('typecheck'));

const failed = checks.filter((item) => !item.passed);
if (failed.length) {
  console.error('Limited production UI validation failed:');
  failed.forEach((item) => console.error(`- ${item.name}`));
  process.exit(1);
}
console.log(`Limited production UI validation passed: ${checks.length}/${checks.length}`);

function check(name, passed) {
  checks.push({ name, passed: Boolean(passed) });
}

async function readOptional(relativePath) {
  try {
    return await fs.readFile(path.join(root, relativePath), 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return '';
    throw error;
  }
}
