import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import test from 'node:test';

import {
  createClientErrorRecorder,
  processClientErrorReport
} from './observability/client-error.js';
import { structuredLog } from './observability/runtime.js';

test('T77 client error recorder accepts only bounded metadata and emits a tenant-scoped structured event', () => {
  let line = '';
  const recorder = createClientErrorRecorder({
    now: () => 1_722_220_000_000,
    logger(event, fields) {
      structuredLog(event, fields, (value) => {
        line = value;
      });
    },
    increment() {}
  });

  const result = recorder.record({
    actor: {
      id: 'user_finance_001',
      organizationId: 'org_t77_001'
    },
    requestId: 'req_t77_client_001',
    traceId: 'trace_t77_client_001',
    input: {
      clientEventId: 'client_error_20260729_001',
      category: 'render_error',
      route: '/app/internal/org-admin/?taxpayer=91330100MA2B2C3D45',
      boundary: 'workspace',
      sourceRequestId: 'req_business_001',
      errorDigest: `sha256:${'a'.repeat(64)}`,
      message: '不得上传原始错误消息',
      stack: '不得上传原始堆栈',
      formValues: { taxpayerId: '91330100MA2B2C3D45' }
    },
    trustedContext: {
      enterpriseId: 'enterprise_t77_001',
      taskId: 'task_t77_001'
    }
  });

  assert.equal(result.accepted, true);
  assert.match(result.fingerprint, /^fp_(?:[a-f0-9]{8}-){3}[a-f0-9]{8}$/);
  const payload = JSON.parse(line);
  assert.equal(payload.event, 'frontend_client_error');
  assert.equal(payload.requestId, 'req_t77_client_001');
  assert.equal(payload.traceId, 'trace_t77_client_001');
  assert.equal(payload.sourceRequestId, 'req_business_001');
  assert.equal(payload.clientEventId, 'client_error_20260729_001');
  assert.equal(payload.organizationId, 'org_t77_001');
  assert.equal(payload.enterpriseId, 'enterprise_t77_001');
  assert.equal(payload.taskId, 'task_t77_001');
  assert.equal(payload.actorUserId, 'user_finance_001');
  assert.equal(payload.responsibleUserId, 'user_finance_001');
  assert.equal(payload.operation, 'frontend.render_error:/app/internal/org-admin');
  assert.equal(payload.resultStatus, 'failed');
  assert.equal(payload.errorCode, 'FRONTEND_RENDER_ERROR');
  assert.equal(payload.errorFingerprint, result.fingerprint);
  assert.equal(payload.auditId, '');
  assert.equal(line.includes('91330100MA2B2C3D45'), false);
  assert.equal(line.includes('原始错误消息'), false);
  assert.equal(line.includes('原始堆栈'), false);
});

test('T77 client error recorder rejects unauthenticated or malformed reports', () => {
  const recorder = createClientErrorRecorder({
    logger() {
      throw new Error('invalid reports must not be logged');
    },
    increment() {}
  });

  assert.deepEqual(recorder.record({
    actor: null,
    requestId: 'req_t77_client_unauthorized',
    traceId: 'trace_t77_client_unauthorized',
    input: {
      eventId: 'client_error_20260729_002',
      category: 'window_error',
      route: '/app/customer/'
    }
  }), {
    accepted: false,
    reason: 'CLIENT_ERROR_UNAUTHORIZED'
  });

  assert.deepEqual(recorder.record({
    actor: { id: 'user_a', organizationId: 'org_a' },
    requestId: 'req_t77_client_invalid',
    traceId: 'trace_t77_client_invalid',
    input: {
      eventId: 'bad',
      category: 'raw_stack_dump',
      route: 'https://attacker.invalid/?secret=value'
    }
  }), {
    accepted: false,
    reason: 'CLIENT_ERROR_REPORT_INVALID'
  });
});

test('T77 client error recorder rate limits repeated browser failures per authenticated actor', () => {
  let timestamp = 1_722_220_000_000;
  let logged = 0;
  const recorder = createClientErrorRecorder({
    now: () => timestamp,
    maxPerWindow: 2,
    windowMs: 60_000,
    logger() {
      logged += 1;
    },
    increment() {}
  });
  const report = {
    actor: { id: 'user_a', organizationId: 'org_a' },
    requestId: 'req_t77_client_rate',
    traceId: 'trace_t77_client_rate',
    input: {
      clientEventId: 'client_error_20260729_rate',
      category: 'unhandled_rejection',
      route: '/app/platform/',
      boundary: 'window'
    }
  };

  assert.equal(recorder.record(report).accepted, true);
  assert.equal(recorder.record(report).accepted, true);
  assert.deepEqual(recorder.record(report), {
    accepted: false,
    reason: 'CLIENT_ERROR_RATE_LIMITED'
  });
  assert.equal(logged, 2);

  timestamp += 60_001;
  assert.equal(recorder.record(report).accepted, true);
  assert.equal(logged, 3);
});

