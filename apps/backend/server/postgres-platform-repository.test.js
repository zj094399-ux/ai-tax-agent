import test from 'node:test';
import assert from 'node:assert/strict';
import { PostgresPlatformRepository } from './repositories/postgres-platform-repository.js';

test('platform repository loads control-plane summaries without accounting facts', async () => {
  const queries = [];
  const repository = new PostgresPlatformRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    return { rows: [] };
  }));

  const store = await repository.loadControlPlane();

  const sql = queries.map((item) => item.text).join('\n');
  assert.match(sql, /FROM organizations/);
  assert.match(sql, /FROM platform_plans/);
  assert.match(sql, /FROM efficiency_events/);
  assert.match(sql, /set_config\('app\.system_scope', 'platform', true\)/);
  assert.doesNotMatch(sql, /accountingVoucher|accounting_voucher|ledger_entries|messages/);
  assert.deepEqual(store.organizations, []);
});

test('platform repository persists changed control-plane rows without table replacement', async () => {
  const queries = [];
  const repository = new PostgresPlatformRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    return { rowCount: 1, rows: [] };
  }));
  const before = platformStore();
  const after = structuredClone(before);
  after.platformPlans.push({
    id: 'plan_a', name: '基础版', target: '小型机构', enabledAgentIds: [],
    customerLimit: 50, monthlyPriceCents: 10000, aiCallQuotaMonthly: 1000,
    currency: 'CNY', billingCycle: 'monthly', status: 'active',
    createdBy: 'system_a', updatedBy: 'system_a', createdAt: 'now', updatedAt: 'now'
  });

  await repository.persistControlPlane(before, after);

  assert.equal(queries.some((item) => /INSERT INTO platform_plans/.test(item.text)), true);
  assert.equal(queries.some((item) => /DELETE FROM/.test(item.text)), false);
});

test('platform repository creates tenant administrator and roles in one transaction', async () => {
  const queries = [];
  const repository = new PostgresPlatformRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    return { rowCount: 1, rows: [] };
  }));
  const before = platformStore();
  before.users = [];
  const after = structuredClone(before);
  after.organizations.push({ id: 'org_new', name: '新机构', status: 'active', createdAt: 'now', updatedAt: 'now' });
  after.users.push({
    id: 'user_new', organizationId: 'org_new', tenantId: 'org_new', username: 'new_admin',
    passwordHash: 'pbkdf2$hash', name: '机构管理员', company: '新机构', role: 'admin',
    roleLabel: '主管理员', roles: ['organization_admin', 'reviewer'], status: 'active',
    mustChangePassword: false,
    security: { schemaVersion: 1, passwordPolicyVersion: 2, mustChangePassword: false },
    passwordChangedAt: 'now', createdAt: 'now', updatedAt: 'now'
  });

  await repository.persistControlPlane(before, after);

  const sql = queries.map((item) => item.text).join('\n');
  assert.match(sql, /INSERT INTO organizations/);
  assert.match(sql, /INSERT INTO users/);
  assert.match(sql, /INSERT INTO user_profiles/);
  assert.match(sql, /INSERT INTO rbac_user_roles/);
  const profileInsert = queries.find((item) => /INSERT INTO user_profiles/.test(item.text));
  assert.deepEqual(JSON.parse(profileInsert.values.at(-1)).security, {
    schemaVersion: 1,
    passwordPolicyVersion: 2,
    mustChangePassword: false
  });
  assert.equal(queries[0].text, 'BEGIN');
  assert.match(queries[1].text, /app\.system_scope/);
  assert.equal(queries.at(-1).text, 'COMMIT');
});

