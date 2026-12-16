import { rememberServerResponse } from './client-observability-context';

export const CAPACITY_BUSY_MESSAGE = '系统繁忙，请稍后重试';

export async function fetchWithCapacityRetry(
  input: RequestInfo | URL,
  init: RequestInit,
  options: { idempotent: boolean; wait?: (ms: number) => Promise<void> }
): Promise<Response> {
  const first = await fetch(input, init);
  rememberServerResponse(first);
  if (!options.idempotent || !(await isCapacityBusy(first.clone()))) return first;
  const seconds = boundedRetryAfter(first.headers.get('retry-after'));
  await (options.wait || delay)(seconds * 1000);
  const retry = await fetch(input, init);
  rememberServerResponse(retry);
  return retry;
}

export function capacityErrorMessage(code?: string, fallback?: string): string {
  return code === 'SYSTEM_CAPACITY_BUSY' ? CAPACITY_BUSY_MESSAGE : fallback || code || '请求失败，请稍后重试';
}

async function isCapacityBusy(response: Response): Promise<boolean> {
  if (response.status !== 503) return false;
  const payload = await response.json().catch(() => ({})) as { error?: string };
  return payload.error === 'SYSTEM_CAPACITY_BUSY';
}

function boundedRetryAfter(value: string | null): number {
  const seconds = Number.parseInt(String(value || ''), 10);
  return Math.min(5, Math.max(1, Number.isFinite(seconds) ? seconds : 1));
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => globalThis.setTimeout(resolve, ms));
}
