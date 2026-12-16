import test from 'node:test';
import assert from 'node:assert/strict';
import { PostgresOperationalAlertRepository } from './repositories/postgres-operational-alert-repository.js';

test('operational alert repository scopes organization listing through tenant RLS and SQL filters', async () => {
  const queries = [];
  let released = false;
  const repository = new PostgresOperationalAlertRepository(fakePool(
    async (text, values) => {
      queries.push({ text, values });
      return { rows: [], rowCount: 0 };
    },
    () => { released = true; }
  ));

  const store = await repository.loadListingStore(context());

  assert.deepEqual(store, { alerts: [], alertEvents: [], users: [] });
  assert.equal(queries[0].text, 'BEGIN READ ONLY');
  assert.deepEqual(queries[1].values, ['org_a']);
  assert.match(queries[1].text, /app\.tenant_id/);
  assert.equal(queries.some((item) => /app\.system_scope/.test(item.text)), false);
  const alertQuery = queries.find((item) => /SELECT \* FROM operational_alerts/.test(item.text));
  const eventQuery = queries.find((item) => /FROM operational_alert_events event/.test(item.text));
  assert.match(alertQuery.text, /WHERE organization_id = \$1/);
  assert.deepEqual(alertQuery.values, ['org_a']);
  assert.match(eventQuery.text, /WHERE event\.organization_id = \$1/);
  assert.deepEqual(eventQuery.values, ['org_a']);
  assert.doesNotMatch(queries.map((item) => item.text).join('\n'), /messages|accounting_/);
  assert.equal(queries.at(-1).text, 'COMMIT');
  assert.equal(released, true);
});

test('operational alert repository enables explicit platform scope for cross-tenant listing', async () => {
  const queries = [];
  const repository = new PostgresOperationalAlertRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    return { rows: [], rowCount: 0 };
  }));

  await repository.loadListingStore(context({ platformScope: true }));

  assert.equal(
    queries.some((item) => /app\.system_scope/.test(item.text) && /platform/.test(item.text)),
    true
  );
  const alertQuery = queries.find((item) => /SELECT \* FROM operational_alerts/.test(item.text));
  const eventQuery = queries.find((item) => /FROM operational_alert_events event/.test(item.text));
  assert.doesNotMatch(alertQuery.text, /WHERE organization_id/);
  assert.deepEqual(alertQuery.values, []);
  assert.doesNotMatch(eventQuery.text, /WHERE event\.organization_id/);
  assert.deepEqual(eventQuery.values, []);
  const userQuery = queries.find((item) => /FROM users user_row/.test(item.text));
  assert.deepEqual(userQuery.values, ['org_a']);
});

test('operational alert repository rejects a platform actor transition outside its organization', async () => {
  const queries = [];
  const repository = new PostgresOperationalAlertRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    if (/SELECT \* FROM operational_alerts/.test(text)) {
      return {
        rowCount: 1,
        rows: [{
          id: 'alert_target',
          organization_id: 'org_target',
          enterprise_id: null,
          rule_code: 'APPROVAL_BACKLOG',
          severity: 'warning',
          status: 'open',
          summary: '人工审批积压超过阈值',
          occurrence_count: 1,
          first_seen_at: '2026-07-29T00:00:00.000Z',
          last_seen_at: '2026-07-29T00:00:00.000Z',
          acknowledged_by: null,
          acknowledged_at: null,
          closed_by: null,
          closed_at: null
        }]
      };
    }
    return { rows: [], rowCount: 1 };
  }));

  await assert.rejects(
    () => repository.runTransition(
      context({ platformScope: true, organizationId: 'platform_org' }),
      'alert_target',
      () => {
        throw new Error('operation must not run');
      }
    ),
    (error) => error.code === 'ALERT_ACTOR_SCOPE_DENIED' && error.httpStatus === 403
  );

  assert.equal(queries.some((item) => /UPDATE operational_alerts SET/.test(item.text)), false);
  assert.equal(queries.some((item) => /INSERT INTO operational_alert_events/.test(item.text)), false);
  assert.equal(queries.some((item) => /INSERT INTO audit_logs/.test(item.text)), false);
  assert.equal(queries[0].text, 'BEGIN');
  assert.equal(queries.at(-1).text, 'ROLLBACK');
});

test('operational alert repository rolls back and releases the client after a query failure', async () => {
  const queries = [];
  let released = false;
  const repository = new PostgresOperationalAlertRepository(fakePool(
    async (text, values) => {
      queries.push({ text, values });
      if (/SELECT \* FROM operational_alerts/.test(text)) throw new Error('synthetic failure');
      return { rows: [], rowCount: 0 };
    },
    () => { released = true; }
  ));

  await assert.rejects(
    () => repository.loadListingStore(context()),
    /synthetic failure/
  );
  assert.equal(queries.at(-1).text, 'ROLLBACK');
  assert.equal(released, true);
});

function context(overrides = {}) {
  return {
    actorUserId: 'admin_a',
    actorId: 'admin_a',
    organizationId: 'org_a',
    roles: ['organization_admin'],
    permissions: ['alert.manage'],
    sessionId: 'session_a',
    requestId: 'request_a',
    traceId: 'trace_a',
    platformScope: false,
    ...overrides
  };
}

function fakePool(handler, onRelease = () => {}) {
  return {
    async connect() {
      return {
        query: handler,
        release: onRelease
      };
    }
  };
}
