import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

test('search integration status and test routes remain authenticated server-side contracts', () => {
  const source = fs.readFileSync(new URL('./index.js', import.meta.url), 'utf8');
  const service = fs.readFileSync(
    new URL('./configuration/postgres-service.js', import.meta.url),
    'utf8'
  );
  const dispatch = source.indexOf('handlePostgresConfigurationApi(req, res, url, body)');
  const boundary = source.indexOf('POSTGRES_ROUTE_NOT_MIGRATED', dispatch);
  const statusRoute = source.indexOf('"/api/integrations/search/status": "getSearchIntegrationStatus"');
  const testRoute = source.indexOf('"/api/integrations/search/test": "testSearchIntegration"');

  assert.notEqual(statusRoute, -1);
  assert.notEqual(testRoute, -1);
  assert.ok(dispatch >= 0 && dispatch < boundary);
  assert.ok(statusRoute > boundary);
  assert.ok(testRoute > boundary);
  assert.match(
    service,
    /action === 'getSearchIntegrationStatus'[\s\S]{0,180}PERMISSIONS\.PROVIDER_CONFIG_MANAGE/
  );
  assert.match(
    service,
    /action === 'testSearchIntegration'[\s\S]{0,180}PERMISSIONS\.PROVIDER_CONFIG_MANAGE/
  );
});

test('OpenAPI exposes the safe status and explicit test contracts', () => {
  const contract = fs.readFileSync(
    new URL('../../../packages/api-contract/openapi.yaml', import.meta.url),
    'utf8'
  );

  assert.match(contract, /\/api\/integrations\/search\/status:/);
  assert.match(contract, /SearchIntegrationStatus/);
  assert.match(contract, /SearchIntegrationTestRequest/);
  assert.match(contract, /SEARCH_TEST_QUERY_SENSITIVE/);
});