test('T77 client error API contract authenticates before accepting a bounded report', async () => {
  let received = null;
  let dispatched = null;
  const recorder = {
    record(report) {
      received = report;
      return { accepted: true, fingerprint: 'a'.repeat(32) };
    }
  };
  const authenticated = await processClientErrorReport({
    credential: 'opaque-session',
    authenticate: async (credential) => {
      assert.equal(credential, 'opaque-session');
      return {
        actor: {
          id: 'user_a',
          organizationId: 'org_a',
          enterpriseId: 'enterprise_customer_a',
          status: 'active'
        },
        session: { id: 'session_a', authenticationLevel: 'full' }
      };
    },
    recorder,
    validateContext: async (actor, requested) => {
      assert.equal(actor.id, 'user_a');
      assert.deepEqual(requested, {
        enterpriseId: 'enterprise_reported_a',
        taskId: 'task_reported_a'
      });
      return {
        enterpriseId: 'enterprise_validated_a',
        taskId: 'task_validated_a'
      };
    },
    onAccepted(details) {
      dispatched = details;
      throw new Error('alert delivery must not change the accepted response');
    },
    requestId: 'req_t77_api',
    traceId: 'trace_t77_api',
    input: {
      clientEventId: 'client_error_20260729_api',
      category: 'window_error',
      route: '/app/customer/',
      boundary: 'window',
      sourceRequestId: 'req_business_api',
      errorDigest: `sha256:${'b'.repeat(64)}`,
      enterpriseId: 'enterprise_reported_a',
      taskId: 'task_reported_a'
    }
  });
  assert.deepEqual(authenticated, {
    status: 202,
    body: { ok: true, accepted: true, fingerprint: 'a'.repeat(32) }
  });
  assert.equal(received.actor.id, 'user_a');
  assert.equal(received.requestId, 'req_t77_api');
  assert.deepEqual(received.trustedContext, {
    enterpriseId: 'enterprise_validated_a',
    taskId: 'task_validated_a'
  });
  assert.equal(dispatched.sourceRequestId, 'req_business_api');
  assert.equal(dispatched.enterpriseId, 'enterprise_validated_a');
  assert.equal(dispatched.taskId, 'task_validated_a');

  const unauthorized = await processClientErrorReport({
    credential: '',
    authenticate: async () => {
      throw new Error('authentication must not run without a credential');
    },
    recorder,
    input: {}
  });
  assert.deepEqual(unauthorized, {
    status: 401,
    body: { ok: false, error: 'UNAUTHORIZED' }
  });
});

test('T77 client error API accepts only full sessions for active actors', async () => {
  const recorder = {
    record() {
      throw new Error('ineligible sessions must not reach the recorder');
    }
  };
  const input = {
    clientEventId: 'client_error_security_001',
    category: 'window_error',
    route: '/app/platform/',
    boundary: 'window'
  };

  for (const authenticated of [
    {
      actor: { id: 'user_partial', organizationId: 'org_a', status: 'active' },
      session: { id: 'session_partial', authenticationLevel: 'mfa_pending' }
    },
    {
      actor: { id: 'user_disabled', organizationId: 'org_a', status: 'disabled' },
      session: { id: 'session_disabled', authenticationLevel: 'full' }
    },
    {
      actor: { id: 'user_pending', organizationId: 'org_a', status: 'pending' },
      session: { id: 'session_pending', authenticationLevel: 'full' }
    },
    {
      actor: { id: 'user_pending_deletion', organizationId: 'org_a', status: 'pending_deletion' },
      session: { id: 'session_pending_deletion', authenticationLevel: 'full' }
    },
    {
      actor: { id: 'user_deleted', organizationId: 'org_a', status: 'deleted' },
      session: { id: 'session_deleted', authenticationLevel: 'full' }
    },
    {
      actor: { id: 'user_unknown', organizationId: 'org_a' },
      session: { id: 'session_unknown', authenticationLevel: 'full' }
    }
  ]) {
    assert.deepEqual(await processClientErrorReport({
      credential: 'opaque-session',
      authenticate: async () => authenticated,
      recorder,
      input
    }), {
      status: 401,
      body: { ok: false, error: 'UNAUTHORIZED' }
    });
  }
});

test('T77 client error API drops unvalidated business context instead of trusting the browser', async () => {
  let received = null;
  const result = await processClientErrorReport({
    credential: 'opaque-session',
    authenticate: async () => ({
      actor: {
        id: 'user_a',
        organizationId: 'org_a',
        enterpriseId: 'enterprise_actor_a',
        status: 'active'
      },
      session: { id: 'session_a', authenticationLevel: 'full' }
    }),
    recorder: {
      record(report) {
        received = report;
        return { accepted: true, fingerprint: 'c'.repeat(32) };
      }
    },
    validateContext: async () => null,
    input: {
      clientEventId: 'client_error_context_001',
      category: 'render_error',
      route: '/app/customer/',
      boundary: 'workspace',
      enterpriseId: 'enterprise_other_tenant',
      taskId: 'task_other_tenant'
    }
  });

  assert.equal(result.status, 202);
  assert.deepEqual(received.trustedContext, {
    enterpriseId: 'enterprise_actor_a',
    taskId: ''
  });
});

test('T77 HTTP ingress wires the authenticated client error contract with a 4 KiB body limit', async () => {
  const source = await fs.readFile(new URL('./index.js', import.meta.url), 'utf8');
  assert.match(source, /url\.pathname === "\/api\/observability\/client-errors"/);
  assert.match(source, /readRawBody\(req, 4096\)/);
  assert.match(source, /processClientErrorReport\(\{/);
  assert.match(source, /credential: requestAuthCredential\(req\)/);
  assert.match(source, /recorder: clientErrorRecorder/);
  assert.match(source, /validateContext: validateClientErrorBusinessContext/);
  assert.match(source, /onAccepted:/);
  assert.match(source, /dispatchAlertsSafely\(getRuntimeMetrics\(\{\}\)/);
  assert.match(source, /requestId: req\.headers\["x-request-id"\]/);
  assert.match(source, /traceId: req\.headers\["x-trace-id"\]/);
});
