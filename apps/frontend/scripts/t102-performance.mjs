export function summarizePerformanceSamples(samples) {
  if (!samples.length) throw new Error('T102_PERFORMANCE_SAMPLES_REQUIRED');
  const durations = samples.map((sample) => sample.durationMs).sort((left, right) => left - right);
  const requests = samples.map((sample) => sample.requestCount).sort((left, right) => left - right);
  const errorCount = samples.filter((sample) => !sample.ok).length;
  return {
    sampleSize: samples.length,
    medianMs: percentile(durations, 0.5),
    p95Ms: percentile(durations, 0.95),
    medianRequestCount: percentile(requests, 0.5),
    p95RequestCount: percentile(requests, 0.95),
    errorCount,
    errorRate: Number((errorCount / samples.length).toFixed(4))
  };
}

function percentile(sorted, ratio) {
  if (ratio === 0.5 && sorted.length % 2 === 0) {
    return Math.round((sorted[(sorted.length / 2) - 1] + sorted[sorted.length / 2]) / 2);
  }
  const index = Math.max(0, Math.ceil(sorted.length * ratio) - 1);
  return Math.round(sorted[index]);
}
