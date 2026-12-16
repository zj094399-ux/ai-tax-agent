import { AsyncLocalStorage } from 'node:async_hooks';

export function createFifoSerializer() {
  let tail = Promise.resolve();
  let active = 0;
  let queued = 0;
  const operationContext = new AsyncLocalStorage();

  function run(work) {
    if (typeof work !== 'function') {
      return Promise.reject(new TypeError('serializer work must be a function'));
    }
    if (operationContext.getStore()) {
      return Promise.resolve().then(work);
    }
    queued += 1;
    const execution = tail.then(async () => {
      queued -= 1;
      active += 1;
      try {
        const context = { pending: new Set() };
        return await operationContext.run(context, async () => {
          let result;
          let failure;
          try {
            result = await work();
          } catch (error) {
            failure = error;
          }
          await settleTracked(context);
          if (failure) throw failure;
          return result;
        });
      } finally {
        active -= 1;
      }
    });
    tail = execution.then(
      () => undefined,
      () => undefined
    );
    return execution;
  }

  function track(promise) {
    const tracked = Promise.resolve(promise);
    const context = operationContext.getStore();
    if (context) {
      context.pending.add(tracked.then(
        () => undefined,
        () => undefined
      ));
    }
    return tracked;
  }

  async function settleTracked(context) {
    while (context.pending.size) {
      const pending = [...context.pending];
      context.pending.clear();
      await Promise.all(pending);
    }
  }

  function snapshot() {
    return { active, queued };
  }

  return Object.freeze({ run, track, snapshot });
}
