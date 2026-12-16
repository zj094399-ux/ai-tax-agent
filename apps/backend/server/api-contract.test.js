import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  assertBootstrapDTOShape,
  bootstrapDtoFields
} from '../../../packages/api-contract/src/bootstrap.js';
import { buildBootstrapDTO } from './contracts/bootstrap.js';
import { createInitialStore, publicStoreForUser } from './logic.js';

const root = path.resolve('../..');
const openApiFile = path.join(root, 'packages/api-contract/openapi.yaml');

test('OpenAPI contract covers core split endpoints', async () => {
  const openapi = await fs.readFile(openApiFile, 'utf8');
  for (const endpoint of [
    '/api/auth/captcha',
    '/api/auth/login',
    '/api/auth/logout',
    '/api/bootstrap',
    '/api/chat/messages',
    '/api/chat/attachments',
    '/api/agents/list',
    '/api/agents/update',
    '/api/agent-workflows/list',
    '/api/agent-workflows/save-draft',
    '/api/agent-workflows/validate',
    '/api/agent-workflows/test',
    '/api/agent-workflows/publish',
    '/api/agent-workflows/rollback',
    '/api/t80/configuration/list',
    '/api/t80/configuration/save-draft',
    '/api/t80/configuration/publish',
    '/api/t80/configuration/rollback',
    '/api/t80/workflow-executions/transition',
    '/api/knowledge-base',
    '/api/knowledge-workflow/drafts',
    '/api/knowledge-workflow/update',
    '/api/knowledge-workflow/publish',
    '/api/knowledge-workflow/list',
    '/api/knowledge-governance/list',
    '/api/knowledge-governance/sources',
    '/api/knowledge-governance/versions',
    '/api/knowledge-governance/publish',
    '/api/knowledge-governance/rollback',
    '/api/knowledge-governance/deprecate',
    '/api/policy-updates/list',
    '/api/platform/policy-updates/list',
    '/api/policy-updates/run',
    '/api/policy-updates/review',
    '/api/accounting/account-books/list',
    '/api/accounting/operator-overview',
    '/api/accounting/account-books/overview',
    '/api/accounting/documents/list',
    '/api/accounting/vouchers/list',
    '/api/accounting/voucher-drafts/create',
    '/api/accounting/voucher-drafts/from-bookkeeping-review',
    '/api/accounting/voucher-drafts/update',
    '/api/accounting/voucher-drafts/submit-review',
    '/api/accounting/voucher-drafts/approve',
    '/api/accounting/voucher-drafts/review',
    '/api/accounting/vouchers/request-posting',
    '/api/accounting/posting-requests/list',
    '/api/accounting/posting-requests/review',
    '/api/accounting/vouchers/post',
    '/api/accounting/subjects/balances',
    '/api/accounting/ledger',
    '/api/accounting/trial-balance/generate',
    '/api/accounting/statements/generate',
    '/api/accounting/reports/export',
    '/api/accounting/filing-preparation/check',
    '/api/accounting/filing-receipts/archive',
    '/api/ai-artifacts/list',
    '/api/ai-artifacts/review',
    '/api/agent-evaluation/metrics',
    '/api/org/operations/overview',
    '/api/org/customers/assignment/update',
    '/api/org/customers/service/update',
    '/api/org/customers/lifecycle/transition',
    '/api/org/customers/exceptions/action',
    '/api/org/customers/billing/update',
    '/api/platform/agents/quality',
    '/api/platform/service-templates/list',
    '/api/platform/service-templates/create',
    '/api/platform/service-templates/import',
    '/api/platform/service-templates/save-draft',
    '/api/platform/service-templates/validate',
    '/api/platform/service-templates/test',
    '/api/platform/service-templates/publish',
    '/api/platform/service-templates/rollback',
    '/api/platform/global-knowledge/list',
    '/api/platform/global-knowledge/drafts',
    '/api/platform/global-knowledge/initialize-v1',
    '/api/platform/global-knowledge/update',
    '/api/platform/global-knowledge/new-version',
    '/api/platform/global-knowledge/submit',
    '/api/platform/global-knowledge/professional-review',
    '/api/platform/global-knowledge/independent-review',
    '/api/platform/global-knowledge/publish',
    '/api/platform/global-knowledge/rollback',
    '/api/platform/suppliers/list',
    '/api/platform/suppliers/upsert',
    '/api/platform/suppliers/costs/record',
    '/api/platform/announcements/list',
    '/api/platform/announcements/save-draft',
    '/api/platform/announcements/submit',
    '/api/platform/announcements/publish',
    '/api/platform/announcements/withdraw',
    '/api/platform/rollouts/list',
    '/api/platform/rollouts/save-draft',
    '/api/platform/rollouts/validate',
    '/api/platform/rollouts/submit',
    '/api/platform/rollouts/publish',
    '/api/platform/rollouts/rollback',
    '/api/platform/operations/pending',
    '/api/platform/external-governance/list',
    '/api/platform/external-governance/admissions/save-draft',
    '/api/platform/external-governance/admissions/validate',
    '/api/platform/external-governance/admissions/submit',
    '/api/platform/external-governance/admissions/publish',
    '/api/platform/external-governance/admissions/transition',
    '/api/platform/external-governance/pilots/save-draft',
    '/api/platform/external-governance/pilots/submit',
    '/api/platform/external-governance/pilots/publish',
    '/api/platform/external-governance/pilots/rollback',
    '/api/platform/external-governance/policies/save-draft',
    '/api/platform/external-governance/policies/submit',
    '/api/platform/external-governance/policies/publish',
    '/api/platform/external-governance/distributions/start',
    '/api/platform/external-governance/distributions/retry',
    '/api/platform/external-governance/distributions/rollback',
    '/api/platform/task-state-pilot/report',
    '/api/platform/task-state-pilot/rehearse',
    '/api/settings'
  ]) {
    assert.match(openapi, new RegExp(`^  ${escapeRegExp(endpoint)}:`, 'm'), endpoint);
  }
  for (const schema of [
    'ResultEvidenceRef',
    'ResultLayer',
    'AIArtifact',
    'LayeredExecutionResponse',
    'T80TenantConfiguration',
    'T80ConfigurationMutationResponse',
    'T80ConfigurationVersionConflictResponse',
    'T80WorkflowExecutionTransitionRequest',
    'T80WorkflowExecutionTransitionResponse'
  ]) {
    assert.match(openapi, new RegExp(`^    ${schema}:`, 'm'), `schema ${schema}`);
  }
  assert.match(
    openapi,
    /T80_CONFIGURATION_VERSION_CONFLICT/,
    'T80 optimistic-lock conflict code'
  );
});

