import type { Address, Log } from 'viem';
import { type ChainId, getClient } from '../../chains.js';
import type { AppContext } from '../../context.js';
import { usdValue } from '../../lib/format.js';
import type { Movement, MovementLeg } from '../../tools/movements.js';
import type { TokenInfo } from '../erc20/tokens.js';
import { swapEvent } from './abis.js';
import type { PoolState } from './pool.js';

export type SwapLog = Log<bigint, number, false, typeof swapEvent, true>;

/** Closure for `scanLogs`: Uniswap v3 Swap logs of `pool` in a block range. */
export function fetchSwapLogs(
  ctx: AppContext,
  chain: ChainId,
  pool: Address,
): (from: bigint, to: bigint) => Promise<SwapLog[]> {
  return (from, to) =>
    getClient(ctx, chain).getLogs({
      address: pool,
      event: swapEvent,
      fromBlock: from,
      toBlock: to,
      strict: true,
    });
}

/** Positive event amount: the pool received it, so the trader sold it. Zero has no direction. */
function toLeg(token: TokenInfo, signed: bigint): MovementLeg {
  if (signed === 0n) return { token, amount: 0n };
  return {
    token,
    amount: signed < 0n ? -signed : signed,
    direction: signed > 0n ? 'sold' : 'bought',
  };
}

/** Value of the sold leg when priced, else of the bought leg, else null. */
function swapUsd(legs: MovementLeg[], prices: (number | null)[]): number | null {
  const legUsd = (direction: 'sold' | 'bought'): number | null => {
    const i = legs.findIndex((leg) => leg.direction === direction);
    const leg = legs[i];
    return leg === undefined ? null : usdValue(leg.amount, leg.token.decimals, prices[i] ?? null);
  };
  return legUsd('sold') ?? legUsd('bought');
}

/** Decoded Swap logs as movements, legs ordered [token0, token1]; pending logs are skipped. */
export function swapMovements(
  logs: SwapLog[],
  pool: PoolState,
  price0: number | null,
  price1: number | null,
): Movement[] {
  return logs.flatMap((log) => {
    const { transactionHash, blockNumber, logIndex } = log;
    if (transactionHash === null || blockNumber === null || logIndex === null) return [];
    const { sender, recipient, amount0, amount1 } = log.args;
    const legs = [toLeg(pool.token0, amount0), toLeg(pool.token1, amount1)];
    return [
      {
        kind: 'swap' as const,
        txHash: transactionHash,
        blockNumber,
        logIndex,
        from: sender,
        to: recipient,
        legs,
        usd: swapUsd(legs, [price0, price1]),
      },
    ];
  });
}
