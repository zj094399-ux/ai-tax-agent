import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_AGENT_CONFIGURATIONS_V1,
  STANDARD_WORKFLOW_DEFINITIONS_V1,
  T80_AGENT_CONFIG_VERSION_ID,
  T80_WORKFLOW_VERSION_ID,
  attachT80TaskConfigurationSnapshot,
  createT80WorkflowExecution as createT80WorkflowExecutionImpl,
  getT80WorkflowReceiptRequired,
  getT80WorkflowExecutionForContext,
  initializeT80TenantConfiguration,
  listT80TenantConfiguration,
  publishT80TenantConfiguration,
  rollbackT80TenantConfiguration,
  saveT80TenantConfigurationDraft,
  transitionT80WorkflowExecution as transitionT80WorkflowExecutionImpl
} from './t80/standard-configuration.js';
import {
  PERMISSIONS,
  ROLE_PERMISSION_GRANTS
} from './db/statuses.js';
import { bindTrustedPlatformGlobalKnowledge } from './knowledge/workflow.js';

const WORKFLOW_IDS = [
  'customer_acceptance_handover',
  'monthly_service_materials',
  'invoice_application_review',
  'bookkeeping_review_posting',
  'filing_authorization_receipt',
  'exception_resolution_recheck',
  'employee_departure_transfer',
  'customer_pause_termination_archive'
];

const AGENT_NAMES = [
  '客户服务 Agent',
  '资料与交接 Agent',
  '开票 Agent',
  '做账 Agent',
  '申报 Agent',
  '审核 Agent',
  '风险 Agent',
  '服务协调 Agent'
];

const TEST_EXECUTION_STORES = new WeakMap();

function freezeKnowledgeClock(t) {
  t.mock.timers.enable({
    apis: ['Date'],
    now: Date.parse('2026-07-30T12:00:00.000Z')
  });
}

test('T80 transition permission is limited to configured responsibility roles', () => {
  for (const role of [
    'client_service',
    'accounting_operator',
    'invoice_operator',
    'finance_operator',
    'reviewer',
    'organization_owner',
    'organization_admin'
  ]) {
    assert.equal(
      ROLE_PERMISSION_GRANTS[role].includes(PERMISSIONS.STANDARD_WORKFLOW_TRANSITION),
      true,
      role
    );
  }
  assert.equal(
    ROLE_PERMISSION_GRANTS.enterprise_user.includes(
      PERMISSIONS.STANDARD_WORKFLOW_TRANSITION
    ),
    false
  );
});

test('T80 freezes eight complete standard workflows and eight safe default Agent configurations', () => {
  assert.deepEqual(STANDARD_WORKFLOW_DEFINITIONS_V1.map((item) => item.id), WORKFLOW_IDS);
  assert.deepEqual(DEFAULT_AGENT_CONFIGURATIONS_V1.map((item) => item.name), AGENT_NAMES);
  assert.equal(T80_WORKFLOW_VERSION_ID, 't80-standard-workflows-v1.0.0');
  assert.equal(T80_AGENT_CONFIG_VERSION_ID, 't80-default-agents-v1.0.0');

  for (const workflow of STANDARD_WORKFLOW_DEFINITIONS_V1) {
    for (const field of [
      'objective',
      'scope',
      'initiatorRoles',
      'triggerConditions',
      'requiredMaterials',
      'completenessRules',
      'responsibilityRoles',
      'mainStatuses',
      'waitingReasons',
      'exceptionTags',
      'humanReviewPoints',
      'independentReviewPoints',
      'externalAuthorization',
      'receiptRequirements',
      'retryPolicy',
      'idempotencyPolicy',
      'manualHandoff',
      'terminationRecoveryReopen',
      'auditFields',
      'effectiveAt',
      'rollbackPolicy'
    ]) {
      assert.ok(workflow[field], `${workflow.id}.${field}`);
    }
    assert.deepEqual(workflow.stateExpression, [
      'mainStatus',
      'waitingReason',
      'exceptionTags',
      'owner',
      'timeline'
    ]);
    assert.ok(
      workflow.waitingReasons.includes('waiting_review'),
      `${workflow.id}.waitingReasons must include the review state used at runtime`
    );
    assert.equal(workflow.protectedControls.independentReview, true);
    assert.equal(workflow.protectedControls.accountingServiceOnly, true);
    assert.equal(workflow.protectedControls.externalExecutionAuthorization, true);
    assert.equal(workflow.protectedControls.receiptReview, true);
    assert.equal(workflow.protectedControls.auditTrail, true);
    assert.equal(workflow.protectedControls.noSelfReview, true);
    assert.equal(workflow.protectedControls.tenantIsolation, true);
  }

  for (const agent of DEFAULT_AGENT_CONFIGURATIONS_V1) {
    assert.equal(agent.aiCanBeResponsibleParty, false);
    assert.equal(agent.responsibilityMode, 'human_accountable');
    assert.equal(agent.configurationVersionId, T80_AGENT_CONFIG_VERSION_ID);
    assert.ok(agent.knowledgeScope.length > 0);
    assert.ok(agent.workflowIds.length > 0);
    assert.ok(agent.toolPermissions.length > 0);
    assert.ok(agent.handoffConditions.length > 0);
    assert.ok(agent.allowedActions.length > 0);
    assert.ok(agent.prohibitedActions.includes('正式开票'));
    assert.ok(agent.prohibitedActions.includes('正式入账'));
    assert.ok(agent.prohibitedActions.includes('正式申报'));
    assert.notEqual(agent.defaultResponsibleRole, agent.independentReviewRole);
  }
});

test('T80 receipt requirement lookup is derived from the frozen standard workflow definitions', () => {
  assert.equal(getT80WorkflowReceiptRequired('monthly_service_materials'), false);
  assert.equal(getT80WorkflowReceiptRequired('exception_resolution_recheck'), false);
  assert.equal(getT80WorkflowReceiptRequired('invoice_application_review'), true);
  assert.equal(getT80WorkflowReceiptRequired('customer_acceptance_handover'), true);
  assert.equal(getT80WorkflowReceiptRequired('unknown_workflow'), null);
});