test('platform repository initializes T80 settings for the target tenant in the control-plane transaction', async () => {
  const queries = [];
  const repository = new PostgresPlatformRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    if (/SELECT settings,version FROM application_settings/.test(text)) {
      return { rowCount: 0, rows: [] };
    }
    return { rowCount: 1, rows: [] };
  }));
  const before = platformStore();
  before.settings = { platformOps: { keep: 'platform-only' } };
  before.settingsVersion = 4;
  before.settingsOwnerOrganizationId = 'platform_org';
  const after = structuredClone(before);
  after.organizations.push({
    id: 'org_new',
    name: '新机构',
    status: 'active',
    createdAt: '2026-07-30T00:00:00.000Z',
    updatedAt: '2026-07-30T00:00:00.000Z'
  });
  after.settingsUpdatedBy = 'system_a';
  after.t80TenantSettingsInitializations = [{
    organizationId: 'org_new',
    tenantConfiguration: t80TenantConfiguration('org_new'),
    auditLogs: [t80InheritanceAudit('org_new')]
  }];

  await repository.persistControlPlane(before, after);

  const targetInsert = queries.find((item) => (
    /INSERT INTO application_settings/.test(item.text)
    && item.values?.[0] === 'org_new'
  ));
  assert.ok(targetInsert);
  assert.deepEqual(JSON.parse(targetInsert.values[1]), {
    t80: {
      tenants: {
        org_new: t80TenantConfiguration('org_new')
      }
    }
  });
  assert.equal(
    queries.some((item) => (
      /(INSERT INTO|UPDATE) application_settings/.test(item.text)
      && item.values?.includes('platform_org')
    )),
    false
  );
  const inheritanceAudit = queries.find((item) => (
    /INSERT INTO audit_logs/.test(item.text)
    && item.values?.[5] === 't80:tenant_configuration:inherited'
  ));
  assert.ok(inheritanceAudit);
  assert.equal(inheritanceAudit.values[1], 'org_new');
  const organizationInsertIndex = queries.findIndex((item) => /INSERT INTO organizations/.test(item.text));
  const targetSettingsIndex = queries.indexOf(targetInsert);
  const inheritanceAuditIndex = queries.indexOf(inheritanceAudit);
  assert.ok(organizationInsertIndex > 0);
  assert.ok(targetSettingsIndex > organizationInsertIndex);
  assert.ok(inheritanceAuditIndex > targetSettingsIndex);
  assert.equal(queries[0].text, 'BEGIN');
  assert.equal(queries.at(-1).text, 'COMMIT');
});

test('platform repository merges T80 inheritance into existing target settings without replacing unrelated values', async () => {
  const queries = [];
  const repository = new PostgresPlatformRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    if (/SELECT settings,version FROM application_settings/.test(text)) {
      return {
        rowCount: 1,
        rows: [{
          settings: {
            customerEntry: { enabled: true },
            t80: {
              marker: 'keep',
              tenants: {}
            }
          },
          version: 5
        }]
      };
    }
    return { rowCount: 1, rows: [] };
  }));
  const before = platformStore();
  before.organizations.push({
    id: 'org_target',
    name: '目标机构',
    status: 'active',
    createdAt: 'before',
    updatedAt: 'before'
  });
  before.settings = { platformOps: { keep: 'platform-only' } };
  before.settingsVersion = 4;
  before.settingsOwnerOrganizationId = 'platform_org';
  const after = structuredClone(before);
  after.settingsUpdatedBy = 'system_a';
  after.t80TenantSettingsInitializations = [{
    organizationId: 'org_target',
    tenantConfiguration: t80TenantConfiguration('org_target'),
    auditLogs: [t80InheritanceAudit('org_target')]
  }];

  await repository.persistControlPlane(before, after);

  const targetUpdate = queries.find((item) => (
    /UPDATE application_settings/.test(item.text)
    && item.values?.includes('org_target')
  ));
  assert.ok(targetUpdate);
  assert.deepEqual(JSON.parse(targetUpdate.values[0]), {
    customerEntry: { enabled: true },
    t80: {
      marker: 'keep',
      tenants: {
        org_target: t80TenantConfiguration('org_target')
      }
    }
  });
  assert.equal(targetUpdate.values.at(-1), 5);
  assert.equal(queries.at(-1).text, 'COMMIT');
});

