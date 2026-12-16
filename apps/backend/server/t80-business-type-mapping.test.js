import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createOrSyncBusinessObject } from './business-objects/service.js';
import {
  BusinessInsightEngine,
  buildEnterpriseInsightMetrics
} from './insights/business-insight-engine.js';
import { AlertEngine } from './insights/alert-engine.js';
import { applyMigrations } from './db/connection.js';
import { buildPostgresColumnReconciliationStatements } from './db/postgres-schema.js';
import { FOUNDATION_MIGRATIONS, FOUNDATION_SCHEMA_VERSION } from './db/schema.js';

const REFERENCE_DATE = new Date('2026-08-01T00:00:00.000Z');

const T80_BUSINESS_TYPES = Object.freeze([
  ['customer_acceptance_handover', 'consultation', 'customer_acceptance'],
  ['monthly_service_materials', 'material', 'monthly_service'],
  ['invoice_application_review', 'invoice', 'invoice'],
  ['bookkeeping_review_posting', 'bookkeeping', 'bookkeeping'],
  ['filing_authorization_receipt', 'tax', 'tax_filing'],
  ['exception_resolution_recheck', 'risk', 'risk'],
  ['employee_departure_transfer', 'responsibility_transfer', 'employee_transfer'],
  ['customer_pause_termination_archive', 'customer_pause', 'customer_pause']
]);

test('T80 workflow identity authoritatively maps business objects and cases without risk pollution', () => {
  const store = emptyStore();
  const context = scopedContext();
  for (const [workflowId, taskType, expectedType] of T80_BUSINESS_TYPES) {
    const task = t80Task(workflowId, taskType);
    store.taxTasks.push(task);
    const businessObject = createOrSyncBusinessObject(store, task, context);
    const businessCase = store.businessCases.find(
      (item) => item.sourceTaskId === task.id
    );

    assert.equal(businessObject.type, expectedType, workflowId);
    assert.equal(businessCase.businessType, expectedType, workflowId);
  }

  for (const businessObject of store.businessObjects) {
    businessObject.payload.riskLevel = 'high';
  }
  const metrics = buildEnterpriseInsightMetrics(store, context, REFERENCE_DATE);
  assert.equal(metrics.riskCount, 1);
  assert.equal(
    metrics.trends.risk.reduce((sum, item) => sum + item.value, 0),
    1
  );

  const alerts = new AlertEngine().evaluate(store, context, {
    referenceDate: REFERENCE_DATE
  });
  assert.deepEqual(
    alerts.filter((item) => item.ruleCode === 'HIGH_RISK_REVIEW_REQUIRED')
      .map((item) => item.relatedId),
    [store.businessObjects.find((item) => item.type === 'risk').id]
  );

  const serviceObject = store.businessObjects.find(
    (item) => item.type === 'customer_acceptance'
  );
  const insights = new BusinessInsightEngine().analyze(store, context, {
    businessObject: serviceObject
  });
  const objectInsight = insights.find(
    (item) => item.insightKey === `object:${serviceObject.id}`
  );
  assert.equal(objectInsight.type, 'efficiency');
  assert.doesNotMatch(`${objectInsight.title}${objectInsight.explanation}`, /风险事项|风险提示/);
});

test('legacy aliases stay compatible and T80 synchronization repairs previously polluted risk types', () => {
  const aliases = [
    ['consultation', 'customer_acceptance'],
    ['customer_acceptance', 'customer_acceptance'],
    ['material', 'monthly_service'],
    ['collection', 'monthly_service'],
    ['monthly', 'monthly_service'],
    ['responsibility_transfer', 'employee_transfer'],
    ['employee_transfer', 'employee_transfer'],
    ['customer_termination', 'customer_pause'],
    ['customer_pause', 'customer_pause'],
    ['risk', 'risk']
  ];
  for (const [taskType, expectedType] of aliases) {
    const store = emptyStore();
    const task = legacyTask(taskType);
    store.taxTasks.push(task);
    const object = createOrSyncBusinessObject(store, task, scopedContext());
    assert.equal(object.type, expectedType, taskType);
    assert.equal(store.businessCases[0].businessType, expectedType, taskType);
  }

  const store = emptyStore();
  const task = t80Task('customer_acceptance_handover', 'consultation');
  store.taxTasks.push(task);
  store.businessObjects.push({
    id: 'business_object_polluted',
    organizationId: task.organizationId,
    enterpriseId: task.enterpriseId,
    type: 'risk',
    status: 'generated',
    sourceTaskId: task.id,
    payload: { title: task.title, riskLevel: 'high' },
    createdAt: task.createdAt,
    updatedAt: task.updatedAt
  });
  store.businessCases.push({
    id: 'business_case_polluted',
    organizationId: task.organizationId,
    enterpriseId: task.enterpriseId,
    source: task.source,
    businessType: 'risk',
    status: 'created',
    materialStatus: 'not_required',
    draftStatus: 'not_started',
    reviewStatus: 'not_started',
    executionMode: 'manual_external',
    executionStatus: 'not_started',
    customerConfirmationStatus: 'not_started',
    currentOwnerUserId: null,
    sourceTaskId: task.id,
    businessObjectId: 'business_object_polluted',
    idempotencyKey: `business-case:${task.id}`,
    payload: {},
    createdAt: task.createdAt,
    updatedAt: task.updatedAt
  });

  const repaired = createOrSyncBusinessObject(store, task, scopedContext());
  assert.equal(repaired.type, 'customer_acceptance');
  assert.equal(store.businessCases[0].businessType, 'customer_acceptance');
  assert.equal(
    buildEnterpriseInsightMetrics(store, scopedContext(), REFERENCE_DATE).riskCount,
    0
  );
});

