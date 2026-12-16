export class CapacityBusyError extends Error {
  constructor(reason, waitMs = 0) {
    super('SYSTEM_CAPACITY_BUSY');
    this.name = 'CapacityBusyError';
    this.code = 'SYSTEM_CAPACITY_BUSY';
    this.httpStatus = 503;
    this.reason = String(reason || 'capacity_unavailable');
    this.waitMs = Math.max(0, Math.round(Number(waitMs) || 0));
  }
}

export function createAdmissionController(config, hooks = {}) {
  const limits = validateConfig(config);
  const queues = { critical: [], standard: [] };
  const active = { critical: 0, standard: 0 };

  function snapshot() {
    return {
      active: {
        total: active.critical + active.standard,
        standard: active.standard,
        critical: active.critical
      },
      queued: {
        total: queues.critical.length + queues.standard.length,
        standard: queues.standard.length,
        critical: queues.critical.length
      }
    };
  }

  function notifyChange() {
    try {
      hooks.onChange?.(snapshot());
    } catch {
      // Observability hooks must never affect admission behavior.
    }
  }

  function notifyRejected(item, error) {
    try {
      hooks.onRejected?.({
        lane: item.lane,
        routeTemplate: item.routeTemplate,
        reason: error.reason,
        waitMs: error.waitMs
      });
    } catch {
      // Observability hooks must never affect admission behavior.
    }
  }

  function canStart(lane) {
    const total = active.critical + active.standard;
    if (total >= limits.totalActive) return false;
    return lane === 'critical' || active.standard < limits.standardActive;
  }

  function execute(item) {
    active[item.lane] += 1;
    notifyChange();
    const waitMs = item.enqueuedAt ? Date.now() - item.enqueuedAt : 0;
    return Promise.resolve()
      .then(() => item.work({
        lane: item.lane,
        routeTemplate: item.routeTemplate,
        waitMs: Math.max(0, Math.round(waitMs))
      }))
      .finally(() => {
        active[item.lane] -= 1;
        notifyChange();
        drain();
      });
  }

  function removeQueued(item) {
    const queue = queues[item.lane];
    const index = queue.indexOf(item);
    if (index === -1) return false;
    queue.splice(index, 1);
    cleanupQueued(item);
    notifyChange();
    return true;
  }

  function cleanupQueued(item) {
    clearTimeout(item.timeoutId);
    if (item.signal && item.abortHandler) {
      item.signal.removeEventListener('abort', item.abortHandler);
    }
  }

  function rejectQueued(item, reason) {
    if (!removeQueued(item)) return;
    const error = new CapacityBusyError(reason, Date.now() - item.enqueuedAt);
    notifyRejected(item, error);
    item.reject(error);
  }

  function takeNext() {
    if (queues.critical.length > 0 && canStart('critical')) return queues.critical.shift();
    if (queues.standard.length > 0 && canStart('standard')) return queues.standard.shift();
    return null;
  }

  function drain() {
    let item = takeNext();
    while (item) {
      cleanupQueued(item);
      notifyChange();
      execute(item).then(item.resolve, item.reject);
      item = takeNext();
    }
  }

  function run(meta = {}, work) {
    if (typeof work !== 'function') return Promise.reject(new TypeError('admission work must be a function'));
    const lane = meta.lane === 'critical' ? 'critical' : 'standard';
    const item = {
      lane,
      signal: meta.signal,
      routeTemplate: String(meta.routeTemplate || '').slice(0, 160),
      work
    };
    if (item.signal?.aborted) {
      const error = new CapacityBusyError('aborted');
      notifyRejected(item, error);
      return Promise.reject(error);
    }
    if (canStart(lane)) return execute(item);
    if (snapshot().queued.total >= limits.queueMax) {
      const error = new CapacityBusyError('queue_full');
      notifyRejected(item, error);
      return Promise.reject(error);
    }

    return new Promise((resolve, reject) => {
      Object.assign(item, {
        resolve,
        reject,
        enqueuedAt: Date.now()
      });
      item.timeoutId = setTimeout(() => rejectQueued(item, 'queue_timeout'), limits.queueTimeoutMs);
      item.timeoutId.unref?.();
      if (item.signal) {
        item.abortHandler = () => rejectQueued(item, 'aborted');
        item.signal.addEventListener('abort', item.abortHandler, { once: true });
      }
      queues[lane].push(item);
      notifyChange();
    });
  }

  return Object.freeze({ run, snapshot });
}

function validateConfig(config = {}) {
  const values = {
    totalActive: Number(config.totalActive),
    standardActive: Number(config.standardActive),
    queueMax: Number(config.queueMax),
    queueTimeoutMs: Number(config.queueTimeoutMs)
  };
  if (!Number.isInteger(values.totalActive) || values.totalActive < 1) {
    throw new RangeError('totalActive must be a positive integer');
  }
  if (!Number.isInteger(values.standardActive)
    || values.standardActive < 1
    || values.standardActive > values.totalActive) {
    throw new RangeError('standardActive must be between 1 and totalActive');
  }
  if (!Number.isInteger(values.queueMax) || values.queueMax < 0) {
    throw new RangeError('queueMax must be a non-negative integer');
  }
  if (!Number.isInteger(values.queueTimeoutMs) || values.queueTimeoutMs < 1) {
    throw new RangeError('queueTimeoutMs must be a positive integer');
  }
  return Object.freeze(values);
}