test('new tenants inherit the released platform skeleton and only whitelist adjustments are accepted', (t) => {
  freezeKnowledgeClock(t);
  const store = testStore();
  const context = tenantContext('org_t80_a', 'admin_a');
  store.knowledgeBase.push(
    publishedTenantKnowledge({
      id: 'knowledge_org_a_bookkeeping',
      organizationId: context.organizationId,
      capabilityId: 'bookkeeping_preparation',
      versionId: 'knowledge_version_org_a_bookkeeping_v1'
    }),
    publishedTenantKnowledge({
      id: 'knowledge_org_b_bookkeeping',
      organizationId: 'org_t80_b',
      capabilityId: 'bookkeeping_preparation',
      versionId: 'knowledge_version_org_b_bookkeeping_v1'
    })
  );
  initializeT80TenantConfiguration(store, context.organizationId, context.actorUserId, {
    now: '2026-07-30T01:00:00.000Z'
  });

  const inherited = listT80TenantConfiguration(store, context);
  assert.equal(inherited.source, 'platform_inherited');
  assert.equal(inherited.workflows.length, 8);
  assert.equal(inherited.agents.length, 8);
  assert.equal(inherited.workflowVersionId, T80_WORKFLOW_VERSION_ID);
  assert.equal(inherited.agentConfigVersionId, T80_AGENT_CONFIG_VERSION_ID);
  assert.deepEqual(
    inherited.workflows[0].allowedResponsibilityRoles,
    STANDARD_WORKFLOW_DEFINITIONS_V1[0].responsibilityRoles
  );
  assert.equal(inherited.editableFields.includes('responsibilityRoles'), true);
  assert.equal(inherited.protectedFields.includes('protectedControls'), true);

  const saved = saveT80TenantConfigurationDraft(store, context, {
    expectedVersion: inherited.version,
    workflowOverrides: {
      monthly_service_materials: {
        responsibilityRoles: {
          ownerRole: 'accounting_operator',
          independentReviewRole: 'reviewer'
        },
        reminderFrequency: 'every_2_days',
        serviceDeadlineDays: 8,
        notificationChannels: ['in_app'],
        lowRiskNodes: ['资料提醒升级为机构内部待办']
      }
    },
    agentOverrides: {
      'bookkeeping-agent': {
        organizationKnowledgeIds: ['knowledge_org_a_bookkeeping'],
        callQuota: 40
      }
    }
  });
  assert.equal(saved.configuration.status, 'draft');
  assert.equal(
    saved.configuration.workflowOverrides.monthly_service_materials.reminderFrequency,
    'every_2_days'
  );
  const taskCreatedWhileDraftExists = {
    id: 'task_created_while_t80_draft_exists',
    organizationId: context.organizationId,
    enterpriseId: 'enterprise_a',
    type: 'material',
    createdAt: '2026-07-30T01:30:00.000Z'
  };
  attachT80TaskConfigurationSnapshot(store, context, taskCreatedWhileDraftExists, {
    workflowId: 'monthly_service_materials',
    agentId: 'material-handover-agent',
    now: taskCreatedWhileDraftExists.createdAt
  });
  assert.equal(
    taskCreatedWhileDraftExists.configurationSnapshot.tenantConfigurationVersionId,
    't80:org_t80_a:inherited'
  );
  assert.deepEqual(
    taskCreatedWhileDraftExists.configurationSnapshot.responsibilityRoles,
    {
      ownerRole: 'client_service',
      independentReviewRole: 'reviewer'
    },
    'an unpublished draft must never affect a newly created task'
  );

  assert.throws(() => saveT80TenantConfigurationDraft(store, context, {
    expectedVersion: saved.configuration.version,
    workflowOverrides: {
      monthly_service_materials: {
        protectedControls: { independentReview: false }
      }
    }
  }), /T80_PROTECTED_CONFIGURATION_FIELD/);

  const singlePersonDraft = saveT80TenantConfigurationDraft(store, context, {
    expectedVersion: saved.configuration.version,
    workflowOverrides: {
      monthly_service_materials: {
        responsibilityRoles: {
          ownerRole: 'reviewer',
          independentReviewRole: 'reviewer'
        }
      }
    }
  });
  assert.deepEqual(
    singlePersonDraft.configuration.workflowOverrides.monthly_service_materials.responsibilityRoles,
    { ownerRole: 'reviewer', independentReviewRole: 'reviewer' }
  );

  assert.throws(() => saveT80TenantConfigurationDraft(store, context, {
    expectedVersion: singlePersonDraft.configuration.version,
    agentOverrides: {
      'bookkeeping-agent': { callQuota: 1001 }
    }
  }), /T80_AGENT_QUOTA_EXCEEDS_PLATFORM_LIMIT/);

  assert.throws(() => saveT80TenantConfigurationDraft(store, context, {
    expectedVersion: singlePersonDraft.configuration.version,
    agentOverrides: {
      'bookkeeping-agent': {
        organizationKnowledgeIds: ['knowledge_org_b_bookkeeping']
      }
    }
  }), /T80_AGENT_KNOWLEDGE_NOT_AVAILABLE/);
});

