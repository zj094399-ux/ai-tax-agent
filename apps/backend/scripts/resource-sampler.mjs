import fs from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';

import { assertSafeCapacityTarget } from './capacity-runner.mjs';

async function main() {
  const args = Object.fromEntries(process.argv.slice(2).map((argument) => {
    const [key, ...value] = argument.replace(/^--/, '').split('=');
    return [key, value.length ? value.join('=') : 'true'];
  }));
  const baseUrl = args['base-url'] || 'http://127.0.0.1:3132';
  const output = args.output;
  const token = args.token || process.env.CAPACITY_AUTH_TOKEN;
  const stageFile = args['stage-file'];
  const intervalMs = Math.max(250, Number(args['interval-ms'] || 1000));
  if (!output || !token || !stageFile) throw new Error('RESOURCE_SAMPLER_INPUT_REQUIRED');
  assertSafeCapacityTarget(baseUrl);
  await fs.writeFile(output, '', 'utf8');
  let stopped = false;
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { stopped = true; });
  while (!stopped) {
    const stage = String(await fs.readFile(stageFile, 'utf8').catch(() => '')).trim();
    if (!/^(?:initialization|seed-identities|approval-race|(?:100|500|1000)-(?:bootstrap|tickets|approvals|accounting-books|consultation|upload))$/.test(stage)) {
      throw new Error('RESOURCE_SAMPLER_STAGE_INVALID');
    }
    const startedAt = performance.now();
    const response = await fetch(new URL('/api/metrics', baseUrl), {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(10_000)
    }).catch((error) => ({ ok: false, status: 0, error }));
    const payload = typeof response.json === 'function' ? await response.json().catch(() => ({})) : {};
    const sample = {
      capturedAt: new Date().toISOString(),
      stage,
      probeLatencyMs: Math.round((performance.now() - startedAt) * 1000) / 1000,
      status: response.status || 0,
      ok: response.ok === true,
      eventLoopDelay: payload.metrics?.eventLoopDelay || null,
      databasePoolExhaustionTotal: payload.metrics?.databasePoolExhaustionTotal ?? null,
      databaseErrorTotal: payload.metrics?.databaseErrorTotal ?? null,
      apiTimeoutTotal: payload.metrics?.apiTimeoutTotal ?? null
    };
    await fs.appendFile(output, `${JSON.stringify(sample)}\n`, 'utf8');
    const remaining = Math.max(0, intervalMs - (performance.now() - startedAt));
    if (!stopped) await new Promise((resolve) => setTimeout(resolve, remaining));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    process.stderr.write(`${error.code || error.message || 'RESOURCE_SAMPLER_FAILED'}\n`);
    process.exitCode = 1;
  });
}
