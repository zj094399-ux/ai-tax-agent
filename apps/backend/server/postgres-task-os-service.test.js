import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { PostgresTaskOsService } from './task-os/postgres-service.js';
import { createTaskStateV2 } from '../../../packages/api-contract/src/task-state-v2.js';

test('task os service derives tenant scope from authenticated actor', async () => {
  const repository = {
    calls: [],
    async listTasks(context, options) {
      this.calls.push({ context, options });
      return { items: [], total: 0, page: 1, pageSize: 50 };
    }
  };
  const actor = { id: 'operator_a', organizationId: 'org_a', roles: ['finance_operator'] };
  const service = new PostgresTaskOsService(repository, {
    async authenticate() { return { actor, session: { authenticationLevel: 'full' } }; }
  });

  const result = await service.list('token', { organizationId: 'forged_org' });

  assert.equal(result.ok, true);
  assert.equal(repository.calls[0].context.organizationId, 'org_a');
  assert.equal(repository.calls[0].context.actorId, 'operator_a');
  assert.deepEqual(result.tasks, []);
});

test('task os service rejects temporary password before repository access', async () => {
  const repository = { calls: 0, async listTasks() { this.calls += 1; } };
  const actor = { id: 'operator_a', organizationId: 'org_a', roles: [], mustChangePassword: true };
  const service = new PostgresTaskOsService(repository, {
    async authenticate() { return { actor, session: { authenticationLevel: 'full' } }; }
  });

  await assert.rejects(() => service.list('token'), (error) => error.code === 'PASSWORD_CHANGE_REQUIRED');
  assert.equal(repository.calls, 0);
});

test('task os native routes run before aggregate store loading', () => {
  const source = fs.readFileSync(new URL('./index.js', import.meta.url), 'utf8');
  const nativeTasks = source.indexOf('await handlePostgresTaskOsApi(req, res, url, body)');
  const aggregateRead = source.indexOf('const store = await readStore();', source.indexOf('const body = await readBody(req)'));
  assert.notEqual(nativeTasks, -1);
  assert.equal(nativeTasks < aggregateRead, true);
});

test('task os transition persists task and derived operating facts together', async () => {
  const store = taskMutationStore();
  const repository = {
    persisted: [],
    async loadMutationStore() { return structuredClone(store); },
    async persistMutation(before, after) { this.persisted.push({ before, after }); }
  };
  const actor = store.users[0];
  const service = new PostgresTaskOsService(repository, {
    async authenticate() { return { actor, session: { id: 'session_a', authenticationLevel: 'full' } }; }
  });

  const result = await service.transition('token', { taskId: 'task_a', action: 'execute' });

  assert.equal(result.ok, true);
  assert.equal(result.task.status, 'processing');
  assert.equal(repository.persisted[0].after.businessObjects.length, 1);
  assert.equal(repository.persisted[0].after.businessCases.length, 1);
  assert.equal(repository.persisted[0].after.businessInsights.length > 0, true);
  assert.equal(repository.persisted[0].after.auditLogs.length > 0, true);
});

test('task os native T80 transition uses trusted actor and persists execution state with task CAS', async () => {
  const store = taskMutationStore();
  const task = store.taxTasks[0];
  task.configurationSnapshot = {
    capturedAt: task.createdAt,
    workflowId: 'filing_authorization_receipt',
    workflowVersionId: 't80-standard-workflows-v1.0.0',
    agentId: 'tax-filing-agent',
    agentConfigVersionId: 't80-default-agents-v1.0.0',
    tenantConfigurationVersionId: 't80:org_a:inherited',
    responsibilityRoles: {
      ownerRole: 'accounting_operator',
      independentReviewRole: 'reviewer'
    },
    knowledgeVersionIds: [],
    knowledgeResolution: 'no_published_version_manual_handoff_required'
  };
  task.t80Execution = {
    id: `t80_execution_${task.id}`,
    taxTaskId: task.id,
    organizationId: task.organizationId,
    enterpriseId: task.enterpriseId,
    workflowId: 'filing_authorization_receipt',
    agentId: 'tax-filing-agent',
    businessPeriod: '2026-07',
    idempotencyKey: task.idempotencyKey,
    idempotencyFingerprint: 'f'.repeat(64),
    configurationSnapshot: structuredClone(task.configurationSnapshot),
    state: {
      ...createTaskStateV2({
        lifecycleType: 'periodic_service',
        businessStage: 'period_plan',
        mainStatus: 'created',
        authorizationStatus: 'pending'
      }),
      exceptionTags: [],
      timeline: [],
      attempt: 1,
      reopenCount: 0,
      restoreCount: 0,
      responsibilityChain: [],
      externalAuthorizationId: null,
      receiptId: null,
      accountingServiceWriteId: null
    },
    createdAt: task.createdAt,
    updatedAt: task.updatedAt
  };
  const repository = {
    persisted: [],
    async loadMutationStore() { return structuredClone(store); },
    async persistMutation(before, after) { this.persisted.push({ before, after }); }
  };
  const actor = store.users[0];
  actor.roles = ['accounting_operator'];
  actor.permissions = ['standard_workflow.transition'];
  const service = new PostgresTaskOsService(repository, {
    async authenticate() {
      return {
        actor,
        session: { id: 'session_a', authenticationLevel: 'full' }
      };
    }
  });

  const result = await service.transitionStandardWorkflow('token', {
    taskId: task.id,
    expectedVersion: task.version,
    action: 'assign',
    actorRole: 'accounting_operator',
    actorUserId: 'forged-actor',
    requestId: 'request_t80_task_os',
    reason: '可信 Task OS T80 分配',
    now: '2099-12-31T23:59:59.000Z'
  });

  assert.equal(result.task.version, 2);
  assert.equal(result.execution.state.owner.userId, actor.id);
  assert.equal(result.execution.state.owner.role, 'accounting_operator');
  assert.notEqual(result.execution.updatedAt, '2099-12-31T23:59:59.000Z');
  assert.equal(
    repository.persisted[0].after.taxTasks[0].t80Execution.state.mainStatus,
    'assigned'
  );
  assert.equal(
    repository.persisted[0].after.auditLogs.some(
      (item) => item.action === 't80:workflow_execution:transitioned'
        && item.requestId
    ),
    true
  );
});