test('publish and rollback create immutable tenant versions while started tasks retain their snapshots', () => {
  const store = testStore();
  const context = tenantContext('org_t80_a', 'admin_a');
  initializeT80TenantConfiguration(store, context.organizationId, context.actorUserId);
  const initial = listT80TenantConfiguration(store, context);
  const firstDraft = saveT80TenantConfigurationDraft(store, context, {
    expectedVersion: initial.version,
    workflowOverrides: {
      invoice_application_review: {
        reminderFrequency: 'daily',
        serviceDeadlineDays: 3,
        notificationChannels: ['in_app']
      }
    }
  });
  const firstPublished = publishT80TenantConfiguration(store, context, {
    expectedVersion: firstDraft.configuration.version,
    reason: 'T80 第一版机构低风险参数'
  });
  assert.equal(firstPublished.configuration.status, 'published');
  assert.equal(firstPublished.configuration.configurationVersionId, 't80:org_t80_a:v1');

  const task = {
    id: 'task_before_second_publish',
    organizationId: context.organizationId,
    enterpriseId: 'enterprise_a',
    type: 'invoice',
    createdAt: '2026-07-30T02:00:00.000Z'
  };
  attachT80TaskConfigurationSnapshot(store, context, task, {
    workflowId: 'invoice_application_review',
    agentId: 'invoice-agent',
    now: task.createdAt
  });
  const originalSnapshot = structuredClone(task.configurationSnapshot);

  const secondDraft = saveT80TenantConfigurationDraft(store, context, {
    expectedVersion: firstPublished.configuration.version,
    workflowOverrides: {
      invoice_application_review: {
        reminderFrequency: 'every_2_days',
        serviceDeadlineDays: 4,
        notificationChannels: ['in_app', 'wecom']
      }
    }
  });
  const secondPublished = publishT80TenantConfiguration(store, context, {
    expectedVersion: secondDraft.configuration.version,
    reason: 'T80 第二版机构低风险参数'
  });
  assert.equal(secondPublished.configuration.configurationVersionId, 't80:org_t80_a:v2');
  assert.deepEqual(task.configurationSnapshot, originalSnapshot);

  const rolledBack = rollbackT80TenantConfiguration(store, context, {
    expectedVersion: secondPublished.configuration.version,
    targetVersionId: firstPublished.configuration.configurationVersionId,
    reason: '回滚到已验证机构版本'
  });
  assert.equal(rolledBack.configuration.configurationVersionId, 't80:org_t80_a:v3');
  assert.equal(rolledBack.configuration.rolledBackFromVersionId, 't80:org_t80_a:v2');
  assert.equal(rolledBack.configuration.rolledBackToVersionId, 't80:org_t80_a:v1');
  assert.deepEqual(task.configurationSnapshot, originalSnapshot);
});

test('tenant configuration fails closed when its pinned platform versions are unknown', () => {
  const store = testStore();
  const context = tenantContext('org_t80_version_guard', 'admin_version_guard');
  initializeT80TenantConfiguration(store, context.organizationId, context.actorUserId, {
    now: '2026-07-30T02:00:00.000Z'
  });
  const record = store.settings.t80.tenants[context.organizationId];

  record.platformWorkflowVersionId = 't80-standard-workflows-v2.0.0';
  assert.throws(
    () => listT80TenantConfiguration(store, context),
    /T80_WORKFLOW_VERSION_NOT_SUPPORTED/
  );

  record.platformWorkflowVersionId = T80_WORKFLOW_VERSION_ID;
  record.platformAgentConfigVersionId = 't80-default-agents-v2.0.0';
  assert.throws(
    () => listT80TenantConfiguration(store, context),
    /T80_AGENT_CONFIG_VERSION_NOT_SUPPORTED/
  );
});

test('publish and rollback releases retain immutable platform base version ids', () => {
  const store = testStore();
  const context = tenantContext('org_t80_release_versions', 'admin_release_versions');
  initializeT80TenantConfiguration(store, context.organizationId, context.actorUserId, {
    now: '2026-07-30T02:00:00.000Z'
  });
  const inherited = listT80TenantConfiguration(store, context);
  const firstDraft = saveT80TenantConfigurationDraft(store, context, {
    expectedVersion: inherited.version,
    workflowOverrides: {
      invoice_application_review: { serviceDeadlineDays: 3 }
    }
  });
  const firstPublished = publishT80TenantConfiguration(store, context, {
    expectedVersion: firstDraft.configuration.version,
    reason: '钉住平台 V1 基版'
  });
  const record = store.settings.t80.tenants[context.organizationId];
  const firstRelease = record.releaseHistory[0];
  assert.equal(firstRelease.platformWorkflowVersionId, T80_WORKFLOW_VERSION_ID);
  assert.equal(firstRelease.platformAgentConfigVersionId, T80_AGENT_CONFIG_VERSION_ID);
  assert.equal(
    firstPublished.configuration.releaseHistory[0].platformWorkflowVersionId,
    T80_WORKFLOW_VERSION_ID
  );
  assert.equal(
    firstPublished.configuration.releaseHistory[0].platformAgentConfigVersionId,
    T80_AGENT_CONFIG_VERSION_ID
  );

  record.platformWorkflowVersionId = 't80-standard-workflows-v2.0.0';
  record.platformAgentConfigVersionId = 't80-default-agents-v2.0.0';
  const stillPinnedToRelease = listT80TenantConfiguration(store, context);
  assert.equal(stillPinnedToRelease.workflowVersionId, T80_WORKFLOW_VERSION_ID);
  assert.equal(stillPinnedToRelease.agentConfigVersionId, T80_AGENT_CONFIG_VERSION_ID);

  const secondDraft = saveT80TenantConfigurationDraft(store, context, {
    expectedVersion: stillPinnedToRelease.version,
    workflowOverrides: {
      invoice_application_review: { serviceDeadlineDays: 4 }
    }
  });
  const secondPublished = publishT80TenantConfiguration(store, context, {
    expectedVersion: secondDraft.configuration.version,
    reason: '继承已钉住的平台 V1 基版'
  });
  const rolledBack = rollbackT80TenantConfiguration(store, context, {
    expectedVersion: secondPublished.configuration.version,
    targetVersionId: firstPublished.configuration.configurationVersionId,
    reason: '回滚同时保留目标发布的平台基版'
  });
  assert.equal(record.activeRelease.platformWorkflowVersionId, T80_WORKFLOW_VERSION_ID);
  assert.equal(record.activeRelease.platformAgentConfigVersionId, T80_AGENT_CONFIG_VERSION_ID);
  assert.equal(rolledBack.configuration.workflowVersionId, T80_WORKFLOW_VERSION_ID);
  assert.equal(rolledBack.configuration.agentConfigVersionId, T80_AGENT_CONFIG_VERSION_ID);

  record.releaseHistory.push({
    ...structuredClone(firstRelease),
    configurationVersionId: 't80:org_t80_release_versions:unsupported',
    releaseNumber: record.releaseHistory.length + 1,
    platformWorkflowVersionId: 't80-standard-workflows-v2.0.0'
  });
  const beforeUnsupportedRollback = structuredClone(record);
  assert.throws(() => rollbackT80TenantConfiguration(store, context, {
    expectedVersion: record.version,
    targetVersionId: 't80:org_t80_release_versions:unsupported',
    reason: '未知平台基版不得被回滚激活'
  }), /T80_WORKFLOW_VERSION_NOT_SUPPORTED/);
  assert.deepEqual(record, beforeUnsupportedRollback);
});

