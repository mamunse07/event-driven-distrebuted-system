import { UpstreamError } from './upstream-error.js';

/**
 * Bulkhead = a hard cap on concurrent calls to ONE dependency, plus a short bounded queue.
 * When product-service is slow, at most `maxConcurrent` of our requests wait on it;
 * the rest fail fast instead of piling up and exhausting memory/sockets for everything else.
 */
export function createBulkhead({ name, maxConcurrent, maxQueue }) {
  let active = 0;
  const queue = [];

  function release() {
    const next = queue.shift();
    if (next) next.resolve(); // hand our slot directly to the next waiter (active unchanged)
    else active -= 1;
  }

  return {
    get active() { return active; },
    get queued() { return queue.length; },

    async run(fn, { signal } = {}) {
      if (active < maxConcurrent) {
        active += 1;
      } else if (queue.length >= maxQueue) {
        throw new UpstreamError('BULKHEAD_FULL', `${name}: too many concurrent calls`, { upstream: name });
      } else {
        await new Promise((resolve, reject) => {
          const entry = { resolve };
          queue.push(entry);
          signal?.addEventListener('abort', () => {
            const index = queue.indexOf(entry);
            if (index >= 0) {
              queue.splice(index, 1);
              reject(new UpstreamError('UPSTREAM_TIMEOUT', `${name}: deadline passed while queued`, { upstream: name }));
            }
          }, { once: true });
        });
      }
      try {
        return await fn();
      } finally {
        release();
      }
    },
  };
}
