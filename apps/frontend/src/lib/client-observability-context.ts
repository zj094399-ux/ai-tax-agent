type ClientErrorBusinessContext = {
  enterpriseId?: string;
  taskId?: string;
};

export type ClientErrorContext = {
  sourceRequestId?: string;
  enterpriseId?: string;
  taskId?: string;
};

const maximumOperationalIdentifierLength = 120;
let sourceRequestId = '';
let businessContext: ClientErrorBusinessContext = {};

export function rememberServerResponse(response: Response): void {
  const nextRequestId = normalizeOperationalIdentifier(
    response.headers.get('x-request-id')
  );
  if (nextRequestId) sourceRequestId = nextRequestId;
}

export function setClientErrorBusinessContext(
  value: ClientErrorBusinessContext
): void {
  businessContext = {
    enterpriseId: normalizeOperationalIdentifier(value.enterpriseId),
    taskId: normalizeOperationalIdentifier(value.taskId)
  };
}

export function clearClientErrorBusinessContext(): void {
  businessContext = {};
}

export function getClientErrorContext(): ClientErrorContext {
  return {
    ...(sourceRequestId ? { sourceRequestId } : {}),
    ...(businessContext.enterpriseId
      ? { enterpriseId: businessContext.enterpriseId }
      : {}),
    ...(businessContext.taskId ? { taskId: businessContext.taskId } : {})
  };
}

function normalizeOperationalIdentifier(value: unknown): string {
  const text = String(value || '').trim();
  if (
    text.length === 0
    || text.length > maximumOperationalIdentifierLength
    || !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(text)
  ) {
    return '';
  }
  return text;
}
