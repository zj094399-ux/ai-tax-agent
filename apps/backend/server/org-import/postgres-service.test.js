import test from 'node:test';
import assert from 'node:assert/strict';
import { PostgresOrganizationImportService } from './postgres-service.js';

const baseRows = [
  {
    company: '杭州甲企业管理有限公司',
    contactName: '张经理',
    username: 'customer_alpha'
  }
];

test('organization import preflight trusts the authenticated tenant instead of request organizationId', async () => {
  const calls = [];
  const service = serviceFor({
    async getCustomerImportContext(input) {
      calls.push(input);
      return {
        currentCustomerCount: 1,
        customerLimit: 100,
        existingUsernames: [],
        existingCompanyNames: [],
        responsibleUserValid: true
      };
    }
  });

  const result = await service.preflight('token', {
    organizationId: 'forged_tenant',
    importType: 'customers',
    responsibleUserId: 'operator_a',
    rows: baseRows
  });

  assert.equal(result.ok, true);
  assert.equal(calls[0].organizationId, 'tenant_a');
  assert.equal(calls[0].responsibleUserId, 'operator_a');
});

test('organization import commit requires explicit confirmation and matching preflight digest', async () => {
  let commitCount = 0;
  const repository = {
    async getCustomerImportContext() {
      return {
        currentCustomerCount: 0,
        customerLimit: 100,
        existingUsernames: [],
        existingCompanyNames: [],
        responsibleUserValid: true
      };
    },
    async commitCustomerBatchImport(input) {
      commitCount += 1;
      return {
        job: {
          id: 'import_job_a',
          status: 'completed',
          payloadSummary: { importedRows: input.customers.length }
        },
        accounts: input.customers.map((item) => ({
          username: item.username,
          initialPassword: item.initialPassword
        }))
      };
    }
  };
  const service = serviceFor(repository);
  const input = {
    importType: 'customers',
    responsibleUserId: 'operator_a',
    rows: baseRows,
    idempotencyKey: 'import-request-001',
    fileName: '客户导入.csv'
  };
  const preflight = await service.preflight('token', input);

  await assert.rejects(
    () => service.commit('token', { ...input, preflightHash: preflight.preflightHash }),
    (error) => error.code === 'IMPORT_CONFIRMATION_REQUIRED'
  );
  await assert.rejects(
    () => service.commit('token', {
      ...input,
      confirmationText: '确认导入',
      preflightHash: 'stale'
    }),
    (error) => error.code === 'IMPORT_PREFLIGHT_STALE'
  );

  const committed = await service.commit('token', {
    ...input,
    confirmationText: '确认导入',
    preflightHash: preflight.preflightHash
  });
  assert.equal(committed.ok, true);
  assert.equal(committed.job.status, 'completed');
  assert.equal(committed.accounts.length, 1);
  assert.equal(commitCount, 1);
});

test('organization import rejects unsupported types and non-administrators', async () => {
  const service = serviceFor({}, {
    roles: ['finance_operator']
  });

  await assert.rejects(
    () => service.preflight('token', {
      importType: 'opening_balances',
      responsibleUserId: 'operator_a',
      rows: baseRows
    }),
    (error) => error.code === 'PERMISSION_DENIED'
  );

  const adminService = serviceFor({});
  await assert.rejects(
    () => adminService.preflight('token', {
      importType: 'opening_balances',
      responsibleUserId: 'operator_a',
      rows: baseRows
    }),
    (error) => error.code === 'IMPORT_TYPE_NOT_SUPPORTED'
  );
});

test('organization import replays a completed idempotency key before duplicate preflight checks', async () => {
  const input = {
    importType: 'customers',
    responsibleUserId: 'operator_a',
    rows: baseRows,
    idempotencyKey: 'import-request-002',
    confirmationText: '确认导入'
  };
  const initialService = serviceFor({
    async getCustomerImportContext() {
      return {
        currentCustomerCount: 0,
        customerLimit: 100,
        existingUsernames: [],
        existingCompanyNames: [],
        responsibleUserValid: true
      };
    }
  });
  const preflight = await initialService.preflight('token', input);
  let contextRead = false;
  const service = serviceFor({
    async findCustomerImportJobByIdempotency() {
      return {
        id: 'import_job_existing',
        status: 'completed',
        payloadSummary: { preflightHash: preflight.preflightHash }
      };
    },
    async getCustomerImportContext() {
      contextRead = true;
      throw new Error('duplicate rows should not be checked during replay');
    }
  });

  const result = await service.commit('token', {
    ...input,
    preflightHash: preflight.preflightHash
  });
  assert.equal(result.replayed, true);
  assert.equal(result.accounts.length, 0);
  assert.equal(contextRead, false);
});

function serviceFor(repository = {}, actorOverrides = {}) {
  return new PostgresOrganizationImportService(repository, {
    async authenticate() {
      return {
        actor: {
          id: 'admin_a',
          organizationId: 'tenant_a',
          roles: ['organization_admin'],
          ...actorOverrides
        },
        session: {
          id: 'session_a',
          authenticationLevel: 'full'
        }
      };
    }
  });
}
