import { describe, expect, it } from 'vitest';
import { createLimiter } from '../../../src/lib/limiter.js';

describe('createLimiter', () => {
  it('caps concurrency and resolves all tasks', async () => {
    const limit = createLimiter(2);
    let active = 0;
    let max = 0;
    const task = (i: number) => async () => {
      active++;
      max = Math.max(max, active);
      await new Promise((r) => setTimeout(r, 5));
      active--;
      return i;
    };
    const results = await Promise.all([0, 1, 2, 3, 4].map((i) => limit(task(i))));
    expect(results).toEqual([0, 1, 2, 3, 4]);
    expect(max).toBe(2);
  });
  it('keeps running after a rejection', async () => {
    const limit = createLimiter(1);
    await expect(limit(async () => Promise.reject(new Error('x')))).rejects.toThrow('x');
    await expect(limit(async () => 1)).resolves.toBe(1);
  });
  it('never exceeds the cap when a caller lands between release and wake-up', async () => {
    // Sweep the microtask depth at which a late caller arrives so one lands in the handoff gap.
    for (let depth = 0; depth < 8; depth++) {
      const limit = createLimiter(1);
      let active = 0;
      let max = 0;
      const track = async () => {
        active++;
        max = Math.max(max, active);
        await new Promise((r) => setTimeout(r, 1));
        active--;
      };
      const late: Promise<void>[] = [];
      const first = limit(async () => {
        await track();
        let chain: Promise<void> = Promise.resolve();
        for (let i = 0; i < depth; i++) chain = chain.then(() => undefined);
        late.push(chain.then(() => limit(track)));
      });
      const second = limit(track);
      await Promise.all([first, second]);
      await Promise.all(late);
      expect(max).toBe(1);
    }
  });
  // Phase 7 finding 2: an aborted waiter stayed queued and still took a slot later.
  it('drops a waiter whose signal aborts, which never runs and frees no extra slot', async () => {
    const limit = createLimiter(1);
    let releaseFirst = (): void => undefined;
    const first = limit(() => new Promise<void>((r) => (releaseFirst = r)));
    const controller = new AbortController();
    let ran = false;
    const aborted = limit(async () => {
      ran = true;
    }, controller.signal);
    const third = limit(async () => 3);
    controller.abort(new Error('gone'));
    await expect(aborted).rejects.toThrow('gone');
    releaseFirst();
    await first;
    await expect(third).resolves.toBe(3);
    expect(ran).toBe(false);
  });
  it('rejects at once when the signal is already aborted', async () => {
    const limit = createLimiter(1);
    await expect(limit(async () => 1, AbortSignal.abort(new Error('late')))).rejects.toThrow(
      'late',
    );
    await expect(limit(async () => 2)).resolves.toBe(2);
  });
  it('acquire hands out a slot that is held until its release is called (once)', async () => {
    const limit = createLimiter(1);
    const release = await limit.acquire();
    let ran = false;
    const queued = limit(async () => {
      ran = true;
    });
    await new Promise((r) => setTimeout(r, 5));
    expect(ran).toBe(false);
    release();
    release(); // a second call must not free another slot
    await queued;
    const held = await limit.acquire();
    let second = false;
    const next = limit(async () => {
      second = true;
    });
    await new Promise((r) => setTimeout(r, 5));
    expect(second).toBe(false);
    held();
    await next;
  });
  it('rejects invalid concurrency', () => {
    expect(() => createLimiter(0)).toThrow(RangeError);
  });
});
