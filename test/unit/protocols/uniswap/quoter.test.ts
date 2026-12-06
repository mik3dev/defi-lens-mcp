import {
  type Address,
  decodeFunctionData,
  encodeFunctionResult,
  type Hex,
  zeroAddress,
} from 'viem';
import { afterEach, describe, expect, it } from 'vitest';
import type { PinnedBlock } from '../../../../src/lib/blocks.js';
import { uniswapV3FactoryAbi, uniswapV3PoolAbi } from '../../../../src/protocols/uniswap/abis.js';
import { UNISWAP_V3 } from '../../../../src/protocols/uniswap/addresses.js';
import {
  encodePath,
  type PoolKey,
  poolKeyId,
  type SwapPath,
} from '../../../../src/protocols/uniswap/paths.js';
import {
  findLivePools,
  type LivePool,
  MAX_SQRT_RATIO,
  MIN_SQRT_RATIO,
  midPriceOut,
  priceImpactPct,
  prunePaths,
  QUOTE_CHUNK_SIZE,
  quotePaths,
} from '../../../../src/protocols/uniswap/quoter.js';
import { testContext } from '../../../helpers/context.js';
import {
  type DirectReply,
  type FakeChain,
  type FakeContract,
  startFakeChain,
} from '../../../helpers/fake-chain.js';
import { FACTORY, Q96, USDC, WETH } from '../../../helpers/uniswap-fake.js';

const BLOCK: PinnedBlock = { number: 21_000_000n, timestamp: 1_700_000_000n };
const QUOTER = UNISWAP_V3.ethereum.quoterV2;
const POOL_A: Address = '0x1111111111111111111111111111111111111111';
const POOL_B: Address = '0x2222222222222222222222222222222222222222';
const T0: Address = '0x0000000000000000000000000000000000000001';
const T1: Address = '0x0000000000000000000000000000000000000002';
const T2: Address = '0x0000000000000000000000000000000000000003';

const key = (token0: Address, token1: Address, fee: number): PoolKey => ({ token0, token1, fee });
const live = (k: PoolKey, sqrtPriceX96: bigint, pool: Address = POOL_A): [string, LivePool] => [
  poolKeyId(k),
  { pool, key: k, sqrtPriceX96, liquidity: 1n },
];

describe('midPriceOut', () => {
  const k3000 = key(T0, T1, 3000);
  const one = new Map([live(k3000, Q96)]);

  it('applies the fee at price 1 when the input is token0', () => {
    const path: SwapPath = { tokens: [T0, T1], fees: [3000] };
    expect(midPriceOut(path, one, 1_000_000n)).toBe(997_000n);
  });

  it('applies the fee at price 1 when the input is token1', () => {
    const path: SwapPath = { tokens: [T1, T0], fees: [3000] };
    expect(midPriceOut(path, one, 1_000_000n)).toBe(997_000n);
  });

  it('compares the input to token0 case-insensitively', () => {
    const upper = key(
      '0x00000000000000000000000000000000000000aB',
      '0x00000000000000000000000000000000000000FF',
      3000,
    );
    const path: SwapPath = {
      tokens: [
        '0x00000000000000000000000000000000000000AB',
        '0x00000000000000000000000000000000000000ff',
      ],
      fees: [3000],
    };
    expect(midPriceOut(path, new Map([live(upper, 2n * Q96)]), 1_000_000n)).toBe(3_988_000n);
  });

  it('scales by price squared', () => {
    const k500 = key(T0, T1, 500);
    const path: SwapPath = { tokens: [T0, T1], fees: [500] };
    expect(midPriceOut(path, new Map([live(k500, 2n * Q96)]), 1_000_000n)).toBe(3_998_000n);
  });

  it('floors at every hop of a two-hop path', () => {
    const a = key(T0, T1, 500);
    const b = key(T1, T2, 3000);
    const pools = new Map([live(a, Q96), live(b, Q96, POOL_B)]);
    const path: SwapPath = { tokens: [T0, T1, T2], fees: [500, 3000] };
    expect(midPriceOut(path, pools, 1_000_000n)).toBe(996_501n);
  });

  it('throws when a pool of the path is not live', () => {
    const path: SwapPath = { tokens: [T0, T2], fees: [500] };
    expect(() => midPriceOut(path, one, 1n)).toThrow();
  });
});

