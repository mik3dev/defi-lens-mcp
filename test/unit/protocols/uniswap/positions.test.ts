import {
  type Address,
  decodeFunctionData,
  encodeFunctionResult,
  getAddress,
  zeroAddress,
} from 'viem';
import { afterEach, describe, expect, it } from 'vitest';
import type { AppContext } from '../../../../src/context.js';
import type { PinnedBlock } from '../../../../src/lib/blocks.js';
import { uniswapV3FactoryAbi } from '../../../../src/protocols/uniswap/abis.js';
import { UNISWAP_V3 } from '../../../../src/protocols/uniswap/addresses.js';
import {
  getAmountsForLiquidity,
  getSqrtRatioAtTick,
} from '../../../../src/protocols/uniswap/math.js';
import { POSITION_SCAN_CAP, readPositions } from '../../../../src/protocols/uniswap/positions.js';
import { testContext } from '../../../helpers/context.js';
import { type FakeChain, type FakeContract, startFakeChain } from '../../../helpers/fake-chain.js';
import {
  collectMulticall,
  type FakePosition,
  fakePositionManager,
} from '../../../helpers/position-fake.js';
import {
  FACTORY,
  fakeFactory,
  fakePool,
  fakeTokens,
  POOL,
  USDC,
  WETH,
} from '../../../helpers/uniswap-fake.js';

const BLOCK: PinnedBlock = { number: 21_000_000n, timestamp: 1_700_000_000n };
const OWNER: Address = '0x2222222222222222222222222222222222222222';
const NO_CODE: Address = '0x000000000000000000000000000000000000dEaD';
const POOL_3000: Address = '0x8ad599c3A0ff1De082011EFDDc58f1908eb6e6D8';
const PM = UNISWAP_V3.ethereum.positionManager;
const TICK = 198_079;
const SQRT_PRICE = getSqrtRatioAtTick(TICK);
const IN_RANGE = { tickLower: TICK - 1_000, tickUpper: TICK + 1_000 };
const ABOVE = { tickLower: TICK + 500, tickUpper: TICK + 1_500 };
const OPEN = { ...IN_RANGE, liquidity: 10n ** 12n };
const ALL = { includeClosed: true, maxPositions: 50 };
const OPEN_ONLY = { includeClosed: false, maxPositions: 50 };

let chain: FakeChain | undefined;
afterEach(async () => {
  await chain?.stop();
  chain = undefined;
});

interface Setup {
  ctx: AppContext;
  indices: bigint[];
}

async function setup(
  manager: Parameters<typeof fakePositionManager>[0],
  extra: Record<Address, FakeContract> = {},
  withDirect = true,
): Promise<Setup> {
  const fake = fakePositionManager(manager);
  chain = await startFakeChain({
    blockNumber: BLOCK.number,
    contracts: {
      [PM]: fake.contract,
      [FACTORY]: fakeFactory(POOL),
      [POOL]: fakePool({ sqrtPriceX96: SQRT_PRICE, tick: TICK }),
      ...fakeTokens(0n, 0n),
      ...extra,
    },
    ...(withDirect ? { direct: ({ data }) => fake.direct(data) } : {}),
  });
  return { ctx: testContext({ ethereum: chain.rpcUrl }), indices: fake.indices };
}

/** `count` NFTs with token ids 1..count; index i holds token i + 1. */
function wallet(
  positions: Record<string, FakePosition>,
  feesOf?: (id: bigint) => readonly [bigint, bigint],
  revertsOf?: (id: bigint) => boolean,
) {
  const count = Object.keys(positions).length;
  return {
    balance: BigInt(count),
    tokenIdAt: (i: bigint) => i + 1n,
    positionOf: (id: bigint) => positions[id.toString()] as FakePosition,
    ...(feesOf ? { feesOf } : {}),
    ...(revertsOf ? { revertsOf } : {}),
  };
}

const read = (ctx: AppContext, opts = OPEN_ONLY) =>
  readPositions(ctx, 'ethereum', OWNER, BLOCK, opts);

