import { describe, expect, it } from 'vitest';
import {
  getAmountsForLiquidity,
  getSqrtRatioAtTick,
  isInRange,
  MAX_TICK,
  MIN_TICK,
  sqrtPriceX96ToPrices,
  tickToPrices,
} from '../../../../src/protocols/uniswap/math.js';

const Q96 = 2n ** 96n;

describe('sqrtPriceX96ToPrices', () => {
  it('returns 1 / 1 at sqrtPrice = Q96 with equal decimals', () => {
    expect(sqrtPriceX96ToPrices(Q96, 18, 18)).toEqual({ price0In1: '1', price1In0: '1' });
  });

  it('squares the sqrt price', () => {
    expect(sqrtPriceX96ToPrices(2n * Q96, 18, 18)).toEqual({ price0In1: '4', price1In0: '0.25' });
  });

  it('adjusts for token decimals', () => {
    expect(sqrtPriceX96ToPrices(Q96, 6, 18).price0In1).toBe('0.000000000001');
    expect(sqrtPriceX96ToPrices(Q96, 6, 18).price1In0).toBe('1000000000000');
  });

  it('handles a realistic USDC/WETH price without precision loss', () => {
    // sqrtPriceX96 such that 1 WETH = 2500 USDC: raw price1/0 = 1e18 / 2500e6 = 4e8.
    const sqrt = 20_000n * Q96; // sqrt(4e8) = 20 000
    const prices = sqrtPriceX96ToPrices(sqrt, 6, 18);
    expect(prices.price0In1).toBe('0.0004');
    expect(prices.price1In0).toBe('2500');
  });

  it('handles the maximum sqrt price without overflow', () => {
    const max = 1461446703485210103287273052203988822378723970342n;
    const prices = sqrtPriceX96ToPrices(max, 18, 18);
    // floor(max² / 2¹⁹²), computed independently with plain BigInt arithmetic.
    expect(prices.price0In1).toBe('340256786836388094070642339899681172762');
    expect(prices.price1In0).toMatch(/^0\.0{38}\d+$/);
  });

  it('returns 0 / 0 for an uninitialized pool (sqrtPrice 0)', () => {
    expect(sqrtPriceX96ToPrices(0n, 6, 18)).toEqual({ price0In1: '0', price1In0: '0' });
  });
});

describe('getSqrtRatioAtTick', () => {
  it('matches the TickMath reference values at 0 and the bounds', () => {
    expect(getSqrtRatioAtTick(0)).toBe(79228162514264337593543950336n);
    expect(getSqrtRatioAtTick(MIN_TICK)).toBe(4295128739n);
    expect(getSqrtRatioAtTick(MAX_TICK)).toBe(1461446703485210103287273052203988822378723970342n);
  });

  it('is monotonically increasing', () => {
    expect(getSqrtRatioAtTick(-1)).toBeLessThan(getSqrtRatioAtTick(0));
    expect(getSqrtRatioAtTick(1)).toBeGreaterThan(getSqrtRatioAtTick(0));
  });

  it('throws RangeError outside the tick range and for non-integers', () => {
    expect(() => getSqrtRatioAtTick(MAX_TICK + 1)).toThrow(RangeError);
    expect(() => getSqrtRatioAtTick(MIN_TICK - 1)).toThrow(RangeError);
    expect(() => getSqrtRatioAtTick(1.5)).toThrow(RangeError);
    expect(() => getSqrtRatioAtTick(Number.NaN)).toThrow(RangeError);
  });
});

describe('getAmountsForLiquidity', () => {
  const lo = getSqrtRatioAtTick(-600);
  const hi = getSqrtRatioAtTick(600);
  const L = 10n ** 18n;

  it('is all token0 below the range', () => {
    const r = getAmountsForLiquidity(getSqrtRatioAtTick(-1200), lo, hi, L);
    expect(r.amount1).toBe(0n);
    expect(r.amount0).toBeGreaterThan(0n);
  });

  it('is all token1 above the range', () => {
    const r = getAmountsForLiquidity(getSqrtRatioAtTick(1200), lo, hi, L);
    expect(r.amount0).toBe(0n);
    expect(r.amount1).toBeGreaterThan(0n);
  });

  it('holds both tokens in range, near-equal for a symmetric range at tick 0', () => {
    const mid = getAmountsForLiquidity(getSqrtRatioAtTick(0), lo, hi, L);
    expect(mid.amount0).toBeGreaterThan(0n);
    expect(mid.amount1).toBeGreaterThan(0n);
    // getSqrtRatioAtTick rounds up and amounts round down, so the sides may differ by 1 wei.
    const diff = mid.amount0 - mid.amount1;
    expect(diff < 0n ? -diff : diff).toBeLessThanOrEqual(1n);
  });

  it('returns zero amounts for zero liquidity', () => {
    expect(getAmountsForLiquidity(getSqrtRatioAtTick(0), lo, hi, 0n)).toEqual({
      amount0: 0n,
      amount1: 0n,
    });
  });

  it('accepts bounds in either order', () => {
    const p = getSqrtRatioAtTick(0);
    expect(getAmountsForLiquidity(p, hi, lo, L)).toEqual(getAmountsForLiquidity(p, lo, hi, L));
  });
});

describe('tickToPrices', () => {
  it('is 1 at tick 0 with equal decimals', () => {
    expect(tickToPrices(0, 18, 18).price0In1).toBe('1');
  });

  it('adjusts for decimals', () => {
    expect(tickToPrices(0, 6, 18).price0In1).toBe('0.000000000001');
  });
});

describe('isInRange', () => {
  it('treats tickLower as inclusive and tickUpper as exclusive', () => {
    expect(isInRange(10, 0, 10)).toBe(false);
    expect(isInRange(0, 0, 10)).toBe(true);
    expect(isInRange(-1, 0, 10)).toBe(false);
  });
});
