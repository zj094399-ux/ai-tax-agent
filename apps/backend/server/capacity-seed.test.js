import test from 'node:test';
import assert from 'node:assert/strict';

import { buildCapacityIdentitySeeds } from '../scripts/seed-capacity-identities.mjs';
import { selectCapacityToken } from '../scripts/capacity-runner.mjs';

test('capacity identity seed creates isolated users, auth sessions and conversations', () => {
  let randomIndex = 0;
  const seeds = buildCapacityIdentitySeeds({
    count: 3,
    organizationId: 'org_capacity',
    enterpriseId: 'enterprise_capacity',
    tokenSecret: 'capacity-token-secret-at-least-32-chars',
    createdAt: '2026-07-13T00:00:00.000Z',
    randomToken: () => `raw-token-${randomIndex += 1}`
  });

  assert.equal(seeds.length, 3);
  assert.equal(new Set(seeds.map((item) => item.userId)).size, 3);
  assert.equal(new Set(seeds.map((item) => item.authSessionId)).size, 3);
  assert.equal(new Set(seeds.map((item) => item.conversationId)).size, 3);
  assert.equal(new Set(seeds.map((item) => item.tokenHash)).size, 3);
  assert.equal(seeds[0].tokenHash.includes(seeds[0].token), false);
});

test('capacity runner assigns one authenticated token to each virtual user', () => {
  const tokens = ['token-a', 'token-b', 'token-c'];
  assert.equal(selectCapacityToken(tokens, 0), 'token-a');
  assert.equal(selectCapacityToken(tokens, 2), 'token-c');
  assert.equal(selectCapacityToken(tokens, 3), 'token-a');
});
