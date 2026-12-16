import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const api = fs.readFileSync(path.join(root, 'src/lib/search-integration-api.ts'), 'utf8');
const center = fs.readFileSync(
  path.join(root, 'src/components/admin/agency-search-integration-center.tsx'),
  'utf8'
);
const governance = fs.readFileSync(
  path.join(root, 'src/components/admin/agency-professional-governance-center.tsx'),
  'utf8'
);

for (const token of [
  "'/api/integrations/search/status'",
  "'/api/integrations/search/test'",
  'SearchIntegrationStatus',
  'SEARCH_TEST_QUERY_SENSITIVE'
]) {
  assert.ok(api.includes(token), `search integration API contract is missing: ${token}`);
}

for (const token of [
  '公开政策查询',
  '安全停用',
  '尚未配置',
  '等待验证',
  '验证通过',
  '验证失败',
  '政府官网来源',
  '不会保存或显示密钥',
  'data-testid="search-integration-center"',
  'data-testid="search-integration-test-button"'
]) {
  assert.ok(center.includes(token), `search governance state or copy is missing: ${token}`);
}

assert.ok(center.includes('maxLength={80}'), 'test query length must match the server contract');
assert.ok(center.includes('disabled={busy || status.state ==='), 'unsafe or duplicate tests must be disabled');
assert.ok(!center.includes('API Key'), 'the institution page must not render a credential field');
assert.ok(!center.includes('apiKey'), 'the institution page must not receive a credential value');
assert.ok(!center.includes('localStorage'), 'search state must not be persisted in localStorage');
assert.ok(!center.includes('sessionStorage'), 'search state must not be persisted in sessionStorage');
assert.ok(governance.includes("{ id: 'search', label: '政策查询' }"), 'search management must be discoverable from professional knowledge');
assert.ok(governance.includes('<AgencySearchIntegrationCenter />'), 'search governance component must be rendered by its tab');

console.log('T74-C1 search governance validation passed: safe states, explicit test, no credential fields and knowledge-center entry are present.');
