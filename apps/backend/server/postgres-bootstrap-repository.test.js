import test from 'node:test';
import assert from 'node:assert/strict';
import { PostgresBootstrapRepository } from './repositories/postgres-bootstrap-repository.js';

test('bootstrap repository scopes every business query and never selects credentials',async()=>{const queries=[];const repository=new PostgresBootstrapRepository(fakePool(async(text,values)=>{queries.push({text,values});if(/SELECT DISTINCT enterprise_id/.test(text))return{rows:[{enterprise_id:'ent_a'}]};return{rows:[]};}));await repository.load({id:'user_a',organizationId:'org_a',role:'service',roles:['finance_operator']});const sql=queries.map(item=>item.text).join('\n');assert.match(sql,/organization_id=\$1|organization_id = \$1/);assert.match(sql,/ANY\(\$2::text\[\]\)/);assert.doesNotMatch(sql,/password_hash|token_hash|SELECT \* FROM users/);});

test('bootstrap repository loads only the authenticated user memory for consultation context', async () => {
  const queries = [];
  const repository = new PostgresBootstrapRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    if (/SELECT DISTINCT enterprise_id/.test(text)) return { rows: [{ enterprise_id: 'ent_a' }] };
    if (/FROM user_memories/.test(text)) return { rows: [{ user_id: 'user_a', profile: JSON.stringify({ profile: { city: '杭州' }, items: [] }), updated_at: 'now' }] };
    return { rows: [] };
  }));

  const store = await repository.load({ id: 'user_a', organizationId: 'org_a', role: 'service', roles: ['finance_operator'] });

  assert.equal(store.userMemories.user_a.profile.city, '杭州');
  const memoryQuery = queries.find((item) => /FROM user_memories/.test(item.text));
  assert.deepEqual(memoryQuery.values, ['org_a', 'user_a']);
});

test('bootstrap repository carries trusted enterprise grants into customer consultation context', async () => {
  const queries = [];
  const repository = new PostgresBootstrapRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    if (/SELECT DISTINCT enterprise_id/.test(text)) return { rows: [{ enterprise_id: 'ent_a' }] };
    if (/FROM organizations/.test(text)) return { rows: [{ id: 'org_a', name: '机构甲', status: 'active' }] };
    if (/FROM enterprises/.test(text)) return { rows: [{ id: 'ent_a', organization_id: 'org_a', name: '客户甲', status: 'active' }] };
    return { rows: [] };
  }));

  const store = await repository.load({
    id: 'customer_a',
    organizationId: 'org_a',
    role: 'customer',
    roles: ['enterprise_user']
  });

  assert.deepEqual(store.userEnterpriseAccess, [{
    organizationId: 'org_a',
    userId: 'customer_a',
    enterpriseId: 'ent_a',
    accessLevel: 'write'
  }]);
  const grantQuery = queries.find((item) => /SELECT DISTINCT enterprise_id/.test(item.text));
  assert.match(grantQuery.text, /FROM user_enterprise_access/);
  assert.doesNotMatch(grantQuery.text, /FROM user_profiles|FROM conversations/);
  assert.deepEqual(grantQuery.values, ['org_a', 'customer_a']);
});

test('bootstrap conversation carries tenant identity used by session ownership checks', async () => {
  const repository = new PostgresBootstrapRepository(fakePool(async (text) => {
    if (/SELECT DISTINCT enterprise_id/.test(text)) return { rows: [{ enterprise_id: 'ent_a' }] };
    if (/FROM organizations/.test(text)) return { rows: [{ id: 'org_a', name: '机构甲', status: 'active' }] };
    if (/FROM enterprises/.test(text)) return { rows: [{ id: 'ent_a', organization_id: 'org_a', name: '客户甲', status: 'active' }] };
    if (/FROM conversations c/.test(text)) return { rows: [{
      id: 'conversation_a', organization_id: 'org_a', enterprise_id: 'ent_a',
      created_by: 'customer_a', customer_user_id: 'customer_a', created_at: 'before', updated_at: 'before'
    }] };
    return { rows: [] };
  }));

  const store = await repository.load({
    id: 'customer_a', organizationId: 'org_a', role: 'customer', roles: ['enterprise_user']
  });

  assert.equal(store.sessions[0].tenantId, 'org_a');
  assert.equal(store.sessions[0].organizationId, 'org_a');
});