test('task os native approval reuses scoped mutation persistence', async () => {
  const store = taskMutationStore();
  const repository = {
    persisted: [],
    async loadMutationStore() { return structuredClone(store); },
    async persistMutation(before, after) { this.persisted.push({ before, after }); }
  };
  const actor = store.users[0];
  const service = new PostgresTaskOsService(repository, {
    async authenticate() { return { actor, session: { id: 'session_a', authenticationLevel: 'full' } }; }
  }, (loaded, _context, input) => {
    const rawTask = loaded.taxTasks.find((task) => task.id === input.taskId);
    rawTask.status = 'approved_pending_manual_execution';
    rawTask.version += 1;
    return { ok: true, task: { id: rawTask.id, status: rawTask.status }, rawTask };
  });

  const result = await service.approval('token', { taskId: 'task_a', action: 'approve' });

  assert.equal(result.rawTask.version, 2);
  assert.equal(repository.persisted[0].after.taxTasks[0].status, 'approved_pending_manual_execution');
});

test('T102 postgres task service persists a material reminder and audit in one scoped mutation', async () => {
  const store = taskMutationStore();
  store.users[0].permissions = ['ticket.update', 'conversation.write'];
  store.taxTasks[0].stateModelVersion = 'v2';
  store.taxTasks[0].stateV2 = {
    mainStatus: 'processing',
    businessStage: 'material_collection',
    isFormalResult: false
  };
  store.sessions.push({
    id: 'conversation_a',
    organizationId: 'org_a',
    enterpriseId: 'enterprise_a',
    customerUserId: 'customer_a',
    status: 'active',
    messages: []
  });
  const repository = {
    persisted: [],
    async loadMutationStore() { return structuredClone(store); },
    async persistMutation(before, after) { this.persisted.push({ before, after }); }
  };
  const actor = store.users[0];
  const service = new PostgresTaskOsService(repository, {
    async authenticate() {
      return { actor, session: { id: 'auth_a', authenticationLevel: 'full' } };
    }
  });

  const result = await service.materialReminder('token', {
    taskId: 'task_a',
    idempotencyKey: 'material-reminder:batch-a:task-a',
    requestId: 'request_a'
  });

  assert.equal(result.delivery.status, 'delivered');
  assert.equal(repository.persisted.length, 1);
  assert.equal(repository.persisted[0].after.sessions[0].messages.length, 1);
  assert.equal(repository.persisted[0].after.auditLogs[0].action, 'material_reminder:sent');
  assert.equal(repository.persisted[0].after.taxTasks[0].version, 2);
});

test('task os native manual execution persists evidence in the same scoped mutation', async () => {
  const store = taskMutationStore();
  store.executionEvidenceRecords = [];
  store.idempotencyRecords = [];
  const repository = {
    persisted: [],
    async loadMutationStore() { return structuredClone(store); },
    async persistMutation(before, after) { this.persisted.push({ before, after }); }
  };
  const actor = store.users[0];
  actor.permissions = ['execution.manage'];
  const service = new PostgresTaskOsService(repository, {
    async authenticate() { return { actor, session: { id: 'session_a', authenticationLevel: 'full' } }; }
  }, null, {
    receipt(loaded, _context, input) {
      const rawTask = loaded.taxTasks.find((task) => task.id === input.taskId);
      rawTask.version += 1;
      loaded.executionEvidenceRecords.push({ id: 'evidence_a', taskId: rawTask.id });
      return { ok: true, rawTask, evidence: loaded.executionEvidenceRecords[0] };
    }
  });

  const result = await service.receipt('token', { taskId: 'task_a' });

  assert.equal(result.evidence.id, 'evidence_a');
  assert.equal(repository.persisted[0].after.executionEvidenceRecords.length, 1);
});

