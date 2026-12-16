import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const legacyPath = path.join(root, 'legacy-src');
const scannedRoots = ['app', 'src'];
const sourceExtensions = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs']);
const forbiddenPatterns = [
  /legacy-src/,
  /legacy-pages/,
  /from\s+['"][^'"]*legacy/i,
  /import\(['"][^'"]*legacy/i,
  /require\(['"][^'"]*legacy/i
];

const violations = [];

try {
  await fs.stat(legacyPath);
  violations.push('apps/frontend/legacy-src must not exist. Task OS code must use app/ and src/ only.');
} catch (error) {
  if (error?.code !== 'ENOENT') throw error;
}

for (const rootName of scannedRoots) {
  await scanDirectory(path.join(root, rootName));
}

await checkNginxDeploymentContract();
await checkAppRouterEntryContract();
await checkReleaseImageContract();

if (violations.length > 0) {
  console.error('Frontend boundary check failed:');
  for (const violation of violations) console.error(`- ${violation}`);
  process.exit(1);
}

async function scanDirectory(directory) {
  let entries;
  try {
    entries = await fs.readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error?.code === 'ENOENT') return;
    throw error;
  }

  for (const entry of entries) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      await scanDirectory(fullPath);
      continue;
    }

    if (!entry.isFile() || !sourceExtensions.has(path.extname(entry.name))) continue;

    const content = await fs.readFile(fullPath, 'utf8');
    if (forbiddenPatterns.some((pattern) => pattern.test(content))) {
      violations.push(`${path.relative(root, fullPath)} references a legacy frontend path.`);
    }
  }
}

async function checkNginxDeploymentContract() {
  const configPath = path.join(root, 'deployment', 'nginx', 'default.conf');
  const config = await fs.readFile(configPath, 'utf8');
  const requiredPatterns = [
    {
      pattern: /absolute_redirect\s+off;/,
      message: 'deployment/nginx/default.conf must use relative redirects for port-mapped smoke tests.'
    },
    {
      pattern: /resolver\s+127\.0\.0\.11\s+ipv6=off\s+valid=30s;/,
      message: 'deployment/nginx/default.conf must resolve backend upstream at request time inside Docker.'
    },
    {
      pattern: /proxy_pass\s+http:\/\/\$backend_upstream;/,
      message: 'deployment/nginx/default.conf must defer backend upstream resolution instead of resolving app at startup.'
    },
    {
      pattern: /location\s+=\s+\/\s*\{[\s\S]*?return\s+308\s+\/app\/;/,
      message: 'deployment/nginx/default.conf must redirect the app root to /app/ for the SaaS entry contract.'
    },
    {
      pattern: /location\s+~\s+\^\/client\/\?\$\s*\{[\s\S]*?return\s+308\s+\/app\/customer\/;/,
      message: 'deployment/nginx/default.conf must redirect /client to /app/customer/.'
    },
    {
      pattern: /location\s+=\s+\/login\s*\{[\s\S]*?try_files\s+\/login\/index\.html\s+=404;/,
      message: 'deployment/nginx/default.conf must serve /login as the business login page.'
    },
    {
      pattern: /location\s+=\s+\/login\/\s*\{[\s\S]*?try_files\s+\/login\/index\.html\s+=404;/,
      message: 'deployment/nginx/default.conf must serve /login/ as the business login page.'
    },
    {
      pattern: /location\s+~\s+\^\/workbench\/\?\$\s*\{[\s\S]*?return\s+308\s+\/app\/internal\/;/,
      message: 'deployment/nginx/default.conf must redirect /workbench to /app/internal/.'
    },
    {
      pattern: /location\s+~\s+\^\/admin\/\?\$\s*\{[\s\S]*?return\s+308\s+\/app\/internal\/org-admin\/;/,
      message: 'deployment/nginx/default.conf must redirect /admin to /app/internal/org-admin/.'
    },
    {
      pattern: /location\s+~\s+\^\/platform\/\?\$\s*\{[\s\S]*?return\s+308\s+\/app\/platform\/;/,
      message: 'deployment/nginx/default.conf must redirect /platform to /app/platform/.'
    },
    {
      pattern: /location\s+=\s+\/app\s*\{[\s\S]*?try_files\s+\/app\/index\.html\s+=404;/,
      message: 'deployment/nginx/default.conf must serve /app directly without implicit directory redirects.'
    },
    {
      pattern: /location\s+=\s+\/app\/customer\s*\{[\s\S]*?try_files\s+\/app\/customer\/index\.html\s+=404;/,
      message: 'deployment/nginx/default.conf must serve /app/customer directly without implicit directory redirects.'
    },
    {
      pattern: /location\s+=\s+\/app\/internal\s*\{[\s\S]*?try_files\s+\/app\/internal\/index\.html\s+=404;/,
      message: 'deployment/nginx/default.conf must serve /app/internal directly without implicit directory redirects.'
    },
    {
      pattern: /location\s+=\s+\/app\/internal\/org-admin\s*\{[\s\S]*?try_files\s+\/app\/internal\/org-admin\/index\.html\s+=404;/,
      message: 'deployment/nginx/default.conf must serve /app/internal/org-admin directly without implicit directory redirects.'
    },
    {
      pattern: /location\s+=\s+\/app\/platform\s*\{[\s\S]*?try_files\s+\/app\/platform\/index\.html\s+=404;/,
      message: 'deployment/nginx/default.conf must serve /app/platform directly without implicit directory redirects.'
    }
  ];

  if (/proxy_pass\s+http:\/\/app:3001;/.test(config)) {
    violations.push('deployment/nginx/default.conf must not resolve app:3001 during nginx startup.');
  }

  for (const rule of requiredPatterns) {
    if (!rule.pattern.test(config)) violations.push(rule.message);
  }
}

async function checkAppRouterEntryContract() {
  const redirects = [
    ['app/client/page.tsx', '/app/customer/'],
    ['app/workbench/page.tsx', '/app/internal/'],
    ['app/admin/page.tsx', '/app/internal/org-admin/'],
    ['app/platform/page.tsx', '/app/platform/']
  ];

  const loginSource = await fs.readFile(path.join(root, 'app/login/page.tsx'), 'utf8');
  const loginRequirements = ['账号 / 手机号', '密码', '验证码', '登录'];
  if (loginRequirements.some((token) => !loginSource.includes(token)) || loginSource.includes("redirect('/app/')")) {
    violations.push('app/login/page.tsx must render the account/password business login form.');
  }
  if (!loginSource.includes('机构后台') || !loginSource.includes('财税工作台')) {
    violations.push('app/login/page.tsx must support post-login workspace choice for agency admin accounts.');
  }
  if (loginSource.includes('data-business-entry')) {
    violations.push('app/login/page.tsx must not expose pre-login business entry selection controls.');
  }
  if (loginSource.includes('平台运营')) {
    violations.push('app/login/page.tsx must not expose the platform operations entry on the ordinary business login page.');
  }

  const publicHomeSource = await fs.readFile(path.join(root, 'app/page.tsx'), 'utf8');
  if (!publicHomeSource.includes('PublicWebsiteHome')) {
    violations.push('app/page.tsx must render the P6 public website home used by www.tax.example/.');
  }

  for (const [relativePath, target] of redirects) {
    const source = await fs.readFile(path.join(root, relativePath), 'utf8');
    if (!source.includes(`redirect('${target}')`)) {
      violations.push(`${relativePath} must redirect to ${target} to match the production entry contract.`);
    }
  }
}

async function checkReleaseImageContract() {
  const dockerfile = await fs.readFile(path.join(root, 'Dockerfile'), 'utf8');
  const requiredPatterns = [
    /ARG GIT_SHA/,
    /ARG VERSION/,
    /org\.opencontainers\.image\.revision/,
    /org\.opencontainers\.image\.version/
  ];
  if (requiredPatterns.some((pattern) => !pattern.test(dockerfile))) {
    violations.push('apps/frontend/Dockerfile must retain immutable release SHA and version metadata.');
  }
  if (/:latest/.test(dockerfile)) {
    violations.push('apps/frontend/Dockerfile must not pin a mutable latest image tag.');
  }
}