test('BootstrapDTO OpenAPI fields match shared DTO definition and backend output', async () => {
  const openapi = await fs.readFile(openApiFile, 'utf8');
  for (const field of bootstrapDtoFields) {
    assert.match(openapi, new RegExp(`\\n        - ${field}\\n`), `required ${field}`);
    assert.match(openapi, new RegExp(`\\n        ${field}:\\n`), `property ${field}`);
  }

  const store = createInitialStore();
  const publicStore = publicStoreForUser(store, 'user_admin');
  publicStore.fixedAgents = [];
  publicStore.agentWorkflows = [];
  publicStore.agentInvocations = [];
  const dto = buildBootstrapDTO(publicStore);
  assert.equal(assertBootstrapDTOShape(dto), true);
  assert.equal(dto.currentUser.id, 'user_admin');
  assert.equal(dto.organization.id, store.organizations[0].id);
  assert.equal(dto.organizations.length, 1);
  assert.ok(dto.knowledgeBase.every((entry) => !entry.tenantId || entry.scope === 'global' || entry.tenantId === store.organizations[0].id));
});

test('independent approval denial is exposed as a stable forbidden business error', async () => {
  const serverSource = await fs.readFile(path.join(root, 'apps/backend/server/index.js'), 'utf8');
  assert.match(serverSource, /["']SELF_APPROVAL_FORBIDDEN["'].*\? 403/s);
});

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
