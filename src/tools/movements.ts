import type { Address, Hash } from 'viem';
import type { TokenInfo } from '../protocols/erc20/tokens.js';

export interface MovementLeg {
  token: TokenInfo;
  amount: bigint;
  /** Only for swaps, from the trader's side. */
  direction?: 'sold' | 'bought';
}

export interface Movement {
  kind: 'transfer' | 'swap';
  txHash: Hash;
  blockNumber: bigint;
  logIndex: number;
  from: Address;
  to: Address;
  legs: MovementLeg[];
  usd: number | null;
}

export type Threshold = { minUsd: number } | { minAmount: bigint };

const leadAmount = (m: Movement): bigint => m.legs[0]?.amount ?? 0n;

function meetsThreshold(m: Movement, threshold: Threshold): boolean {
  if ('minUsd' in threshold) return m.usd !== null && m.usd >= threshold.minUsd;
  return leadAmount(m) >= threshold.minAmount;
}

function compareBy(a: Movement, b: Movement, threshold: Threshold): number {
  let primary: number;
  if ('minUsd' in threshold) primary = (b.usd ?? 0) - (a.usd ?? 0);
  else {
    const [x, y] = [leadAmount(a), leadAmount(b)];
    primary = x === y ? 0 : y > x ? 1 : -1;
  }
  if (primary !== 0) return primary;
  if (a.blockNumber !== b.blockNumber) return a.blockNumber > b.blockNumber ? -1 : 1;
  return b.logIndex - a.logIndex;
}

/** Movements meeting `threshold`, largest first (ties: newest first), at most `limit`. */
export function rankMovements(
  movements: Movement[],
  threshold: Threshold,
  limit: number,
): Movement[] {
  return movements
    .filter((m) => meetsThreshold(m, threshold))
    .sort((a, b) => compareBy(a, b, threshold))
    .slice(0, limit);
}
