import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const frontendRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const agency = fs.readFileSync(path.join(frontendRoot, 'src/components/admin/agency-policy-governance-center.tsx'), 'utf8');
const platform = fs.readFileSync(path.join(frontendRoot, 'src/components/platform/platform-knowledge-center.tsx'), 'utf8');
const api = fs.readFileSync(path.join(frontendRoot, 'src/lib/policy-governance-api.ts'), 'utf8');
const navigation = fs.readFileSync(path.join(frontendRoot, 'src/components/workspace/workspace-navigation.ts'), 'utf8');

test('T102 policy review shows source fetch state, bounded hash and machine-extracted signals', () => {
  assert.match(api, /PolicySourceDocument/);
  assert.match(agency, /原文已读取 · 校验值/);
  assert.match(agency, /机器检测信号/);
  assert.match(agency, /请以官网原文人工确认具体影响/);
  assert.match(platform, /政府原文正文已变化，等待机构核对发布/);
  assert.match(navigation, /targets: \['settings_home', 'ai', 'rules', 'knowledge', 'wecom', 'data'\]/);
  assert.match(navigation, /knowledge: '专业知识'/);
});

test('T102 source fetch failures do not appear as verified policy evidence', () => {
  assert.match(agency, /政府官网原文未能安全读取/);
  assert.match(api, /POLICY_SOURCE_REDIRECT_NOT_OFFICIAL/);
  assert.doesNotMatch(agency, /机器已确认具体政策影响/);
});
