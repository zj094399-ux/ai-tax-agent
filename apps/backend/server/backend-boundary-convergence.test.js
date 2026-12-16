import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SERVICE_BOUNDARIES,
  SERVICE_BOUNDARY_VERSION,
  checkServiceBoundaries
} from '../scripts/check-service-boundaries.js';

const backendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('P7-03 backend service boundaries are declared and guarded', async () => {
  const result = await checkServiceBoundaries(backendRoot);

  assert.equal(result.ok, true, result.violations.join('\n'));
  assert.equal(result.version, SERVICE_BOUNDARY_VERSION);
  assert.deepEqual(Object.keys(SERVICE_BOUNDARIES).sort(), [
    'accounting_service',
    'ai_service',
    'audit_service',
    'execution_service',
    'integration_service',
    'knowledge_service',
    'workflow_service'
  ]);
  assert.equal(result.boundaries.accounting_service.owns.includes('accounting'), true);
  assert.equal(result.boundaries.execution_service.owns.includes('execution-control'), true);
  assert.equal(result.boundaries.ai_service.owns.includes('ai-artifacts'), true);
  assert.equal(result.boundaries.knowledge_service.owns.includes('knowledge-os'), true);
  assert.equal(result.boundaries.workflow_service.owns.includes('workflow-accounting'), false);
  assert.equal(result.boundaries.ai_service.owns.includes('agent-tools'), false);
  assert.equal(result.boundaries.ai_service.owns.includes('agent-orchestration'), true);
});
