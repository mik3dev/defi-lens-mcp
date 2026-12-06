export interface Limiter {
  /** Runs `fn` once a slot is free; a `signal` that aborts while waiting drops the caller. */
  <T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T>;
  /** Takes a slot, held until the returned release is called (extra calls do nothing). */
  acquire(signal?: AbortSignal): Promise<() => void>;
}

export function createLimiter(maxConcurrent: number): Limiter {
  if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1) {
    throw new RangeError('maxConcurrent must be a positive integer');
  }
  let active = 0;
  const waiting: Array<() => void> = [];

  const release = (): void => {
    // Hand the slot straight to the next waiter (active stays counted) so no caller can slip in between.
    const next = waiting.shift();
    if (next) next();
    else active -= 1;
  };

  const once = (): (() => void) => {
    let done = false;
    return () => {
      if (done) return;
      done = true;
      release();
    };
  };

  const wait = (signal: AbortSignal | undefined): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        const i = waiting.indexOf(wake);
        if (i >= 0) waiting.splice(i, 1);
        reject(signal?.reason);
      };
      function wake(): void {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }
      waiting.push(wake);
      signal?.addEventListener('abort', onAbort, { once: true });
    });

  const acquire = async (signal?: AbortSignal): Promise<() => void> => {
    signal?.throwIfAborted();
    if (active >= maxConcurrent) await wait(signal);
    else active += 1;
    return once();
  };

  const limit = async <T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> => {
    const done = await acquire(signal);
    try {
      return await fn();
    } finally {
      done();
    }
  };
  return Object.assign(limit, { acquire });
}