test('platform repository keeps existing target T80 inheritance idempotent and does not repeat its audit', async () => {
  const queries = [];
  const existingConfiguration = t80TenantConfiguration('org_existing');
  const repository = new PostgresPlatformRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    if (/SELECT settings,version FROM application_settings/.test(text)) {
      return {
        rowCount: 1,
        rows: [{
          settings: {
            unrelatedSetting: 'keep',
            t80: {
              tenants: {
                org_existing: existingConfiguration
              }
            }
          },
          version: 9
        }]
      };
    }
    return { rowCount: 1, rows: [] };
  }));
  const before = platformStore();
  before.organizations.push({
    id: 'org_existing',
    name: '既有机构',
    status: 'active',
    createdAt: 'before',
    updatedAt: 'before'
  });
  before.settings = { platformOps: { keep: 'platform-only' } };
  before.settingsVersion = 4;
  before.settingsOwnerOrganizationId = 'platform_org';
  const after = structuredClone(before);
  after.settingsUpdatedBy = 'system_a';
  after.t80TenantSettingsInitializations = [{
    organizationId: 'org_existing',
    tenantConfiguration: {
      ...existingConfiguration,
      initializedAt: 'later'
    },
    auditLogs: [t80InheritanceAudit('org_existing')]
  }];

  await repository.persistControlPlane(before, after);

  assert.equal(
    queries.some((item) => (
      /pg_advisory_xact_lock/.test(item.text)
      && item.values?.[0] === 't80-tenant-configuration:org_existing'
    )),
    true
  );
  assert.equal(
    queries.some((item) => (
      /SELECT settings,version FROM application_settings/.test(item.text)
      && item.values?.[0] === 'org_existing'
    )),
    true
  );
  assert.equal(
    queries.some((item) => (
      /(INSERT INTO|UPDATE) application_settings/.test(item.text)
      && item.values?.includes('org_existing')
    )),
    false
  );
  assert.equal(
    queries.some((item) => (
      /INSERT INTO audit_logs/.test(item.text)
      && item.values?.[5] === 't80:tenant_configuration:inherited'
    )),
    false
  );
  assert.equal(queries.at(-1).text, 'COMMIT');
});

test('platform repository locks and counts active organizations before creating the fifth', async () => {
  const queries = [];
  const repository = new PostgresPlatformRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    if (/COUNT\(\*\).*FROM organizations/s.test(text)) return { rows: [{ current: 4 }], rowCount: 1 };
    return { rows: [], rowCount: 1 };
  }));
  const before = platformStore();
  const after = structuredClone(before);
  after.organizations.push({
    id: 'org_fifth', name: '第五家机构', status: 'active', createdAt: 'now', updatedAt: 'now'
  });

  await repository.persistControlPlane(before, after);

  const lock = queries.findIndex((item) => /pg_advisory_xact_lock\(hashtext\('launch:organizations'\)\)/.test(item.text));
  const count = queries.findIndex((item) => /COUNT\(\*\).*FROM organizations/s.test(item.text));
  const insert = queries.findIndex((item) => /INSERT INTO organizations/.test(item.text));
  assert.ok(lock > 1);
  assert.ok(count > lock);
  assert.ok(insert > count);
  assert.match(queries[count].text, /deleted_at IS NULL AND status = 'active'/);
  assert.equal(queries.at(-1).text, 'COMMIT');
});