test('workflow transitions resolve the pinned task snapshot version and reject unknown or mismatched snapshots', () => {
  const store = testStore();
  const context = tenantContext('org_t80_snapshot_versions', 'admin_snapshot_versions');
  initializeT80TenantConfiguration(store, context.organizationId, context.actorUserId, {
    now: '2026-07-30T02:00:00.000Z'
  });
  const execution = createT80WorkflowExecution(store, context, {
    id: 'execution_snapshot_version_guard',
    workflowId: 'invoice_application_review',
    agentId: 'invoice-agent',
    enterpriseId: 'enterprise_a',
    idempotencyKey: 'snapshot-version-guard',
    createdBy: human('operator_snapshot_version', 'invoice_operator'),
    now: '2026-07-30T03:00:00.000Z'
  });
  const transition = (target) => transitionT80WorkflowExecution(target, {
    action: 'assign',
    actor: human('operator_snapshot_version', 'invoice_operator'),
    reason: '版本钉死验证',
    now: '2026-07-30T03:10:00.000Z'
  });

  const unknownWorkflowVersion = structuredClone(execution);
  unknownWorkflowVersion.configurationSnapshot.workflowVersionId =
    't80-standard-workflows-v2.0.0';
  const unknownWorkflowVersionBefore = structuredClone(unknownWorkflowVersion);
  assert.throws(
    () => transition(unknownWorkflowVersion),
    /T80_WORKFLOW_VERSION_NOT_SUPPORTED/
  );
  assert.deepEqual(unknownWorkflowVersion, unknownWorkflowVersionBefore);
  assert.throws(() => attachT80TaskConfigurationSnapshot(
    store,
    context,
    unknownWorkflowVersion,
    {
      workflowId: unknownWorkflowVersion.workflowId,
      agentId: unknownWorkflowVersion.agentId
    }
  ), /T80_WORKFLOW_VERSION_NOT_SUPPORTED/);
  assert.deepEqual(unknownWorkflowVersion, unknownWorkflowVersionBefore);

  const mismatchedWorkflow = structuredClone(execution);
  mismatchedWorkflow.configurationSnapshot.workflowId = 'monthly_service_materials';
  const mismatchedWorkflowBefore = structuredClone(mismatchedWorkflow);
  assert.throws(
    () => transition(mismatchedWorkflow),
    /T80_WORKFLOW_VERSION_MISMATCH/
  );
  assert.deepEqual(mismatchedWorkflow, mismatchedWorkflowBefore);

  const unknownAgentVersion = structuredClone(execution);
  unknownAgentVersion.configurationSnapshot.agentConfigVersionId =
    't80-default-agents-v2.0.0';
  const unknownAgentVersionBefore = structuredClone(unknownAgentVersion);
  assert.throws(
    () => transition(unknownAgentVersion),
    /T80_AGENT_CONFIG_VERSION_NOT_SUPPORTED/
  );
  assert.deepEqual(unknownAgentVersion, unknownAgentVersionBefore);
});

test('task snapshots contain actual knowledge/workflow/Agent versions and remain tenant-scoped', (t) => {
  freezeKnowledgeClock(t);
  const store = testStore();
  const contextA = tenantContext('org_t80_a', 'admin_a');
  const contextB = tenantContext('org_t80_b', 'admin_b');
  initializeT80TenantConfiguration(store, contextA.organizationId, contextA.actorUserId);
  initializeT80TenantConfiguration(store, contextB.organizationId, contextB.actorUserId);
  store.knowledgeBase = [
    {
      id: 'global_invoice_knowledge',
      scope: 'global',
      governanceVersion: 'T79-V1',
      status: 'published',
      knowledgeVersionId: 'global_knowledge_version_invoice_v1',
      activePublishedVersionId: 'global_knowledge_version_invoice_v1',
      allowedCapabilityIds: ['invoice_processing'],
      humanConfirmationRequired: true,
      professionalReview: { approved: true, reviewerUserId: 'professional_reviewer' },
      independentReview: { approved: true, reviewerUserId: 'independent_reviewer' },
      effectiveFrom: '2026-01-01T00:00:00.000Z',
      expiresAt: null,
      sourceStatus: 'verified_current',
      sourceCheckedAt: '2026-07-29T00:00:00.000Z',
      reviewDueAt: '2027-01-01T00:00:00.000Z'
    },
    {
      id: 'global_invoice_knowledge_without_governance',
      scope: 'global',
      status: 'published',
      knowledgeVersionId: 'global_knowledge_version_without_governance_v1',
      activePublishedVersionId: 'global_knowledge_version_without_governance_v1',
      effectiveFrom: '2026-01-01T00:00:00.000Z',
      sourceStatus: 'verified_current',
      sourceCheckedAt: '2026-07-29T00:00:00.000Z',
      reviewDueAt: '2027-01-01T00:00:00.000Z'
    },
    publishedTenantKnowledge({
      id: 'org_a_invoice_selected',
      organizationId: contextA.organizationId,
      capabilityId: 'invoice_processing',
      versionId: 'knowledge_version_org_a_invoice_selected_v1'
    }),
    publishedTenantKnowledge({
      id: 'org_a_invoice_enterprise_b',
      organizationId: contextA.organizationId,
      enterpriseId: 'enterprise_b',
      capabilityId: 'invoice_processing',
      versionId: 'knowledge_version_org_a_invoice_enterprise_b_v1'
    }),
    publishedTenantKnowledge({
      id: 'org_a_invoice_unselected',
      organizationId: contextA.organizationId,
      capabilityId: 'invoice_processing',
      versionId: 'knowledge_version_org_a_invoice_unselected_v1'
    }),
    {
      id: 'org_b_private',
      organizationId: contextB.organizationId,
      scope: 'tenant',
      status: 'published',
      knowledgeVersionId: 'knowledge_version_org_b',
      allowedCapabilityIds: ['invoice_processing']
    }
  ];
  bindTrustedPlatformGlobalKnowledge(store, [store.knowledgeBase[0]]);
  const inherited = listT80TenantConfiguration(store, contextA);
  const draft = saveT80TenantConfigurationDraft(store, contextA, {
    expectedVersion: inherited.version,
    agentOverrides: {
      'invoice-agent': {
        organizationKnowledgeIds: [
          'org_a_invoice_selected',
          'org_a_invoice_enterprise_b'
        ]
      }
    }
  });
  publishT80TenantConfiguration(store, contextA, {
    expectedVersion: draft.configuration.version,
    reason: '绑定机构已发布开票知识'
  });

  const execution = createT80WorkflowExecution(store, contextA, {
    id: 't80_execution_a',
    workflowId: 'invoice_application_review',
    agentId: 'invoice-agent',
    enterpriseId: 'enterprise_a',
    idempotencyKey: 'invoice:enterprise_a:20260730:001',
    createdBy: human('operator_a', 'invoice_operator'),
    now: '2026-07-30T03:00:00.000Z'
  });
  assert.equal(execution.configurationSnapshot.workflowVersionId, T80_WORKFLOW_VERSION_ID);
  assert.equal(execution.configurationSnapshot.agentConfigVersionId, T80_AGENT_CONFIG_VERSION_ID);
  assert.deepEqual(execution.configurationSnapshot.responsibilityRoles, {
    ownerRole: 'invoice_operator',
    independentReviewRole: 'reviewer'
  });
  assert.deepEqual(execution.configurationSnapshot.knowledgeVersionIds, [
    'global_knowledge_version_invoice_v1',
    'knowledge_version_org_a_invoice_selected_v1'
  ]);
  assert.equal(execution.configurationSnapshot.knowledgeResolution, 'published_versions_bound');
  assert.equal(getT80WorkflowExecutionForContext([execution], contextA, execution.id).id, execution.id);
  assert.throws(
    () => getT80WorkflowExecutionForContext([execution], contextB, execution.id),
    /T80_WORKFLOW_EXECUTION_NOT_FOUND/
  );
  const noEnterpriseAccess = {
    ...contextA,
    allowedEnterpriseIds: []
  };
  assert.throws(() => createT80WorkflowExecution(store, noEnterpriseAccess, {
    id: 't80_execution_without_enterprise_access',
    workflowId: 'invoice_application_review',
    agentId: 'invoice-agent',
    enterpriseId: 'enterprise_a',
    idempotencyKey: 'invoice:enterprise_a:20260730:no-access',
    createdBy: human('operator_without_access', 'invoice_operator'),
    now: '2026-07-30T03:10:00.000Z'
  }), /T80_ENTERPRISE_ACCESS_DENIED/);
  assert.throws(
    () => getT80WorkflowExecutionForContext(
      [execution],
      noEnterpriseAccess,
      execution.id
    ),
    /T80_WORKFLOW_EXECUTION_NOT_FOUND/
  );
});

