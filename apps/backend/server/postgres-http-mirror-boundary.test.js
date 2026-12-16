import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const source = fs.readFileSync(new URL('./index.js', import.meta.url), 'utf8');
const storageSource = fs.readFileSync(new URL('./storage.js', import.meta.url), 'utf8');

test('postgres health endpoint does not load the aggregate business store', () => {
  const healthStart = source.indexOf('url.pathname === "/api/health"');
  const readinessStart = source.indexOf('url.pathname === "/api/readiness"', healthStart);
  const healthBlock = source.slice(healthStart, readinessStart);
  assert.notEqual(healthStart, -1);
  assert.notEqual(readinessStart, -1);
  assert.match(healthBlock, /await getStorageHealth\(\)/);
  assert.match(healthBlock, /await evaluateRuntimeReadiness\(storageHealth\)/);
  assert.doesNotMatch(healthBlock, /readStore\(/);
});

test('postgres disables legacy cross-tenant full store export', () => {
  const exportStart = source.indexOf('/api/export');
  const exportEnd = source.indexOf('/api/bootstrap', exportStart);
  const block = source.slice(exportStart, exportEnd);
  assert.match(block, /storage\.driver\s*===\s*["']postgres["']/);
  assert.match(block, /LEGACY_FULL_STORE_EXPORT_DISABLED/);
  assert.equal(block.indexOf('LEGACY_FULL_STORE_EXPORT_DISABLED') < block.indexOf('const store = await readStore()'), true);
});

test('postgres disables unmigrated callbacks and demo reset before mirror loading',()=>{
  for(const path of ['/api/wecom/callback','/api/feishu/callback','/api/dingtalk/callback','/api/vendor-callbacks/invoice']){
    const start=source.indexOf(path);const read=source.indexOf('const store = await readStore()',start);const guard=source.indexOf('storage.driver === "postgres"',start);assert.notEqual(start,-1);assert.equal(guard>start&&guard<read,true);
  }
  assert.match(source,/url\.pathname === "\/api\/platform\/demo-data\/reset"/);
});

test('postgres HTTP dispatch cannot fall through to the aggregate store', () => {
  const nativeDispatch = source.indexOf('handlePostgresPlatformApi(req, res, url, body)');
  const aggregateRead = source.indexOf('const store = await readStore();', nativeDispatch);
  const boundary = source.indexOf('POSTGRES_ROUTE_NOT_MIGRATED', nativeDispatch);
  assert.notEqual(nativeDispatch, -1);
  assert.notEqual(aggregateRead, -1);
  assert.equal(boundary > nativeDispatch && boundary < aggregateRead, true);
});

test('postgres storage does not construct or expose the SQLite mirror repository', () => {
  assert.doesNotMatch(storageSource, /PostgresStructuredStoreRepository/);
  const postgresStorage = storageSource.slice(storageSource.indexOf('function createPostgresStorage()'));
  assert.doesNotMatch(postgresStorage, /async read\(\)/);
  assert.doesNotMatch(postgresStorage, /async write\(/);
});

test('postgres public settings are returned before aggregate store loading', () => {
  const start = source.indexOf('url.pathname === "/api/public-settings"');
  const aggregateRead = source.indexOf('const store = await readStore();', start);
  const postgresGuard = source.lastIndexOf('storage.driver === "postgres"', start);
  assert.notEqual(start, -1);
  assert.equal(postgresGuard > -1 && postgresGuard < start && postgresGuard < aggregateRead, true);
});
