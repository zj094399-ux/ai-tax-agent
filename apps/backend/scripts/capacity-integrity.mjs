export function evaluateWriteIntegrity(input) {
  const failures = [];
  if (Number(input.matched) !== Number(input.expected)) failures.push('WRITE_COUNT_MISMATCH');
  if (Number(input.distinctUsers) !== Number(input.expected)) failures.push('WRITE_USER_ISOLATION_FAILED');
  if (Number(input.distinctConversations) !== Number(input.expected)) failures.push('WRITE_CONVERSATION_ISOLATION_FAILED');
  if (Number(input.scopeViolations) !== 0) failures.push('WRITE_SCOPE_VIOLATION');
  if (Number(input.duplicates) !== 0) failures.push('WRITE_DUPLICATE_DETECTED');
  return { passed: failures.length === 0, failures };
}

export function evaluateApprovalRace(input) {
  const failures = [];
  if (Number(input.successes) !== 1) failures.push('APPROVAL_RACE_WINNER_COUNT_INVALID');
  if (Number(input.conflicts) !== Number(input.concurrency) - 1) {
    failures.push('APPROVAL_RACE_CONFLICT_COUNT_INVALID');
  }
  if (Number(input.unexpected) !== 0) failures.push('APPROVAL_RACE_UNEXPECTED_RESPONSE');
  if (input.approvalState !== 'approved') failures.push('APPROVAL_RACE_STATE_INVALID');
  if (Number(input.approvalVersion) !== 2) failures.push('APPROVAL_RACE_VERSION_INVALID');
  if (Number(input.approvedEvents) !== 1) failures.push('APPROVAL_RACE_EVENT_DUPLICATED');
  if (Number(input.approvedAudits) !== 1) failures.push('APPROVAL_RACE_AUDIT_DUPLICATED');
  return { passed: failures.length === 0, failures };
}
