import test from 'node:test';
import assert from 'node:assert/strict';
import { PostgresBusinessCaseRepository } from './repositories/postgres-business-case-repository.js';

test('business case repository loads one customer-scoped object and related facts', async () => {
  const queries = [];
  const repository = new PostgresBusinessCaseRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    if (/FROM business_objects object/.test(text)) return { rows: [objectRow()] };
    return { rows: [] };
  }));

  const store = await repository.loadCustomerControlStore('org_a', 'object_a', 'customer_a');

  assert.equal(store.businessObjects[0].id, 'object_a');
  const objectQuery = queries.find((query) => /FROM business_objects object/.test(query.text));
  assert.match(objectQuery.text, /object\.organization_id = \$1 AND object\.id = \$2/);
  assert.match(objectQuery.text, /FOR UPDATE OF object/);
  assert.deepEqual(objectQuery.values, ['org_a', 'object_a', 'customer_a']);
  assert.equal(queries.some((query) => /FROM execution_evidence_records/.test(query.text)), true);
  assert.equal(queries.every((query) => !/FROM (business_objects|business_cases|execution_evidence_records|conversations)\b/.test(query.text)
    || query.values.includes('org_a')), true);
  assert.equal(queries.some((query) => /FROM formal_service_records/.test(query.text)), false);
});

test('business case repository reconstructs the current T80 execution state for customer control', async () => {
  const repository = new PostgresBusinessCaseRepository(fakePool(async (text) => {
    if (/FROM business_objects object/.test(text)) return { rows: [t80ObjectRow()] };
    if (/FROM tax_tasks/.test(text)) return { rows: [t80TaskRow()] };
    if (/FROM execution_evidence_records/.test(text)) {
      return { rows: [approvedEvidenceRow()] };
    }
    return { rows: [] };
  }));

  const store = await repository.loadCustomerControlStore(
    'org_a',
    'object_a',
    'customer_a'
  );

  assert.equal(store.taxTasks[0].t80Execution.workflowId, 'invoice_application_review');
  assert.equal(store.taxTasks[0].t80Execution.taxTaskId, 'task_a');
  assert.equal(store.taxTasks[0].t80Execution.state.mainStatus, 'completed');
  assert.equal(store.taxTasks[0].t80Execution.state.receiptId, 'evidence_current');
  assert.equal(store.executionEvidenceRecords[0].id, 'evidence_current');
  assert.equal(store.executionEvidenceRecords[0].reviewStatus, 'approved');
});

test('business case repository persists target object and case without full-table replacement', async () => {
  const queries = [];
  const repository = new PostgresBusinessCaseRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    return { rowCount: /UPDATE business_objects/.test(text) || /UPDATE business_cases/.test(text) ? 1 : 0, rows: [] };
  }));

  await repository.persistCustomerControl({
    organizationId: 'org_a',
    expectedObjectUpdatedAt: '2026-07-11T00:00:00.000Z',
    expectedCaseUpdatedAt: '2026-07-11T00:00:00.000Z',
    businessObject: { id: 'object_a', enterpriseId: 'enterprise_a', status: 'customer_confirmed', payload: {}, updatedAt: '2026-07-11T01:00:00.000Z' },
    businessCase: { id: 'case_a', enterpriseId: 'enterprise_a', status: 'customer_confirmed', draftStatus: 'ready', reviewStatus: 'approved', executionStatus: 'receipt_approved', customerConfirmationStatus: 'confirmed', currentOwnerUserId: 'customer_a', payload: {}, updatedAt: '2026-07-11T01:00:00.000Z' },
    businessObjectEvents: [], businessCaseEvents: [], tickets: [], ticketEvents: [], auditRows: []
  });

  const sql = queries.map((query) => query.text).join('\n');
  assert.match(sql, /UPDATE business_objects/);
  assert.match(sql, /UPDATE business_cases/);
  assert.doesNotMatch(sql, /DELETE FROM/);
  assert.doesNotMatch(sql, /pg_advisory/);
});

function objectRow() {
  return { id: 'object_a', organization_id: 'org_a', enterprise_id: 'enterprise_a', type: 'bookkeeping', status: 'customer_confirming', source_task_id: 'task_a', payload_json: '{}', created_at: '2026-07-11T00:00:00.000Z', updated_at: '2026-07-11T00:00:00.000Z' };
}

function t80ObjectRow() {
  return {
    ...objectRow(),
    payload_json: '{"t80WorkflowId":"invoice_application_review"}'
  };
}

function t80TaskRow() {
  return {
    id: 'task_a',
    organization_id: 'org_a',
    enterprise_id: 'enterprise_a',
    type: 'invoice',
    title: '开票申请与复核',
    summary: 'T80 客户确认测试',
    status: 'processing',
    status_label: '标准工作流已完成',
    source: 't80',
    source_message: '',
    created_by: 'operator_a',
    reviewed_by: 'reviewer_a',
    reviewed_at: '2026-07-11T00:55:00.000Z',
    idempotency_key: 'task-a-idempotency',
    version: 9,
    configuration_snapshot_json: '{"workflowId":"invoice_application_review"}',
    t80_workflow_id: 'invoice_application_review',
    t80_agent_id: 'invoice-agent',
    t80_business_period: '2026-07',
    t80_idempotency_fingerprint: 'fingerprint_a',
    t80_workflow_state_json: '{"mainStatus":"completed","receiptId":"evidence_current"}',
    created_at: '2026-07-11T00:00:00.000Z',
    updated_at: '2026-07-11T01:00:00.000Z'
  };
}

function approvedEvidenceRow() {
  return {
    id: 'evidence_current',
    organization_id: 'org_a',
    enterprise_id: 'enterprise_a',
    task_id: 'task_a',
    business_type: 'invoice',
    business_id: 'task_a',
    execution_mode: 'manual_external',
    external_system: '受控开票系统',
    external_task_id: 'external_a',
    business_result: 'succeeded',
    legal_effect: true,
    receipt_summary: '{}',
    receipt_file_refs: '["attachment_a"]',
    operator_user_id: 'operator_a',
    executed_at: '2026-07-11T00:50:00.000Z',
    reviewer_user_id: 'reviewer_a',
    reviewed_at: '2026-07-11T00:55:00.000Z',
    review_status: 'approved',
    failure_reason: null,
    idempotency_key: 'evidence-a-idempotency',
    version: 2,
    created_at: '2026-07-11T00:50:00.000Z',
    updated_at: '2026-07-11T00:55:00.000Z'
  };
}

function fakePool(handler) {
  return { async connect() { return { query: handler, release() {} }; } };
}