test('business type migration preserves legacy rows and expands SQLite and PostgreSQL constraints', () => {
  assert.ok(FOUNDATION_SCHEMA_VERSION >= 30);
  assert.equal(
    FOUNDATION_MIGRATIONS.find((migration) => migration.name === 't80_business_type_expansion')?.version,
    30
  );
  const database = new DatabaseSync(':memory:');
  try {
    database.exec('PRAGMA foreign_keys = ON');
    applyMigrationRange(database, 29);
    seedLegacyRiskBusinessCase(database);

    applyMigrations(database);

    assert.equal(
      database.prepare('SELECT COUNT(*) AS count FROM schema_migrations').get().count,
      FOUNDATION_SCHEMA_VERSION
    );
    assert.equal(
      database.prepare('SELECT type FROM business_objects WHERE id = ?')
        .get('business_object_legacy').type,
      'risk'
    );
    assert.equal(
      database.prepare('SELECT business_type FROM business_cases WHERE id = ?')
        .get('business_case_legacy').business_type,
      'risk'
    );
    assert.equal(
      database.prepare('SELECT business_object_id FROM business_cases WHERE id = ?')
        .get('business_case_legacy').business_object_id,
      'business_object_legacy'
    );
    assert.deepEqual(
      { ...database.prepare(`
        SELECT business_object_id, action, from_status, to_status, note
        FROM business_object_events WHERE id = ?
      `).get('business_object_event_legacy') },
      {
        business_object_id: 'business_object_legacy',
        action: 'created',
        from_status: null,
        to_status: 'generated',
        note: 'legacy object event'
      }
    );
    assert.deepEqual(
      { ...database.prepare(`
        SELECT business_case_id, action, from_status, to_status, note, detail_json
        FROM business_case_events WHERE id = ?
      `).get('business_case_event_legacy') },
      {
        business_case_id: 'business_case_legacy',
        action: 'created',
        from_status: null,
        to_status: 'created',
        note: 'legacy case event',
        detail_json: '{"legacy":true}'
      }
    );
    for (const type of [
      'customer_acceptance',
      'monthly_service',
      'employee_transfer',
      'customer_pause'
    ]) {
      database.prepare(`
        UPDATE business_objects SET type = ? WHERE id = 'business_object_legacy'
      `).run(type);
      database.prepare(`
        UPDATE business_cases SET business_type = ? WHERE id = 'business_case_legacy'
      `).run(type);
    }
    assert.deepEqual(database.prepare('PRAGMA foreign_key_check').all(), []);

    const postgresReconciliation = buildPostgresColumnReconciliationStatements().join('\n');
    assert.match(postgresReconciliation, /business_objects_type_check/);
    assert.match(postgresReconciliation, /business_cases_business_type_check/);
    for (const type of [
      'customer_acceptance',
      'monthly_service',
      'employee_transfer',
      'customer_pause'
    ]) {
      assert.match(postgresReconciliation, new RegExp(`'${type}'`));
    }
  } finally {
    database.close();
  }
});

function t80Task(workflowId, taskType) {
  const timestamp = REFERENCE_DATE.toISOString();
  return {
    id: `task_${workflowId}`,
    organizationId: 'org_a',
    enterpriseId: 'enterprise_a',
    type: taskType,
    title: `T80 ${workflowId}`,
    summary: 'fictional task',
    status: 'pending',
    source: 't80_test',
    sourceMessage: '',
    createdBy: 'operator_a',
    idempotencyKey: `t80:${workflowId}`,
    createdAt: timestamp,
    updatedAt: timestamp,
    t80Execution: {
      workflowId,
      state: {
        mainStatus: 'processing',
        reviewStatus: 'pending',
        receiptId: null
      }
    }
  };
}