test('task os native manual execution routes require execution manage instead of ticket update', async () => {
  for (const method of ['startExecution', 'receipt', 'reviewExecution']) {
    const store = taskMutationStore();
    let repositoryLoads = 0;
    const repository = {
      async loadMutationStore() {
        repositoryLoads += 1;
        return structuredClone(store);
      },
      async persistMutation() {}
    };
    const actor = {
      ...store.users[0],
      permissions: ['ticket.update']
    };
    const service = new PostgresTaskOsService(repository, {
      async authenticate() {
        return {
          actor,
          session: { id: 'session_a', authenticationLevel: 'full' }
        };
      }
    }, null, {
      start() { throw new Error('must not execute'); },
      receipt() { throw new Error('must not execute'); },
      review() { throw new Error('must not execute'); }
    });

    await assert.rejects(
      () => service[method]('token', { taskId: 'task_a' }),
      (error) => error.code === 'PERMISSION_DENIED' && error.httpStatus === 403,
      method
    );
    assert.equal(repositoryLoads, 0, method);
  }
});

test('T80 receipt and review allow standard workflow transition for scoped owners without global execution manage', async () => {
  for (const role of ['client_service', 'accounting_operator']) {
    for (const method of ['receipt', 'reviewExecution']) {
      const store = taskMutationStore();
      store.taxTasks[0].t80Execution = { state: { mainStatus: 'processing' } };
      store.users[0].roles = [role];
      store.users[0].permissions = ['standard_workflow.transition'];
      const calls = { loaded: 0, operated: 0, persisted: 0 };
      const repository = {
        async loadMutationStore() {
          calls.loaded += 1;
          return structuredClone(store);
        },
        async persistMutation() { calls.persisted += 1; }
      };
      const actor = store.users[0];
      const operation = (loaded, _context, input) => {
        calls.operated += 1;
        return {
          ok: true,
          rawTask: loaded.taxTasks.find((task) => task.id === input.taskId)
        };
      };
      const service = new PostgresTaskOsService(repository, {
        async authenticate() {
          return {
            actor,
            session: { id: 'session_a', authenticationLevel: 'full' }
          };
        }
      }, null, {
        receipt: operation,
        review: operation
      });

      const result = await service[method]('token', { taskId: 'task_a' });

      assert.equal(result.ok, true, `${role}:${method}`);
      assert.deepEqual(calls, { loaded: 1, operated: 1, persisted: 1 }, `${role}:${method}`);
    }
  }
});

test('standard workflow transition alone cannot authorize legacy receipt, review or execution start', async () => {
  for (const method of ['startExecution', 'receipt', 'reviewExecution']) {
    const store = taskMutationStore();
    store.users[0].permissions = ['standard_workflow.transition'];
    const calls = { loaded: 0, operated: 0 };
    const repository = {
      async loadMutationStore() {
        calls.loaded += 1;
        return structuredClone(store);
      },
      async persistMutation() { throw new Error('must not persist'); }
    };
    const operation = () => {
      calls.operated += 1;
      throw new Error('must not operate');
    };
    const actor = store.users[0];
    const service = new PostgresTaskOsService(repository, {
      async authenticate() {
        return {
          actor,
          session: { id: 'session_a', authenticationLevel: 'full' }
        };
      }
    }, null, { start: operation, receipt: operation, review: operation });

    await assert.rejects(
      () => service[method]('token', { taskId: 'task_a' }),
      (error) => error.code === 'PERMISSION_DENIED' && error.httpStatus === 403,
      method
    );
    assert.equal(calls.operated, 0, method);
    assert.equal(calls.loaded, method === 'startExecution' ? 0 : 1, method);
  }
});

function taskMutationStore() {
  return {
    organizations: [{ id: 'org_a', status: 'active' }],
    enterprises: [{ id: 'enterprise_a', organizationId: 'org_a', status: 'active', onboardingStatus: 'CONFIRMED' }],
    users: [{
      id: 'operator_a', organizationId: 'org_a', status: 'active', roles: ['finance_operator'],
      permissions: ['ticket.update']
    }],
    userEnterpriseAccess: [{ organizationId: 'org_a', enterpriseId: 'enterprise_a', userId: 'operator_a', accessLevel: 'write' }],
    sessions: [],
    taxTasks: [{
      id: 'task_a', organizationId: 'org_a', enterpriseId: 'enterprise_a', type: 'tax',
      title: '申报准备', summary: '核对资料', status: 'pending', statusLabel: '待处理',
      source: 'tax_ai_orchestrator', sourceMessage: '', createdBy: 'operator_a',
      idempotencyKey: 'task_a', version: 1, createdAt: '2026-07-12T00:00:00.000Z', updatedAt: '2026-07-12T00:00:00.000Z'
    }],
    taxTaskEvents: [], businessObjects: [], businessObjectEvents: [], businessCases: [],
    businessCaseEvents: [], businessInsights: [], businessAlerts: [], efficiencyEvents: [],
    executionEvidenceRecords: [], auditLogs: []
  };
}
