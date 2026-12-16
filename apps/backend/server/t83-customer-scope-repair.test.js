import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { repairT83CustomerScope } from '../scripts/repair-t83-customer-scope.mjs';

test('T83 customer scope repair defaults to read-only and never silently imports legacy mappings', async () => {
  const calls = [];
  const client = {
    async query(sql) {
      calls.push(sql);
      if (sql.includes('FROM users u')) return { rows: [] };
      if (sql.includes('FROM application_settings')) return { rows: [{ count: 2 }] };
      return { rows: [] };
    },
    release() {}
  };
  const result = await repairT83CustomerScope({ pool: { async connect() { return client; } } });
  assert.equal(result.mode, 'dry-run');
  assert.equal(result.modified, false);
  assert.equal(result.legacyPlatformMappingCount, 2);
  assert.equal(result.legacyMappingsImported, 0);
  assert.equal(calls[0], 'BEGIN READ ONLY');
  assert.equal(calls.at(-1), 'ROLLBACK');
  assert.equal(calls.some((sql) => /INSERT INTO external_channel_routes/.test(sql)), false);
});

test('T83 repair CLI requires an explicit execute flag to write', () => {
  const source = fs.readFileSync(new URL('../scripts/repair-t83-customer-scope.mjs', import.meta.url), 'utf8');
  assert.match(source, /process\.argv\.includes\('--execute'\)/);
  assert.match(source, /BEGIN READ ONLY/);
  assert.match(source, /ON CONFLICT \(organization_id,user_id,enterprise_id\) DO NOTHING/);
});
