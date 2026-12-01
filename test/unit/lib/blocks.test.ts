import { afterEach, describe, expect, it, vi } from 'vitest';
import { CHAINS } from '../../../src/chains.js';
import { requestScope } from '../../../src/context.js';
import { averageBlockTime, BLOCK_TIME_SAMPLE, pinBlock } from '../../../src/lib/blocks.js';
import { testContext } from '../../helpers/context.js';
import { type Endpoint, startReplayServer } from '../../helpers/rpc-server.js';

const block = {
  number: '0x2faf080',
  timestamp: '0x6553f100',
  hash: `0x${'11'.repeat(32)}`,
  parentHash: `0x${'22'.repeat(32)}`,
  transactions: [],
};
const recording = [{ method: 'eth_getBlockByNumber', params: ['latest', false], result: block }];

let ep: Endpoint | undefined;
afterEach(async () => {
  vi.useRealTimers();
  await ep?.stop();
  ep = undefined;
});

async function counted<T>(fn: () => Promise<T>): Promise<[T, number]> {
  const store = { upstreamRequests: 0 };
  const value = await requestScope.run(store, fn);
  return [value, store.upstreamRequests];
}

describe('pinBlock', () => {
  it('returns the latest block number and timestamp', async () => {
    ep = await startReplayServer(recording);
    const ctx = testContext({ ethereum: ep.rpcUrl });
    expect(await pinBlock(ctx, 'ethereum')).toEqual({
      number: 50_000_000n,
      timestamp: 1_700_000_000n,
    });
  });

  it('caches the block per chain for the chain block time', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    ep = await startReplayServer(recording);
    const ctx = testContext({ ethereum: ep.rpcUrl });
    const [, first] = await counted(() => pinBlock(ctx, 'ethereum'));
    vi.advanceTimersByTime(11_000);
    const [, cached] = await counted(() => pinBlock(ctx, 'ethereum'));
    vi.advanceTimersByTime(2_000);
    const [, refreshed] = await counted(() => pinBlock(ctx, 'ethereum'));
    expect([first, cached, refreshed]).toEqual([1, 0, 1]);
  });

  it('uses CACHE_TTL_SECONDS when configured', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    ep = await startReplayServer(recording);
    const ctx = testContext({ ethereum: ep.rpcUrl }, { cacheTtlSeconds: 60 });
    await pinBlock(ctx, 'ethereum');
    vi.advanceTimersByTime(30_000);
    const [, cached] = await counted(() => pinBlock(ctx, 'ethereum'));
    expect(cached).toBe(0);
  });

  it('throws CHAIN_NOT_CONFIGURED for a chain without a client', async () => {
    const ctx = testContext({ ethereum: 'http://x' });
    await expect(pinBlock(ctx, 'base')).rejects.toMatchObject({ code: 'CHAIN_NOT_CONFIGURED' });
  });
});

/** eth_getBlockByNumber recording of block `n` (hex params as viem sends them) with `timestamp`. */
const blockAt = (n: bigint, timestamp: bigint) => ({
  method: 'eth_getBlockByNumber',
  params: [`0x${n.toString(16)}`, false],
  result: { ...block, number: `0x${n.toString(16)}`, timestamp: `0x${timestamp.toString(16)}` },
});

describe('averageBlockTime', () => {
  it('samples a fixed 1000 blocks', () => {
    expect(BLOCK_TIME_SAMPLE).toBe(1000n);
  });

  it('divides the time since the block 1000 back by the block span', async () => {
    ep = await startReplayServer([blockAt(50_000_000n, 1_700_000_000n)]);
    const ctx = testContext({ base: ep.rpcUrl });
    const pinned = { number: 50_001_000n, timestamp: 1_700_000_200n };
    expect(await averageBlockTime(ctx, 'base', pinned)).toBe(0.2);
  });

  it('samples from genesis when the chain is younger than the sample', async () => {
    ep = await startReplayServer([blockAt(0n, 1_000n)]);
    const ctx = testContext({ ethereum: ep.rpcUrl });
    const pinned = { number: 500n, timestamp: 7_000n };
    expect(await averageBlockTime(ctx, 'ethereum', pinned)).toBe(12);
  });

  it('falls back to the configured block time on a zero span, without a request', async () => {
    ep = await startReplayServer([]);
    const ctx = testContext({ base: ep.rpcUrl });
    const [value, requests] = await counted(() =>
      averageBlockTime(ctx, 'base', { number: 0n, timestamp: 5n }),
    );
    expect(value).toBe(CHAINS.base.blockTimeSeconds);
    expect(requests).toBe(0);
  });

  it('falls back to the configured block time when no time passed', async () => {
    ep = await startReplayServer([blockAt(50_000_000n, 1_700_000_000n)]);
    const ctx = testContext({ polygon: ep.rpcUrl });
    const pinned = { number: 50_001_000n, timestamp: 1_700_000_000n };
    expect(await averageBlockTime(ctx, 'polygon', pinned)).toBe(CHAINS.polygon.blockTimeSeconds);
  });

  it('caches the result per chain for 10 minutes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    ep = await startReplayServer([blockAt(50_000_000n, 1_700_000_000n)]);
    const ctx = testContext({ base: ep.rpcUrl });
    const pinned = { number: 50_001_000n, timestamp: 1_700_000_200n };
    const [, first] = await counted(() => averageBlockTime(ctx, 'base', pinned));
    vi.advanceTimersByTime(9 * 60_000);
    const [cached, second] = await counted(() => averageBlockTime(ctx, 'base', pinned));
    vi.advanceTimersByTime(2 * 60_000);
    const [, third] = await counted(() => averageBlockTime(ctx, 'base', pinned));
    expect([first, second, third]).toEqual([1, 0, 1]);
    expect(cached).toBe(0.2);
  });
});