test('workflow creation replays the same idempotent request and rejects key reuse with a different payload', () => {
  const store = testStore();
  const context = tenantContext('org_t80_a', 'admin_a');
  initializeT80TenantConfiguration(store, context.organizationId, context.actorUserId);
  const input = {
    id: 'execution_idempotent_original',
    workflowId: 'invoice_application_review',
    agentId: 'invoice-agent',
    enterpriseId: 'enterprise_a',
    businessPeriod: '2026-07',
    idempotencyKey: 'invoice:enterprise_a:2026-07:idempotent',
    createdBy: human('operator_a', 'invoice_operator'),
    now: '2026-07-30T03:20:00.000Z'
  };

  const original = createT80WorkflowExecution(store, context, input);
  const replay = createT80WorkflowExecution(store, context, input);
  assert.strictEqual(replay, original);
  assert.equal(store.t80WorkflowExecutions.length, 1);
  assert.equal(original.businessPeriod, '2026-07');

  assert.throws(() => createT80WorkflowExecution(store, context, {
    ...input,
    id: 'execution_idempotent_conflict',
    createdBy: human('operator_b', 'invoice_operator')
  }), /T80_IDEMPOTENCY_KEY_REUSE_CONFLICT/);
  assert.equal(store.t80WorkflowExecutions.length, 1);

  const nextPeriod = createT80WorkflowExecution(store, context, {
    ...input,
    id: 'execution_idempotent_next_period',
    businessPeriod: '2026-08',
    now: '2026-08-01T00:00:00.000Z'
  });
  assert.notEqual(nextPeriod.id, original.id);
  assert.equal(store.t80WorkflowExecutions.length, 2);
});

for (const workflow of STANDARD_WORKFLOW_DEFINITIONS_V1) {
  test(`T80 ${workflow.id} covers success, failure, return, retry, takeover, termination, restore and reopen`, () => {
    const store = testStore();
    const context = tenantContext('org_t80_a', 'admin_a');
    initializeT80TenantConfiguration(store, context.organizationId, context.actorUserId);

    const successful = buildExecution(store, context, workflow);
    driveSuccess(successful, workflow);
    assert.equal(successful.state.mainStatus, 'completed');
    assert.equal(successful.state.waitingReason, null);
    assert.equal(successful.state.exceptionTags.length, 0);
    assert.ok(successful.state.timeline.length >= 5);
    transitionT80WorkflowExecution(successful, {
      action: 'reopen',
      actor: human('reviewer_reopen', 'reviewer'),
      reason: '发现新证据，需要重新打开'
    });
    assert.equal(successful.state.mainStatus, 'processing');
    assert.equal(successful.state.reopenCount, 1);

    const returned = buildExecution(store, context, workflow, 'returned');
    beginAndSubmitReview(returned);
    transitionT80WorkflowExecution(returned, {
      action: 'return_for_correction',
      actor: human('reviewer_return', 'reviewer'),
      reason: '资料需补充'
    });
    assert.equal(returned.state.mainStatus, 'processing');
    assert.equal(returned.state.waitingReason, 'waiting_customer_material');
    assert.equal(returned.state.owner.userId, 'operator_a');

    const failed = buildExecution(store, context, workflow, 'failed');
    begin(failed);
    const owner = ownerFor(workflow);
    transitionT80WorkflowExecution(failed, {
      action: 'fail',
      actor: owner,
      reason: '外部或内部处理失败'
    });
    assert.equal(failed.state.mainStatus, 'paused');
    assert.ok(failed.state.exceptionTags.includes('execution_failed'));
    const failedTimelineLength = failed.state.timeline.length;
    transitionT80WorkflowExecution(failed, {
      action: 'retry',
      actor: owner,
      reason: '使用原幂等键安全重试'
    });
    assert.equal(failed.state.mainStatus, 'processing');
    assert.equal(failed.state.attempt, 2);
    assert.ok(failed.state.timeline.length > failedTimelineLength);

    transitionT80WorkflowExecution(failed, {
      action: 'manual_takeover',
      actor: human('supervisor_takeover', 'organization_admin'),
      reason: '人工接管'
    });
    assert.equal(failed.state.owner.userId, 'supervisor_takeover');
    assert.equal(failed.state.executionMode, 'manual_intervention');

    transitionT80WorkflowExecution(failed, {
      action: 'terminate',
      actor: human('supervisor_takeover', 'organization_admin'),
      reason: '经授权终止'
    });
    assert.equal(failed.state.mainStatus, 'terminated');
    transitionT80WorkflowExecution(failed, {
      action: 'restore',
      actor: human('reviewer_restore', 'reviewer'),
      reason: '终止原因已消除'
    });
    assert.equal(failed.state.mainStatus, 'processing');
    assert.equal(failed.state.restoreCount, 1);
  });
}

