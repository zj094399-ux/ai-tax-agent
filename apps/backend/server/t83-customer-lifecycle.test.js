import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

test('customer lifecycle cascades login, enterprise and external routes without deleting formal facts', () => {
  const source = fs.readFileSync(new URL('./repositories/postgres-lifecycle-repository.js', import.meta.url), 'utf8');
  const transition = source.slice(source.indexOf('async transitionAccount'), source.indexOf('async prepareResponsibilityTransfer'));
  assert.match(transition, /enterprise_id/);
  assert.match(transition, /UPDATE enterprises/);
  assert.match(transition, /UPDATE external_channel_routes/);
  assert.doesNotMatch(transition, /DELETE FROM (tax_tasks|attachments|messages|audit_logs)/);
});

test('expired customer cleanup archives the enterprise but preserves formal and historical facts', () => {
  const source = fs.readFileSync(new URL('./repositories/postgres-lifecycle-repository.js', import.meta.url), 'utf8');
  const cleanup = source.slice(source.indexOf('async cleanupAccount'), source.indexOf('async cleanupOrganization'));
  assert.match(cleanup, /UPDATE enterprises/);
  assert.match(cleanup, /identityState.*archived/);
  assert.doesNotMatch(cleanup, /DELETE FROM (tax_tasks|attachments|messages|audit_logs|business_cases)/);
});