test('platform repository rolls back the sixth organization before any insert', async () => {
  const queries = [];
  const repository = new PostgresPlatformRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    if (/COUNT\(\*\).*FROM organizations/s.test(text)) return { rows: [{ current: 5 }], rowCount: 1 };
    return { rows: [], rowCount: 1 };
  }));
  const before = platformStore();
  const after = structuredClone(before);
  after.organizations.push({
    id: 'org_sixth', name: '第六家机构', status: 'active', createdAt: 'now', updatedAt: 'now'
  });

  await assert.rejects(() => repository.persistControlPlane(before, after), (error) => (
    error.code === 'LAUNCH_ORGANIZATION_LIMIT_REACHED'
      && error.httpStatus === 409
      && error.quota.current === 5
  ));

  assert.equal(queries.some((item) => /INSERT INTO organizations/.test(item.text)), false);
  assert.equal(queries.at(-1).text, 'ROLLBACK');
});

test('platform repository applies the organization quota when reactivating a disabled tenant', async () => {
  const queries = [];
  const repository = new PostgresPlatformRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    if (/COUNT\(\*\).*FROM organizations/s.test(text)) return { rows: [{ current: 5 }], rowCount: 1 };
    return { rows: [], rowCount: 1 };
  }));
  const before = platformStore();
  before.organizations.push({
    id: 'org_disabled', name: '停用机构', status: 'disabled', createdAt: 'before', updatedAt: 'before'
  });
  const after = structuredClone(before);
  after.organizations[0].status = 'active';
  after.organizations[0].updatedAt = 'now';

  await assert.rejects(() => repository.persistControlPlane(before, after), {
    code: 'LAUNCH_ORGANIZATION_LIMIT_REACHED'
  });
  assert.equal(queries.some((item) => /UPDATE organizations/.test(item.text)), false);
  assert.equal(queries.at(-1).text, 'ROLLBACK');
});

test('platform control plane never selects existing password hashes', async () => {
  const queries = [];
  const repository = new PostgresPlatformRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    return { rows: [] };
  }));

  await repository.loadControlPlane();

  assert.doesNotMatch(queries.map((item) => item.text).join('\n'), /password_hash/);
});

test('platform audit list is paged in postgres and excludes business audit rows', async () => {
  const queries = [];
  const repository = new PostgresPlatformRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    if (/COUNT/.test(text)) return { rows: [{ total: 0 }] };
    return { rows: [] };
  }));

  const result = await repository.listAudits({ page: 2, pageSize: 20, result: 'failed' });

  assert.equal(result.page, 2);
  const sql = queries.map((item) => item.text).join('\n');
  assert.match(sql, /action LIKE 'platform:%'/);
  assert.match(sql, /LIMIT/);
  assert.doesNotMatch(sql, /FROM formal_service_records|FROM messages/);
});

test('platform agent quality is aggregated in postgres without customer payload loading', async () => {
  const queries = [];
  const repository = new PostgresPlatformRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    return { rows: [] };
  }));

  const result = await repository.agentQuality({ organizationId: 'org_a' });

  assert.deepEqual(result.agents, []);
  const sql = queries.map((item) => item.text).join('\n');
  assert.match(sql, /collection_key = 'agentRunEvaluations'/);
  assert.match(sql, /GROUP BY/);
  assert.doesNotMatch(sql, /FROM messages|SELECT \*/);
});

test('platform professional quality returns organization aggregates without knowledge or accounting payloads', async () => {
  const queries = [];
  const repository = new PostgresPlatformRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    if (/total_knowledge_sources/.test(text)) {
      return { rows: [{
        organization_id: 'org_a',
        organization_name: '机构甲',
        total_knowledge_sources: 4,
        published_knowledge_sources: 3,
        published_knowledge_versions: 3,
        expired_knowledge_versions: 1,
        feedback_count: 2
      }] };
    }
    return { rows: [] };
  }));

  const result = await repository.professionalQuality({ organizationId: 'org_a' });

  assert.deepEqual(result, [{
    organizationId: 'org_a',
    organizationName: '机构甲',
    dataAvailable: true,
    totalKnowledgeSources: 4,
    publishedKnowledgeSources: 3,
    publishedKnowledgeVersions: 3,
    expiredKnowledgeVersions: 1,
    feedbackCount: 2,
    sourceCoverageBasisPoints: 7500
  }]);
  const sql = queries.map((item) => item.text).join('\n');
  assert.match(sql, /COUNT\(record\.record_id\)/);
  assert.match(sql, /professionalGovernance/);
  assert.doesNotMatch(sql, /accountingVoucherEntries|accountingLedgerEntries|SELECT \*/);
});

