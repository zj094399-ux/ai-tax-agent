import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

test('postgres organization import routes dispatch before aggregate-store rejection', () => {
  const source = fs.readFileSync(new URL('./index.js', import.meta.url), 'utf8');
  const dispatch = source.indexOf('handlePostgresOrganizationImportApi(req, res, url, body)');
  const boundary = source.indexOf('POSTGRES_ROUTE_NOT_MIGRATED', dispatch);
  const aggregateRead = source.indexOf('const store = await readStore();', dispatch);

  assert.notEqual(dispatch, -1);
  assert.equal(dispatch < boundary && boundary < aggregateRead, true);

  const handler = source.slice(
    source.indexOf('async function handlePostgresOrganizationImportApi'),
    source.indexOf('async function getPostgresOrganizationImportService')
  );
  for (const route of [
    '/api/org/imports/connectors',
    '/api/org/imports/preflight',
    '/api/org/imports/commit',
    '/api/org/imports/list'
  ]) {
    assert.equal(handler.includes(route), true, route);
  }
});

test('OpenAPI freezes the preflight and confirmed commit contract', () => {
  const contract = fs.readFileSync(
    new URL('../../../packages/api-contract/openapi.yaml', import.meta.url),
    'utf8'
  );
  assert.match(contract, /\/api\/org\/imports\/preflight:/);
  assert.match(contract, /\/api\/org\/imports\/commit:/);
  assert.match(contract, /confirmationText/);
  assert.match(contract, /idempotencyKey/);
  assert.match(contract, /preflightHash/);
});
