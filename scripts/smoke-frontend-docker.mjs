import { spawnSync } from 'node:child_process';

const image = process.env.FRONTEND_SMOKE_IMAGE || 'zhangling-frontend:staging-smoke';
const container = process.env.FRONTEND_SMOKE_CONTAINER || 'zhangling-frontend-staging-smoke';
const port = Number(process.env.FRONTEND_SMOKE_PORT || 18080);
const shouldBuild = process.env.FRONTEND_SMOKE_BUILD !== 'false';
const baseUrl = `http://127.0.0.1:${port}`;

const okRoutes = [
  '/login',
  '/login/',
  '/app',
  '/app/',
  '/app/customer',
  '/app/customer/',
  '/app/internal',
  '/app/internal/',
  '/app/internal/org-admin',
  '/app/internal/org-admin/',
  '/app/platform',
  '/app/platform/'
];

const redirectRoutes = new Map([
  ['/', '/app/'],
  ['/client', '/app/customer/'],
  ['/client/', '/app/customer/'],
  ['/workbench', '/app/internal/'],
  ['/workbench/', '/app/internal/'],
  ['/admin', '/app/internal/org-admin/'],
  ['/admin/', '/app/internal/org-admin/'],
  ['/platform', '/app/platform/'],
  ['/platform/', '/app/platform/']
]);

try {
  requireCommand('docker');
  docker(['info']);
  cleanup();

  if (shouldBuild) {
    docker(['build', '-f', 'apps/frontend/Dockerfile', '-t', image, '.']);
  }

  docker(['run', '-d', '--name', container, '-p', `127.0.0.1:${port}:8080`, image]);
  await waitForRoute('/health');

  const summary = [];
  for (const route of okRoutes) {
    const response = await fetch(`${baseUrl}${route}`, { redirect: 'manual' });
    assert(response.status === 200, `${route} expected 200, got ${response.status}`);
    const body = await response.text();
    assert(body.includes('__next'), `${route} must be served by Next static export`);
    assert(!body.includes('/src/app.js'), `${route} must not reference legacy /src/app.js`);
    assert(!/Chat OS|Work OS|Admin OS|Dev OS/.test(body), `${route} must not expose old SPA copy`);
    if (route.startsWith('/login')) {
      for (const token of ['账号 / 手机号', '密码', '验证码', '登录']) {
        assert(body.includes(token), `${route} must contain ${token}`);
      }
      assert(!body.includes('平台运营'), `${route} must not expose platform operations entry`);
      assert(!body.includes('你今天要进入哪里'), `${route} must not expose pre-login workspace chooser`);
      assert(!body.includes('根据账号权限进入对应工作区'), `${route} must not restore removed login helper copy`);
      assert(!body.includes('财税人员审核后人工办理'), `${route} must not restore removed pilot copy`);
      summary.push(`${route} -> 200 business login`);
    } else {
      const expectedTokens = expectedAppRouteTokens(route);
      for (const token of expectedTokens) {
        assert(body.includes(token), `${route} must contain ${token}`);
      }
      summary.push(`${route} -> 200 ${expectedTokens.join(' / ')}`);
    }
  }

  for (const [route, expectedLocation] of redirectRoutes) {
    const response = await fetch(`${baseUrl}${route}`, { redirect: 'manual' });
    const location = response.headers.get('location');
    assert(response.status === 308, `${route} expected 308, got ${response.status}`);
    assert(location === expectedLocation, `${route} expected Location ${expectedLocation}, got ${location}`);
    summary.push(`${route} -> 308 ${location}`);
  }

  const appRoot = await (await fetch(`${baseUrl}/app`, { redirect: 'manual' })).text();
  const asset = appRoot.match(/\/_next\/static\/chunks\/[^" ]+\.js/)?.[0];
  assert(asset, '/app page must reference a Next static JS chunk');
  const assetResponse = await fetch(`${baseUrl}${asset}`, { method: 'HEAD' });
  assert(assetResponse.status === 200, `${asset} expected 200, got ${assetResponse.status}`);
  summary.push(`${asset} -> 200`);

  console.log(JSON.stringify({
    ok: true,
    image,
    container,
    baseUrl,
    checkedRoutes: summary
  }, null, 2));
} finally {
  cleanup();
}

async function waitForRoute(route) {
  const deadline = Date.now() + 30_000;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${baseUrl}${route}`, { redirect: 'manual' });
      if (response.status === 200) return;
      lastError = new Error(`${route} returned ${response.status}`);
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw lastError || new Error(`${route} did not become ready`);
}

function requireCommand(command) {
  const result = spawnSync(command, ['--version'], { stdio: 'ignore' });
  assert(result.status === 0, `missing required command: ${command}`);
}

function docker(args) {
  const result = spawnSync('docker', args, { stdio: 'inherit' });
  assert(result.status === 0, `docker ${args.join(' ')} failed`);
}

function cleanup() {
  spawnSync('docker', ['rm', '-f', container], { stdio: 'ignore' });
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function expectedAppRouteTokens(route) {
  assert(route.startsWith('/app'), `unsupported app route: ${route}`);
  return ['正在验证登录状态'];
}
