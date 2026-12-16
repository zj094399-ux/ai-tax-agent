import test from 'node:test';
import assert from 'node:assert/strict';

import { confirmPostgresOnboardingFixture } from './confirmed-onboarding-fixture.js';

test('confirmed onboarding fixture updates only the isolated loopback PostgreSQL database', async () => {
  const queries = [];
  class FakeClient {
    async connect() {}
    async query(sql, parameters = []) {
      queries.push({ sql, parameters });
      if (/UPDATE enterprises/.test(sql) || /UPDATE conversation_profiles/.test(sql)) {
        return { rowCount: 1 };
      }
      return { rowCount: null };
    }
    async end() {}
  }

  const result = await confirmPostgresOnboardingFixture({
    databaseUrl: 'postgresql://four_space_validation@127.0.0.1:55435/four_space_validation',
    enterpriseId: 'enterprise_t38',
    sessionId: 'session_t38',
    ClientClass: FakeClient
  });

  assert.deepEqual(result, { enterpriseChanges: 1, sessionChanges: 1 });
  assert.match(queries[0].sql, /BEGIN/);
  assert.deepEqual(queries[1].parameters, ['enterprise_t38']);
  assert.deepEqual(queries[2].parameters, ['session_t38']);
  assert.match(queries[3].sql, /COMMIT/);
});

test('confirmed onboarding fixture rejects every non-loopback or non-synthetic PostgreSQL target', async () => {
  for (const databaseUrl of [
    'postgresql://four_space_validation@db.example.com:5432/four_space_validation',
    'postgresql://four_space_validation@127.0.0.1:5432/production',
    'postgresql://production@127.0.0.1:5432/four_space_validation'
  ]) {
    await assert.rejects(
      confirmPostgresOnboardingFixture({
        databaseUrl,
        enterpriseId: 'enterprise_t38',
        sessionId: 'session_t38'
      }),
      /CONFIRMED_ONBOARDING_POSTGRES_FIXTURE_TARGET_INVALID/
    );
  }
});
