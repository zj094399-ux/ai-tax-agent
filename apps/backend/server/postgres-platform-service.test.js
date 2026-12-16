import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { PostgresPlatformService } from './platform/postgres-service.js';

test('platform service allows only authenticated system administrators', async () => {
  const store = platformStore();
  store.organizations.push({ id: 'org_a', name: '甲机构', status: 'active', lifecycleState: 'active' });
  const repository = { async loadControlPlane() { return structuredClone(store); }, async appendAudits() {} };
  const denied = new PostgresPlatformService(repository, auth({ id: 'org_admin', organizationId: 'org_a', roles: ['organization_admin'] }));
  await assert.rejects(
    () => denied.listTenants('token', {}),
    (error) => error.code === 'PLATFORM_PERMISSION_DENIED' && error.httpStatus === 403
  );

  const service = new PostgresPlatformService(repository, auth({ id: 'system_a', organizationId: 'platform_org', roles: ['system_admin'] }));
  const result = await service.listTenants('token', {});
  assert.equal(result.ok, true);
  assert.equal(result.tenants[0].lifecycleState, 'active');
});

test('platform native list routes run before aggregate store loading', () => {
  const source = fs.readFileSync(new URL('./index.js', import.meta.url), 'utf8');
  const nativePlatform = source.indexOf('await handlePostgresPlatformApi(req, res, url, body)');
  const aggregateRead = source.indexOf('const store = await readStore();', source.indexOf('const body = await readBody(req)'));
  assert.notEqual(nativePlatform, -1);
  assert.equal(nativePlatform < aggregateRead, true);
});

test('platform plan mutation persists one control-plane transaction', async () => {
  const store = platformStore();
  const repository = {
    persisted: [],
    async loadControlPlane() { return structuredClone(store); },
    async persistControlPlane(before, after) { this.persisted.push({ before, after }); },
    async appendAudits() {}
  };
  const service = new PostgresPlatformService(repository, auth({ id: 'system_a', organizationId: 'platform_org', roles: ['system_admin'] }));

  const result = await service.upsertPlan('token', { planId: 'plan_a', name: '基础版' });

  assert.equal(result.ok, true);
  assert.equal(repository.persisted[0].after.platformPlans.length, 1);
});

test('platform postgres service persists independently reviewed cost rule and rollback versions', async () => {
  let state = platformStore();
  state.settings = { platformOps: {} };
  state.settingsVersion = 1;
  const repository = {
    async loadControlPlane() { return structuredClone(state); },
    async persistControlPlane(_before, after) { state = structuredClone(after); },
    async appendAudits() {}
  };
  const editor = new PostgresPlatformService(repository, auth({ id: 'system_editor', organizationId: 'platform_org', roles: ['system_admin'] }));
  const reviewer = new PostgresPlatformService(repository, auth({ id: 'system_reviewer', organizationId: 'platform_org', roles: ['system_admin'] }));
  const drafted = await editor.upsertModelCostRules('token', {
    rule: {
      capabilityType: 'model',
      serviceKey: 'deepseek-chat',
      currency: 'CNY',
      inputPricePerMillionTokenCents: 100,
      outputPricePerMillionTokenCents: 200,
      effectiveFrom: '2026-08-01T00:00:00.000Z',
      sourceReference: '公开报价'
    }
  });
  const rule = drafted.saved[0];
  await editor.submitModelCostRule('token', { ruleId: rule.id, version: rule.version });
  await assert.rejects(
    () => editor.reviewModelCostRule('token', { ruleId: rule.id, version: rule.version, decision: 'approve' }),
    { code: 'MODEL_COST_RULE_SELF_REVIEW_FORBIDDEN' }
  );
  const approved = await reviewer.reviewModelCostRule('token', {
    ruleId: rule.id,
    version: rule.version,
    decision: 'approve'
  });
  assert.equal(approved.rule.status, 'published');
  const rollback = await editor.rollbackModelCostRule('token', { ruleId: rule.id });
  assert.equal(rollback.rule.status, 'pending_review');
  assert.equal(rollback.rule.version, 2);
  assert.equal(state.settings.platformOps.modelCostRules.length, 2);
});

