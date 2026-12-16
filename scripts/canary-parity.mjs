import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';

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

const image = process.env.CANARY_IMAGE || 'zhangling-frontend:staging';
const shouldBuild = process.env.CANARY_BUILD === 'true';
const requestTimeoutMs = Number(process.env.CANARY_REQUEST_TIMEOUT_MS || 10_000);
const stagingUrl = process.env.CANARY_STAGING_URL;
const productionUrl = process.env.CANARY_PRODUCTION_URL;
const dockerMode = !stagingUrl && !productionUrl;
const containers = [
  {
    label: 'staging',
    name: process.env.CANARY_STAGING_CONTAINER || 'zhangling-frontend-canary-staging',
    port: Number(process.env.CANARY_STAGING_PORT || 18081)
  },
  {
    label: 'production-canary',
    name: process.env.CANARY_PRODUCTION_CONTAINER || 'zhangling-frontend-production-canary',
    port: Number(process.env.CANARY_PRODUCTION_PORT || 18082)
  }
];

try {
  const targets = dockerMode ? await startDockerTargets() : readUrlTargets();
  const reports = [];
  for (const target of targets) {
    await waitForReady(target);
    reports.push(await validateTarget(target));
  }

  assertParity(reports[0], reports[1]);

  console.log(JSON.stringify({
    ok: true,
    mode: dockerMode ? 'docker' : 'url',
    image: dockerMode ? image : undefined,
    targets: reports.map((report) => ({
      label: report.label,
      baseUrl: report.baseUrl,
      routeCount: report.okRoutes.length,
      redirectCount: report.redirectRoutes.length,
      asset: report.asset.path
    }))
  }, null, 2));
} finally {
  if (dockerMode) cleanup();
}

async function startDockerTargets() {
  requireCommand('docker');
  docker(['info']);
  cleanup();

  if (shouldBuild) {
    docker(['build', '-f', 'apps/frontend/Dockerfile', '-t', image, '.']);
  }

  for (const container of containers) {
    docker([
      'run',
      '-d',
      '--name',
      container.name,
      '-p',
      `127.0.0.1:${container.port}:8080`,
      image
    ]);
  }

  return containers.map((container) => ({
    label: container.label,
    baseUrl: `http://127.0.0.1:${container.port}`
  }));
}

function readUrlTargets() {
  assert(stagingUrl && productionUrl, 'CANARY_STAGING_URL and CANARY_PRODUCTION_URL must be set together');
  return [
    { label: 'staging', baseUrl: normalizeBaseUrl(stagingUrl) },
    { label: 'production-canary', baseUrl: normalizeBaseUrl(productionUrl) }
  ];
}