test('task state pilot facts are aggregated in postgres and return no task payloads', async () => {
  const queries = [];
  const repository = new PostgresPlatformRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    if (/SELECT id,name,status FROM organizations/.test(text)) {
      return { rows: [{ id: 'org_a', name: '机构甲', status: 'active' }] };
    }
    if (/FROM application_settings/.test(text)) {
      return { rows: [{ settings: { taskStateV2CapabilityWhitelist: [] } }] };
    }
    if (/WITH pilot_scope/.test(text)) {
      return {
        rows: [{
          organization_id: 'org_a',
          capability_id: 'bookkeeping_preparation',
          state_model_version: 'v2',
          state_projection_status: 'v2_active',
          main_status: 'processing',
          exception_status: 'none',
          is_formal_result: false,
          count: 3
        }]
      };
    }
    return { rows: [] };
  }));

  const facts = await repository.taskStatePilotFacts({
    settingsOrganizationId: 'platform_org',
    organizationId: 'org_a',
    capabilityId: 'bookkeeping_preparation'
  });

  assert.deepEqual(facts.rows, [{
    organizationId: 'org_a',
    capabilityId: 'bookkeeping_preparation',
    stateModelVersion: 'v2',
    stateProjectionStatus: 'v2_active',
    mainStatus: 'processing',
    exceptionStatus: 'none',
    isFormalResult: false,
    count: 3
  }]);
  const sql = queries.map((item) => item.text).join('\n');
  assert.match(sql, /BEGIN READ ONLY/);
  assert.match(sql, /COUNT\(\*\)::integer AS count/);
  assert.match(sql, /GROUP BY/);
  assert.doesNotMatch(JSON.stringify(facts), /taskId|enterpriseId|title|summary|税号|银行/);
  assert.equal(queries.find((item) => /FROM application_settings/.test(item.text)).values[0], 'platform_org');
  assert.deepEqual(queries.find((item) => /WITH pilot_scope/.test(item.text)).values, [
    'org_a',
    'bookkeeping_preparation'
  ]);
});

test('platform settings use optimistic incremental persistence', async () => {
  const queries=[];
  const repository=new PostgresPlatformRepository(fakePool(async(text,values)=>{queries.push({text,values});return{rowCount:1,rows:[]};}));
  const before=platformStore();before.settings={platformOps:{}};before.settingsVersion=3;before.settingsOwnerOrganizationId='platform_org';
  const after=structuredClone(before);after.settings.platformOps.modelCostRules=[{model:'deepseek-v3'}];after.settingsUpdatedBy='system_a';
  await repository.persistControlPlane(before,after);
  const sql=queries.map(item=>item.text).join('\n');
  assert.match(sql,/UPDATE application_settings/);
  assert.match(sql,/version=version\+1/);
  assert.doesNotMatch(sql,/DELETE FROM application_settings/);
});

