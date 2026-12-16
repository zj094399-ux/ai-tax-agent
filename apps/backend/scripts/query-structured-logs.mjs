import { pathToFileURL } from 'node:url';

const TRACE_ID_PATTERN = /^[A-Za-z0-9._:-]{1,120}$/;

export function queryStructuredLogLines(lines, traceId) {
  const normalizedTraceId = String(traceId || '').trim();
  if (!normalizedTraceId) throw new Error('TRACE_ID_REQUIRED');
  if (!TRACE_ID_PATTERN.test(normalizedTraceId)) throw new Error('TRACE_ID_INVALID');

  const matches = [];
  for (const line of String(lines || '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line);
      if (entry && typeof entry === 'object' && entry.traceId === normalizedTraceId) {
        matches.push(entry);
      }
    } catch {
      // Docker may interleave non-JSON process diagnostics; ignore them.
    }
  }
  if (!matches.length) throw new Error('TRACE_ID_NOT_FOUND');
  return matches;
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

async function main(argv = process.argv.slice(2)) {
  const traceId = argv.find((value) => value.startsWith('--trace-id='))?.slice('--trace-id='.length);
  try {
    const matches = queryStructuredLogLines(await readStdin(), traceId);
    for (const entry of matches) process.stdout.write(`${JSON.stringify(entry)}\n`);
  } catch (error) {
    process.stderr.write(`${error?.message || 'TRACE_QUERY_FAILED'}\n`);
    process.exitCode = 1;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  await main();
}