test('exception reopen and employee transfer preserve historical responsibility and reviewers', () => {
  const store = testStore();
  const context = tenantContext('org_t80_a', 'admin_a');
  initializeT80TenantConfiguration(store, context.organizationId, context.actorUserId);

  for (const workflowId of [
    'exception_resolution_recheck',
    'employee_departure_transfer'
  ]) {
    const workflow = STANDARD_WORKFLOW_DEFINITIONS_V1.find(
      (item) => item.id === workflowId
    );
    const execution = buildExecution(store, context, workflow, `history_${workflowId}`);
    driveSuccess(execution, workflow);
    const responsibilityBefore = structuredClone(execution.state.responsibilityChain);
    const timelineBefore = structuredClone(execution.state.timeline);
    const reviewerBefore = structuredClone(execution.state.review?.reviewedBy || null);

    transitionT80WorkflowExecution(execution, {
      action: 'reopen',
      actor: human('reviewer_reopen_history', 'reviewer'),
      reason: '新证据触发重新打开'
    });

    assert.deepEqual(
      execution.state.responsibilityChain.slice(0, responsibilityBefore.length),
      responsibilityBefore,
      workflowId
    );
    assert.deepEqual(
      execution.state.timeline.slice(0, timelineBefore.length),
      timelineBefore,
      workflowId
    );
    assert.deepEqual(
      execution.state.protectedEvidenceCycles.at(-1)?.review?.reviewedBy || null,
      reviewerBefore,
      workflowId
    );

    transitionT80WorkflowExecution(execution, {
      action: 'manual_takeover',
      actor: human('supervisor_history_takeover', 'organization_admin'),
      reason: '重开后由主管人工接管'
    });
    assert.deepEqual(
      execution.state.responsibilityChain.slice(0, responsibilityBefore.length),
      responsibilityBefore,
      workflowId
    );
    assert.equal(
      execution.state.responsibilityChain.at(-1).userId,
      'supervisor_history_takeover',
      workflowId
    );
  }
});

test('protected confirmations, external authorization, receipts and Accounting Service cannot be bypassed', () => {
  const store = testStore();
  const context = tenantContext('org_t80_a', 'admin_a');
  initializeT80TenantConfiguration(store, context.organizationId, context.actorUserId);

  const invoice = buildExecution(
    store,
    context,
    STANDARD_WORKFLOW_DEFINITIONS_V1.find((item) => item.id === 'invoice_application_review')
  );
  assert.throws(() => transitionT80WorkflowExecution(invoice, {
    action: 'assign',
    actor: human('customer_a', 'enterprise_user'),
    reason: '无权角色试图接管流程'
  }), /T80_WORKFLOW_ROLE_NOT_ALLOWED/);
  begin(invoice);
  assert.throws(() => transitionT80WorkflowExecution(invoice, {
    action: 'complete',
    actor: human('operator_a', 'invoice_operator'),
    reason: '试图绕过审核'
  }), /T80_REVIEW_REQUIRED/);
  beginAndSubmitReview(invoice, { alreadyBegun: true });
  assert.throws(() => transitionT80WorkflowExecution(invoice, {
    action: 'approve_review',
    actor: human('operator_a', 'invoice_operator'),
    reason: '经办人没有确认权限'
  }), /T80_INDEPENDENT_REVIEW_ROLE_REQUIRED/);
  assert.throws(() => transitionT80WorkflowExecution(invoice, {
    action: 'approve_review',
    actor: human('operator_b', 'invoice_operator'),
    reason: '另一经办人试图冒充独立复核'
  }), /T80_INDEPENDENT_REVIEW_ROLE_REQUIRED/);
  assert.throws(() => transitionT80WorkflowExecution(invoice, {
    action: 'approve_review',
    actor: { actorType: 'agent', userId: 'invoice-agent', role: 'invoice_agent' },
    reason: 'AI 试图审核'
  }), /T80_HUMAN_ACTOR_REQUIRED/);
  transitionT80WorkflowExecution(invoice, {
    action: 'approve_review',
    actor: human('operator_a', 'organization_admin'),
    reason: '单人机构管理员确认通过'
  });
  assert.throws(() => transitionT80WorkflowExecution(invoice, {
    action: 'record_receipt',
    actor: human('operator_a', 'invoice_operator'),
    reason: '未授权直接记录回执',
    receiptId: 'receipt_invoice'
  }), /T80_EXTERNAL_AUTHORIZATION_REQUIRED/);

  const bookkeeping = buildExecution(
    store,
    context,
    STANDARD_WORKFLOW_DEFINITIONS_V1.find((item) => item.id === 'bookkeeping_review_posting')
  );
  beginAndSubmitReview(bookkeeping);
  transitionT80WorkflowExecution(bookkeeping, {
    action: 'approve_review',
    actor: human('reviewer_b', 'reviewer'),
    reason: '独立审核通过'
  });
  assert.throws(() => transitionT80WorkflowExecution(bookkeeping, {
    action: 'record_accounting_service_write',
    actor: human('operator_a', 'accounting_operator'),
    reason: '人工试图直接写账',
    accountingServiceWriteId: 'write_invalid'
  }), /T80_ACCOUNTING_SERVICE_ACTOR_REQUIRED/);
  transitionT80WorkflowExecution(bookkeeping, {
    action: 'record_accounting_service_write',
    actor: {
      actorType: 'service',
      userId: 'accounting-service',
      role: 'accounting_service'
    },
    reason: 'Accounting Service 写入正式账务',
    accountingServiceWriteId: 'accounting_write_001'
  });
  assert.equal(bookkeeping.state.accountingServiceWriteId, 'accounting_write_001');
  const versionAfterFirstWrite = bookkeeping.state.version;
  const timelineAfterFirstWrite = bookkeeping.state.timeline.length;
  const replay = transitionT80WorkflowExecution(bookkeeping, {
    action: 'record_accounting_service_write',
    actor: {
      actorType: 'service',
      userId: 'accounting-service',
      role: 'accounting_service'
    },
    reason: 'Accounting Service 幂等重放正式写入',
    accountingServiceWriteId: 'accounting_write_001'
  });
  assert.strictEqual(replay, bookkeeping);
  assert.equal(bookkeeping.state.version, versionAfterFirstWrite);
  assert.equal(bookkeeping.state.timeline.length, timelineAfterFirstWrite);
  assert.throws(() => transitionT80WorkflowExecution(bookkeeping, {
    action: 'record_accounting_service_write',
    actor: {
      actorType: 'service',
      userId: 'accounting-service',
      role: 'accounting_service'
    },
    reason: 'Accounting Service 试图覆盖首次正式写入事实',
    accountingServiceWriteId: 'accounting_write_002'
  }), /T80_ACCOUNTING_SERVICE_WRITE_CONFLICT/);
  assert.equal(bookkeeping.state.accountingServiceWriteId, 'accounting_write_001');
});