describe('priceImpactPct', () => {
  it('is the shortfall against the mid-price output in percent', () => {
    expect(priceImpactPct(990n, 1000n)).toBe(1);
    expect(priceImpactPct(9_995n, 10_000n)).toBe(0.05);
  });

  it('rounds to 4 decimals, half away from zero', () => {
    expect(priceImpactPct(99_999_951n, 100_000_000n)).toBe(0); // 0.000049%
    expect(priceImpactPct(99_999_950n, 100_000_000n)).toBe(0.0001); // exactly 0.00005%
    expect(priceImpactPct(1_000_000n - 1n, 1_000_000n)).toBe(0.0001);
    expect(priceImpactPct(1n, 3n)).toBe(66.6667);
  });

  it('floors at 0 when the output is at or above the mid-price output', () => {
    expect(priceImpactPct(1000n, 1000n)).toBe(0);
    expect(priceImpactPct(1001n, 1000n)).toBe(0);
  });

  it('returns 0 for a zero mid-price output', () => {
    expect(priceImpactPct(0n, 0n)).toBe(0);
    expect(priceImpactPct(5n, 0n)).toBe(0);
  });
});

describe('prunePaths', () => {
  const ab = key(T0, T1, 500);
  const bc = key(T1, T2, 500);
  const direct: SwapPath = { tokens: [T0, T1], fees: [500] };
  const twoHop: SwapPath = { tokens: [T0, T1, T2], fees: [500, 500] };

  it('keeps a two-hop path only when both pools are live', () => {
    const both = new Map([live(ab, Q96), live(bc, Q96)]);
    const onlyFirst = new Map([live(ab, Q96)]);
    expect(prunePaths([direct, twoHop], both)).toEqual([direct, twoHop]);
    expect(prunePaths([direct, twoHop], onlyFirst)).toEqual([direct]);
    expect(prunePaths([direct, twoHop], new Map())).toEqual([]);
  });
});

let chain: FakeChain | undefined;
afterEach(async () => {
  await chain?.stop();
  chain = undefined;
});

const slot0 = (sqrtPriceX96: bigint) => [sqrtPriceX96, 0, 0, 1, 1, 0, true] as const;

/** Pool contract answering slot0 and liquidity. */
function poolContract(sqrtPriceX96: bigint, liquidity: bigint): FakeContract {
  const encode = (functionName: 'slot0' | 'liquidity', result: unknown): Hex =>
    encodeFunctionResult({ abi: uniswapV3PoolAbi, functionName, result } as never);
  return {
    respond: (data) => {
      const { functionName } = decodeFunctionData({ abi: uniswapV3PoolAbi, data });
      if (functionName === 'slot0') return encode('slot0', slot0(sqrtPriceX96));
      if (functionName === 'liquidity') return encode('liquidity', liquidity);
      return undefined;
    },
  };
}

/** Factory answering getPool from a map keyed by `poolKeyId`; unknown keys get the zero address. */
function factoryContract(pools: Record<string, Address>): FakeContract {
  return {
    respond: (data) => {
      const { args } = decodeFunctionData({ abi: uniswapV3FactoryAbi, data });
      const [a, b, fee] = args as [Address, Address, number];
      const [token0, token1] = BigInt(a) < BigInt(b) ? [a, b] : [b, a];
      const pool = pools[poolKeyId({ token0, token1, fee })] ?? zeroAddress;
      return encodeFunctionResult({
        abi: uniswapV3FactoryAbi,
        functionName: 'getPool',
        result: pool,
      });
    },
  };
}