test('task state V2 pilot settings are persisted only for the selected tenant in the control-plane transaction', async () => {
  const queries = [];
  const repository = new PostgresPlatformRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    if (/SELECT settings,version FROM application_settings/.test(text)) {
      return { rowCount: 1, rows: [{ settings: {}, version: 4 }] };
    }
    return { rowCount: 1, rows: [] };
  }));
  const before = platformStore();
  before.settings = { platformOps: {} };
  before.settingsVersion = 3;
  before.settingsOwnerOrganizationId = 'platform_org';
  const after = structuredClone(before);
  after.settings.taskStateV2OrganizationCapabilityWhitelist = {
    org_a: ['bookkeeping_preparation']
  };
  after.settingsUpdatedBy = 'system_reviewer';
  after.taskStateV2PilotSettingsMutations = [{
    organizationId: 'org_a',
    capabilityId: 'bookkeeping_preparation',
    enabled: true
  }];

  await repository.persistControlPlane(before, after);

  const sql = queries.map((item) => item.text).join('\n');
  assert.match(sql, /BEGIN/);
  assert.match(sql, /pg_advisory_xact_lock/);
  assert.match(sql, /FOR UPDATE/);
  assert.match(sql, /UPDATE application_settings SET settings=\$1,version=version\+1/);
  assert.match(sql, /COMMIT/);
  assert.equal(
    queries.some((item) => item.values?.includes('org_a')),
    true
  );
  assert.equal(
    queries.some((item) => item.values?.includes('org_b')),
    false
  );
  const targetUpdate = queries.find((item) => (
    /UPDATE application_settings SET settings=\$1,version=version\+1/.test(item.text)
    && item.values?.includes('org_a')
  ));
  assert.deepEqual(
    JSON.parse(targetUpdate.values[0]).taskStateV2CapabilityWhitelist,
    ['bookkeeping_preparation']
  );
});

test('task state V2 pilot rollback clears only the matching tenant capability and keeps the transaction auditable', async () => {
  const queries = [];
  const repository = new PostgresPlatformRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    if (/SELECT settings,version FROM application_settings/.test(text)) {
      return {
        rowCount: 1,
        rows: [{
          settings: {
            taskStateV2CapabilityWhitelist: ['bookkeeping_preparation'],
            unrelatedSetting: 'keep'
          },
          version: 7
        }]
      };
    }
    return { rowCount: 1, rows: [] };
  }));
  const before = platformStore();
  before.settings = {
    platformOps: {},
    taskStateV2OrganizationCapabilityWhitelist: {
      org_a: ['bookkeeping_preparation']
    }
  };
  before.settingsVersion = 3;
  before.settingsOwnerOrganizationId = 'platform_org';
  const after = structuredClone(before);
  after.settings.taskStateV2OrganizationCapabilityWhitelist = {};
  after.settingsUpdatedBy = 'system_reviewer';
  after.taskStateV2PilotSettingsMutations = [{
    organizationId: 'org_a',
    capabilityId: 'bookkeeping_preparation',
    enabled: false
  }];

  await repository.persistControlPlane(before, after);

  const targetUpdate = queries.find((item) => (
    /UPDATE application_settings SET settings=\$1,version=version\+1/.test(item.text)
    && item.values?.includes('org_a')
  ));
  assert.deepEqual(JSON.parse(targetUpdate.values[0]), {
    taskStateV2CapabilityWhitelist: [],
    unrelatedSetting: 'keep'
  });
  assert.equal(queries.at(-1).text, 'COMMIT');
});

test('task state V2 pilot creates only the missing target settings row', async () => {
  const queries = [];
  const repository = new PostgresPlatformRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    if (/SELECT settings,version FROM application_settings/.test(text)) {
      return { rowCount: 0, rows: [] };
    }
    return { rowCount: 1, rows: [] };
  }));
  const before = platformStore();
  before.settings = { platformOps: {} };
  before.settingsVersion = 3;
  before.settingsOwnerOrganizationId = 'platform_org';
  const after = structuredClone(before);
  after.settings.taskStateV2OrganizationCapabilityWhitelist = {
    org_new_pilot: ['customer_service']
  };
  after.settingsUpdatedBy = 'system_reviewer';
  after.taskStateV2PilotSettingsMutations = [{
    organizationId: 'org_new_pilot',
    capabilityId: 'customer_service',
    enabled: true
  }];

  await repository.persistControlPlane(before, after);

  const targetInsert = queries.find((item) => (
    /INSERT INTO application_settings/.test(item.text)
    && item.values?.[0] === 'org_new_pilot'
  ));
  assert.deepEqual(JSON.parse(targetInsert.values[1]).taskStateV2CapabilityWhitelist, [
    'customer_service'
  ]);
  assert.equal(queries.at(-1).text, 'COMMIT');
});

