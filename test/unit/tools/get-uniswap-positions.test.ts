import type { Address } from 'viem';
import { describe, expect, it } from 'vitest';
import type { Price } from '../../../src/protocols/chainlink/prices.js';
import type { UniPosition } from '../../../src/protocols/uniswap/positions.js';
import {
  DESCRIPTION,
  getUniswapPositions,
  sortPositions,
  toPositionData,
  totalOf,
  uniswapWarnings,
} from '../../../src/tools/get-uniswap-positions.js';
import { testContext } from '../../helpers/context.js';

const T0: Address = '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2';
const T1: Address = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';
const POOL: Address = '0x88e6A0c2dDD26FEEb64F039a2c41296FcB3f5640';
const Q96 = 2n ** 96n;

function position(overrides: Partial<UniPosition> = {}): UniPosition {
  return {
    tokenId: 7n,
    pool: POOL,
    token0: { address: T0, symbol: 'AAA', decimals: 18 },
    token1: { address: T1, symbol: 'BBB', decimals: 18 },
    feeTier: 500,
    tickLower: 0,
    tickUpper: 1000,
    currentTick: 500,
    sqrtPriceX96: Q96,
    liquidity: 1n,
    inRange: true,
    amount0: 2n * 10n ** 18n,
    amount1: 3n * 10n ** 18n,
    fees0: 10n ** 17n,
    fees1: 2n * 10n ** 17n,
    ...overrides,
  };
}

const price = (usd: number): Price => ({ usd, stale: false });
const BOTH = new Map<Address, Price | null>([
  [T0, price(10)],
  [T1, price(1)],
]);
const ONLY_T0 = new Map<Address, Price | null>([
  [T0, price(10)],
  [T1, null],
]);

describe('toPositionData', () => {
  it('formats range and current prices from ticks and slot0', () => {
    const data = toPositionData(position(), BOTH);
    expect(data.priceLower).toBe('1');
    expect(Number(data.priceUpper)).toBeGreaterThan(Number(data.priceLower));
    expect(data.priceCurrent).toBe('1');
  });

  it('computes valueUsd and unclaimedFeesUsd when both tokens are priced', () => {
    const data = toPositionData(position(), BOTH);
    expect(data.valueUsd).toBeCloseTo(2 * 10 + 3 * 1);
    expect(data.unclaimedFeesUsd).toBeCloseTo(0.1 * 10 + 0.2 * 1);
  });

  it('valueUsd and unclaimedFeesUsd are null unless both tokens are priced', () => {
    const data = toPositionData(position(), ONLY_T0);
    expect(data.valueUsd).toBeNull();
    expect(data.unclaimedFeesUsd).toBeNull();
    expect(toPositionData(position(), new Map()).valueUsd).toBeNull();
  });

  it('fees that could not be simulated are null, unclaimedFeesUsd too; amounts and valueUsd stay', () => {
    const data = toPositionData(position({ fees0: null, fees1: null }), BOTH);
    expect(data.unclaimedFees0).toBeNull();
    expect(data.unclaimedFees1).toBeNull();
    expect(data.unclaimedFeesUsd).toBeNull();
    expect(data.amount0.raw).toBe((2n * 10n ** 18n).toString());
    expect(data.valueUsd).toBeCloseTo(23);
  });

  it('serialises tokenId as a string and amounts as raw strings', () => {
    const data = toPositionData(position({ tokenId: 2n ** 70n }), BOTH);
    expect(data.tokenId).toBe((2n ** 70n).toString());
    expect(data.amount0.raw).toBe((2n * 10n ** 18n).toString());
    expect(data.unclaimedFees1?.raw).toBe((2n * 10n ** 17n).toString());
  });
});

describe('sortPositions', () => {
  it('sorts by valueUsd descending, unpriced last by tokenId descending, without mutating', () => {
    const rows = [
      toPositionData(position({ tokenId: 1n }), ONLY_T0),
      toPositionData(position({ tokenId: 2n, amount0: 1n * 10n ** 18n }), BOTH),
      toPositionData(position({ tokenId: 3n }), ONLY_T0),
      toPositionData(position({ tokenId: 4n }), BOTH),
    ];
    const before = rows.map((r) => r.tokenId);
    expect(sortPositions(rows).map((r) => r.tokenId)).toEqual(['4', '2', '3', '1']);
    expect(rows.map((r) => r.tokenId)).toEqual(before);
  });
});