describe('readPositions scan', () => {
  it('scans at most POSITION_SCAN_CAP NFTs, newest first', async () => {
    const { ctx, indices } = await setup({
      balance: 5_000n,
      tokenIdAt: (i) => 1_000n + i,
      positionOf: () => OPEN,
    });
    const result = await read(ctx, { includeClosed: false, maxPositions: 10 });
    expect(POSITION_SCAN_CAP).toBe(200);
    expect(indices).toHaveLength(200);
    expect(new Set(indices).size).toBe(200);
    // Chunks run concurrently behind the upstream limiter, so arrival order is not issue order.
    const sorted = [...indices].sort((a, b) => (a < b ? -1 : 1));
    expect(sorted[0]).toBe(4_800n);
    expect(sorted.at(-1)).toBe(4_999n);
    expect(result).toMatchObject({
      totalNfts: 5_000,
      scanned: 200,
      matched: 200,
      truncated: true,
    });
    expect(result.positions.map((p) => p.tokenId)).toEqual(
      Array.from({ length: 10 }, (_, i) => 5_999n - BigInt(i)),
    );
  });

  it('reports truncation from the scan cap alone when every scanned position is returned', async () => {
    const { ctx } = await setup({
      balance: 300n,
      tokenIdAt: (i) => i + 1n,
      positionOf: () => OPEN,
    });
    const result = await read(ctx, { includeClosed: false, maxPositions: POSITION_SCAN_CAP });
    expect(result).toMatchObject({ totalNfts: 300, scanned: 200, matched: 200, truncated: true });
    expect(result.positions).toHaveLength(200);
  });

  it('drops closed positions unless includeClosed', async () => {
    const { ctx } = await setup(
      wallet({
        '1': OPEN,
        '2': { ...OPEN, liquidity: 0n },
        '3': { ...OPEN, liquidity: 0n, owed1: 5n },
      }),
    );
    const open = await read(ctx);
    expect(open.positions.map((p) => p.tokenId)).toEqual([3n, 1n]);
    expect(open).toMatchObject({ totalNfts: 3, scanned: 3, matched: 2, truncated: false });
    const all = await read(ctx, ALL);
    expect(all.positions.map((p) => p.tokenId)).toEqual([3n, 2n, 1n]);
    expect(all.matched).toBe(3);
  });

  it('cuts at maxPositions and reports truncation', async () => {
    const { ctx } = await setup(wallet({ '1': OPEN, '2': OPEN, '3': OPEN }));
    const cut = await read(ctx, { includeClosed: false, maxPositions: 2 });
    expect(cut.positions.map((p) => p.tokenId)).toEqual([3n, 2n]);
    expect(cut).toMatchObject({ matched: 3, scanned: 3, truncated: true });
    const exact = await read(ctx, { includeClosed: false, maxPositions: 3 });
    expect(exact.positions).toHaveLength(3);
    expect(exact.truncated).toBe(false);
  });

  it('returns an empty result for an owner with no NFTs without further calls', async () => {
    const { ctx } = await setup({
      balance: 0n,
      tokenIdAt: () => 0n,
      positionOf: () => OPEN,
    });
    const result = await read(ctx);
    expect(result).toEqual({
      positions: [],
      totalNfts: 0,
      scanned: 0,
      matched: 0,
      skippedUnreadable: 0,
      truncated: false,
    });
    expect(chain?.callTargets).toEqual([PM]);
    expect(chain?.directCalls).toEqual([]);
    const again = await read(ctx);
    expect(again).not.toBe(result);
    expect(again.positions).not.toBe(result.positions);
  });

  it('skips the collect simulation when every NFT is closed', async () => {
    const { ctx } = await setup(wallet({ '1': { ...OPEN, liquidity: 0n } }));
    const result = await read(ctx);
    expect(result.positions).toEqual([]);
    expect(result.matched).toBe(0);
    expect(chain?.directCalls).toEqual([]);
  });
});