test('platform inspection facts are restricted to one target tenant',async()=>{const queries=[];const repository=new PostgresPlatformRepository(fakePool(async(text,values)=>{queries.push({text,values});return{rows:[]};}));const store=platformStore();await repository.loadInspectionFacts(store,'org_target','ent_target');const sql=queries.map(item=>item.text).join('\n');assert.match(sql,/FROM tax_tasks/);assert.match(sql,/organization_id=\$1/);assert.equal(queries.filter(item=>/FROM (tax_tasks|tickets|business_objects|alerts|invoice_workflows|audit_logs)/.test(item.text)).every(item=>item.values[0]==='org_target'),true);});

test('platform knowledge inspection loads only governed metadata rows for one tenant and optional enterprise', async () => {
  const queries = [];
  const repository = new PostgresPlatformRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    if (/FROM formal_service_records/.test(text)) {
      return {
        rows: [{
          collection_key: 'knowledgeSources',
          payload_json: {
            knowledgeSourceId: 'knowledge_a',
            organizationId: 'org_target',
            enterpriseId: 'ent_target',
            title: 'sensitive title'
          }
        }]
      };
    }
    return { rows: [] };
  }));

  const result = await repository.loadInspectionFacts(platformStore(), 'org_target', 'ent_target', 'knowledge');

  const knowledgeQuery = queries.find((item) => /FROM formal_service_records/.test(item.text));
  assert.ok(knowledgeQuery);
  assert.match(knowledgeQuery.text, /organization_id=\$1/);
  assert.match(knowledgeQuery.text, /collection_key=ANY\(\$2::text\[\]\)/);
  assert.match(knowledgeQuery.text, /enterprise_id IS NULL OR enterprise_id=\$3/);
  assert.deepEqual(knowledgeQuery.values, [
    'org_target',
    ['knowledgeSources', 'knowledgeSourceVersions'],
    'ent_target'
  ]);
  assert.equal(result.knowledgeSources[0].knowledgeSourceId, 'knowledge_a');
  assert.equal(result.knowledgeSourceVersions.length, 0);
});

function platformStore() {
  return { organizations: [], users: [], platformPlans: [], tenantPlanBindings: [], tenantBranding: [], tenantAgentConfigs: [], platformBillingRecords: [], platformImportJobs: [], auditLogs: [] };
}

function t80TenantConfiguration(organizationId) {
  return {
    organizationId,
    version: 1,
    status: 'inherited',
    platformWorkflowVersionId: 't80-standard-workflows-v1.0.0',
    platformAgentConfigVersionId: 't80-default-agents-v1.0.0',
    workflowOverrides: {},
    agentOverrides: {},
    draft: null,
    activeRelease: null,
    releaseHistory: [],
    initializedAt: '2026-07-30T00:00:00.000Z',
    initializedBy: 'system_a',
    updatedAt: '2026-07-30T00:00:00.000Z'
  };
}

function t80InheritanceAudit(organizationId) {
  return {
    id: `audit_t80_${organizationId}`,
    organizationId,
    actorUserId: 'system_a',
    action: 't80:tenant_configuration:inherited',
    resourceType: 't80_tenant_configuration',
    resourceId: organizationId,
    result: 'success',
    details: {
      workflowVersionId: 't80-standard-workflows-v1.0.0',
      agentConfigVersionId: 't80-default-agents-v1.0.0',
      workflowCount: 8,
      agentCount: 8
    },
    createdAt: '2026-07-30T00:00:00.000Z'
  };
}

function fakePool(handler) { return { async connect() { return { query: handler, release() {} }; } }; }