test('workflow retry stops at the declared maximum and remains in manual intervention', () => {
  const store = testStore();
  const context = tenantContext('org_t80_a', 'admin_a');
  initializeT80TenantConfiguration(store, context.organizationId, context.actorUserId);
  const workflow = STANDARD_WORKFLOW_DEFINITIONS_V1.find(
    (item) => item.id === 'customer_acceptance_handover'
  );
  const execution = buildExecution(store, context, workflow, 'retry-limit');
  const owner = ownerFor(workflow);
  begin(execution);

  for (const expectedAttempt of [2, 3]) {
    transitionT80WorkflowExecution(execution, {
      action: 'fail',
      actor: owner,
      reason: `第 ${expectedAttempt - 1} 次办理失败`
    });
    transitionT80WorkflowExecution(execution, {
      action: 'retry',
      actor: owner,
      reason: '在三次上限内使用原幂等键重试'
    });
    assert.equal(execution.state.attempt, expectedAttempt);
  }

  transitionT80WorkflowExecution(execution, {
    action: 'fail',
    actor: owner,
    reason: '第三次办理失败，必须人工接管'
  });
  const timelineAtLimit = execution.state.timeline.length;
  assert.throws(() => transitionT80WorkflowExecution(execution, {
    action: 'retry',
    actor: owner,
    reason: '试图超过声明的最大重试次数'
  }), /T80_RETRY_LIMIT_EXCEEDED/);
  assert.equal(execution.state.attempt, 3);
  assert.equal(execution.state.mainStatus, 'paused');
  assert.equal(execution.state.waitingReason, 'waiting_manual_operation');
  assert.equal(execution.state.executionMode, 'manual_intervention');
  assert.equal(execution.state.timeline.length, timelineAtLimit);
});

function buildExecution(store, context, workflow, suffix = 'success') {
  return createT80WorkflowExecution(store, context, {
    id: `execution_${workflow.id}_${suffix}`,
    workflowId: workflow.id,
    agentId: workflow.defaultAgentId,
    enterpriseId: 'enterprise_a',
    idempotencyKey: `${workflow.id}:enterprise_a:${suffix}`,
    createdBy: human('creator_a', 'organization_admin')
  });
}

function driveSuccess(execution, workflow) {
  beginAndSubmitReview(execution);
  transitionT80WorkflowExecution(execution, {
    action: 'approve_review',
    actor: human('reviewer_a', 'reviewer'),
    reason: '独立审核通过'
  });
  if (workflow.runtimeRequirements.externalAuthorizationRequired) {
    transitionT80WorkflowExecution(execution, {
      action: 'authorize_external',
      actor: human('authorizer_a', 'organization_admin'),
      reason: '授权人工或外部办理',
      authorizationId: `authorization_${workflow.id}`
    });
  }
  if (workflow.runtimeRequirements.accountingServiceWriteRequired) {
    transitionT80WorkflowExecution(execution, {
      action: 'record_accounting_service_write',
      actor: {
        actorType: 'service',
        userId: 'accounting-service',
        role: 'accounting_service'
      },
      reason: 'Accounting Service 正式写入',
      accountingServiceWriteId: `accounting_write_${workflow.id}`
    });
  }
  if (workflow.runtimeRequirements.receiptRequired) {
    transitionT80WorkflowExecution(execution, {
      action: 'record_receipt',
      actor: ownerFor(workflow),
      reason: '记录办理或交接回执',
      receiptId: `receipt_${workflow.id}`
    });
    transitionT80WorkflowExecution(execution, {
      action: 'review_receipt',
      actor: human('receipt_reviewer_a', 'reviewer'),
      reason: '独立复核回执'
    });
  }
  transitionT80WorkflowExecution(execution, {
    action: 'complete',
    actor: human('reviewer_a', 'reviewer'),
    reason: '证据链完整后完成'
  });
}

function beginAndSubmitReview(execution, { alreadyBegun = false } = {}) {
  if (!alreadyBegun) begin(execution);
  const workflow = workflowForExecution(execution);
  transitionT80WorkflowExecution(execution, {
    action: 'submit_review',
    actor: ownerFor(workflow),
    reason: '经办提交独立审核'
  });
}

function begin(execution) {
  const workflow = workflowForExecution(execution);
  const owner = ownerFor(workflow);
  transitionT80WorkflowExecution(execution, {
    action: 'assign',
    actor: owner,
    reason: '分配责任人'
  });
  transitionT80WorkflowExecution(execution, {
    action: 'start',
    actor: owner,
    reason: '开始办理'
  });
}

