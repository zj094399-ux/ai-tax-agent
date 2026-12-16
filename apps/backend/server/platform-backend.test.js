import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import net from 'node:net';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { withLoginCaptcha } from '../tests/helpers/login-captcha.js';
import {
  bindPlanToTenant,
  getPlatformPolicies,
  getModelCostSummary,
  listImportJobs,
  listPlatformAuditLogs,
  setPlatformTenantStatus,
  submitModelCostRule,
  reviewModelCostRule,
  rollbackModelCostRule,
  updateTenantAgentConfig,
  upsertModelCostRules,
  upsertPlan,
  upsertPlatformPolicies
} from './platform/admin.js';
import { isDemoDataResetAvailable, performDemoDataReset } from './platform/demo-data-reset.js';
import { FIXED_AGENTS } from './agents/fixed-agent-registry.js';
import { createInitialStore, normalizeStore } from './logic.js';
import { platformGlobalKnowledgeHttpStatus } from './platform/global-knowledge-http.js';
import { buildTrustedAccessContext } from './security/access-context.js';
import { openFoundationDatabase } from './db/connection.js';
import { StructuredStoreRepository } from './repositories/structured-store-repository.js';

const passwords = {
  admin: 'AdminPlatformApiTest!',
  platform: 'PlatformAdminApiTest!'
};

test('production deployment removes the demo data reset capability', () => {
  assert.equal(isDemoDataResetAvailable({ NODE_ENV: 'production' }), false);
  assert.equal(isDemoDataResetAvailable({ PRODUCTION_READINESS_REQUIRED: 'true' }), false);
  assert.equal(isDemoDataResetAvailable({ ZHANGLING_DEPLOYMENT_TARGET: 'hongkong-gray' }), false);
  assert.equal(isDemoDataResetAvailable({ NODE_ENV: 'development' }), true);
});

test('model and search cost rules require source, independent approval, versions and reviewed rollback', () => {
  const store = createInitialStore();
  const operator = { actorUserId: 'platform_operator', organizationId: 'org_platform', roles: ['system_admin'] };
  const reviewer = { ...operator, actorUserId: 'platform_reviewer' };
  const drafted = upsertModelCostRules(store, operator, {
    rules: [{
      capabilityType: 'search',
      serviceKey: 'domestic-search',
      currency: 'CNY',
      unitPriceCents: 250,
      effectiveFrom: '2026-08-01T00:00:00.000Z',
      effectiveTo: '2026-09-01T00:00:00.000Z',
      sourceReference: '供应商报价单 2026-08'
    }]
  }).saved[0];
  assert.equal(drafted.status, 'draft');
  assert.equal(drafted.pricingUnit, 'per_1000_searches');
  const submitted = submitModelCostRule(store, operator, {
    ruleId: drafted.id,
    version: drafted.version
  }).rule;
  assert.throws(() => reviewModelCostRule(store, operator, {
    ruleId: submitted.id,
    version: submitted.version,
    decision: 'approve'
  }), /MODEL_COST_RULE_SELF_REVIEW_FORBIDDEN/);
  const published = reviewModelCostRule(store, reviewer, {
    ruleId: submitted.id,
    version: submitted.version,
    decision: 'approve',
    comment: '报价与有效期已核验'
  }).rule;
  assert.equal(published.status, 'published');
  assert.equal(published.reviewedBy, 'platform_reviewer');

  const rollback = rollbackModelCostRule(store, operator, { ruleId: published.id }).rule;
  assert.equal(rollback.status, 'pending_review');
  assert.equal(rollback.rollbackOfVersion, 1);
  assert.equal(rollback.version, 2);
  assert.throws(() => reviewModelCostRule(store, operator, {
    ruleId: rollback.id,
    version: rollback.version,
    decision: 'approve'
  }), /MODEL_COST_RULE_SELF_REVIEW_FORBIDDEN/);
  assert.equal(reviewModelCostRule(store, reviewer, {
    ruleId: rollback.id,
    version: rollback.version,
    decision: 'approve'
  }).rule.status, 'published');
});

test('T79 global knowledge governance errors have stable shared HTTP status semantics', () => {
  for (const code of [
    'INVALID_SOURCE_URI',
    'KNOWLEDGE_SEED_KEY_MISMATCH',
    'REQUIRED_ALLOWED_CAPABILITY_IDS'
  ]) {
    assert.equal(platformGlobalKnowledgeHttpStatus(code), 400, code);
  }
  for (const code of [
    'KNOWLEDGE_AUTHOR_REQUIRED',
    'KNOWLEDGE_SELF_REVIEW_FORBIDDEN',
    'KNOWLEDGE_REVIEWER_NOT_INDEPENDENT',
    'KNOWLEDGE_SELF_PUBLISH_FORBIDDEN'
  ]) {
    assert.equal(platformGlobalKnowledgeHttpStatus(code), 403, code);
  }
  for (const code of ['KNOWLEDGE_NOT_FOUND', 'KNOWLEDGE_VERSION_NOT_FOUND']) {
    assert.equal(platformGlobalKnowledgeHttpStatus(code), 404, code);
  }
  for (const code of [
    'KNOWLEDGE_SOURCE_NOT_VERIFIED',
    'KNOWLEDGE_SOURCE_REVIEW_OVERDUE',
    'KNOWLEDGE_SEED_KEY_CONFLICT',
    'KNOWLEDGE_SEED_KEY_IMMUTABLE',
    'KNOWLEDGE_PROFESSIONAL_REVIEW_NOT_ALLOWED',
    'KNOWLEDGE_VERSION_CONFLICT'
  ]) {
    assert.equal(platformGlobalKnowledgeHttpStatus(code), 409, code);
  }
  assert.equal(platformGlobalKnowledgeHttpStatus('UNEXPECTED_DATABASE_FAILURE'), null);
});

test('T79 global knowledge HTTP API returns business errors instead of 500', async () => {
  const fixture = await startServer();
  try {
    const initial = await login(fixture.baseUrl, 'platform', passwords.platform);
    const changed = await api(fixture.baseUrl, '/api/auth/change-password', {
      token: initial.token,
      body: {
        newPassword: 'KnowledgeHttpOwner2026',
        confirmPassword: 'KnowledgeHttpOwner2026'
      }
    });
    assert.equal(changed.response.status, 200);
    const platform = changed.body.user;

    const invalidSource = await api(fixture.baseUrl, '/api/platform/global-knowledge/drafts', {
      token: platform.token,
      body: globalKnowledgePayload({
        seedKey: 't79-v1:vat:http_invalid_source',
        topicCode: 'http_invalid_source',
        sourceUri: 'http://example.invalid/policy'
      })
    });
    assert.equal(invalidSource.response.status, 400);
    assert.equal(invalidSource.body.error, 'INVALID_SOURCE_URI');

    const missing = await api(fixture.baseUrl, '/api/platform/global-knowledge/update', {
      token: platform.token,
      body: { entryId: 'global_knowledge_missing', version: 1 }
    });
    assert.equal(missing.response.status, 404);
    assert.equal(missing.body.error, 'KNOWLEDGE_NOT_FOUND');

    const created = await api(fixture.baseUrl, '/api/platform/global-knowledge/drafts', {
      token: platform.token,
      body: globalKnowledgePayload()
    });
    assert.equal(created.response.status, 200);
    assert.equal(created.body.entry.status, 'draft');

    const duplicateSeed = await api(fixture.baseUrl, '/api/platform/global-knowledge/drafts', {
      token: platform.token,
      body: globalKnowledgePayload({ title: '重复稳定标识应被拒绝' })
    });
    assert.equal(duplicateSeed.response.status, 409);
    assert.equal(duplicateSeed.body.error, 'KNOWLEDGE_SEED_KEY_CONFLICT');

    const wrongVersion = await api(fixture.baseUrl, '/api/platform/global-knowledge/update', {
      token: platform.token,
      body: {
        entryId: created.body.entry.id,
        version: created.body.entry.version + 1,
        title: '错误版本不能覆盖当前知识'
      }
    });
    assert.equal(wrongVersion.response.status, 409);
    assert.equal(wrongVersion.body.error, 'KNOWLEDGE_VERSION_CONFLICT');

    const invalidReviewState = await api(
      fixture.baseUrl,
      '/api/platform/global-knowledge/professional-review',
      {
        token: platform.token,
        body: {
          entryId: created.body.entry.id,
          version: created.body.entry.version,
          approved: true,
          comment: '草稿状态不能进入专业审核。'
        }
      }
    );
    assert.equal(invalidReviewState.response.status, 409);
    assert.equal(invalidReviewState.body.error, 'KNOWLEDGE_PROFESSIONAL_REVIEW_NOT_ALLOWED');

    const submitted = await api(fixture.baseUrl, '/api/platform/global-knowledge/submit', {
      token: platform.token,
      body: {
        entryId: created.body.entry.id,
        version: created.body.entry.version
      }
    });
    assert.equal(submitted.response.status, 200);

    const selfReview = await api(
      fixture.baseUrl,
      '/api/platform/global-knowledge/professional-review',
      {
        token: platform.token,
        body: {
          entryId: created.body.entry.id,
          version: submitted.body.entry.version,
          approved: true,
          comment: '作者不得审核自己的知识。'
        }
      }
    );
    assert.equal(selfReview.response.status, 403);
    assert.equal(selfReview.body.error, 'KNOWLEDGE_SELF_REVIEW_FORBIDDEN');
  } finally {
    await fixture.stop();
  }
});