test('platform tenant creation persists organization, plan and administrator together', async () => {
  const store = platformStore();
  store.platformPlans.push({ id: 'plan_a', name: '基础版', status: 'active', enabledAgentIds: [] });
  const repository = {
    persisted: [],
    async loadControlPlane() { return structuredClone(store); },
    async persistControlPlane(before, after) { this.persisted.push({ before, after }); }
  };
  const service = new PostgresPlatformService(repository, auth({ id: 'system_a', organizationId: 'platform_org', roles: ['system_admin'] }));

  const result = await service.upsertTenant('token', {
    organizationId: 'org_new',
    name: '新机构',
    planId: 'plan_a',
    adminUsername: 'new_admin',
    adminName: '机构管理员',
    adminInitialPassword: 'Agency123456'
  });

  assert.equal(result.ok, true);
  assert.equal(result.adminUser.username, 'new_admin');
  assert.equal(repository.persisted.length, 1);
  assert.equal(repository.persisted[0].after.organizations.some((item) => item.id === 'org_new'), true);
  assert.equal(repository.persisted[0].after.users.some((item) => item.username === 'new_admin'), true);
  assert.equal(repository.persisted[0].after.tenantPlanBindings.some((item) => item.organizationId === 'org_new'), true);
});

test('platform tenant creation defers T80 inheritance to the target tenant without polluting operator settings', async () => {
  const store = platformStore();
  store.settings = {
    platformOps: {
      keep: 'platform-only'
    }
  };
  store.settingsVersion = 7;
  const repository = {
    persisted: [],
    async loadControlPlane() { return structuredClone(store); },
    async persistControlPlane(before, after) { this.persisted.push({ before, after }); }
  };
  const service = new PostgresPlatformService(repository, auth({
    id: 'system_a',
    organizationId: 'platform_org',
    roles: ['system_admin']
  }));

  const result = await service.upsertTenant('token', {
    organizationId: 'org_new',
    name: '新机构'
  });

  assert.equal(result.ok, true);
  assert.equal(repository.persisted.length, 1);
  const persisted = repository.persisted[0].after;
  assert.deepEqual(persisted.settings, store.settings);
  assert.equal(persisted.settingsOwnerOrganizationId, 'platform_org');
  assert.equal(persisted.t80TenantSettingsInitializations.length, 1);
  const initialization = persisted.t80TenantSettingsInitializations[0];
  assert.equal(initialization.organizationId, 'org_new');
  assert.equal(initialization.tenantConfiguration.organizationId, 'org_new');
  assert.equal(initialization.tenantConfiguration.version, 1);
  assert.equal(initialization.auditLogs.length, 1);
  assert.equal(initialization.auditLogs[0].organizationId, 'org_new');
  assert.equal(initialization.auditLogs[0].action, 't80:tenant_configuration:inherited');
});

test('platform tenant quota denial is audited after rollback without tenant or credential fields', async () => {
  const store = platformStore();
  store.platformPlans.push({ id: 'plan_a', name: '基础版', status: 'active', enabledAgentIds: [] });
  const quotaError = Object.assign(new Error('LAUNCH_ORGANIZATION_LIMIT_REACHED'), {
    code: 'LAUNCH_ORGANIZATION_LIMIT_REACHED',
    httpStatus: 409,
    quota: { resource: 'organization', current: 5, requested: 1, limit: 5 }
  });
  const repository = {
    audits: [],
    async loadControlPlane() { return structuredClone(store); },
    async persistControlPlane() { throw quotaError; },
    async appendAudits(rows) { this.audits.push(...rows); }
  };
  const service = new PostgresPlatformService(repository, auth({
    id: 'system_a', organizationId: 'platform_org', roles: ['system_admin']
  }));

  await assert.rejects(() => service.upsertTenant('token', {
    organizationId: 'org_secret',
    name: '不应进入审计的机构名',
    planId: 'plan_a',
    adminUsername: 'secret_admin',
    adminName: '机构管理员',
    adminInitialPassword: 'SecretPassword123',
    traceId: 'trace-quota-test'
  }), { code: 'LAUNCH_ORGANIZATION_LIMIT_REACHED', httpStatus: 409 });

  assert.equal(repository.audits.length, 1);
  const audit = repository.audits[0];
  assert.equal(audit.action, 'launch_quota:organization_denied');
  assert.equal(audit.actorUserId, 'system_a');
  assert.equal(audit.resourceType, 'launch_quota');
  assert.equal(audit.resourceId, 'organization');
  assert.equal(audit.result, 'denied');
  assert.deepEqual(Object.keys(audit.details).sort(), [
    'current', 'limit', 'requested', 'resource', 'time', 'traceId'
  ]);
  assert.equal(audit.details.traceId, 'trace-quota-test');
  const serialized = JSON.stringify(audit);
  for (const secret of ['org_secret', '不应进入审计的机构名', 'secret_admin', 'SecretPassword123']) {
    assert.equal(serialized.includes(secret), false, secret);
  }
});

