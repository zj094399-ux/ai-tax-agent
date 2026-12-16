import test from 'node:test';
import assert from 'node:assert/strict';
import { summarizePerformanceSamples } from './t102-performance.mjs';

test('20次性能样本保留中位数、p95、请求量和错误率', () => {
  const samples = Array.from({ length: 20 }, (_, index) => ({
    durationMs: index + 1,
    requestCount: index % 3,
    ok: index !== 19
  }));

  assert.deepEqual(summarizePerformanceSamples(samples), {
    sampleSize: 20,
    medianMs: 11,
    p95Ms: 19,
    medianRequestCount: 1,
    p95RequestCount: 2,
    errorCount: 1,
    errorRate: 0.05
  });
});

test('性能统计拒绝空样本，避免用缺失数据宣称通过', () => {
  assert.throws(() => summarizePerformanceSamples([]), /T102_PERFORMANCE_SAMPLES_REQUIRED/);
});