describe('findLivePools', () => {
  const k1 = key(T0, T1, 500);
  const k2 = key(T0, T1, 3000);
  const k3 = key(T1, T2, 500);
  const run = (keys: PoolKey[]) =>
    findLivePools(testContext({ ethereum: (chain as FakeChain).rpcUrl }), 'ethereum', keys, BLOCK);

  it('returns existing pools with liquidity, omitting the zero address and zero liquidity', async () => {
    chain = await startFakeChain({
      blockNumber: BLOCK.number,
      contracts: {
        [FACTORY]: factoryContract({ [poolKeyId(k1)]: POOL_A, [poolKeyId(k2)]: POOL_B }),
        [POOL_A]: poolContract(7n * Q96, 500n),
        [POOL_B]: poolContract(Q96, 0n),
      },
    });
    const pools = await run([k1, k2, k3]);
    expect([...pools.keys()]).toEqual([poolKeyId(k1)]);
    expect(pools.get(poolKeyId(k1))).toEqual({
      pool: POOL_A,
      key: k1,
      sqrtPriceX96: 7n * Q96,
      liquidity: 500n,
    });
    // One multicall for getPool, one for slot0 + liquidity of the non-zero pools, at the block.
    expect(chain.callBlocks).toEqual([BLOCK.number, BLOCK.number]);
  });

  it('makes no second multicall when no pool exists', async () => {
    chain = await startFakeChain({
      blockNumber: BLOCK.number,
      contracts: { [FACTORY]: factoryContract({}) },
    });
    expect((await run([k1, k3])).size).toBe(0);
    expect(chain.callBlocks.length).toBe(1);
  });

  it('returns an empty map for no keys without any request', async () => {
    chain = await startFakeChain({ blockNumber: BLOCK.number, contracts: {} });
    expect((await run([])).size).toBe(0);
    expect(chain.callBlocks.length).toBe(0);
  });

  it('fails with UPSTREAM_ERROR when a getPool sub-call fails', async () => {
    chain = await startFakeChain({
      blockNumber: BLOCK.number,
      contracts: { [FACTORY]: { revert: true } },
    });
    await expect(run([k1])).rejects.toMatchObject({ code: 'UPSTREAM_ERROR' });
  });

  it('fails with UPSTREAM_ERROR when a slot0 or liquidity sub-call fails', async () => {
    chain = await startFakeChain({
      blockNumber: BLOCK.number,
      contracts: {
        [FACTORY]: factoryContract({ [poolKeyId(k1)]: POOL_A }),
        [POOL_A]: { revert: true },
      },
    });
    await expect(run([k1])).rejects.toMatchObject({ code: 'UPSTREAM_ERROR' });
  });

  it('fails with UPSTREAM_ERROR when slot0 returns malformed data', async () => {
    chain = await startFakeChain({
      blockNumber: BLOCK.number,
      contracts: {
        [FACTORY]: factoryContract({ [poolKeyId(k1)]: POOL_A }),
        [POOL_A]: { respond: () => '0x1234' },
      },
    });
    await expect(run([k1])).rejects.toMatchObject({ code: 'UPSTREAM_ERROR' });
  });
});

