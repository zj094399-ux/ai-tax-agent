'use client';

import { useEffect } from 'react';
import { getClientErrorContext } from '@/lib/client-observability-context';

type ClientErrorCategory = 'render_error' | 'window_error' | 'unhandled_rejection';
type ClientErrorBoundary = 'global' | 'window' | 'workspace';

const workspaceRoutes = [
  '/app/internal/org-admin',
  '/app/internal',
  '/app/customer',
  '/app/platform',
  '/app'
] as const;
const recentReports = new Map<string, number>();
const deduplicationWindowMs = 30_000;

export function ClientErrorReporter() {
  useEffect(() => {
    const onWindowError = (event: ErrorEvent) => {
      reportClientError('window_error', 'window', event.error || event.message);
    };
    const onUnhandledRejection = (event: PromiseRejectionEvent) => {
      reportClientError('unhandled_rejection', 'window', event.reason);
    };

    window.addEventListener('error', onWindowError);
    window.addEventListener('unhandledrejection', onUnhandledRejection);
    return () => {
      window.removeEventListener('error', onWindowError);
      window.removeEventListener('unhandledrejection', onUnhandledRejection);
    };
  }, []);

  return null;
}

export function reportClientError(
  category: ClientErrorCategory,
  boundary: ClientErrorBoundary,
  error?: unknown
) {
  if (typeof window === 'undefined') return;
  const route = normalizeWorkspaceRoute(window.location.pathname);
  if (!route) return;
  const deduplicationKey = `${category}:${boundary}:${route}:${localErrorSignature(error)}`;
  const now = Date.now();
  const previous = recentReports.get(deduplicationKey) || 0;
  if (now - previous < deduplicationWindowMs) return;
  recentReports.set(deduplicationKey, now);
  pruneReports(now);

  void sendClientErrorReport(category, boundary, route, error);
}

async function sendClientErrorReport(
  category: ClientErrorCategory,
  boundary: ClientErrorBoundary,
  route: string,
  error: unknown
) {
  const clientEventId = `client_error_${createIdentifier()}`;
  const requestId = `req_${clientEventId}`;
  const context = getClientErrorContext();
  const errorDigest = await createErrorDigest(error);
  const body = {
    clientEventId,
    category,
    route,
    boundary,
    ...(context.sourceRequestId ? { sourceRequestId: context.sourceRequestId } : {}),
    ...(context.enterpriseId ? { enterpriseId: context.enterpriseId } : {}),
    ...(context.taskId ? { taskId: context.taskId } : {}),
    ...(errorDigest ? { errorDigest } : {})
  };
  await fetch('/api/observability/client-errors', {
    method: 'POST',
    credentials: 'include',
    keepalive: true,
    headers: {
      'content-type': 'application/json',
      'x-request-id': requestId,
      'x-trace-id': requestId
    },
    body: JSON.stringify(body)
  }).catch(() => {});
}

function normalizeWorkspaceRoute(value: string) {
  const pathname = String(value || '').split(/[?#]/, 1)[0].replace(/\/+$/, '') || '/';
  return workspaceRoutes.find((route) => (
    pathname === route || pathname.startsWith(`${route}/`)
  )) || '';
}

function createIdentifier() {
  if (typeof crypto?.randomUUID === 'function') return crypto.randomUUID();
  return `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 14)}`;
}

async function createErrorDigest(error: unknown): Promise<string | undefined> {
  if (!globalThis.crypto?.subtle || typeof TextEncoder === 'undefined') return undefined;
  try {
    const material = localErrorSignature(error);
    if (!material) return undefined;
    const bytes = new TextEncoder().encode(material);
    const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
    return `sha256:${Array.from(new Uint8Array(digest))
      .map((byte) => byte.toString(16).padStart(2, '0'))
      .join('')}`;
  } catch {
    return undefined;
  }
}

function localErrorSignature(error: unknown): string {
  if (error instanceof Error) {
    return [error.name, error.message, error.stack].filter(Boolean).join('\n').slice(0, 8192);
  }
  if (typeof error === 'string') return error.slice(0, 8192);
  return Object.prototype.toString.call(error);
}

function pruneReports(now: number) {
  for (const [key, timestamp] of recentReports) {
    if (now - timestamp >= deduplicationWindowMs) recentReports.delete(key);
  }
}