test('platform backend APIs are system_admin only and cover tenant plan branding agent billing import flows', async () => {
  const fixture = await startServer();
  try {
    const admin = await login(fixture.baseUrl, 'admin', passwords.admin);
    const denied = await api(fixture.baseUrl, '/api/platform/plans/list', {
      token: admin.token,
      body: {}
    });
    assert.equal(denied.response.status, 403);
    assert.equal(denied.body.error, 'PLATFORM_PERMISSION_DENIED');
    const deniedPilotReport = await api(fixture.baseUrl, '/api/platform/task-state-pilot/report', {
      token: admin.token,
      body: {
        organizationId: 'tenant_demo',
        capabilityId: 'bookkeeping_preparation'
      }
    });
    assert.equal(deniedPilotReport.response.status, 403);
    assert.equal(deniedPilotReport.body.error, 'PLATFORM_PERMISSION_DENIED');
    const deniedLogoUpload = await api(fixture.baseUrl, '/api/platform/branding/assets/upload', {
      token: admin.token,
      body: {
        organizationId: 'org_platform_test',
        name: 'logo.png',
        mimeType: 'image/png',
        contentBase64: tinyPngBase64()
      }
    });
    assert.equal(deniedLogoUpload.response.status, 403);
    assert.equal(deniedLogoUpload.body.error, 'PLATFORM_PERMISSION_DENIED');
    const deniedDemoReset = await api(fixture.baseUrl, '/api/platform/demo-data/reset', {
      token: admin.token,
      body: { execute: false }
    });
    assert.equal(deniedDemoReset.response.status, 403);
    assert.equal(deniedDemoReset.body.error, 'PLATFORM_PERMISSION_DENIED');
    for (const requestPath of [
      '/api/platform/global-knowledge/list',
      '/api/platform/global-knowledge/drafts',
      '/api/platform/global-knowledge/initialize-v1',
      '/api/platform/global-knowledge/update',
      '/api/platform/global-knowledge/new-version',
      '/api/platform/global-knowledge/submit',
      '/api/platform/global-knowledge/professional-review',
      '/api/platform/global-knowledge/independent-review',
      '/api/platform/global-knowledge/publish',
      '/api/platform/global-knowledge/rollback'
    ]) {
      const deniedGlobalKnowledge = await api(fixture.baseUrl, requestPath, {
        token: admin.token,
        body: {}
      });
      assert.equal(deniedGlobalKnowledge.response.status, 403, requestPath);
      assert.equal(deniedGlobalKnowledge.body.error, 'PLATFORM_PERMISSION_DENIED', requestPath);
    }
    const unauthenticatedGlobalKnowledge = await api(
      fixture.baseUrl,
      '/api/platform/global-knowledge/list',
      { body: {} }
    );
    assert.equal(unauthenticatedGlobalKnowledge.response.status, 401);
    assert.equal(unauthenticatedGlobalKnowledge.body.error, 'UNAUTHORIZED');

    const platformInitial = await login(fixture.baseUrl, 'platform', passwords.platform);
    const platformPasswordChange = await api(fixture.baseUrl, '/api/auth/change-password', {
      token: platformInitial.token,
      body: {
        newPassword: 'ReleaseOwnerSafe2026',
        confirmPassword: 'ReleaseOwnerSafe2026'
      }
    });
    assert.equal(platformPasswordChange.response.status, 200);
    const platform = platformPasswordChange.body.user;
    const globalKnowledgeAfterDeniedRequests = await api(
      fixture.baseUrl,
      '/api/platform/global-knowledge/list',
      { token: platform.token, body: {} }
    );
    assert.equal(globalKnowledgeAfterDeniedRequests.response.status, 200);
    assert.equal(globalKnowledgeAfterDeniedRequests.body.total, 0);
    const deniedAccountingRead = await api(fixture.baseUrl, '/api/accounting/account-books/list', {
      token: platform.token,
      body: {}
    });
    assert.equal(deniedAccountingRead.response.status, 403);
    assert.equal(deniedAccountingRead.body.error, 'PERMISSION_DENIED');
    const deniedAccountingWrite = await api(fixture.baseUrl, '/api/accounting/voucher-drafts/create', {
      token: platform.token,
      body: {}
    });
    assert.equal(deniedAccountingWrite.response.status, 403);
    assert.equal(deniedAccountingWrite.body.error, 'PERMISSION_DENIED');
    const deniedBusinessMutation = await api(fixture.baseUrl, '/api/operators', {
      token: platform.token,
      body: {
        username: 'platform_must_not_create_operator',
        name: '平台越权测试',
        position: 'accountant',
        initialPassword: 'PlatformDenied2026'
      }
    });
    assert.equal(deniedBusinessMutation.response.status, 403);
    assert.equal(deniedBusinessMutation.body.error, 'PERMISSION_DENIED');
    const demoResetPreview = await api(fixture.baseUrl, '/api/platform/demo-data/reset', {
      token: platform.token,
      body: { execute: false, period: '2026-06' }
    });
    assert.equal(demoResetPreview.response.status, 200);
    assert.equal(demoResetPreview.body.mode, 'dry-run');
    assert.equal(demoResetPreview.body.after.enterprises, 60);
    const demoResetMissingConfirm = await api(fixture.baseUrl, '/api/platform/demo-data/reset', {
      token: platform.token,
      body: { execute: true, period: '2026-06' }
    });
    assert.equal(demoResetMissingConfirm.response.status, 200);
    assert.equal(demoResetMissingConfirm.body.ok, false);
    assert.equal(demoResetMissingConfirm.body.error, 'DEMO_DATA_RESET_CONFIRMATION_REQUIRED');
    const selfDisable = await api(fixture.baseUrl, '/api/platform/tenants/status', {
      token: platform.token,
      body: {
        organizationId: 'tenant_demo',
        status: 'disabled'
      }
    });
    assert.equal(selfDisable.response.status, 409);
    assert.equal(selfDisable.body.error, 'PLATFORM_SYSTEM_ADMIN_TENANT_CANNOT_BE_DISABLED');

    const plan = await api(fixture.baseUrl, '/api/platform/plans/upsert', {
      token: platform.token,
      body: {
        id: 'plan_standard_test',
        name: '标准版',
        target: '中小型代账机构',
        enabledAgentIds: ['customer-agent', 'invoice-agent', 'bookkeeping-agent', 'risk-agent'],
        customerLimit: 100,
        monthlyPriceCents: 168000,
        aiCallQuotaMonthly: 120000
      }
    });
    assert.equal(plan.response.status, 200);
    assert.equal(plan.body.plan.enabledAgentIds.length, 4);
    assert.equal(plan.body.plan.aiCallQuotaMonthly, 120000);

    const tenant = await api(fixture.baseUrl, '/api/platform/tenants/upsert', {
      token: platform.token,
      body: {
        organizationId: 'org_platform_test',
        name: '虚构平台代账机构',
        planId: 'plan_standard_test'
      }
    });
    assert.equal(tenant.response.status, 200);
    assert.equal(tenant.body.tenant.plan.id, 'plan_standard_test');
    assert.equal(tenant.body.tenant.usage.customers, 0);

    const pilotReport = await api(fixture.baseUrl, '/api/platform/task-state-pilot/report', {
      token: platform.token,
      body: {
        organizationId: 'org_platform_test',
        capabilityId: 'bookkeeping_preparation'
      }
    });
    assert.equal(pilotReport.response.status, 200);
    assert.equal(pilotReport.body.productionEnablementAllowed, false);
    assert.equal(pilotReport.body.externalExecutionEnabled, false);
    assert.equal(pilotReport.body.accountingWriteEnabled, false);
    assert.equal(pilotReport.body.scope.organizationId, 'org_platform_test');
    assert.equal(pilotReport.body.summary.total, 0);
    assert.equal(
      pilotReport.body.blockers.some((item) => item.code === 'NO_COMPARISON_TASKS'),
      true
    );
    assert.equal(
      JSON.stringify(pilotReport.body).includes('enterprise_demo'),
      false
    );

    const unknownPilotOrganization = await api(
      fixture.baseUrl,
      '/api/platform/task-state-pilot/report',
      {
        token: platform.token,
        body: {
          organizationId: 'org_missing',
          capabilityId: 'bookkeeping_preparation'
        }
      }
    );
    assert.equal(unknownPilotOrganization.response.status, 400);
    assert.equal(
      unknownPilotOrganization.body.error,
      'TASK_STATE_PILOT_ORGANIZATION_NOT_FOUND'
    );

    const pilotRehearsal = await api(
      fixture.baseUrl,
      '/api/platform/task-state-pilot/rehearse',
      {
        token: platform.token,
        body: {
          organizationId: 'org_platform_test',
          capabilityId: 'bookkeeping_preparation'
        }
      }
    );
    assert.equal(pilotRehearsal.response.status, 200);
    assert.equal(pilotRehearsal.body.ok, true);
    assert.equal(pilotRehearsal.body.persisted, false);
    assert.equal(pilotRehearsal.body.externalApiCalled, false);
    assert.equal(pilotRehearsal.body.accountingWritePerformed, false);
    assert.equal(pilotRehearsal.body.productionEnablementAllowed, false);

    const tenantWithAdmin = await api(fixture.baseUrl, '/api/platform/tenants/upsert', {
      token: platform.token,
      body: {
        organizationId: 'org_platform_admin_test',
        name: '虚构新开通机构',
        planId: 'plan_standard_test',
        adminUsername: 'org_admin_t33',
        adminName: '新机构主管理员'
      }
    });
    assert.equal(tenantWithAdmin.response.status, 200);
    assert.match(tenantWithAdmin.body.tempPassword, /^[0-9]{6}$/);
    assert.equal(tenantWithAdmin.body.adminUser.username, 'org_admin_t33');
    assert.equal(tenantWithAdmin.body.adminUser.organizationId, 'org_platform_admin_test');
    assert.deepEqual(tenantWithAdmin.body.adminUser.roles, ['organization_owner', 'organization_admin', 'reviewer']);
    assert.equal(tenantWithAdmin.body.adminUser.mustChangePassword, false);
    assert.equal('passwordHash' in tenantWithAdmin.body.adminUser, false);

    const firstAdminLogin = await login(fixture.baseUrl, 'org_admin_t33', tenantWithAdmin.body.tempPassword);
    assert.equal(firstAdminLogin.mustChangePassword, false);
    assert.equal(firstAdminLogin.organizationId, 'org_platform_admin_test');
    const changedPassword = await api(fixture.baseUrl, '/api/auth/change-password', {
      token: firstAdminLogin.token,
      body: {
        newPassword: 'ChangedAdminPass2026',
        confirmPassword: 'ChangedAdminPass2026'
      }
    });
    assert.equal(changedPassword.response.status, 200);
    assert.equal(changedPassword.body.user.mustChangePassword, false);
    const oldPasswordLogin = await api(fixture.baseUrl, '/api/auth/login', {
      body: await withLoginCaptcha(fixture.baseUrl, {
        username: 'org_admin_t33',
        password: tenantWithAdmin.body.tempPassword
      })
    });
    assert.equal(oldPasswordLogin.response.status, 401);
    const secondAdminLogin = await login(fixture.baseUrl, 'org_admin_t33', 'ChangedAdminPass2026');
    assert.equal(secondAdminLogin.mustChangePassword, false);

    const directPasswordTenant = await api(fixture.baseUrl, '/api/platform/tenants/upsert', {
      token: platform.token,
      body: {
        organizationId: 'org_platform_direct_password',
        name: '直接设置密码机构',
        planId: 'plan_standard_test',
        adminUsername: 'direct_password_admin',
        adminName: '直接登录管理员',
        adminInitialPassword: 'AgencyAdmin123'
      }
    });
    assert.equal(directPasswordTenant.response.status, 200);
    assert.equal(directPasswordTenant.body.ok, true);
    assert.equal(directPasswordTenant.body.adminUser.mustChangePassword, false);
    assert.equal('tempPassword' in directPasswordTenant.body, false);
    assert.equal('initialPassword' in directPasswordTenant.body, false);
    const directPasswordLogin = await login(fixture.baseUrl, 'direct_password_admin', 'AgencyAdmin123');
    assert.equal(directPasswordLogin.mustChangePassword, false);
    assert.equal(directPasswordLogin.organizationId, 'org_platform_direct_password');

    const duplicateAdmin = await api(fixture.baseUrl, '/api/platform/tenants/upsert', {
      token: platform.token,
      body: {
        organizationId: 'org_platform_duplicate_admin',
        name: '重复账号测试机构',
        adminUsername: 'org_admin_t33',
        adminName: '重复账号'
      }
    });
    assert.equal(duplicateAdmin.response.status, 200);
    assert.equal(duplicateAdmin.body.ok, false);
    assert.equal(duplicateAdmin.body.error, '登录账号已存在');

    const branding = await api(fixture.baseUrl, '/api/platform/branding/upsert', {
      token: platform.token,
      body: {
        organizationId: 'org_platform_test',
        botName: '星澜小账',
        logoUrl: 'https://assets.example.test/private/logo-secret-value.png',
        themeColor: '#06B6D4',
        welcomeMessage: '您好，我是星澜小账'
      }
    });
    assert.equal(branding.response.status, 200);
    assert.equal(branding.body.branding.botName, '星澜小账');
    assert.equal(branding.body.branding.hasLogo, true);
    assert.notEqual(
      branding.body.branding.logoAssetRefMasked,
      'https://assets.example.test/private/logo-secret-value.png'
    );

    const logoUpload = await api(fixture.baseUrl, '/api/platform/branding/assets/upload', {
      token: platform.token,
      body: {
        organizationId: 'org_platform_test',
        name: 'logo.png',
        mimeType: 'image/png',
        contentBase64: tinyPngBase64()
      }
    });
    assert.equal(logoUpload.response.status, 200);
    assert.match(logoUpload.body.asset.logoAssetRef, /^brand_asset:\/\/org_platform_test\/brand_asset_[a-f0-9-]+\.png$/);
    assert.match(logoUpload.body.asset.logoAssetUrl, /^\/api\/platform\/branding\/assets\/org_platform_test\/brand_asset_[a-f0-9-]+\.png$/);
    assert.equal(logoUpload.body.asset.mimeType, 'image/png');
    assert.equal(typeof logoUpload.body.asset.size, 'number');

    const spoofLogo = await api(fixture.baseUrl, '/api/platform/branding/assets/upload', {
      token: platform.token,
      body: {
        organizationId: 'org_platform_test',
        name: 'logo.png',
        mimeType: 'image/png',
        contentBase64: Buffer.from('<svg><script>alert(1)</script></svg>').toString('base64')
      }
    });
    assert.equal(spoofLogo.response.status, 400);
    assert.equal(spoofLogo.body.error, 'BRAND_ASSET_CONTENT_INVALID');

    const brandedLogo = await api(fixture.baseUrl, '/api/platform/branding/upsert', {
      token: platform.token,
      body: {
        organizationId: 'org_platform_test',
        botName: '星澜小账',
        logoAssetRef: logoUpload.body.asset.logoAssetRef,
        themeColor: '#06B6D4',
        welcomeMessage: '您好，我是星澜小账'
      }
    });
    assert.equal(brandedLogo.response.status, 200);
    assert.equal(brandedLogo.body.branding.hasLogo, true);
    assert.equal(brandedLogo.body.branding.logoAssetUrl, logoUpload.body.asset.logoAssetUrl);
    const logoResponse = await fetch(`${fixture.baseUrl}${logoUpload.body.asset.logoAssetUrl}`);
    assert.equal(logoResponse.status, 200);
    assert.equal(logoResponse.headers.get('content-type'), 'image/png');
    const logoBytes = new Uint8Array(await logoResponse.arrayBuffer());
    assert.deepEqual([...logoBytes.slice(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

    const agents = await api(fixture.baseUrl, '/api/platform/agent-configs/update', {
      token: platform.token,
      body: {
        organizationId: 'org_platform_test',
        agentId: 'risk-agent',
        enabled: true,
        model: 'deepseek-v3',
        workflow: '指标扫描 -> 风险识别 -> 预警登记',
        knowledgeBaseIds: ['kb_risk_policy']
      }
    });
    assert.equal(agents.response.status, 200);
    assert.equal(agents.body.agent.model, 'deepseek-v3');
    assert.deepEqual(agents.body.agent.knowledgeBaseIds, ['kb_risk_policy']);
    assert.equal(agents.body.agent.knowledgeBaseReindexRequired, true);
    const planDeniedAgent = await api(fixture.baseUrl, '/api/platform/agent-configs/update', {
      token: platform.token,
      body: {
        organizationId: 'org_platform_test',
        agentId: 'tax-filing-agent',
        enabled: true
      }
    });
    assert.equal(planDeniedAgent.response.status, 400);
    assert.equal(planDeniedAgent.body.error, 'AGENT_PLAN_NOT_ALLOWED');

    const policies = await api(fixture.baseUrl, '/api/platform/policies/upsert', {
      token: platform.token,
      body: {
        globalPolicies: {
          manualApprovalRequired: { enabled: false },
          groundedAnswerRequired: { enabled: false }
        },
        aiConstitutionRules: [{
          title: '答复必须引用依据',
          content: '回答财税问题时必须说明依据来源，无法确认时转人工。',
          status: 'active'
        }]
      }
    });
    assert.equal(policies.response.status, 200);
    assert.equal(policies.body.policies.globalPolicies.manualApprovalRequired.enabled, true);
    assert.equal(policies.body.policies.globalPolicies.manualApprovalRequired.locked, true);
    assert.equal(policies.body.policies.globalPolicies.groundedAnswerRequired.enabled, false);
    assert.equal(policies.body.policies.aiConstitutionRules[0].version, 1);
    const ruleId = policies.body.policies.aiConstitutionRules[0].id;
    const nextPolicies = await api(fixture.baseUrl, '/api/platform/policies/upsert', {
      token: platform.token,
      body: {
        aiConstitutionRules: [{
          id: ruleId,
          title: '答复必须引用依据',
          content: '回答财税问题时必须引用知识库或任务上下文，无法确认时转人工。',
          status: 'disabled'
        }]
      }
    });
    assert.equal(nextPolicies.response.status, 200);
    const updatedRule = nextPolicies.body.policies.aiConstitutionRules.find((rule) => rule.id === ruleId);
    assert.equal(updatedRule.status, 'disabled');
    assert.equal(updatedRule.version, 2);

    const invoice = await api(fixture.baseUrl, '/api/platform/billing/invoices/upsert', {
      token: platform.token,
      body: {
        organizationId: 'org_platform_test',
        periodMonth: '2026-06',
        amountCents: 168000,
        status: 'paid',
        paidAt: '2026-06-20T00:00:00.000Z'
      }
    });
    assert.equal(invoice.response.status, 200);
    assert.equal(invoice.body.invoice.status, 'paid');

    const billing = await api(fixture.baseUrl, '/api/platform/billing/summary', {
      token: platform.token,
      body: { periodMonth: '2026-06' }
    });
    assert.equal(billing.response.status, 200);
    assert.equal(billing.body.summary.paidCents, 168000);

    const importJob = await api(fixture.baseUrl, '/api/platform/imports/create', {
      token: platform.token,
      body: {
        organizationId: 'org_platform_test',
        connector: 'yunzhangfang',
        importType: 'vouchers',
        payload: { voucherCount: 12, containsRawFinancialData: true }
      }
    });
    assert.equal(importJob.response.status, 200);
    assert.equal(importJob.body.job.status, 'reserved');
    assert.equal(importJob.body.connector.status, 'reserved');

    const importList = await api(fixture.baseUrl, '/api/platform/imports/list', {
      token: platform.token,
      body: { page: 1, pageSize: 10, detailId: importJob.body.job.id }
    });
    assert.equal(importList.response.status, 200);
    assert.equal(importList.body.page, 1);
    assert.equal(importList.body.pageSize, 10);
    assert.equal(importList.body.total >= 1, true);
    assert.equal(importList.body.detail.id, importJob.body.job.id);

    const costRules = await api(fixture.baseUrl, '/api/platform/model-cost/rules/upsert', {
      token: platform.token,
      body: {
        rules: [{
          model: 'deepseek-v3',
          inputPricePerMillionTokenCents: 100000,
          outputPricePerMillionTokenCents: 200000,
          cacheHitDiscountRatio: 0.5,
          effectiveAt: '2026-06-01',
          sourceReference: '测试报价单',
          status: 'active'
        }]
      }
    });
    assert.equal(costRules.response.status, 200);
    assert.equal(costRules.body.rules[0].model, 'deepseek-v3');

    const costSummary = await api(fixture.baseUrl, '/api/platform/model-cost/summary', {
      token: platform.token,
      body: { periodMonth: '2026-06' }
    });
    assert.equal(costSummary.response.status, 200);
    assert.equal(costSummary.body.costRules.some((rule) => rule.model === 'deepseek-v3'), true);
    assert.equal(costSummary.body.configuredModels.includes('deepseek-v3'), true);

    const governedKnowledge = await api(fixture.baseUrl, '/api/knowledge-governance/sources', {
      token: admin.token,
      body: {
        sourceType: 'organization_sop',
        scope: 'tenant',
        knowledgeLayer: 'organization_policy',
        region: '中国大陆',
        taxTypes: ['增值税'],
        industries: ['现代服务业'],
        enterpriseTypes: ['小规模纳税人'],
        responsibleUserId: 'user_admin',
        reviewerUserId: 'user_service',
        sensitivity: 'sensitive',
        allowedCapabilityIds: ['material_management'],
        humanConfirmationRequired: ['客户授权范围不明确'],
        category: '资料管理',
        title: '机构敏感制度标题不应向平台显示',
        summary: '机构敏感制度正文不应向平台显示',
        sourceUri: 'internal://sensitive-source'
      }
    });
    assert.equal(governedKnowledge.response.status, 200);
    const deniedDirectKnowledge = await api(fixture.baseUrl, '/api/knowledge-governance/list', {
      token: platform.token,
      body: {}
    });
    assert.equal(deniedDirectKnowledge.response.status, 403);

    const deniedInspection = await api(fixture.baseUrl, '/api/platform/inspections/start', {
      token: admin.token,
      body: {
        organizationId: 'org_platform_test',
        targetProjection: 'org_admin',
        reason: '核查机构配置异常'
      }
    });
    assert.equal(deniedInspection.response.status, 403);
    assert.equal(deniedInspection.body.error, 'PLATFORM_PERMISSION_DENIED');

    const missingCustomer = await api(fixture.baseUrl, '/api/platform/inspections/start', {
      token: platform.token,
      body: {
        organizationId: 'org_platform_test',
        targetProjection: 'customer',
        reason: '核查客户服务进度'
      }
    });
    assert.equal(missingCustomer.response.status, 400);
    assert.equal(missingCustomer.body.error, 'PLATFORM_INSPECTION_ENTERPRISE_REQUIRED');

    const overlongReason = await api(fixture.baseUrl, '/api/platform/inspections/start', {
      token: platform.token,
      body: {
        organizationId: 'tenant_demo',
        targetProjection: 'org_admin',
        reason: '超'.repeat(161)
      }
    });
    assert.equal(overlongReason.response.status, 400);
    assert.equal(overlongReason.body.error, 'PLATFORM_INSPECTION_REASON_INVALID');

    const platformTenantInspection = await api(fixture.baseUrl, '/api/platform/inspections/start', {
      token: platform.token,
      body: {
        organizationId: 'tenant_demo',
        targetProjection: 'org_admin',
        reason: '核查平台所属机构经营界面'
      }
    });
    assert.equal(platformTenantInspection.response.status, 200);
    assert.equal(platformTenantInspection.body.inspection.snapshot.users.some(
      (item) => item.roles?.includes('system_admin')
    ), false);
    assert.equal(platformTenantInspection.body.inspection.snapshot.enterprises[0].responsibleUserName, '服务顾问');
    assert.deepEqual(platformTenantInspection.body.inspection.snapshot.sessions, []);
    assert.deepEqual(platformTenantInspection.body.inspection.snapshot.knowledgeRecords, []);
    await api(fixture.baseUrl, '/api/platform/inspections/end', {
      token: platform.token,
      body: { inspectionId: platformTenantInspection.body.inspection.id }
    });

    const knowledgeInspection = await api(fixture.baseUrl, '/api/platform/inspections/start', {
      token: platform.token,
      body: {
        organizationId: 'tenant_demo',
        targetProjection: 'knowledge',
        reason: '核查机构知识发布范围异常'
      }
    });
    assert.equal(knowledgeInspection.response.status, 200);
    assert.equal(knowledgeInspection.body.inspection.targetProjection, 'knowledge');
    assert.equal(knowledgeInspection.body.inspection.readOnly, true);
    assert.equal(knowledgeInspection.body.inspection.snapshot.knowledgeRecords.length >= 1, true);
    assert.equal(knowledgeInspection.body.inspection.snapshot.knowledgeRecords.every(
      (item) => item.organizationId === 'tenant_demo'
    ), true);
    const knowledgeDurationMs = new Date(knowledgeInspection.body.inspection.expiresAt).getTime()
      - new Date(knowledgeInspection.body.inspection.startedAt).getTime();
    assert.equal(knowledgeDurationMs > 0 && knowledgeDurationMs <= 15 * 60 * 1000, true);
    const serializedKnowledgeInspection = JSON.stringify(knowledgeInspection.body.inspection.snapshot.knowledgeRecords);
    for (const forbidden of [
      '机构敏感制度标题不应向平台显示',
      '机构敏感制度正文不应向平台显示',
      'internal://sensitive-source',
      'responsibleUserId',
      'reviewerUserId',
      'humanConfirmationRequired',
      '"summary"',
      '"sourceUri"',
      '"title"'
    ]) {
      assert.equal(serializedKnowledgeInspection.includes(forbidden), false);
    }
    assert.deepEqual(knowledgeInspection.body.inspection.snapshot.auditLogs, []);
    const endedKnowledgeInspection = await api(fixture.baseUrl, '/api/platform/inspections/end', {
      token: platform.token,
      body: { inspectionId: knowledgeInspection.body.inspection.id }
    });
    assert.equal(endedKnowledgeInspection.response.status, 200);
    const endedKnowledgeInspectionRead = await api(fixture.baseUrl, '/api/platform/inspections/get', {
      token: platform.token,
      body: { inspectionId: knowledgeInspection.body.inspection.id }
    });
    assert.equal(endedKnowledgeInspectionRead.response.status, 404);

    const customerInspection = await api(fixture.baseUrl, '/api/platform/inspections/start', {
      token: platform.token,
      body: {
        organizationId: 'tenant_demo',
        enterpriseId: 'enterprise_demo',
        targetProjection: 'customer',
        reason: '核查客户服务进度'
      }
    });
    assert.equal(customerInspection.response.status, 200);
    assert.equal(customerInspection.body.inspection.snapshot.users.every(
      (item) => item.enterpriseId === 'enterprise_demo'
    ), true);
    assert.deepEqual(customerInspection.body.inspection.snapshot.agentConfigs, []);
    assert.deepEqual(customerInspection.body.inspection.snapshot.auditLogs, []);
    assert.deepEqual(customerInspection.body.inspection.snapshot.sessions, []);
    assert.equal(JSON.stringify(customerInspection.body.inspection.snapshot).includes('customerUserId'), false);
    await api(fixture.baseUrl, '/api/platform/inspections/end', {
      token: platform.token,
      body: { inspectionId: customerInspection.body.inspection.id }
    });

    const inspection = await api(fixture.baseUrl, '/api/platform/inspections/start', {
      token: platform.token,
      body: {
        organizationId: 'org_platform_test',
        targetProjection: 'org_admin',
        reason: '核查机构配置异常'
      }
    });
    assert.equal(inspection.response.status, 200);
    assert.equal(inspection.body.inspection.readOnly, true);
    assert.equal(inspection.body.inspection.organization.id, 'org_platform_test');
    assert.equal(inspection.body.inspection.targetProjection, 'org_admin');
    assert.equal(inspection.body.inspection.snapshot.enterprises.every(
      (item) => item.organizationId === 'org_platform_test'
    ), true);
    assert.equal(inspection.body.inspection.snapshot.users.every(
      (item) => item.organizationId === 'org_platform_test'
    ), true);

    const loadedInspection = await api(fixture.baseUrl, '/api/platform/inspections/get', {
      token: platform.token,
      body: { inspectionId: inspection.body.inspection.id }
    });
    assert.equal(loadedInspection.response.status, 200);
    assert.equal(loadedInspection.body.inspection.id, inspection.body.inspection.id);

    const secondPlatformSession = await login(fixture.baseUrl, 'platform', 'ReleaseOwnerSafe2026');
    const deniedOtherSession = await api(fixture.baseUrl, '/api/platform/inspections/get', {
      token: secondPlatformSession.token,
      body: { inspectionId: inspection.body.inspection.id }
    });
    assert.equal(deniedOtherSession.response.status, 404);
    assert.equal(deniedOtherSession.body.error, 'PLATFORM_INSPECTION_NOT_FOUND');

    const endedInspection = await api(fixture.baseUrl, '/api/platform/inspections/end', {
      token: platform.token,
      body: { inspectionId: inspection.body.inspection.id }
    });
    assert.equal(endedInspection.response.status, 200);
    assert.equal(endedInspection.body.ok, true);
    const endedInspectionRead = await api(fixture.baseUrl, '/api/platform/inspections/get', {
      token: platform.token,
      body: { inspectionId: inspection.body.inspection.id }
    });
    assert.equal(endedInspectionRead.response.status, 404);

    const platformAudit = await api(fixture.baseUrl, '/api/platform/audit/list', {
      token: platform.token,
      body: { page: 1, pageSize: 50 }
    });
    assert.equal(platformAudit.response.status, 200);
    assert.equal(platformAudit.body.pageSize, 50);
    assert.equal(platformAudit.body.items.length > 0, true);
    assert.equal('requestId' in platformAudit.body.items[0], true);
    assert.equal(JSON.stringify(platformAudit.body.items).includes(tenantWithAdmin.body.tempPassword), false);
    assert.equal(platformAudit.body.items.some((item) => item.action === 'platform:inspection_started'), true);
    assert.equal(platformAudit.body.items.some((item) => item.action === 'platform:inspection_ended'), true);
    assert.equal(platformAudit.body.items.some((item) => item.action === 'platform:task_state_pilot:report'), true);
    assert.equal(platformAudit.body.items.some((item) => item.action === 'platform:task_state_pilot:rehearse'), true);
    const pilotAudit = platformAudit.body.items.find(
      (item) => item.action === 'platform:task_state_pilot:report'
    );
    const pilotAuditDetail = await api(fixture.baseUrl, '/api/platform/audit/list', {
      token: platform.token,
      body: { page: 1, pageSize: 10, detailId: pilotAudit.id }
    });
    assert.equal(pilotAuditDetail.response.status, 200);
    assert.deepEqual(Object.keys(pilotAuditDetail.body.detail.detail).sort(), [
      'blockerCount',
      'capabilityId',
      'organizationId',
      'readyForInternalRehearsal',
      'total'
    ]);
    assert.equal(platformAudit.body.items.some((item) => {
      return item.action === 'platform:inspection_started' && item.organizationId === 'org_platform_test';
    }), true);

    const audit = await api(fixture.baseUrl, '/api/audit-logs/list', {
      token: platform.token,
      body: {}
    });
    assert.equal(audit.response.status, 200);
    assert.equal(audit.body.items.some((log) => log.action === 'platform:tenants:list'), false);
    const listed = await api(fixture.baseUrl, '/api/platform/tenants/list', {
      token: platform.token,
      body: { organizationId: 'org_platform_test' }
    });
    assert.equal(listed.response.status, 200);
    const auditAfterList = await api(fixture.baseUrl, '/api/audit-logs/list', {
      token: platform.token,
      body: {}
    });
    assert.equal(auditAfterList.body.items.some((log) => log.action === 'platform:tenants:list'), true);
    assert.equal(auditAfterList.body.items.some((log) => log.action === 'platform:policies:upsert'), true);
    assert.equal(JSON.stringify(auditAfterList.body.items).includes(tenantWithAdmin.body.tempPassword), false);

    const beforeWeakPassword = await api(fixture.baseUrl, '/api/platform/tenants/list', {
      token: platform.token,
      body: {}
    });
    for (const [organizationId, adminUsername, adminInitialPassword] of [
      ['org_platform_weak_letters', 'weak_letters_admin', 'abcdefghij'],
      ['org_platform_weak_digits', 'weak_digits_admin', '1234567890']
    ]) {
      const rejected = await api(fixture.baseUrl, '/api/platform/tenants/upsert', {
        token: platform.token,
        body: {
          organizationId,
          name: '弱密码机构不应创建',
          adminUsername,
          adminName: '弱密码管理员',
          adminInitialPassword
        }
      });
      assert.equal(rejected.response.status, 200);
      assert.equal(rejected.body.ok, false);
      assert.equal(rejected.body.error, '密码需同时包含字母和数字');
    }
    const afterWeakPassword = await api(fixture.baseUrl, '/api/platform/tenants/list', {
      token: platform.token,
      body: {}
    });
    assert.equal(afterWeakPassword.body.tenants.length, beforeWeakPassword.body.tenants.length);
    assert.equal(afterWeakPassword.body.tenants.some((item) => item.id === 'org_platform_weak_letters'), false);
    assert.equal(afterWeakPassword.body.tenants.some((item) => item.id === 'org_platform_weak_digits'), false);
  } finally {
    await fixture.stop();
  }
});

test('platform policy core enforces locked approval policy and marks knowledge-base reindex', () => {
  const store = createInitialStore();
  const actor = store.users.find((user) => user.id === 'user_admin');
  actor.roles = ['system_admin'];
  const context = buildTrustedAccessContext(store, actor);
  upsertPlan(store, context, {
    id: 'plan_t35_core',
    name: 'T35 核心套餐',
    enabledAgentIds: ['customer-agent', 'risk-agent'],
    monthlyPriceCents: 9900,
    aiCallQuotaMonthly: 5000
  });
  assert.equal(store.platformPlans.find((plan) => plan.id === 'plan_t35_core').aiCallQuotaMonthly, 5000);
  bindPlanToTenant(store, context, {
    organizationId: 'tenant_demo',
    planId: 'plan_t35_core'
  });
  assert.throws(() => updateTenantAgentConfig(store, context, {
    organizationId: 'tenant_demo',
    agentId: 'invoice-agent',
    enabled: true
  }), /AGENT_PLAN_NOT_ALLOWED/);

  const agent = updateTenantAgentConfig(store, context, {
    organizationId: 'tenant_demo',
    agentId: 'risk-agent',
    enabled: true,
    model: 'deepseek-v3',
    workflow: '指标扫描 -> 风险识别 -> 人工复核',
    knowledgeBaseIds: ['kb_policy_t35']
  });
  assert.equal(agent.agent.knowledgeBaseReindexRequired, true);
  assert.equal(agent.agent.allowedByPlan, true);

  const saved = upsertPlatformPolicies(store, context, {
    globalPolicies: {
      manualApprovalRequired: { enabled: false },
      groundedAnswerRequired: { enabled: false }
    },
    aiConstitutionRules: [{
      title: 'AI 宪法测试',
      content: '不得编造政策依据。',
      status: 'active'
    }]
  });
  assert.equal(saved.policies.globalPolicies.manualApprovalRequired.enabled, true);
  assert.equal(saved.policies.globalPolicies.manualApprovalRequired.locked, true);
  assert.equal(saved.policies.globalPolicies.groundedAnswerRequired.enabled, false);
  assert.equal(saved.policies.aiConstitutionRules[0].version, 1);
  assert.equal(getPlatformPolicies(store, context).policies.aiConstitutionRules.length, 1);
  assert.equal(store.auditLogs.some((log) => log.action === 'platform:policies:upsert'), true);
});

test('platform model cost summary aggregates existing efficiency ai_cost events by tenant and model', () => {
  const store = createInitialStore();
  const actor = store.users.find((user) => user.id === 'user_admin');
  actor.roles = ['system_admin'];
  const context = buildTrustedAccessContext(store, actor);
  store.efficiencyEvents.push(
    {
      id: 'eff_ai_1',
      organizationId: 'tenant_demo',
      tenantId: 'tenant_demo',
      eventType: 'ai_cost',
      aiProvider: 'deepseek',
      aiModel: 'deepseek-v3',
      promptTokens: 100,
      completionTokens: 50,
      totalTokens: 150,
      estimatedCostCents: 42,
      payload: { cacheHit: true },
      occurredAt: '2026-06-10T00:00:00.000Z'
    },
    {
      id: 'eff_ai_2',
      organizationId: 'tenant_demo',
      tenantId: 'tenant_demo',
      eventType: 'ai_cost',
      aiProvider: 'deepseek',
      aiModel: 'deepseek-v3',
      promptTokens: 20,
      completionTokens: 10,
      totalTokens: 30,
      estimatedCostCents: 8,
      payload: {},
      occurredAt: '2026-06-11T00:00:00.000Z'
    }
  );
  upsertPlan(store, context, {
    id: 'plan_cost_test',
    name: '成本测试套餐',
    enabledAgentIds: ['customer-agent'],
    monthlyPriceCents: 9900
  });
  const rules = upsertModelCostRules(store, context, {
    rules: [{
      model: 'deepseek-v3',
      inputPricePerMillionTokenCents: 100000,
      outputPricePerMillionTokenCents: 200000,
      cacheHitDiscountRatio: 0.5,
      effectiveAt: '2026-06-01',
      sourceReference: 'DeepSeek 公开报价',
      status: 'active'
    }]
  });
  assert.equal(rules.rules[0].model, 'deepseek-v3');
  const submitted = submitModelCostRule(store, context, {
    ruleId: rules.saved[0].id,
    version: rules.saved[0].version
  }).rule;
  reviewModelCostRule(store, { ...context, actorUserId: 'independent_cost_reviewer' }, {
    ruleId: submitted.id,
    version: submitted.version,
    decision: 'approve'
  });

  const summary = getModelCostSummary(store, context, { periodMonth: '2026-06' });
  assert.equal(summary.summary.callCount, 2);
  assert.equal(summary.summary.recordedCostCents, 50);
  assert.equal(summary.summary.estimatedCostCents, 14);
  assert.equal(summary.summary.cacheHitRate, 0.5);
  assert.equal(summary.tenants[0].estimatedCostCents, 14);
  assert.equal(summary.models[0].model, 'deepseek:deepseek-v3');
  assert.equal(summary.models[0].estimatedCostCents, 14);
  assert.equal(summary.configuredModels.includes('deepseek-v3'), true);
  assert.equal(summary.costRules[0].inputPricePerMillionTokenCents, 100000);
});

test('platform import and audit lists use backend pagination with details', () => {
  const store = createInitialStore();
  const actor = store.users.find((user) => user.id === 'user_admin');
  actor.roles = ['system_admin'];
  const context = buildTrustedAccessContext(store, actor);
  store.platformImportJobs = Array.from({ length: 12 }, (_, index) => ({
    id: `import_t36_${index + 1}`,
    organizationId: 'tenant_demo',
    connectorId: 'manual_file',
    importType: 'customers',
    status: index === 0 ? 'completed' : 'queued',
    payloadSummary: { customerCount: index + 1 },
    createdAt: `2026-06-${String(index + 1).padStart(2, '0')}T00:00:00.000Z`,
    createdBy: actor.id
  }));
  store.auditLogs.push(
    {
      id: 'audit_t36_1',
      actorUserId: actor.id,
      action: 'platform:test:update',
      resourceType: 'platform_test',
      resourceId: 'one',
      result: 'success',
      details: JSON.stringify({ beforeSummary: { status: 'old' }, afterSummary: { status: 'new' } }),
      requestId: 'req_t36_1',
      createdAt: '2026-06-20T00:00:00.000Z'
    },
    {
      id: 'audit_t36_2',
      actorUserId: actor.id,
      action: 'platform:test:read',
      resourceType: 'platform_test',
      resourceId: 'two',
      result: 'success',
      details: JSON.stringify({ count: 2 }),
      requestId: 'req_t36_2',
      createdAt: '2026-06-21T00:00:00.000Z'
    }
  );

  const imports = listImportJobs(store, context, { page: 2, pageSize: 10, detailId: 'import_t36_12' });
  assert.equal(imports.page, 2);
  assert.equal(imports.pageSize, 10);
  assert.equal(imports.total, 12);
  assert.equal(imports.jobs.length, 2);
  assert.equal(imports.detail.id, 'import_t36_12');
  assert.throws(() => listImportJobs(store, context, { page: 1, pageSize: 11 }), /PLATFORM_PAGE_SIZE_INVALID/);

  const audit = listPlatformAuditLogs(store, context, { page: 1, pageSize: 10, detailId: 'audit_t36_1' });
  assert.equal(audit.page, 1);
  assert.equal(audit.items.length >= 2, true);
  assert.equal(audit.detail.id, 'audit_t36_1');
  assert.equal(audit.detail.requestId, 'req_t36_1');
  assert.deepEqual(audit.detail.beforeSummary, { status: 'old' });
  assert.deepEqual(audit.detail.afterSummary, { status: 'new' });
});

test('platform demo reset previews safely and executes two-agency validation dataset', async () => {
  const store = createInitialStore();
  store.organizations.push({
    id: 'org_old_demo_audit',
    name: '旧演示审计机构',
    status: 'active',
    createdAt: '2026-06-30T00:00:00.000Z',
    updatedAt: '2026-06-30T00:00:00.000Z'
  });
  store.auditLogs.push({
    id: 'audit_old_demo_data_reset',
    organizationId: 'org_old_demo_audit',
    enterpriseId: '',
    actorUserId: 'user_service',
    action: 'demo_data:old_run',
    resourceType: 'demo_dataset',
    resourceId: 'old_dataset',
    result: 'success',
    detail: JSON.stringify({ stale: true }),
    createdAt: '2026-06-30T00:00:00.000Z'
  });
  store.taxTasks.push({
    id: 'tax_task_old_manual_evidence',
    organizationId: 'tenant_demo',
    enterpriseId: 'enterprise_demo',
    type: 'tax',
    title: '旧申报人工执行任务',
    summary: '旧演示数据',
    status: 'completed_with_evidence',
    statusLabel: '已回执',
    source: 'test',
    sourceMessage: 'test',
    createdBy: 'user_service',
    reviewedBy: 'user_service',
    reviewedAt: '2026-06-30T00:00:00.000Z',
    idempotencyKey: 'old:manual:evidence',
    version: 1,
    createdAt: '2026-06-30T00:00:00.000Z',
    updatedAt: '2026-06-30T00:00:00.000Z'
  });
  store.executionEvidenceRecords.push({
    id: 'execution_evidence_old_demo',
    organizationId: 'tenant_demo',
    enterpriseId: 'enterprise_demo',
    taskId: 'tax_task_old_manual_evidence',
    businessType: 'tax_filing',
    businessId: 'business_old_manual_evidence',
    executionMode: 'manual_external',
    externalSystem: 'etax',
    externalTaskId: 'old-demo-receipt',
    businessResult: 'succeeded',
    legalEffect: true,
    receiptSummary: {
      declaration_type: 'vat',
      period: '2026-06',
      acceptance_number: 'DEMO-OLD-20260630',
      declared_amount_cents: 128000,
      payment_status: 'paid',
      acceptedAt: '2026-06-30T00:00:00.000Z'
    },
    receiptFileRefs: ['oss://receipts/old-demo.pdf'],
    operatorUserId: 'user_service',
    executedAt: '2026-06-30T00:00:00.000Z',
    reviewerUserId: 'user_admin',
    reviewedAt: '2026-06-30T00:00:00.000Z',
    reviewStatus: 'approved',
    failureReason: '',
    idempotencyKey: 'old:manual:evidence',
    version: 1,
    createdAt: '2026-06-30T00:00:00.000Z',
    updatedAt: '2026-06-30T00:00:00.000Z'
  });
  store.businessCases.push({
    id: 'business_case_old_demo',
    organizationId: 'tenant_demo',
    enterpriseId: 'enterprise_demo',
    source: 'enterprise_client',
    businessType: 'tax_filing',
    status: 'customer_confirmed',
    materialStatus: 'ready',
    draftStatus: 'ready',
    reviewStatus: 'approved',
    executionMode: 'manual_external',
    executionStatus: 'receipt_approved',
    customerConfirmationStatus: 'confirmed',
    currentOwnerUserId: 'user_service',
    sourceTaskId: 'tax_task_old_manual_evidence',
    businessObjectId: null,
    idempotencyKey: 'old:manual:evidence',
    payload: { stale: true },
    createdAt: '2026-06-30T00:00:00.000Z',
    updatedAt: '2026-06-30T00:00:00.000Z'
  });
  store.businessCaseEvents.push({
    id: 'business_case_event_old_demo',
    businessCaseId: 'business_case_old_demo',
    organizationId: 'tenant_demo',
    enterpriseId: 'enterprise_demo',
    actorUserId: 'user_service',
    action: 'customer_confirmed',
    fromStatus: 'customer_confirming',
    toStatus: 'customer_confirmed',
    note: '旧演示业务单事件',
    detail: { stale: true },
    createdAt: '2026-06-30T00:00:00.000Z'
  });
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'demo-reset-evidence-'));
  const database = openFoundationDatabase(path.join(directory, 'reset.sqlite'));
  try {
    const repository = new StructuredStoreRepository(database);
    repository.saveStore(store);
    const persistedStore = normalizeStore(repository.loadStore());
    const preview = await performDemoDataReset(persistedStore, {
      execute: false,
      initialPassword: 'DemoSeedPass2026',
      period: '2026-06'
    });
    assert.equal(preview.mode, 'dry-run');
    assert.equal(preview.after.enterprises, 60);
    assert.equal(persistedStore.enterprises.length, 1);
    assert.equal(persistedStore.users.some((user) => user.username === 'huixin_ops'), false);
    assert.equal(persistedStore.executionEvidenceRecords.length, 1);
    assert.equal(persistedStore.businessCases.length, 1);
    assert.equal(persistedStore.businessCaseEvents.length, 1);

    const result = await performDemoDataReset(persistedStore, {
      execute: true,
      initialPassword: 'DemoSeedPass2026',
      period: '2026-06'
    });
    assert.equal(result.mode, 'execute');
    assert.equal(result.after.enterprises, 60);
    assert.equal(persistedStore.organizations.filter((organization) => organization.id.startsWith('org_demo_')).length, 2);
    assert.equal(persistedStore.enterprises.filter((enterprise) => enterprise.organizationId === 'org_demo_huixin').length, 30);
    assert.equal(persistedStore.enterprises.filter((enterprise) => enterprise.organizationId === 'org_demo_jingcheng').length, 30);
    assert.equal(persistedStore.users.filter((user) => user.role === 'customer').length, 60);
    const fixedAgentIds = new Set(FIXED_AGENTS.map((agent) => agent.id));
    assert.equal(persistedStore.tenantAgentConfigs.length, 16);
    assert.equal(persistedStore.tenantAgentConfigs.every((config) => fixedAgentIds.has(config.agentId)), true);
    assert.deepEqual(new Set(persistedStore.tenantAgentConfigs.map((config) => config.agentId)), fixedAgentIds);
    assert.equal(persistedStore.users.some((user) => user.roles?.includes('system_admin')), true);
    assert.equal(persistedStore.taxTasks.length, 60);
    assert.equal(persistedStore.voucherDrafts.length, 60);
    assert.equal(persistedStore.declarations.length, 60);
    assert.equal(persistedStore.executionEvidenceRecords.length, 0);
    assert.equal(persistedStore.businessCases.length, 0);
    assert.equal(persistedStore.businessCaseEvents.length, 0);
    assert.equal(JSON.stringify(persistedStore).includes('DemoSeedPass2026'), false);
    assert.equal(result.credentials.customerPassword, 'DemoSeedPass2026');

    repository.replaceStore(persistedStore);
    const reloaded = repository.loadStore();
    assert.equal(reloaded.executionEvidenceRecords.length, 0);
    assert.equal(reloaded.businessCases.length, 0);
    assert.equal(reloaded.businessCaseEvents.length, 0);
    assert.equal(reloaded.taxTasks.length, 60);
    assert.equal(reloaded.taxTasks.some((task) => task.id === 'tax_task_old_manual_evidence'), false);
    assert.equal(reloaded.auditLogs.some((log) => log.id === 'audit_old_demo_data_reset'), false);
    assert.equal(reloaded.organizations.some((organization) => organization.id === 'tenant_demo'), true);
    assert.equal(reloaded.organizations.some((organization) => organization.id === 'org_demo_huixin'), true);
  } finally {
    database.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('platform tenant status cannot disable the organization that owns an active system admin', () => {
  const store = createInitialStore();
  const actor = store.users.find((user) => user.id === 'user_admin');
  actor.roles = ['system_admin'];
  const context = buildTrustedAccessContext(store, actor);
  const platformOrganizationId = actor.organizationId || actor.tenantId;
  assert.throws(
    () => setPlatformTenantStatus(store, context, {
      organizationId: platformOrganizationId,
      status: 'disabled'
    }),
    /PLATFORM_SYSTEM_ADMIN_TENANT_CANNOT_BE_DISABLED/
  );
  assert.notEqual(
    store.organizations.find((organization) => organization.id === platformOrganizationId)?.status,
    'disabled'
  );
});

test('platform tenant status can disable a tenant without active system admins', () => {
  const store = createInitialStore();
  const actor = store.users.find((user) => user.id === 'user_admin');
  actor.roles = ['system_admin'];
  const context = buildTrustedAccessContext(store, actor);
  store.organizations.push({
    id: 'org_no_system_admin',
    name: '无超管测试机构',
    status: 'active',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  });
  const result = setPlatformTenantStatus(store, context, {
    organizationId: 'org_no_system_admin',
    status: 'disabled'
  });
  assert.equal(result.ok, true);
  assert.equal(result.tenant.status, 'disabled');
});

test('system admin permission catalog removes stale business grants on repository startup', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'platform-rbac-sync-'));
  const database = openFoundationDatabase(path.join(tempDir, 'rbac.sqlite'));
  try {
    new StructuredStoreRepository(database);
    database.prepare(`
      INSERT OR IGNORE INTO role_permissions (role_id, permission_id, created_at)
      VALUES ('rbac_role_system_admin', 'permission_conversation.write', ?)
    `).run(new Date().toISOString());

    new StructuredStoreRepository(database);
    const grants = database.prepare(`
      SELECT p.code
      FROM role_permissions rp
      JOIN permissions p ON p.id = rp.permission_id
      WHERE rp.role_id = 'rbac_role_system_admin'
      ORDER BY p.code
    `).all().map((row) => row.code);

    assert.deepEqual(grants, ['audit.read', 'provider_config.manage', 'sensitive.export']);
  } finally {
    database.close();
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

async function login(baseUrl, username, password) {
  const result = await api(baseUrl, '/api/auth/login', {
    body: await withLoginCaptcha(baseUrl, { username, password })
  });
  assert.equal(result.response.status, 200);
  assert.equal(result.body.ok, true);
  return result.body.user;
}

async function api(baseUrl, requestPath, {
  token,
  body,
  method = 'POST'
} = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${baseUrl}${requestPath}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return { response, body: await response.json() };
}

async function startServer() {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'platform-api-'));
  const port = await reserveFreePort();
  const child = spawn(process.execPath, ['server/index.js'], {
    cwd: path.resolve('.'),
    env: {
      ...process.env,
      PORT: String(port),
      SQLITE_DATABASE_PATH: path.join(tempDir, 'platform.sqlite'),
      ADMIN_INITIAL_PASSWORD: passwords.admin,
      PLATFORM_ADMIN_USERNAME: 'platform',
      PLATFORM_ADMIN_INITIAL_PASSWORD: passwords.platform,
      BRAND_ASSET_ROOT: path.join(tempDir, 'brand-assets'),
      TOKEN_SECRET: 'platform-api-test-secret-not-for-production',
      API_EXECUTION_ENABLED: 'false',
      PROVIDER_EXECUTION_ENV: 'sandbox',
      MODEL_PROVIDER: 'disabled',
      MODEL_GATEWAY_ENABLED: 'false',
      LOG_LEVEL: 'info'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  await waitForServer(port, child);
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    async stop() {
      child.kill('SIGTERM');
      await new Promise((resolve) => child.once('exit', resolve));
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  };
}

async function waitForServer(port, child) {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    if (child.exitCode !== null) throw new Error(`server exited with code ${child.exitCode}`);
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health/live`);
      if (response.ok) return;
    } catch {
      // Wait for the isolated server to finish starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('server did not start');
}

async function reserveFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => resolve(address.port));
    });
  });
}

function tinyPngBase64() {
  return 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=';
}

function globalKnowledgePayload(overrides = {}) {
  return {
    seedKey: 't79-v1:vat:http_mapping_topic',
    topicCode: 'http_mapping_topic',
    domain: 'vat',
    title: 'HTTP 错误映射测试知识',
    summary: '仅用于验证平台通用知识治理接口的业务错误状态。',
    answer: '系统只生成建议，正式财税结论必须由财税人员审核。',
    source: '国家税务总局公开办税指南',
    sourceTitle: '国家税务总局公开办税指南',
    sourceType: 'official_guidance',
    sourceUri: 'https://www.chinatax.gov.cn/',
    sourceLocator: '公开办税指南',
    category: '增值税基础',
    knowledgeType: 'business_rule',
    questionPatterns: ['增值税资料如何核对', '增值税办理前需要确认什么'],
    keywords: ['增值税', '资料核对', '人工审核'],
    requiredMaterials: ['纳税人基础信息', '当期业务资料'],
    allowedOutputs: ['资料核对清单', '风险提示'],
    prohibitedActions: ['直接申报', '修改正式账务'],
    regions: ['全国'],
    taxTypes: ['增值税'],
    industries: ['通用'],
    enterpriseTypes: ['企业'],
    accountingFrameworks: ['通用'],
    effectiveFrom: '2020-01-01T00:00:00.000Z',
    expiresAt: '2099-12-31T23:59:59.000Z',
    allowedCapabilityIds: ['customer_service'],
    humanConfirmationScenarios: ['正式提交前', '资料存在矛盾时'],
    riskLevel: 'medium',
    responsibleRole: '主办会计',
    handoffRole: '财税主管',
    sourceStatus: 'current_pending_human_verification',
    sourceCheckedAt: null,
    reviewDueAt: null,
    conflictPriority: '机构制度不得覆盖平台安全与人工审核边界。',
    missingFactResponse: '资料不足时转人工补充，不作确定性结论。',
    changeSummary: '新增 HTTP 错误映射回归测试知识。',
    ...overrides
  };
}
