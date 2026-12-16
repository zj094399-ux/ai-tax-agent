import fs from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';

import { assertSafeCapacityTarget, summarizeCapacitySamples } from './capacity-runner.mjs';

export async function runApprovalRace({ baseUrl, token, approvalId, version = 1, concurrency = 100, fetchImpl = fetch }) {
  const total = Number(concurrency);
  if (!Number.isInteger(total) || total < 2 || total > 1000) throw new Error('APPROVAL_RACE_CONCURRENCY_INVALID');
  if (!token) throw new Error('CAPACITY_AUTH_TOKEN_REQUIRED');
  if (!approvalId) throw new Error('CAPACITY_APPROVAL_ID_REQUIRED');
  const samples = await Promise.all(Array.from({ length: total }, async (_, index) => {
    const startedAt = performance.now();
    try {
      const response = await fetchImpl(new URL('/api/approvals/review', baseUrl), {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
          'x-request-id': `approval-race-${index}`
        },
        body: JSON.stringify({ approvalId, version: Number(version), decision: 'approve', comment: '容量竞态验收' }),
        signal: AbortSignal.timeout(30_000)
      });
      const payload = await response.json().catch(() => ({}));
      return {
        durationMs: performance.now() - startedAt,
        status: response.status,
        ok: response.ok,
        errorCode: payload.error || ''
      };
    } catch (error) {
      return {
        durationMs: performance.now() - startedAt,
        status: error.code || 'network_error',
        ok: false,
        errorCode: error.code || error.message || 'network_error'
      };
    }
  }));
  const successes = samples.filter((item) => item.status === 200 && item.ok).length;
  const conflicts = samples.filter((item) => item.status === 409
    && ['STORE_VERSION_CONFLICT', 'APPROVAL_VERSION_CONFLICT'].includes(item.errorCode)).length;
  const unexpected = total - successes - conflicts;
  return {
    generatedAt: new Date().toISOString(),
    target: new URL(baseUrl).origin,
    approvalId,
    concurrency: total,
    successes,
    conflicts,
    unexpected,
    latency: summarizeCapacitySamples(samples)
  };
}

async function main() {
  const args = Object.fromEntries(process.argv.slice(2).map((argument) => {
    const [key, ...value] = argument.replace(/^--/, '').split('=');
    return [key, value.length ? value.join('=') : 'true'];
  }));
  const baseUrl = args['base-url'] || process.env.CAPACITY_BASE_URL || 'http://127.0.0.1:3132';
  assertSafeCapacityTarget(baseUrl);
  const result = await runApprovalRace({
    baseUrl,
    token: args.token || process.env.CAPACITY_AUTH_TOKEN,
    approvalId: args['approval-id'],
    version: args.version || 1,
    concurrency: args.concurrency || 100
  });
  const serialized = `${JSON.stringify(result, null, 2)}\n`;
  if (args.output) await fs.writeFile(args.output, serialized, 'utf8');
  process.stdout.write(serialized);
  if (result.successes !== 1 || result.conflicts !== result.concurrency - 1 || result.unexpected !== 0) {
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
