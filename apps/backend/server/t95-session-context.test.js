import test from 'node:test';
import assert from 'node:assert/strict';
import { PostgresSessionContextService } from './session/postgres-service.js';

test('minimal session context authenticates without loading the aggregate bootstrap', async () => {
  let authenticated = 0;
  const service = new PostgresSessionContextService({
    async authenticate(token) {
      authenticated += 1;
      assert.equal(token, 'opaque-session');
      return {
        session: { id: 'session_a', authenticationLevel: 'full' },
        actor: {
          id: 'user_a',
          organizationId: 'org_a',
          organizationName: '合成验收机构',
          organizationShortName: '验收机构',
          username: 'operator_a',
          name: '验收人员',
          role: 'admin',
          roles: ['organization_admin'],
          permissions: ['platform:operate'],
          passwordHash: 'must-not-leak',
          tokenHash: 'must-not-leak'
        }
      };
    }
  });

  const result = await service.get('opaque-session');
  assert.equal(authenticated, 1);
  assert.deepEqual(result.organization, {
    id: 'org_a',
    name: '合成验收机构',
    shortName: '验收机构'
  });
  assert.equal(result.currentUser.id, 'user_a');
  assert.equal(JSON.stringify(result).includes('must-not-leak'), false);
  assert.deepEqual(result.allowedWorkspaces, ['admin', 'workbench']);
});

test('minimal session context rejects missing or partial authentication', async () => {
  const missing = new PostgresSessionContextService({ async authenticate() { return null; } });
  await assert.rejects(() => missing.get('invalid'), (error) => error.code === 'UNAUTHORIZED' && error.httpStatus === 401);

  const partial = new PostgresSessionContextService({
    async authenticate() {
      return { actor: { id: 'user_a' }, session: { authenticationLevel: 'mfa_pending' } };
    }
  });
  await assert.rejects(() => partial.get('partial'), (error) => error.code === 'UNAUTHORIZED' && error.httpStatus === 401);
});