test('platform lightweight control-plane reads use native repository data', async () => {
  const store = platformStore();
  store.organizations.push({ id: 'org_a', name: '机构甲', status: 'active' });
  store.tenantBranding.push({ organizationId: 'org_a', botName: '机构助手' });
  store.tenantAgentConfigs.push({ organizationId: 'org_a', agentId: 'customer-service-agent', enabled: true });
  store.platformImportJobs.push({ id: 'job_a', organizationId: 'org_a', status: 'created', createdAt: 'now' });
  const repository = { async loadControlPlane() { return structuredClone(store); }, async appendAudits() {} };
  const service = new PostgresPlatformService(repository, auth({ id: 'system_a', organizationId: 'platform_org', roles: ['system_admin'] }));

  assert.equal((await service.getBranding('token', { organizationId: 'org_a' })).ok, true);
  assert.equal((await service.listAgentConfigs('token', { organizationId: 'org_a' })).ok, true);
  assert.equal((await service.billingSummary('token', { periodMonth: '2026-07' })).ok, true);
  assert.equal((await service.listImportConnectors('token', {})).ok, true);
  assert.equal((await service.listImports('token', { organizationId: 'org_a' })).ok, true);
});

test('platform agent quality delegates to database aggregates', async () => {
  const repository = {
    calls: 0,
    async agentQuality() { this.calls += 1; return { totalRuns: 0, agents: [], organizations: [] }; },
    async appendAudits() {}
  };
  const service = new PostgresPlatformService(repository, auth({ id: 'system_a', organizationId: 'platform_org', roles: ['system_admin'] }));

  const result = await service.agentQuality('token', { organizationId: 'org_a' });

  assert.equal(result.ok, true);
  assert.equal(repository.calls, 1);
  assert.equal(result.agents.length, 8);
});

test('platform professional quality exposes only aggregate counts and audits the read', async () => {
  const repository = {
    audits: [],
    async professionalQuality() {
      return [{
        organizationId: 'org_a',
        organizationName: '机构甲',
        dataAvailable: true,
        totalKnowledgeSources: 4,
        publishedKnowledgeSources: 3,
        publishedKnowledgeVersions: 3,
        expiredKnowledgeVersions: 1,
        feedbackCount: 2,
        sourceCoverageBasisPoints: 7500
      }];
    },
    async appendAudits(rows) { this.audits.push(...rows); }
  };
  const service = new PostgresPlatformService(repository, auth({ id: 'system_a', organizationId: 'platform_org', roles: ['system_admin'] }));

  const result = await service.professionalQuality('token', {});

  assert.equal(result.dataAvailable, true);
  assert.equal(result.organizationCount, 1);
  assert.equal(result.organizationsWithData, 1);
  assert.deepEqual(result.knowledge, { total: 4, current: 2, expired: 1, unpublished: 1 });
  assert.deepEqual(result.feedback, { total: 2, adopted: 0, modified: 0, rejected: 0, provenWrong: 0 });
  assert.deepEqual(result.privacy, {
    aggregateOnly: true,
    customerAccountingIncluded: false,
    sensitiveIdentifiersIncluded: false,
    chatRawIncluded: false
  });
  assert.equal(Object.hasOwn(result, 'items'), false);
  assert.equal(JSON.stringify(result).includes('voucher'), false);
  assert.equal(repository.audits[0].action, 'platform:professional_quality:list');
  assert.deepEqual(repository.audits[0].details, { organizationCount: 1, dataAvailableCount: 1 });
});

test('platform model probe is intercepted before aggregate store loading', () => {
  const source = fs.readFileSync(new URL('./index.js', import.meta.url), 'utf8');
  const probe = source.indexOf('/api/platform/model-health/probe');
  const dispatcher = source.indexOf('handlePostgresPlatformApi(req, res, url, body)');
  const aggregateRead = source.indexOf('const store = await readStore();', source.indexOf('const body = await readBody(req)'));
  assert.notEqual(probe, -1);
  assert.equal(dispatcher < aggregateRead, true);
});