describe('quotePaths', () => {
  const pathN = (i: number): SwapPath => ({ tokens: [USDC, WETH], fees: [100 + i] });
  const paths = Array.from({ length: 25 }, (_, i) => pathN(i));
  const quoterResult = (amountOut: bigint, gasEstimate: bigint, after: bigint[] = [1n]): Hex =>
    encodeFunctionResult({
      abi: [
        {
          type: 'function',
          name: 'quoteExactInput',
          stateMutability: 'view',
          inputs: [
            { name: 'path', type: 'bytes' },
            { name: 'amountIn', type: 'uint256' },
          ],
          outputs: [
            { name: 'amountOut', type: 'uint256' },
            { name: 'sqrtPriceX96AfterList', type: 'uint160[]' },
            { name: 'initializedTicksCrossedList', type: 'uint32[]' },
            { name: 'gasEstimate', type: 'uint256' },
          ],
        },
      ],
      functionName: 'quoteExactInput',
      result: [amountOut, after, after.map(() => 2), gasEstimate],
    });

  /** Quoter answering amountOut = fee × amountIn for known paths; unlisted fees revert. */
  const quoter = (failing: ReadonlySet<number> = new Set()): FakeContract => ({
    respond: (data) => {
      const { args } = decodeFunctionData({
        abi: [
          {
            type: 'function',
            name: 'quoteExactInput',
            stateMutability: 'view',
            inputs: [
              { name: 'path', type: 'bytes' },
              { name: 'amountIn', type: 'uint256' },
            ],
            outputs: [],
          },
        ],
        data,
      });
      const [path, amountIn] = args as [Hex, bigint];
      const fee = Number(BigInt(`0x${path.slice(42, 48)}`));
      if (failing.has(fee)) return undefined;
      // Fee 199 runs out of liquidity: QuoterV2 stops at its default price limit (MIN_SQRT_RATIO + 1).
      const after =
        fee === 199 ? [MIN_SQRT_RATIO + 1n] : fee === 198 ? [MAX_SQRT_RATIO - 1n] : [1n];
      return quoterResult(BigInt(fee) * amountIn, 90_000n, after);
    },
  });

  const start = async (failing?: ReadonlySet<number>) => {
    chain = await startFakeChain({
      blockNumber: BLOCK.number,
      contracts: { [QUOTER]: quoter(failing) },
    });
    return testContext({ ethereum: chain.rpcUrl });
  };

  it('uses the TickMath bounds as price limits (base WETH/USDT stopped at 4295128740, phase 4)', () => {
    expect(MIN_SQRT_RATIO + 1n).toBe(4295128740n);
    expect(MAX_SQRT_RATIO).toBe(1461446703485210103287273052203988822378723970342n);
  });

  it('uses chunks of 10', () => {
    expect(QUOTE_CHUNK_SIZE).toBe(10);
  });

  it('issues 3 multicalls for 25 paths, in order, at the pinned block', async () => {
    const ctx = await start();
    const { quotes, failed } = await quotePaths(ctx, 'ethereum', paths, 1_000n, BLOCK);
    expect(chain?.callBlocks).toEqual([BLOCK.number, BLOCK.number, BLOCK.number]);
    expect(failed).toBe(0);
    expect(quotes.map((q) => q.path)).toEqual(paths);
    expect(quotes[0]).toEqual({
      path: paths[0],
      amountOut: 100_000n,
      gasEstimate: 90_000n,
      partialFill: false,
    });
  });

  // Phase 4 finding 1: a quote stopped at the price limit read as a fillable swap.
  it('marks a quote whose final price sits at the price limit as a partial fill', async () => {
    const ctx = await start();
    const limited = [199, 198].map((f): SwapPath => ({ tokens: [USDC, WETH], fees: [f] }));
    const { quotes } = await quotePaths(ctx, 'ethereum', [...limited, pathN(0)], 1_000n, BLOCK);
    expect(quotes.map((q) => q.partialFill)).toEqual([true, true, false]);
  });

  it('omits the paths that still fail alone, counts them and keeps the input order', async () => {
    const ctx = await start(new Set([101, 112, 124]));
    const { quotes, failed } = await quotePaths(ctx, 'ethereum', paths, 1_000n, BLOCK);
    expect(failed).toBe(3);
    expect(quotes.length).toBe(22);
    expect(quotes.map((q) => q.path.fees[0])).toEqual(
      paths.map((p) => p.fees[0]).filter((f) => ![101, 112, 124].includes(f as number)),
    );
  });

  it('returns nothing and issues no request for no paths', async () => {
    const ctx = await start();
    expect(await quotePaths(ctx, 'ethereum', [], 1_000n, BLOCK)).toEqual({ quotes: [], failed: 0 });
    expect(chain?.callBlocks.length).toBe(0);
  });

  it('encodes the packed path and amount into the call', async () => {
    const seen: Hex[] = [];
    chain = await startFakeChain({
      blockNumber: BLOCK.number,
      contracts: {
        [QUOTER]: {
          respond: (data) => {
            seen.push(data);
            return undefined;
          },
        },
      },
    });
    const ctx = testContext({ ethereum: chain.rpcUrl });
    const path = pathN(0);
    await quotePaths(ctx, 'ethereum', [path], 1_000n, BLOCK);
    expect(seen[0]?.toLowerCase()).toContain(encodePath(path).slice(2));
  });

  /** Fees whose sub-call reverts only when batched with others (the shared gas cap), not alone. */
  async function startCrowded(batchedFail: ReadonlySet<number>, wholeChunk?: () => DirectReply) {
    const inner = quoter();
    let batchSize = 0;
    chain = await startFakeChain({
      blockNumber: BLOCK.number,
      contracts: {
        [QUOTER]: {
          respond: (data) => {
            const { args } = decodeFunctionData({ abi: quoteAbi, data });
            const fee = Number(BigInt(`0x${(args[0] as Hex).slice(42, 48)}`));
            return batchSize > 1 && batchedFail.has(fee) ? undefined : inner.respond?.(data);
          },
        },
      },
      multicall: (calls) => {
        batchSize = calls.length;
        return batchSize > 1 ? wholeChunk?.() : undefined;
      },
    });
    return testContext({ ethereum: chain.rpcUrl });
  }
  const quoteAbi = [
    {
      type: 'function',
      name: 'quoteExactInput',
      stateMutability: 'view',
      inputs: [
        { name: 'path', type: 'bytes' },
        { name: 'amountIn', type: 'uint256' },
      ],
      outputs: [],
    },
  ] as const;

  it('re-quotes a path that failed inside its chunk alone and recovers it', async () => {
    const ctx = await startCrowded(new Set([103, 104]));
    const { quotes, failed } = await quotePaths(ctx, 'ethereum', paths.slice(0, 10), 1_000n, BLOCK);
    expect(failed).toBe(0);
    expect(quotes.map((q) => q.path)).toEqual(paths.slice(0, 10));
    expect(quotes[3]?.amountOut).toBe(103_000n);
    expect(chain?.callBlocks.length).toBe(1 + 2); // the chunk, then one eth_call per failed path
    expect(chain?.callBlocks.every((b) => b === BLOCK.number)).toBe(true);
  });

  it('re-quotes each path alone when a whole chunk fails with an execution error', async () => {
    const reverted = (): DirectReply => ({ error: { code: 3, message: 'execution reverted' } });
    const ctx = await startCrowded(new Set(), reverted);
    const { quotes, failed } = await quotePaths(ctx, 'ethereum', paths.slice(0, 4), 1_000n, BLOCK);
    expect(failed).toBe(0);
    expect(quotes.map((q) => q.path)).toEqual(paths.slice(0, 4));
    expect(chain?.callBlocks.length).toBe(1 + 4);
  });

  it('does not re-quote after a transport error of a chunk (HTTP 500 answer)', async () => {
    const ctx = await startCrowded(new Set(), () => {
      throw new Error('boom');
    });
    await expect(
      quotePaths(ctx, 'ethereum', paths.slice(0, 4), 1_000n, BLOCK),
    ).rejects.toMatchObject({
      code: 'UPSTREAM_ERROR',
    });
    expect(chain?.callBlocks.length).toBeLessThanOrEqual(3); // viem's own retries of the chunk only
  });

  it('fails the call on a transport error of a chunk', async () => {
    chain = await startFakeChain({
      blockNumber: BLOCK.number,
      contracts: { [QUOTER]: quoter() },
      direct: () => '0x',
    });
    const ctx = testContext({ ethereum: chain.rpcUrl });
    await chain.stop();
    chain = undefined;
    await expect(quotePaths(ctx, 'ethereum', paths, 1_000n, BLOCK)).rejects.toMatchObject({
      code: 'UPSTREAM_ERROR',
    });
  });
});
