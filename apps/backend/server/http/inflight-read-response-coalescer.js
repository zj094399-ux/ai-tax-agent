import crypto from 'node:crypto';

export class InflightReadResponseCoalescer {
  constructor() {
    this.inflight = new Map();
  }

  async serialize({ credential, route, input }, load) {
    const key = crypto
      .createHash('sha256')
      .update(JSON.stringify([String(credential || ''), String(route || ''), input ?? null]))
      .digest('base64url');
    let pending = this.inflight.get(key);
    if (!pending) {
      pending = Promise.resolve().then(async () => JSON.stringify(await load()));
      this.inflight.set(key, pending);
    }
    try {
      return await pending;
    } finally {
      if (this.inflight.get(key) === pending) this.inflight.delete(key);
    }
  }
}
