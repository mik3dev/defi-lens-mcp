import { type Address, concat, size } from 'viem';
import { describe, expect, it } from 'vitest';
import { FEE_TIERS } from '../../../../src/protocols/uniswap/addresses.js';
import {
  encodePath,
  enumeratePaths,
  type PoolKey,
  poolKeyId,
  poolKeysOf,
} from '../../../../src/protocols/uniswap/paths.js';

const A: Address = '0x00000000000000000000000000000000000000A1';
const B: Address = '0x00000000000000000000000000000000000000B2';
const H1: Address = '0x00000000000000000000000000000000000000C3';
const H2: Address = '0x00000000000000000000000000000000000000D4';

describe('enumeratePaths', () => {
  it('returns only direct paths without hubs', () => {
    expect(enumeratePaths(A, B, [], FEE_TIERS)).toHaveLength(4);
  });

  it('adds every fee pair for each hub', () => {
    expect(enumeratePaths(A, B, [H1, H2], FEE_TIERS)).toHaveLength(4 + 2 * 16);
  });

  it('skips a hub equal to tokenIn or tokenOut', () => {
    expect(enumeratePaths(A, B, [A, H1], FEE_TIERS)).toHaveLength(4 + 16);
    expect(enumeratePaths(A, B, [B, H1], FEE_TIERS)).toHaveLength(4 + 16);
  });

  it('orders direct paths by fee, then hubs in list order with fee1 then fee2 ascending', () => {
    const paths = enumeratePaths(A, B, [H1, H2], FEE_TIERS);
    expect(paths[0]).toEqual({ tokens: [A, B], fees: [100] });
    expect(paths[3]).toEqual({ tokens: [A, B], fees: [10000] });
    expect(paths[4]).toEqual({ tokens: [A, H1, B], fees: [100, 100] });
    expect(paths[5]).toEqual({ tokens: [A, H1, B], fees: [100, 500] });
    expect(paths[8]).toEqual({ tokens: [A, H1, B], fees: [500, 100] });
    expect(paths[19]).toEqual({ tokens: [A, H1, B], fees: [10000, 10000] });
    expect(paths[20]).toEqual({ tokens: [A, H2, B], fees: [100, 100] });
  });

  it('keeps tokens.length === fees.length + 1', () => {
    for (const p of enumeratePaths(A, B, [H1], FEE_TIERS)) {
      expect(p.tokens).toHaveLength(p.fees.length + 1);
    }
  });
});

describe('poolKeysOf', () => {
  const keys = poolKeysOf(enumeratePaths(A, B, [H1], FEE_TIERS));

  it('returns distinct pools: 3 pairs x 4 tiers', () => {
    expect(keys).toHaveLength(12);
    expect(new Set(keys.map(poolKeyId)).size).toBe(12);
  });

  it('orders token0 below token1 by address value', () => {
    for (const k of keys) expect(BigInt(k.token0)).toBeLessThan(BigInt(k.token1));
  });

  it('orders by numeric value regardless of checksum casing', () => {
    const lower: Address = '0x00000000000000000000000000000000000000a1';
    const [k] = poolKeysOf([{ tokens: [B, lower], fees: [500] }]);
    expect(k?.token0).toBe(lower);
  });
});

describe('poolKeyId', () => {
  it('is lowercase token0-token1-fee', () => {
    const key: PoolKey = { token0: A, token1: B, fee: 3000 };
    expect(poolKeyId(key)).toBe(`${A}-${B}-3000`.toLowerCase());
  });
});

describe('encodePath', () => {
  it('packs token, uint24 fee, token in lowercase hex', () => {
    expect(encodePath({ tokens: [A, B], fees: [500] })).toBe(
      concat([A, '0x0001f4', B]).toLowerCase(),
    );
  });

  it('is 66 bytes for two hops', () => {
    expect(size(encodePath({ tokens: [A, H1, B], fees: [500, 3000] }))).toBe(66);
  });
});
