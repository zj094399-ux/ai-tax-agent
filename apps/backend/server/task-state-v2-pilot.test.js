import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildTaskStatePilotReport,
  runTaskStatePilotSafetyRehearsal,
  taskStatePilotRehearsalWithAudit
} from './platform/task-state-pilot.js';
import { PostgresPlatformService } from './platform/postgres-service.js';

test('internal pilot report is aggregate-only and exposes state comparison blockers', () => {
  const report = buildTaskStatePilotReport(pilotStore(), platformContext(), {
    organizationId: 'org_a',
    capabilityId: 'bookkeeping_preparation',
    now: '2026-07-20T14:00:00.000Z'
  });

  assert.equal(report.ok, true);
  assert.equal(report.mode, 'internal_rehearsal');
  assert.equal(report.productionEnablementAllowed, false);
  assert.equal(report.externalExecutionEnabled, false);
  assert.equal(report.accountingWriteEnabled, false);
  assert.equal(report.scope.organizationId, 'org_a');
  assert.equal(report.scope.capabilityId, 'bookkeeping_preparation');
  assert.deepEqual(report.summary, {
    total: 4,
    v2Active: 1,
    legacyUnverified: 1,
    comparisonMismatch: 1,
    manualVerificationRequired: 1,
    completedWithoutFormalResult: 1,
    formalResults: 0,
    blockedOrFailed: 1
  });
  assert.deepEqual(report.blockers.map((item) => item.code), [
    'STATE_COMPARISON_MISMATCH',
    'MANUAL_VERIFICATION_REQUIRED'
  ]);
  assert.equal(report.readyForInternalRehearsal, false);
  const serialized = JSON.stringify(report);
  for (const secret of ['ent_a', 'task_legacy', '客户甲', '凭证摘要', 'bank-001']) {
    assert.equal(serialized.includes(secret), false, secret);
  }
});

test('pilot report refuses unknown organizations and active global whitelist', () => {
  assert.throws(
    () => buildTaskStatePilotReport(pilotStore(), platformContext(), {
      organizationId: 'org_missing',
      capabilityId: 'bookkeeping_preparation'
    }),
    { code: 'TASK_STATE_PILOT_ORGANIZATION_NOT_FOUND' }
  );

  const store = pilotStore();
  store.settings.taskStateV2CapabilityWhitelist = ['bookkeeping_preparation'];
  const report = buildTaskStatePilotReport(store, platformContext(), {
    organizationId: 'org_a',
    capabilityId: 'bookkeeping_preparation'
  });
  assert.equal(report.readyForInternalRehearsal, false);
  assert.equal(report.blockers.some((item) => item.code === 'GLOBAL_WHITELIST_MUST_REMAIN_EMPTY'), true);
});

test('pilot report distinguishes one approved internal enrollment from a forbidden global whitelist', () => {
  const store = pilotStore();
  store.settings.taskStateV2OrganizationCapabilityWhitelist = {
    org_a: ['bookkeeping_preparation']
  };
  const report = buildTaskStatePilotReport(store, platformContext(), {
    organizationId: 'org_a',
    capabilityId: 'bookkeeping_preparation'
  });
  assert.equal(report.internalPilotEnrollment, 'active');
  assert.equal(report.capabilityWhitelist, 'internal_pilot');
  assert.equal(report.productionEnablementAllowed, false);
  assert.equal(
    report.blockers.some((item) => item.code === 'GLOBAL_WHITELIST_MUST_REMAIN_EMPTY'),
    false
  );
});

test('safety rehearsal proves guarded failures without persisting or enabling production', () => {
  const store = pilotStore();
  const before = structuredClone(store);
  const result = runTaskStatePilotSafetyRehearsal(store, platformContext(), {
    capabilityId: 'bookkeeping_preparation',
    now: '2026-07-20T14:00:00.000Z'
  });

  assert.equal(result.ok, true);
  assert.equal(result.mode, 'dry_run');
  assert.equal(result.productionEnablementAllowed, false);
  assert.equal(result.persisted, false);
  assert.equal(result.externalApiCalled, false);
  assert.equal(result.accountingWritePerformed, false);
  assert.equal(result.checks.every((item) => item.passed), true);
  assert.deepEqual(store, before);
});

test('audited safety rehearsal binds a real organization without mutating pilot scope', () => {
  const store = pilotStore();
  const beforeTasks = structuredClone(store.taxTasks);
  const beforeSettings = structuredClone(store.settings);

  const result = taskStatePilotRehearsalWithAudit(store, platformContext(), {
    organizationId: 'org_a',
    capabilityId: 'bookkeeping_preparation',
    now: '2026-07-20T14:00:00.000Z'
  });

  assert.equal(result.scope.organizationId, 'org_a');
  assert.equal(result.scope.capabilityId, 'bookkeeping_preparation');
  assert.equal(result.comparisonReady, false);
  assert.deepEqual(store.taxTasks, beforeTasks);
  assert.deepEqual(store.settings, beforeSettings);
  assert.equal(store.auditLogs[0].resourceId, 'org_a');
});

