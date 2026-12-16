import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { accountingHttpStatus } from './accounting/service.js';

const serverSource = fs.readFileSync(new URL('./index.js', import.meta.url), 'utf8');

test('Accounting HTTP classifies malformed links as 400 and frozen authorization conflicts as 409', () => {
  assert.equal(accountingHttpStatus('T80_ACCOUNTING_TASK_LINK_INCOMPLETE'), 400);
  for (const code of [
    'T80_ACCOUNTING_TASK_SCOPE_MISMATCH',
    'T80_ACCOUNTING_PROVENANCE_REQUIRED',
    'T80_ACCOUNTING_PROVENANCE_MISMATCH',
    'COMMAND_AUTHORIZATION_CONTEXT_INTEGRITY_INVALID'
  ]) {
    assert.equal(accountingHttpStatus(code), 409, code);
  }
  assert.equal(accountingHttpStatus('UNRELATED_ERROR'), null);
});

test('SQLite and PostgreSQL Accounting HTTP dispatch share the same error status classifier', () => {
  const postgresStart = serverSource.indexOf('async function handlePostgresAccountingApi');
  const postgresEnd = serverSource.indexOf('async function getPostgresAccountingService', postgresStart);
  const postgresBlock = serverSource.slice(postgresStart, postgresEnd);
  const aggregateStart = serverSource.indexOf('const requestErrorCode = error.code || error.message;');
  const aggregateEnd = serverSource.indexOf('const rawErrorCode = error.code || error.message;', aggregateStart);
  const aggregateBlock = serverSource.slice(aggregateStart, aggregateEnd);

  assert.notEqual(postgresStart, -1);
  assert.notEqual(aggregateStart, -1);
  assert.match(postgresBlock, /accountingHttpStatus\(errorCode\)/);
  assert.match(aggregateBlock, /accountingHttpStatus\(requestErrorCode\)/);
});
