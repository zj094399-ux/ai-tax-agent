import test from 'node:test';
import assert from 'node:assert/strict';
import { CapacityBusyError } from './http/admission-controller.js';
import {
  CRITICAL_ROUTE_PERMISSIONS,
  createRequestAdmission,
  resolveAdmissionLane,
  writeCapacityBusyResponse
} from './http/request-admission.js';

const criticalRoutes = [
  ['POST', '/api/approvals/review'],
  ['POST', '/api/accounting/voucher-drafts/approve'],
  ['POST', '/api/accounting/voucher-drafts/review'],
  ['POST', '/api/accounting/vouchers/request-posting'],
  ['POST', '/api/accounting/posting-requests/review'],
  ['POST', '/api/accounting/vouchers/post'],
  ['POST', '/api/accounting/filing-receipts/archive'],
  ['GET', '/api/metrics']
];

const fullAuthentication = {
  actor: { id: 'user-reviewer', mustChangePassword: false },
  session: { authenticationLevel: 'full' }
};

test('only the fixed critical routes promote a fully authorized session', async () => {
  const checked = [];
  const deps = {
    authenticate: async (credential) => credential === 'valid' ? fullAuthentication : null,
    permissionCheck: (actor, permission, route) => {
      checked.push({ actor, permission, route });
      return true;
    }
  };

  assert.equal(CRITICAL_ROUTE_PERMISSIONS.size, criticalRoutes.length);
  for (const [method, pathname] of criticalRoutes) {
    assert.equal(await resolveAdmissionLane({ method, pathname, credential: 'valid' }, deps), 'critical');
  }
  assert.equal(checked.length, criticalRoutes.length);
  assert.equal(await resolveAdmissionLane({
    method: 'POST',
    pathname: '/api/unknown',
    credential: 'valid',
    headers: { 'x-priority': 'critical' }
  }, deps), 'standard');
  assert.equal(await resolveAdmissionLane({
    method: 'GET',
    pathname: '/api/accounting/vouchers/post',
    credential: 'valid'
  }, deps), 'standard');
});

test('unknown, unauthenticated, incomplete, password-pending and unauthorized requests stay standard', async () => {
  const scenarios = [
    { authenticated: null, permission: true },
    { authenticated: { actor: fullAuthentication.actor, session: { authenticationLevel: 'mfa_pending' } }, permission: true },
    { authenticated: { actor: { ...fullAuthentication.actor, mustChangePassword: true }, session: fullAuthentication.session }, permission: true },
    { authenticated: fullAuthentication, permission: false }
  ];

  for (const scenario of scenarios) {
    const lane = await resolveAdmissionLane({
      method: 'POST',
      pathname: '/api/accounting/vouchers/post',
      credential: 'credential'
    }, {
      authenticate: async () => scenario.authenticated,
      permissionCheck: () => scenario.permission
    });
    assert.equal(lane, 'standard');
  }
});

test('request admission passes the server-selected lane and records bounded completion fields', async () => {
  let controllerMeta = null;
  let completion = null;
  const admission = createRequestAdmission({
    profile: { admissionEnabled: true, admission: { retryAfterSeconds: 5 } },
    controller: {
      run: async (meta, work) => {
        controllerMeta = meta;
        return work({ waitMs: 7 });
      }
    },
    authenticate: async () => fullAuthentication,
    permissionCheck: () => true,
    onCompletion: (fields) => { completion = fields; }
  });

  const result = await admission.run({
    method: 'GET',
    pathname: '/api/metrics',
    credential: 'valid',
    routeTemplate: '/api/metrics',
    traceId: 'trace-test'
  }, async () => 'done');

  assert.equal(result, 'done');
  assert.equal(controllerMeta.lane, 'critical');
  assert.equal(controllerMeta.routeTemplate, '/api/metrics');
  assert.deepEqual(Object.keys(completion).sort(), [
    'durationMs', 'lane', 'routeTemplate', 'waitMs'
  ]);
  assert.equal(completion.lane, 'critical');
  assert.equal(completion.waitMs, 7);
});

test('request admission accepts only an internally validated synthetic lane override', async () => {
  const observed = [];
  const admission = createRequestAdmission({
    profile: { admissionEnabled: true, admission: { retryAfterSeconds: 5 } },
    controller: {
      run: async (meta, work) => {
        observed.push(meta.lane);
        return work();
      }
    },
    authenticate: async () => null,
    permissionCheck: () => false
  });
  await admission.run({
    method: 'POST', pathname: '/internal/capacity/hold', validatedSyntheticLane: 'critical'
  }, async () => null);
  await admission.run({
    method: 'POST', pathname: '/api/unknown', headers: { 'x-priority': 'critical' }
  }, async () => null);
  assert.deepEqual(observed, ['critical', 'standard']);
});

test('capacity busy response exposes the stable retryable 503 contract', () => {
  const response = mockResponse();
  writeCapacityBusyResponse(response, new CapacityBusyError('queue_full', 12), {
    retryAfterSeconds: 5,
    traceId: 'trace-test'
  });

  assert.equal(response.statusCode, 503);
  assert.equal(response.headers['retry-after'], '5');
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.deepEqual(JSON.parse(response.body), {
    ok: false,
    error: 'SYSTEM_CAPACITY_BUSY',
    message: '系统繁忙，请稍后重试',
    retryable: true,
    traceId: 'trace-test'
  });
  assert.equal(response.body.includes('queue_full'), false);
});

function mockResponse() {
  return {
    headers: {},
    statusCode: null,
    body: '',
    writeHead(statusCode, headers) {
      this.statusCode = statusCode;
      this.headers = Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), String(value)]));
    },
    end(body) {
      this.body = String(body || '');
    }
  };
}