test('customer bootstrap keeps supplement conclusions but hides internal reviewer ids', async () => {
  const repository = new PostgresBootstrapRepository(fakePool(async (text) => {
    if (/SELECT DISTINCT enterprise_id/.test(text)) return { rows: [{ enterprise_id: 'ent_a' }] };
    if (/SELECT \* FROM invoice_workflows/.test(text)) return { rows: [{
      id: 'invoice_a',
      organization_id: 'org_a',
      enterprise_id: 'ent_a',
      conversation_id: 'conversation_a',
      customer_user_id: 'customer_a',
      created_by: 'customer_a',
      business_status: 'supplement_required',
      title: '开票事项',
      taxpayer_identifier: '',
      buyer_name: '',
      buyer_taxpayer_identifier: '',
      seller_name: '',
      seller_taxpayer_identifier: '',
      email: '',
      total_amount_cents: 0,
      total_tax_cents: 0,
      metadata: JSON.stringify({
        supplementAttachmentReviews: {
          attachment_a: {
            attachmentId: 'attachment_a',
            status: 'accepted',
            reviewedBy: 'finance_internal_user',
            reviewedAt: '2026-07-18T00:00:00.000Z',
            version: 2
          }
        }
      }),
      created_at: 'before',
      updated_at: 'after'
    }] };
    return { rows: [] };
  }));

  const store = await repository.load({
    id: 'customer_a',
    organizationId: 'org_a',
    role: 'customer',
    roles: ['enterprise_user']
  });
  const review = store.invoices[0].supplementAttachmentReviews.attachment_a;
  assert.equal(review.status, 'accepted');
  assert.equal('reviewedBy' in review, false);
});

test('bootstrap repository rebuilds persisted T80 task columns into the nested frontend contract', async () => {
  const configurationSnapshot = {
    workflowId: 'bookkeeping_review_posting',
    workflowVersionId: 't80-workflows-v1',
    agentConfigVersionId: 't80-agents-v1'
  };
  const workflowState = {
    mainStatus: 'processing',
    reviewStatus: 'approved',
    receiptStatus: 'pending'
  };
  const repository = new PostgresBootstrapRepository(fakePool(async (text) => {
    if (/SELECT DISTINCT enterprise_id/.test(text)) return { rows: [{ enterprise_id: 'ent_a' }] };
    if (/FROM tax_tasks/.test(text)) return { rows: [{
      id: 'task_t80_a',
      organization_id: 'org_a',
      enterprise_id: 'ent_a',
      type: 'tax',
      status: 'processing',
      idempotency_key: 'intent:bookkeeping:2026-08',
      version: 4,
      configuration_snapshot_json: JSON.stringify(configurationSnapshot),
      t80_workflow_id: 'bookkeeping_review_posting',
      t80_agent_id: 'bookkeeping-agent',
      t80_business_period: '2026-08',
      t80_idempotency_fingerprint: 'f'.repeat(64),
      t80_workflow_state_json: JSON.stringify(workflowState),
      created_at: '2026-08-01T01:00:00.000Z',
      updated_at: '2026-08-01T02:00:00.000Z'
    }] };
    return { rows: [] };
  }));

  const store = await repository.load({
    id: 'operator_a', organizationId: 'org_a', role: 'service', roles: ['finance_operator']
  });

  const task = store.taxTasks[0];
  assert.deepEqual(task.configurationSnapshot, configurationSnapshot);
  assert.deepEqual(task.t80Execution, {
    id: 't80_execution_task_t80_a',
    taxTaskId: 'task_t80_a',
    organizationId: 'org_a',
    enterpriseId: 'ent_a',
    workflowId: 'bookkeeping_review_posting',
    agentId: 'bookkeeping-agent',
    businessPeriod: '2026-08',
    idempotencyKey: 'intent:bookkeeping:2026-08',
    idempotencyFingerprint: 'f'.repeat(64),
    configurationSnapshot,
    state: workflowState,
    createdAt: '2026-08-01T01:00:00.000Z',
    updatedAt: '2026-08-01T02:00:00.000Z'
  });
  assert.equal('t80WorkflowId' in task, false);
  assert.equal('t80WorkflowState' in task, false);
});

test('bootstrap repository leaves a legacy tax task without T80 columns unchanged', async () => {
  const repository = new PostgresBootstrapRepository(fakePool(async (text) => {
    if (/SELECT DISTINCT enterprise_id/.test(text)) return { rows: [{ enterprise_id: 'ent_a' }] };
    if (/FROM tax_tasks/.test(text)) return { rows: [{
      id: 'task_legacy_a',
      organization_id: 'org_a',
      enterprise_id: 'ent_a',
      type: 'tax',
      status: 'created',
      idempotency_key: 'legacy:task:a',
      configuration_snapshot_json: null,
      t80_workflow_id: null,
      t80_agent_id: null,
      t80_business_period: null,
      t80_idempotency_fingerprint: null,
      t80_workflow_state_json: null,
      created_at: '2026-07-01T01:00:00.000Z',
      updated_at: '2026-07-01T01:00:00.000Z'
    }] };
    return { rows: [] };
  }));

  const store = await repository.load({
    id: 'operator_a', organizationId: 'org_a', role: 'service', roles: ['finance_operator']
  });

  assert.deepEqual(store.taxTasks[0], {
    id: 'task_legacy_a',
    organizationId: 'org_a',
    enterpriseId: 'ent_a',
    type: 'tax',
    status: 'created',
    idempotencyKey: 'legacy:task:a',
    createdAt: '2026-07-01T01:00:00.000Z',
    updatedAt: '2026-07-01T01:00:00.000Z'
  });
  assert.equal('configurationSnapshot' in store.taxTasks[0], false);
  assert.equal('t80Execution' in store.taxTasks[0], false);
});

function fakePool(handler){return{async connect(){return{query:handler,release(){}};}};}
