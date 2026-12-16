import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const checks = [];

const [packageJson, shell, operator, customer, customerApi, admin, platform] = await Promise.all([
  readText('package.json'),
  readText('src/components/task-os/task-os-shell.tsx'),
  readText('src/components/workbench/operator-server-workspace.tsx'),
  readText('src/components/client/customer-workspace.tsx'),
  readText('src/lib/customer-api.ts'),
  readText('src/components/admin/admin-projection.tsx'),
  readText('src/components/platform/platform-projection.tsx')
]);

check('Next.js App Router', packageJson.includes('"next"') && await exists('app/layout.tsx'));
check('统一 /app 工作区 Shell', await allExist([
  'app/app/page.tsx',
  'app/app/customer/page.tsx',
  'app/app/internal/page.tsx',
  'app/app/internal/org-admin/page.tsx',
  'app/app/platform/page.tsx'
]));
check('四工作区由正式组件承载', [
  'CustomerWorkspace',
  'OperatorServerWorkspace',
  'AdminProjection',
  'PlatformProjection'
].every((token) => shell.includes(token)));
check('财税工作台使用服务端事实和操作台',
  operator.includes('loadOperatorAccountingFacts')
  && operator.includes('事项队列')
  && operator.includes('OperationPanel'));
check('客户空间使用服务端事项闭环',
  ['sendCustomerMessage', 'uploadCustomerAttachment'].every((token) => {
    return customer.includes(token) || customerApi.includes(token);
  }));
check('机构后台使用服务端经营工作区', admin.includes('AgencyServerWorkspace'));
check('平台后台使用服务端运营工作区', platform.includes('PlatformWorkspaceShell'));
check('本地 Mock 和状态运行时已退役', await allMissing([
  'src/mocks',
  'src/stores',
  'src/runtime/task-flow-runtime.ts',
  'src/domains/index.ts'
]));

const failed = checks.filter((item) => !item.passed);
if (failed.length > 0) {
  console.error('Task OS validation failed:');
  for (const item of failed) console.error(`- ${item.name}`);
  process.exit(1);
}

console.log(`Task OS validation passed: ${checks.length}/${checks.length}`);

function check(name, passed) {
  checks.push({ name, passed: Boolean(passed) });
}

function readText(relativePath) {
  return fs.readFile(path.join(root, relativePath), 'utf8');
}

async function exists(relativePath) {
  try {
    await fs.stat(path.join(root, relativePath));
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}

async function allExist(relativePaths) {
  return (await Promise.all(relativePaths.map(exists))).every(Boolean);
}

async function allMissing(relativePaths) {
  return (await Promise.all(relativePaths.map(exists))).every((value) => !value);
}
