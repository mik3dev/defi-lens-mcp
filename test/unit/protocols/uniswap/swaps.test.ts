import type { Address, Hash } from 'viem';
import { describe, expect, it, vi } from 'vitest';
import type { AppContext } from '../../../../src/context.js';
import type { TokenInfo } from '../../../../src/protocols/erc20/tokens.js';
import { swapEvent } from '../../../../src/protocols/uniswap/abis.js';
import type { PoolState } from '../../../../src/protocols/uniswap/pool.js';
import {
  fetchSwapLogs,
  type SwapLog,
  swapMovements,
} from '../../../../src/protocols/uniswap/swaps.js';

const POOL = '0x00000000000000000000000000000000000000c3' as Address;
const SENDER = '0x00000000000000000000000000000000000000a1' as Address;
const RECIPIENT = '0x00000000000000000000000000000000000000b2' as Address;
const T0: TokenInfo = {
  address: '0x0000000000000000000000000000000000000010',
  symbol: 'WETH',
  decimals: 18,
};
const T1: TokenInfo = {
  address: '0x0000000000000000000000000000000000000011',
  symbol: 'USDC',
  decimals: 6,
};
const pool = { pool: POOL, token0: T0, token1: T1, feeTier: 500 } as PoolState;
const TX = `0x${'1'.repeat(64)}` as Hash;

function swapLog(amount0: bigint, amount1: bigint, over: Partial<SwapLog> = {}): SwapLog {
  return {
    address: POOL,
    args: { sender: SENDER, recipient: RECIPIENT, amount0, amount1 },
    transactionHash: TX,
    blockNumber: 50n,
    logIndex: 7,
    ...over,
  } as SwapLog;
}

const ONE = 10n ** 18n;

describe('swapMovements', () => {
  it('decodes legs ordered [token0, token1] with trader-side directions', () => {
    const [m] = swapMovements([swapLog(ONE, -2_000_000000n)], pool, 2000, 1.1);
    expect(m).toEqual({
      kind: 'swap',
      txHash: TX,
      blockNumber: 50n,
      logIndex: 7,
      from: SENDER,
      to: RECIPIENT,
      legs: [
        { token: T0, amount: ONE, direction: 'sold' },
        { token: T1, amount: 2_000_000000n, direction: 'bought' },
      ],
      usd: 2000,
    });
  });

  it('uses absolute amounts and sold token1 when token0 is bought', () => {
    const [m] = swapMovements([swapLog(-ONE, 2_000_000000n)], pool, 2000, 1.1);
    expect(m?.legs.map((l) => l.direction)).toEqual(['bought', 'sold']);
    // sold token1 (2000 USDC at 1.1) wins over the bought token0 leg (2000)
    expect(m?.usd).toBeCloseTo(2200, 6);
  });

  it('uses the sold leg when both legs are priced and differ', () => {
    const [sold0] = swapMovements([swapLog(ONE, -2_000_000000n)], pool, 2000, 1.1);
    expect(sold0?.usd).toBe(2000); // bought leg would be 2200
    const [sold1] = swapMovements([swapLog(-ONE, 2_000_000000n)], pool, 2000, 1.1);
    expect(sold1?.usd).toBeCloseTo(2200, 6); // bought leg would be 2000
  });

  it('falls back to the bought leg when the sold token is unpriced', () => {
    const [m] = swapMovements([swapLog(ONE, -2_000_000000n)], pool, null, 1);
    expect(m?.usd).toBe(2000);
  });

  it('is null when both tokens are unpriced', () => {
    expect(swapMovements([swapLog(ONE, -2_000_000000n)], pool, null, null)[0]?.usd).toBeNull();
  });

  it('omits direction on a zero leg', () => {
    const [m] = swapMovements([swapLog(0n, -5_000000n)], pool, 2000, 1);
    expect(m?.legs[0]).toEqual({ token: T0, amount: 0n });
    expect(m?.usd).toBe(5);
  });

  it('skips pending logs', () => {
    const pending = (field: string): SwapLog =>
      ({ ...swapLog(ONE, -1n), [field]: null }) as unknown as SwapLog;
    const logs = [pending('transactionHash'), pending('blockNumber')];
    expect(swapMovements(logs, pool, 1, 1)).toEqual([]);
  });
});

describe('fetchSwapLogs', () => {
  it('queries getLogs by pool address, Swap event and block range', async () => {
    const getLogs = vi.fn().mockResolvedValue([]);
    const ctx = { clients: { base: { getLogs } } } as unknown as AppContext;
    await fetchSwapLogs(ctx, 'base', POOL)(5n, 9n);
    expect(getLogs).toHaveBeenCalledWith({
      address: POOL,
      event: swapEvent,
      fromBlock: 5n,
      toBlock: 9n,
      strict: true,
    });
    expect(swapEvent.name).toBe('Swap');
  });
});
