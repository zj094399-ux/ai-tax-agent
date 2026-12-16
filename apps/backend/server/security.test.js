import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

test('http server exposes API and health only, not frontend or local static files', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'zhangling-security-'));
  const port = 4400 + Math.floor(Math.random() * 200);
  const child = spawn(process.execPath, ['server/index.js'], {
    cwd: path.resolve('.'),
    env: {
      ...process.env,
      PORT: String(port),
      SQLITE_DATABASE_PATH: path.join(tempDir, 'security.sqlite'),
      CUSTOMER_INITIAL_PASSWORD: 'CustomerSecurityTest!',
      SERVICE_INITIAL_PASSWORD: 'ServiceSecurityTest!',
      ADMIN_INITIAL_PASSWORD: 'AdminSecurityTest!',
      TOKEN_SECRET: 'test-token-secret-not-for-production',
      LEGACY_JSON_IMPORT_ENABLED: 'false',
      API_EXECUTION_ENABLED: 'false'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  try {
    await waitForServer(port, child);
    assert.equal((await fetch(`http://127.0.0.1:${port}/`)).status, 404);
    assert.equal((await fetch(`http://127.0.0.1:${port}/src/app.js`)).status, 404);
    for (const requestPath of [
      '/data/store.json',
      '/data/production-credentials.txt',
      '/db/app.sqlite',
      '/config/secrets.json',
      '/credentials/initial-credentials.txt',
      '/server/logic.js',
      '/scripts/prepare-production.mjs',
      '/.env.production.local'
    ]) {
      assert.equal((await fetch(`http://127.0.0.1:${port}${requestPath}`)).status, 404, requestPath);
    }
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => child.once('exit', resolve));
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

async function waitForServer(port, child) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (child.exitCode !== null) {
      throw new Error(`server exited before startup with code ${child.exitCode}`);
    }
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (response.ok) return;
    } catch {
      // Retry while the local process starts.
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('server did not start in time');
}