describe('totalOf', () => {
  const row = (tokenId: bigint, map: Map<Address, Price | null>) =>
    toPositionData(position({ tokenId }), map);

  it('sums only the priced rows of a mixed list', () => {
    expect(totalOf([row(1n, BOTH), row(2n, ONLY_T0), row(3n, BOTH)])).toBeCloseTo(46);
  });

  it('is null when no row is priced', () => {
    expect(totalOf([row(1n, ONLY_T0), row(2n, new Map())])).toBeNull();
    expect(totalOf([])).toBeNull();
  });

  it('sums every row when all are priced', () => {
    expect(totalOf([row(1n, BOTH), row(2n, BOTH)])).toBeCloseTo(46);
  });
});

describe('uniswapWarnings', () => {
  const result = { totalNfts: 3, matched: 3, skippedUnreadable: 0 };
  const rows = (count: number, overrides: Partial<UniPosition> = {}) =>
    Array.from({ length: count }, (_, i) =>
      toPositionData(position({ tokenId: BigInt(i + 1), ...overrides }), BOTH),
    );
  const warn = (opts: Partial<Parameters<typeof uniswapWarnings>[0]> = {}) =>
    uniswapWarnings({
      result,
      rows: rows(3),
      includeClosed: false,
      prices: new Map(),
      symbols: new Map(),
      ...opts,
    });

  it('has none when everything is shown', () => {
    expect(warn()).toEqual([]);
  });

  it('flags the maxPositions cut of open positions', () => {
    expect(warn({ rows: rows(2) })).toEqual(['Showing 2 of 3 open positions.']);
  });

  it('flags the maxPositions cut without "open" when closed positions are included', () => {
    expect(warn({ rows: rows(2), includeClosed: true })).toEqual(['Showing 2 of 3 positions.']);
  });

  it('flags each position whose unclaimed fees could not be simulated', () => {
    const unsimulated = [
      toPositionData(position({ tokenId: 9n, fees0: null, fees1: null }), BOTH),
      ...rows(1),
      toPositionData(position({ tokenId: 4n, fees0: null, fees1: null }), BOTH),
    ];
    expect(warn({ rows: unsimulated })).toEqual([
      'Unclaimed fees of position 9 could not be simulated.',
      'Unclaimed fees of position 4 could not be simulated.',
    ]);
  });

  it('flags the scan cap, skipped positions and stale prices', () => {
    const stale = new Map<Address, Price | null>([[T0, { usd: 1, stale: true }]]);
    const symbols = new Map([[T0, 'AAA']]);
    const warnings = warn({
      result: { totalNfts: 250, matched: 5, skippedUnreadable: 2 },
      rows: rows(5),
      prices: stale,
      symbols,
    });
    expect(warnings).toEqual([
      'Scanned the 200 most recently indexed of 250 position NFTs.',
      'Skipped 2 positions whose tokens could not be read.',
      'price feed stale: AAA',
    ]);
  });
});

describe('description', () => {
  it('says the maxPositions cut keeps the most recently indexed positions, not the most valuable', () => {
    expect(DESCRIPTION).toMatch(/most recently indexed `maxPositions` are returned/);
    expect(DESCRIPTION).toMatch(/not the most valuable/);
    expect(DESCRIPTION).toMatch(/raise `maxPositions` to see more/);
    expect(DESCRIPTION).toMatch(/most recently indexed \(roughly newest\) 200 position NFTs/);
  });

  it('documents fee tier units, fee semantics and what a null USD value means', () => {
    expect(DESCRIPTION).toMatch(/hundredths of a basis point \(500 = 0\.05%\)/);
    expect(DESCRIPTION).toMatch(/valueUsd and totalValueUsd exclude unclaimed fees/);
    expect(DESCRIPTION).toMatch(/tokens owed from liquidity already withdrawn/);
    expect(DESCRIPTION).toMatch(/null when it could not be simulated/);
    expect(DESCRIPTION).toMatch(/may imitate well-known tokens/);
    expect(DESCRIPTION).toMatch(/a null value does not by itself mean a token is fake/);
    expect(DESCRIPTION).not.toMatch(/likely an imitation/);
  });
});

describe('getUniswapPositions input', () => {
  it.each([0, 101, 1.5])('rejects maxPositions %s as INVALID_INPUT', async (maxPositions) => {
    await expect(
      getUniswapPositions(testContext({}), {
        chain: 'ethereum',
        address: T0,
        maxPositions,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  });
});
