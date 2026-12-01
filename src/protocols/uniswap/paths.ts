import { type Address, type Hex, toHex } from 'viem';

export interface SwapPath {
  /** tokens.length === fees.length + 1 */
  tokens: Address[];
  fees: number[];
}

export interface PoolKey {
  /** token0 < token1 by numeric address value. */
  token0: Address;
  token1: Address;
  fee: number;
}

export function poolKeyId(key: PoolKey): string {
  return `${key.token0}-${key.token1}-${key.fee}`.toLowerCase();
}

function sameAddress(a: Address, b: Address): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/**
 * Direct paths by fee ascending, then for each hub (list order, skipping tokenIn and tokenOut)
 * every (fee1, fee2) pair with fee1 then fee2 ascending.
 */
export function enumeratePaths(
  tokenIn: Address,
  tokenOut: Address,
  hubs: Address[],
  feeTiers: readonly number[],
): SwapPath[] {
  const fees = [...feeTiers].sort((a, b) => a - b);
  const direct = fees.map((fee) => ({ tokens: [tokenIn, tokenOut], fees: [fee] }));
  const viaHubs = hubs
    .filter((hub) => !sameAddress(hub, tokenIn) && !sameAddress(hub, tokenOut))
    .flatMap((hub) =>
      fees.flatMap((fee1) =>
        fees.map((fee2) => ({ tokens: [tokenIn, hub, tokenOut], fees: [fee1, fee2] })),
      ),
    );
  return [...direct, ...viaHubs];
}

/** The pool of tokens `a` and `b` at `fee`, with token0 < token1 by numeric address. */
export function poolKey(a: Address, b: Address, fee: number): PoolKey {
  const [token0, token1] = BigInt(a) < BigInt(b) ? [a, b] : [b, a];
  return { token0, token1, fee };
}

/** Distinct pools used by the paths, in first-seen order. */
export function poolKeysOf(paths: SwapPath[]): PoolKey[] {
  const seen = new Map<string, PoolKey>();
  for (const path of paths) {
    path.fees.forEach((fee, i) => {
      const a = path.tokens[i];
      const b = path.tokens[i + 1];
      if (a === undefined || b === undefined) return;
      const key = poolKey(a, b, fee);
      const id = poolKeyId(key);
      if (!seen.has(id)) seen.set(id, key);
    });
  }
  return [...seen.values()];
}

/** Packed path as QuoterV2 expects: token, uint24 fee, token, ... (lowercase hex). */
export function encodePath(path: SwapPath): Hex {
  const parts = path.tokens.flatMap((token, i) => {
    const fee = path.fees[i];
    const tokenHex = token.slice(2);
    return fee === undefined ? [tokenHex] : [tokenHex, toHex(fee, { size: 3 }).slice(2)];
  });
  return `0x${parts.join('')}`.toLowerCase() as Hex;
}