function legacyTask(taskType) {
  const timestamp = REFERENCE_DATE.toISOString();
  return {
    id: `legacy_${taskType}`,
    organizationId: 'org_a',
    enterpriseId: 'enterprise_a',
    type: taskType,
    title: `Legacy ${taskType}`,
    summary: 'fictional task',
    status: 'pending',
    source: 'legacy_test',
    sourceMessage: '',
    createdBy: 'operator_a',
    idempotencyKey: `legacy:${taskType}`,
    createdAt: timestamp,
    updatedAt: timestamp
  };
}

function emptyStore() {
  return {
    taxTasks: [],
    businessObjects: [],
    businessObjectEvents: [],
    businessCases: [],
    businessCaseEvents: [],
    businessInsights: [],
    businessAlerts: [],
    auditLogs: []
  };
}

function scopedContext() {
  return {
    organizationId: 'org_a',
    enterpriseId: 'enterprise_a',
    allowedEnterpriseIds: ['enterprise_a'],
    actorUserId: 'operator_a',
    roles: ['accounting_operator']
  };
}

function applyMigrationRange(database, maximumVersion) {
  for (const migration of FOUNDATION_MIGRATIONS.filter(
    (item) => item.version <= maximumVersion
  )) {
    if (migration.disableForeignKeys) database.exec('PRAGMA foreign_keys = OFF');
    try {
      database.exec('BEGIN IMMEDIATE');
      database.exec(migration.sql);
      database.prepare(`
        INSERT INTO schema_migrations (version, name, applied_at, checksum)
        VALUES (?, ?, ?, ?)
      `).run(
        migration.version,
        migration.name,
        REFERENCE_DATE.toISOString(),
        migration.checksum
      );
      database.exec('COMMIT');
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    } finally {
      if (migration.disableForeignKeys) database.exec('PRAGMA foreign_keys = ON');
    }
  }
}

function seedLegacyRiskBusinessCase(database) {
  const timestamp = REFERENCE_DATE.toISOString();
  database.exec(`
    INSERT INTO organizations (id, name, status, created_at, updated_at)
    VALUES ('org_a', 'fictional organization', 'active', '${timestamp}', '${timestamp}');
    INSERT INTO enterprises (
      id, organization_id, name, taxpayer_identifier, credit_code, enterprise_type,
      industry, has_agent, onboarding_status, tax_config, status, created_at, updated_at
    ) VALUES (
      'enterprise_a', 'org_a', 'fictional enterprise', 'FICTIONAL-TAX-ID',
      'FICTIONAL-CREDIT-ID', 'small', 'service', 1, 'CONFIRMED', '{}', 'active',
      '${timestamp}', '${timestamp}'
    );
    INSERT INTO users (
      id, organization_id, username, password_hash, display_name, status,
      created_at, updated_at
    ) VALUES (
      'operator_a', 'org_a', 'operator', 'pbkdf2$fictional', 'fictional operator',
      'active', '${timestamp}', '${timestamp}'
    );
    INSERT INTO tax_tasks (
      id, organization_id, enterprise_id, type, title, summary, status, status_label,
      source, source_message, created_by, reviewed_by, reviewed_at, idempotency_key,
      version, created_at, updated_at
    ) VALUES (
      'task_legacy', 'org_a', 'enterprise_a', 'consultation', 'legacy task', '',
      'pending', 'pending', 'legacy_test', '', 'operator_a', NULL, NULL,
      'legacy:task', 1, '${timestamp}', '${timestamp}'
    );
    INSERT INTO business_objects (
      id, organization_id, enterprise_id, type, status, source_task_id,
      payload_json, created_at, updated_at
    ) VALUES (
      'business_object_legacy', 'org_a', 'enterprise_a', 'risk', 'generated',
      'task_legacy', '{}', '${timestamp}', '${timestamp}'
    );
    INSERT INTO business_cases (
      id, organization_id, enterprise_id, business_type, status, source_task_id,
      business_object_id, idempotency_key, created_at, updated_at
    ) VALUES (
      'business_case_legacy', 'org_a', 'enterprise_a', 'risk', 'created',
      'task_legacy', 'business_object_legacy', 'business-case:task_legacy',
      '${timestamp}', '${timestamp}'
    );
    INSERT INTO business_object_events (
      id, business_object_id, organization_id, enterprise_id, actor_user_id,
      action, from_status, to_status, note, created_at
    ) VALUES (
      'business_object_event_legacy', 'business_object_legacy', 'org_a',
      'enterprise_a', 'operator_a', 'created', NULL, 'generated',
      'legacy object event', '${timestamp}'
    );
    INSERT INTO business_case_events (
      id, business_case_id, organization_id, enterprise_id, actor_user_id,
      action, from_status, to_status, note, detail_json, created_at
    ) VALUES (
      'business_case_event_legacy', 'business_case_legacy', 'org_a',
      'enterprise_a', 'operator_a', 'created', NULL, 'created',
      'legacy case event', '{"legacy":true}', '${timestamp}'
    );
  `);
}