function workflowForExecution(execution) {
  return STANDARD_WORKFLOW_DEFINITIONS_V1.find(
    (workflow) => workflow.id === execution.workflowId
  );
}

function ownerFor(workflow) {
  return human('operator_a', workflow.responsibilityRoles[0]);
}

function tenantContext(organizationId, actorUserId) {
  return {
    organizationId,
    actorUserId,
    roles: ['organization_admin'],
    permissions: ['role.manage', 'audit.read'],
    allowedEnterpriseIds: ['enterprise_a']
  };
}

function human(userId, role) {
  return { actorType: 'human', userId, role };
}

function testStore() {
  return {
    organizations: [
      { id: 'org_t80_a', status: 'active' },
      { id: 'org_t80_b', status: 'active' }
    ],
    settings: {},
    knowledgeBase: [],
    auditLogs: []
  };
}

function createT80WorkflowExecution(store, context, input) {
  const execution = createT80WorkflowExecutionImpl(store, context, input);
  TEST_EXECUTION_STORES.set(execution, store);
  return execution;
}

function transitionT80WorkflowExecution(execution, input) {
  if (input?.action === 'record_receipt') {
    seedTrustedReceiptEvidence(execution, input);
  }
  return transitionT80WorkflowExecutionImpl(execution, input);
}

function seedTrustedReceiptEvidence(execution, input) {
  const store = TEST_EXECUTION_STORES.get(execution);
  if (!store) return;
  store.executionEvidenceRecords = Array.isArray(store.executionEvidenceRecords)
    ? store.executionEvidenceRecords
    : [];
  if (store.executionEvidenceRecords.some((item) => item.id === input.receiptId)) return;
  const taskId = execution.taxTaskId || execution.id;
  const timestamp = execution.state.authorization?.authorizedAt
    || input.now
    || execution.updatedAt;
  const businessType = testReceiptBusinessType(execution.workflowId);
  store.executionEvidenceRecords.push({
    id: input.receiptId,
    organizationId: execution.organizationId,
    enterpriseId: execution.enterpriseId,
    taskId,
    businessType,
    businessId: taskId,
    executionMode: 'manual_external',
    externalSystem: 't80_state_machine_test',
    externalTaskId: `external_${input.receiptId}`,
    evidenceSource: 'manual_attestation',
    manualAttested: true,
    providerVerified: false,
    providerRequestId: '',
    providerResponseHash: '',
    providerCallbackId: '',
    businessResult: 'succeeded',
    legalEffect: true,
    receiptSummary: testReceiptSummary(execution, businessType, input.receiptId),
    receiptFileRefs: [`oss://t80-test/${input.receiptId}.pdf`],
    operatorUserId: input.actor.userId,
    executedAt: timestamp,
    reviewerUserId: null,
    reviewedAt: null,
    reviewStatus: 'uploaded',
    failureReason: '',
    idempotencyKey: `idempotency_${input.receiptId}`,
    version: 1,
    createdAt: timestamp,
    updatedAt: timestamp
  });
}

function testReceiptBusinessType(workflowId) {
  if (workflowId === 'invoice_application_review') return 'invoice';
  if (workflowId === 'bookkeeping_review_posting') return 'bookkeeping';
  if (workflowId === 'filing_authorization_receipt') return 'tax_filing';
  if (workflowId === 'customer_acceptance_handover') return 'customer_handover';
  if (workflowId === 'employee_departure_transfer') return 'responsibility_transfer';
  if (workflowId === 'customer_pause_termination_archive') return 'service_archive';
  return workflowId;
}

function testReceiptSummary(execution, businessType, receiptId) {
  const authorizationId = execution.state.externalAuthorizationId || undefined;
  if (businessType === 'invoice') {
    return {
      invoice_number: `invoice_${receiptId}`,
      invoice_date: '2026-07-30',
      buyer_name: '云帆科技',
      amount_cents: 10000,
      tax_cents: 600,
      authorizationId
    };
  }
  if (businessType === 'bookkeeping') {
    return {
      period: execution.businessPeriod,
      voucher_count: 1,
      ledger_balanced: true,
      closing_record_ref: `closing_${receiptId}`
    };
  }
  if (businessType === 'tax_filing') {
    return {
      declaration_type: '增值税',
      period: execution.businessPeriod,
      acceptance_number: `acceptance_${receiptId}`,
      declared_amount_cents: 10000,
      payment_status: 'paid',
      authorizationId
    };
  }
  if (businessType === 'customer_handover') {
    return {
      handover_record_ref: `handover_${receiptId}`,
      confirmed_parties: '客户与交接负责人'
    };
  }
  if (businessType === 'responsibility_transfer') {
    return {
      responsibility_inventory_ref: `inventory_${receiptId}`,
      outgoing_owner: 'operator_outgoing',
      incoming_owner: 'operator_incoming',
      handover_record_ref: `handover_${receiptId}`
    };
  }
  if (businessType === 'service_archive') {
    return {
      service_decision_ref: `decision_${receiptId}`,
      effective_date: '2026-07-30',
      open_items_ref: `open_items_${receiptId}`,
      archive_record_ref: `archive_${receiptId}`
    };
  }
  return { receipt_type: businessType, authorizationId };
}

function publishedTenantKnowledge({
  id,
  organizationId,
  enterpriseId,
  capabilityId,
  versionId
}) {
  return {
    id,
    organizationId,
    enterpriseId: enterpriseId || null,
    scope: 'tenant',
    status: 'published',
    knowledgeVersionId: versionId,
    activePublishedVersionId: versionId,
    allowedCapabilityIds: [capabilityId],
    humanConfirmationRequired: true,
    professionalReview: { approved: true, reviewerUserId: 'professional_reviewer' },
    independentReview: { approved: true, reviewerUserId: 'independent_reviewer' },
    effectiveFrom: '2026-01-01T00:00:00.000Z',
    expiresAt: null,
    sourceStatus: 'verified_current',
    sourceCheckedAt: '2026-07-29T00:00:00.000Z',
    reviewDueAt: '2027-01-01T00:00:00.000Z'
  };
}