test('platform native quota response uses trusted trace and approved quota copy', () => {
  const source = fs.readFileSync(new URL('./index.js', import.meta.url), 'utf8');
  const handler = source.slice(
    source.indexOf('async function handlePostgresPlatformApi'),
    source.indexOf('async function getPostgresPlatformService')
  );
  assert.match(handler, /req\.headers\["x-trace-id"\]/);
  assert.match(handler, /launchQuotaMessage/);
  assert.match(handler, /error\.httpStatus \|\| 400/);
});

test('platform policy mutation persists settings instead of aggregate store',async()=>{const store=platformStore();store.settings={};store.settingsVersion=1;const repository={persisted:0,async loadControlPlane(){return structuredClone(store);},async persistControlPlane(){this.persisted+=1;}};const service=new PostgresPlatformService(repository,auth({id:'system_a',organizationId:'platform_org',roles:['system_admin']}));const result=await service.upsertPolicies('token',{globalPolicies:{groundedAnswerRequired:{enabled:true}}});assert.equal(result.ok,true);assert.equal(repository.persisted,1);});

test('platform V2 pilot publish carries one target settings mutation and self-publish denial is audited', async () => {
  const pendingRollout = {
    id: 'rollout_v2',
    featureKey: 'task_state_v2_bookkeeping_preparation',
    featureName: '做账准备状态试点',
    featureDescription: '内部状态试点',
    taskStateV2CapabilityId: 'bookkeeping_preparation',
    name: '机构甲状态试点',
    reason: '验证新任务状态双写',
    audienceType: 'whitelist',
    organizationIds: ['org_a'],
    status: 'pending_review',
    version: 2,
    enablesExternalCapability: false,
    changesAccountingFacts: false,
    humanReviewRequired: true,
    createdBy: 'system_editor',
    submittedBy: 'system_editor'
  };
  const state = platformStore();
  state.organizations = [
    { id: 'platform_org', name: '平台', status: 'active' },
    { id: 'org_a', name: '机构甲', status: 'active' }
  ];
  state.settings = { platformOps: { rollouts: [pendingRollout] } };
  state.settingsVersion = 3;
  const repository = {
    persisted: [],
    audits: [],
    async loadControlPlane() { return structuredClone(state); },
    async persistControlPlane(before, after) { this.persisted.push({ before, after }); },
    async appendAudits(rows) { this.audits.push(...rows); }
  };
  const reviewerService = new PostgresPlatformService(repository, auth({
    id: 'system_reviewer',
    organizationId: 'platform_org',
    roles: ['system_admin']
  }));

  const published = await reviewerService.publishRollout('token', {
    rolloutId: 'rollout_v2',
    version: 2
  });
  assert.equal(published.rollout.status, 'published');
  assert.deepEqual(repository.persisted[0].after.taskStateV2PilotSettingsMutations, [{
    organizationId: 'org_a',
    capabilityId: 'bookkeeping_preparation',
    enabled: true
  }]);

  const editorRepository = {
    audits: [],
    async loadControlPlane() { return structuredClone(state); },
    async persistControlPlane() { throw new Error('must not persist'); },
    async appendAudits(rows) { this.audits.push(...rows); }
  };
  const editorService = new PostgresPlatformService(editorRepository, auth({
    id: 'system_editor',
    organizationId: 'platform_org',
    roles: ['system_admin']
  }));
  await assert.rejects(() => editorService.publishRollout('token', {
    rolloutId: 'rollout_v2',
    version: 2
  }), { code: 'ROLLOUT_SELF_PUBLISH_FORBIDDEN' });
  assert.equal(
    editorRepository.audits.some((item) => (
      item.action === 'platform:rollout:self_publish_denied'
      && item.result === 'denied'
      && item.details.taskStateV2CapabilityId === 'bookkeeping_preparation'
    )),
    true
  );
});

function auth(actor) { return { async authenticate() { return { actor, session: { id: 'session_a', authenticationLevel: 'full' } }; } }; }
function platformStore() { return { organizations: [], enterprises: [], users: [], sessions: [], platformPlans: [], tenantPlanBindings: [], tenantBranding: [], tenantAgentConfigs: [], platformBillingRecords: [], platformImportJobs: [], efficiencyEvents: [], auditLogs: [] }; }