test('PostgreSQL platform service returns repository aggregates and audits only safe counts', async () => {
  const repository = {
    audits: [],
    async taskStatePilotFacts() {
      return {
        organizations: [{ id: 'org_a', name: '机构甲' }],
        settings: { taskStateV2CapabilityWhitelist: [] },
        rows: [
          {
            organizationId: 'org_a',
            capabilityId: 'bookkeeping_preparation',
            stateModelVersion: 'legacy',
            stateProjectionStatus: 'legacy_unverified',
            mainStatus: 'completed',
            exceptionStatus: 'none',
            isFormalResult: false,
            count: 2
          }
        ]
      };
    },
    async appendAudits(rows) {
      this.audits.push(...rows);
    }
  };
  const service = new PostgresPlatformService(repository, auth({
    id: 'system_a',
    organizationId: 'platform_org',
    roles: ['system_admin']
  }));

  const report = await service.taskStatePilotReport('token', {
    organizationId: 'org_a',
    capabilityId: 'bookkeeping_preparation'
  });

  assert.equal(report.summary.total, 2);
  assert.equal(repository.audits.length, 1);
  assert.equal(repository.audits[0].action, 'platform:task_state_pilot:report');
  assert.deepEqual(Object.keys(repository.audits[0].details).sort(), [
    'blockerCount',
    'capabilityId',
    'organizationId',
    'readyForInternalRehearsal',
    'total'
  ]);
});

test('PostgreSQL platform service rejects non-platform roles before reading pilot facts', async () => {
  let factsRead = false;
  const service = new PostgresPlatformService({
    async taskStatePilotFacts() {
      factsRead = true;
      return {};
    }
  }, auth({
    id: 'organization_admin',
    organizationId: 'org_a',
    roles: ['organization_admin']
  }));

  await assert.rejects(
    () => service.taskStatePilotReport('token', {
      organizationId: 'org_a',
      capabilityId: 'bookkeeping_preparation'
    }),
    { code: 'PLATFORM_PERMISSION_DENIED', httpStatus: 403 }
  );
  assert.equal(factsRead, false);
});

function pilotStore() {
  return {
    organizations: [
      { id: 'org_platform', name: '平台', status: 'active' },
      { id: 'org_a', name: '机构甲', status: 'active' },
      { id: 'org_b', name: '机构乙', status: 'active' }
    ],
    settings: { taskStateV2CapabilityWhitelist: [] },
    auditLogs: [],
    taxTasks: [
      task({
        id: 'task_legacy',
        organizationId: 'org_a',
        stateModelVersion: 'legacy',
        stateProjectionStatus: 'legacy_unverified',
        stateV2: state({ mainStatus: 'completed', businessStage: 'archived' })
      }),
      task({
        id: 'task_active',
        organizationId: 'org_a',
        stateModelVersion: 'v2',
        stateProjectionStatus: 'v2_active'
      }),
      task({
        id: 'task_mismatch',
        organizationId: 'org_a',
        stateModelVersion: 'v2',
        stateProjectionStatus: 'comparison_mismatch'
      }),
      task({
        id: 'task_manual',
        organizationId: 'org_a',
        stateModelVersion: 'v2',
        stateProjectionStatus: 'manual_verification_required',
        stateV2: state({ mainStatus: 'paused', exceptionStatus: 'blocked' })
      }),
      task({
        id: 'task_other_org',
        organizationId: 'org_b',
        stateModelVersion: 'v2',
        stateProjectionStatus: 'v2_active'
      })
    ]
  };
}

function task(patch) {
  return {
    id: patch.id,
    organizationId: patch.organizationId,
    enterpriseId: 'ent_a',
    type: 'tax',
    title: '客户甲做账任务',
    summary: '凭证摘要 bank-001',
    status: 'processing',
    stateModelVersion: patch.stateModelVersion,
    stateProjectionStatus: patch.stateProjectionStatus,
    stateV2: patch.stateV2 || state()
  };
}

function state(patch = {}) {
  return {
    schemaVersion: '2026-07-20.task-state.v2',
    lifecycleType: 'periodic_service',
    businessStage: 'material_collection',
    mainStatus: 'processing',
    waitingReason: null,
    reviewStatus: 'not_started',
    authorizationStatus: 'not_required',
    exceptionStatus: 'none',
    executionMode: 'ai_preparation',
    owner: null,
    evidence: [],
    isFormalResult: false,
    legacy: null,
    version: 1,
    ...patch
  };
}

function platformContext() {
  return {
    actorUserId: 'system_a',
    organizationId: 'org_platform',
    roles: ['system_admin'],
    sessionId: 'session_a'
  };
}

function auth(actor) {
  return {
    async authenticate() {
      return {
        actor: { ...actor, mustChangePassword: false, permissions: ['platform.manage'] },
        session: { id: 'session_a', authenticationLevel: 'full' }
      };
    }
  };
}