async function validateTarget(target) {
  const health = await fetchStatus(target, '/health');
  assert(health.status === 200, `${target.label} /health expected 200, got ${health.status}`);

  const okResults = [];
  for (const route of okRoutes) {
    const response = await fetchRoute(target, route, { redirect: 'manual' });
    const body = await response.text();
    assert(response.status === 200, `${target.label} ${route} expected 200, got ${response.status}`);
    assert(body.includes('__next'), `${target.label} ${route} must be served by Next static export`);
    if (route.startsWith('/login')) {
      for (const token of ['账号 / 手机号', '密码', '记住账号', '忘记密码', '登录']) {
        assert(body.includes(token), `${target.label} ${route} must contain ${token}`);
      }
      assert(!body.includes('平台运营'), `${target.label} ${route} must not expose platform operations entry`);
      assert(!body.includes('你今天要进入哪里'), `${target.label} ${route} must not expose pre-login workspace chooser`);
    } else {
      const expectedTokens = expectedAppRouteTokens(route);
      for (const token of expectedTokens) {
        assert(body.includes(token), `${target.label} ${route} must contain ${token}`);
      }
    }
    assert(!body.includes('/src/app.js'), `${target.label} ${route} must not reference legacy /src/app.js`);
    assert(!/Chat OS|Work OS|Admin OS|Dev OS/.test(body), `${target.label} ${route} must not expose old SPA copy`);
    okResults.push({
      route,
      status: response.status,
      bodyHash: hash(body)
    });
  }

  const redirectResults = [];
  for (const [route, expectedLocation] of redirectRoutes) {
    const response = await fetchRoute(target, route, { redirect: 'manual' });
    const location = response.headers.get('location');
    assert(response.status === 308, `${target.label} ${route} expected 308, got ${response.status}`);
    assert(
      location === expectedLocation,
      `${target.label} ${route} expected Location ${expectedLocation}, got ${location}`
    );
    redirectResults.push({
      route,
      status: response.status,
      location
    });
  }

  const appRoot = await (await fetchRoute(target, '/app', { redirect: 'manual' })).text();
  const assetPath = appRoot.match(/\/_next\/static\/chunks\/[^" ]+\.js/)?.[0];
  assert(assetPath, `${target.label} /app page must reference a Next static JS chunk`);
  const assetResponse = await fetchRoute(target, assetPath, { method: 'HEAD' });
  assert(assetResponse.status === 200, `${target.label} ${assetPath} expected 200, got ${assetResponse.status}`);

  return {
    label: target.label,
    baseUrl: target.baseUrl,
    health,
    okRoutes: okResults,
    redirectRoutes: redirectResults,
    asset: {
      path: assetPath,
      status: assetResponse.status
    }
  };
}

function expectedAppRouteTokens(route) {
  if (route.startsWith('/app/customer')) return ['企业客户服务台'];
  if (route.startsWith('/app/internal/org-admin')) return ['机构管理后台'];
  if (route.startsWith('/app/platform')) return ['平台运营后台'];
  return ['今日工作', '客户账套', '凭证复核'];
}

function assertParity(staging, productionCanary) {
  assert(staging.health.status === productionCanary.health.status, 'health status must match between staging and production canary');

  for (const stagingRoute of staging.okRoutes) {
    const canaryRoute = productionCanary.okRoutes.find((route) => route.route === stagingRoute.route);
    assert(canaryRoute, `missing production canary route result for ${stagingRoute.route}`);
    assert(
      canaryRoute.status === stagingRoute.status,
      `${stagingRoute.route} status differs: staging ${stagingRoute.status}, production-canary ${canaryRoute.status}`
    );
    assert(
      canaryRoute.bodyHash === stagingRoute.bodyHash,
      `${stagingRoute.route} body differs between staging and production canary`
    );
  }

  for (const stagingRoute of staging.redirectRoutes) {
    const canaryRoute = productionCanary.redirectRoutes.find((route) => route.route === stagingRoute.route);
    assert(canaryRoute, `missing production canary redirect result for ${stagingRoute.route}`);
    assert(
      canaryRoute.status === stagingRoute.status,
      `${stagingRoute.route} redirect status differs: staging ${stagingRoute.status}, production-canary ${canaryRoute.status}`
    );
    assert(
      canaryRoute.location === stagingRoute.location,
      `${stagingRoute.route} redirect location differs: staging ${stagingRoute.location}, production-canary ${canaryRoute.location}`
    );
  }

  assert(
    productionCanary.asset.path === staging.asset.path,
    `Next asset differs: staging ${staging.asset.path}, production-canary ${productionCanary.asset.path}`
  );
  assert(
    productionCanary.asset.status === staging.asset.status,
    `Next asset status differs: staging ${staging.asset.status}, production-canary ${productionCanary.asset.status}`
  );
}

async function waitForReady(target) {
  const deadline = Date.now() + 30_000;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const response = await fetchRoute(target, '/health', { redirect: 'manual' });
      if (response.status === 200) return;
      lastError = new Error(`${target.label} /health returned ${response.status}`);
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw lastError || new Error(`${target.label} did not become ready`);
}

async function fetchStatus(target, route) {
  const response = await fetchRoute(target, route, { redirect: 'manual' });
  return { route, status: response.status };
}

async function fetchRoute(target, route, options = {}) {
  return fetch(`${target.baseUrl}${route}`, {
    ...options,
    signal: AbortSignal.timeout(requestTimeoutMs)
  });
}

function normalizeBaseUrl(url) {
  return url.replace(/\/+$/, '');
}

function hash(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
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
  for (const container of containers) {
    spawnSync('docker', ['rm', '-f', container.name], { stdio: 'ignore' });
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}
