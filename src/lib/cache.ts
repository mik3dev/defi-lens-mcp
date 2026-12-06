import { detached } from './scope.js';

interface Entry {
  value: unknown;
  expiresAt: number; // Infinity = never
  weight: number;
}

export class TtlCache {
  private readonly entries = new Map<string, Entry>();
  private readonly inflight = new Map<string, Promise<unknown>>();

  private totalWeight = 0;

  /**
   * `maxWeight` bounds the summed weight of entries (callers pass an approximate size, for example
   * serialized length); the oldest entries are evicted to make room.
   */
  constructor(
    private readonly maxEntries: number,
    private readonly maxWeight = Number.POSITIVE_INFINITY,
  ) {}

  private remove(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.totalWeight -= entry.weight;
    this.entries.delete(key);
  }

  /** Live entry for `key`; expired entries are dropped. */
  private live(key: string): Entry | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= Date.now()) {
      this.remove(key);
      return undefined;
    }
    return entry;
  }

  /** True when `key` holds an unexpired value, including a stored `undefined`. */
  has(key: string): boolean {
    return this.live(key) !== undefined;
  }

  /** Cached value, or undefined on a miss. A stored `undefined` also reads as undefined: use has(). */
  get<T>(key: string): T | undefined {
    return this.live(key)?.value as T | undefined;
  }

  /** Stores `value`; one heavier than the whole weight budget is not stored. */
  set<T>(key: string, value: T, ttlMs: number | 'forever', weight = 0): void {
    this.remove(key);
    if (weight > this.maxWeight) return;
    while (this.entries.size >= this.maxEntries || this.totalWeight + weight > this.maxWeight) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.remove(oldest.value);
    }
    const expiresAt = ttlMs === 'forever' ? Number.POSITIVE_INFINITY : Date.now() + ttlMs;
    this.entries.set(key, { value, expiresAt, weight });
    this.totalWeight += weight;
  }

  /**
   * Cached fn result; concurrent callers share one in-flight call. Rejections are not cached. The
   * shared call runs without the starting caller's abort signal, so its abort cannot fail the others.
   */
  wrap<T>(
    key: string,
    ttlMs: number | 'forever',
    fn: () => Promise<T>,
    weigh?: (value: T) => number,
  ): Promise<T> {
    const hit = this.live(key);
    if (hit) return Promise.resolve(hit.value as T);
    const pending = this.inflight.get(key);
    if (pending) return pending as Promise<T>;
    const promise = detached(fn)
      .then((value) => {
        this.set(key, value, ttlMs, weigh?.(value));
        return value;
      })
      .finally(() => {
        this.inflight.delete(key);
      });
    this.inflight.set(key, promise);
    return promise;
  }
}
