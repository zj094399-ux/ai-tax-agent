export function assertOptionalTaskVersion(task, suppliedVersion) {
  if (suppliedVersion === undefined) return;
  if (!Number.isInteger(Number(suppliedVersion))
    || Number(suppliedVersion) !== Number(task?.version || 1)) {
    const error = new Error('TASK_VERSION_CONFLICT');
    error.code = 'TASK_VERSION_CONFLICT';
    error.httpStatus = 409;
    throw error;
  }
}