describe('readPositions values', () => {
  it('computes amounts at the pool price and reads fees from a collect simulation as the owner', async () => {
    const fees = (id: bigint): readonly [bigint, bigint] => [id * 100n, id * 7n];
    const { ctx } = await setup(wallet({ '1': OPEN, '2': { ...OPEN, ...ABOVE } }, fees));
    const { positions } = await read(ctx);
    const [second, first] = positions;
    const expected = getAmountsForLiquidity(
      SQRT_PRICE,
      getSqrtRatioAtTick(IN_RANGE.tickLower),
      getSqrtRatioAtTick(IN_RANGE.tickUpper),
      OPEN.liquidity,
    );
    expect(first).toEqual({
      tokenId: 1n,
      pool: getAddress(POOL),
      token0: { address: USDC, symbol: 'USDC', decimals: 6 },
      token1: { address: WETH, symbol: 'WETH', decimals: 18 },
      feeTier: 500,
      ...IN_RANGE,
      currentTick: TICK,
      sqrtPriceX96: SQRT_PRICE,
      liquidity: OPEN.liquidity,
      inRange: true,
      ...expected,
      fees0: 100n,
      fees1: 7n,
    });
    expect(second).toMatchObject({ tokenId: 2n, inRange: false, amount1: 0n, fees0: 200n });
    expect(second?.amount0).toBeGreaterThan(0n);
    expect(chain?.directCalls).toHaveLength(1);
    expect(chain?.directCalls[0]?.to).toBe(PM);
    expect(chain?.directCalls[0]?.from?.toLowerCase()).toBe(OWNER.toLowerCase());
    expect(chain?.directCalls[0]?.data).toBe(collectMulticall(OWNER, [2n, 1n]));
    expect(chain?.callBlocks.every((b) => b === BLOCK.number)).toBe(true);
  });

  it('a position whose collect reverts has null fees; the others and all amounts are kept', async () => {
    const fees = (id: bigint): readonly [bigint, bigint] => [id * 100n, id * 7n];
    const { ctx } = await setup(
      wallet({ '1': OPEN, '2': OPEN, '3': OPEN }, fees, (id) => id === 2n),
    );
    const { positions } = await read(ctx);
    expect(positions.map((p) => [p.tokenId, p.fees0, p.fees1])).toEqual([
      [3n, 300n, 21n],
      [2n, null, null],
      [1n, 100n, 7n],
    ]);
    expect(positions[1]?.amount0).toBe(positions[0]?.amount0);
    expect(positions[1]?.amount0).toBeGreaterThan(0n);
  });

  it('gives each position the price and pool of its own (token0, token1, fee)', async () => {
    const tick2 = TICK - 3_000;
    const pools: Record<number, Address> = { 500: POOL, 3000: POOL_3000 };
    const factory: FakeContract = {
      respond: (data) => {
        const { args } = decodeFunctionData({ abi: uniswapV3FactoryAbi, data });
        const result = pools[Number(args[2])] ?? zeroAddress;
        return encodeFunctionResult({ abi: uniswapV3FactoryAbi, functionName: 'getPool', result });
      },
    };
    const wide = { tickLower: tick2 - 5_000, tickUpper: TICK + 5_000, liquidity: 10n ** 12n };
    const { ctx } = await setup(wallet({ '1': wide, '2': { ...wide, fee: 3000 } }), {
      [FACTORY]: factory,
      [POOL_3000]: fakePool({ sqrtPriceX96: getSqrtRatioAtTick(tick2), tick: tick2, fee: 3000 }),
    });
    const { positions } = await read(ctx);
    const amountsAt = (tick: number) =>
      getAmountsForLiquidity(
        getSqrtRatioAtTick(tick),
        getSqrtRatioAtTick(wide.tickLower),
        getSqrtRatioAtTick(wide.tickUpper),
        wide.liquidity,
      );
    expect(positions.map((p) => [p.tokenId, p.pool, p.feeTier, p.currentTick])).toEqual([
      [2n, getAddress(POOL_3000), 3000, tick2],
      [1n, getAddress(POOL), 500, TICK],
    ]);
    expect(positions[0]).toMatchObject({
      sqrtPriceX96: getSqrtRatioAtTick(tick2),
      ...amountsAt(tick2),
    });
    expect(positions[1]).toMatchObject({ sqrtPriceX96: SQRT_PRICE, ...amountsAt(TICK) });
  });

  it('drops positions whose token metadata is unreadable and counts them', async () => {
    const { ctx } = await setup(wallet({ '1': OPEN, '2': { ...OPEN, token0: NO_CODE } }));
    const result = await read(ctx);
    expect(result.positions.map((p) => p.tokenId)).toEqual([1n]);
    expect(result).toMatchObject({ skippedUnreadable: 1, matched: 2, truncated: false });
    expect(chain?.directCalls[0]?.data).toBe(collectMulticall(OWNER, [1n]));
  });
});

describe('readPositions failures', () => {
  it('fails with UPSTREAM_ERROR when a position cannot be read', async () => {
    const bad = wallet({ '1': OPEN });
    const { ctx } = await setup({
      ...bad,
      positionOf: () => {
        throw new Error('boom');
      },
    });
    await expect(read(ctx)).rejects.toMatchObject({ code: 'UPSTREAM_ERROR' });
  });

  it('fails with UPSTREAM_ERROR when the pool does not exist', async () => {
    const { ctx } = await setup(wallet({ '1': OPEN }), {
      [FACTORY]: fakeFactory('0x0000000000000000000000000000000000000000'),
    });
    await expect(read(ctx)).rejects.toMatchObject({ code: 'UPSTREAM_ERROR' });
  });

  it('fails with UPSTREAM_ERROR when slot0 cannot be read', async () => {
    const { ctx } = await setup(wallet({ '1': OPEN }), { [POOL]: { revert: true } });
    await expect(read(ctx)).rejects.toMatchObject({ code: 'UPSTREAM_ERROR' });
  });

  it('fails with UPSTREAM_ERROR when the collect simulation fails', async () => {
    const { ctx } = await setup(wallet({ '1': OPEN }), {}, false);
    await expect(read(ctx)).rejects.toMatchObject({ code: 'UPSTREAM_ERROR' });
  });
});
