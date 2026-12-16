import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createStoreStorage } from './storage.js';
import { createInitialStore } from './logic.js';

test('structured sqlite storage persists entities without runtime legacy json access', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-tax-storage-'));
  const jsonFile = path.join(tempDir, 'store.json');
  await fs.writeFile(jsonFile, JSON.stringify({ forbidden: 'legacy-runtime-source' }), 'utf8');
  const previousDriver = process.env.STORAGE_DRIVER;
  const previousPath = process.env.SQLITE_DATABASE_PATH;
  process.env.STORAGE_DRIVER = 'sqlite';
  process.env.SQLITE_DATABASE_PATH = path.join(tempDir, 'test.sqlite');
  let storage;
  try {
    storage = createStoreStorage({ dataDir: tempDir, jsonFile });
    assert.equal(await storage.read(), null);
    const store = createInitialStore();
    await storage.write(store);
    const persisted = await storage.read();
    assert.equal(persisted.organizations.length, 1);
    assert.equal(persisted.users.length, 4);
    assert.equal(persisted.sessions.length, 1);
    assert.equal(persisted.knowledgeBase.length > 0, true);
    assert.equal(persisted.forbidden, undefined);
    const backups = await fs.readdir(path.join(tempDir, 'backups'));
    assert.ok(backups.some((name) => name.endsWith('.sqlite')));
  } finally {
    storage?.close();
    if (previousDriver === undefined) delete process.env.STORAGE_DRIVER;
    else process.env.STORAGE_DRIVER = previousDriver;
    if (previousPath === undefined) delete process.env.SQLITE_DATABASE_PATH;
    else process.env.SQLITE_DATABASE_PATH = previousPath;
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('structured sqlite storage rejects stale concurrent writes', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-tax-storage-conflict-'));
  const previousPath = process.env.SQLITE_DATABASE_PATH;
  process.env.SQLITE_DATABASE_PATH = path.join(tempDir, 'test.sqlite');
  const storage = createStoreStorage({ dataDir: tempDir });
  try {
    await storage.write(createInitialStore());
    const first = await storage.read();
    const stale = structuredClone(first);
    first.organizations[0].name = '虚构组织新名称';
    await storage.write(first);
    stale.organizations[0].name = '过期并发写入';
    await assert.rejects(() => storage.write(stale), /STORE_VERSION_CONFLICT/);
    assert.equal((await storage.read()).organizations[0].name, '虚构组织新名称');
  } finally {
    storage.close();
    if (previousPath === undefined) delete process.env.SQLITE_DATABASE_PATH;
    else process.env.SQLITE_DATABASE_PATH = previousPath;
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});
