import { readFileSync } from 'node:fs';
import type { Address } from 'viem';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { CHAIN_IDS, CHAINS } from '../../src/chains.js';
import type { AppContext } from '../../src/context.js';
import { pinBlock } from '../../src/lib/blocks.js';
import { FEE_TIERS } from '../../src/protocols/uniswap/addresses.js';
import { poolKeyId, type SwapPath } from '../../src/protocols/uniswap/paths.js';
import { findLivePools, prunePaths, quotePaths } from '../../src/protocols/uniswap/quoter.js';
import { chainEndpoint } from '../helpers/chain-endpoint.js';
import { testContext } from '../helpers/context.js';

// Quotes execute the swap in the EVM against a cold fork cache; give them more time than the default.
const COLD_FORK_TIMEOUT_MS = 180_000;
if (process.env.CHAIN_MODE === 'fork') vi.setConfig({ testTimeout: COLD_FORK_TIMEOUT_MS });

const DEAD: Address = '0x000000000000000000000000000000000000dEaD';

/** Values derived independently with `cast call … --block <pinned>` (see each `commands`). */
interface ExpectedQuoter {
  block: string;
  path: string;
  amountIn: string;
  amountOut: string;
  usdcWeth?: { pools: Record<string, { pool: Address; liquidity: string }> };
  twoHop?: {
    tokens: Address[];
    fees: number[];
    path: string;
    amountIn: string;
    amountOut: string;
  };
}

describe.each(CHAIN_IDS)('uniswap v3 quoting on %s', (chain) => {
  const fixture = `quoter.${chain}`;
  const expected = JSON.parse(
    readFileSync(new URL(`../fixtures/${fixture}.json`, import.meta.url), 'utf8'),
  ) as ExpectedQuoter;
  const wrapped = CHAINS[chain].wrappedNative;
  let endpoint: Awaited<ReturnType<typeof chainEndpoint>> | undefined;
  let ctx: AppContext;

  beforeAll(async () => {
    endpoint = await chainEndpoint(chain, fixture);
  }, 120_000);

  // A fresh context (and cache) per test: no test depends on reads another test cached.
  beforeEach(() => {
    if (!endpoint) throw new Error(`No chain endpoint for ${chain}`);
    ctx = testContext({ [chain]: endpoint.rpcUrl });
  });

  afterAll(async () => {
    await endpoint?.stop();
  });

  it('direct wrapped-native to USDC quote equals QuoterV2 called alone', async () => {
    const block = await pinBlock(ctx, chain);
    expect(block.number.toString()).toBe(expected.block);
    const usdc = `0x${expected.path.slice(-40)}` as Address;
    const direct: SwapPath = { tokens: [wrapped, usdc], fees: [500] };
    const [quote] = await quotePaths(ctx, chain, [direct], BigInt(expected.amountIn), block);
    expect(quote?.amountOut).toBe(BigInt(expected.amountOut));
    expect(quote?.gasEstimate).toBeGreaterThan(0n);
  });

  if (chain === 'ethereum') {
    describe('ethereum only', () => {
      const WETH = wrapped;
      const USDC = `0x${expected.path.slice(-40)}` as Address;

      it('finds the live WETH/USDC pools', async () => {
        const pair = expected.usdcWeth?.pools ?? {};
        const block = await pinBlock(ctx, chain);
        const keys = FEE_TIERS.map((fee) => ({ token0: USDC, token1: WETH, fee }));
        const live = await findLivePools(ctx, chain, keys, block);
        for (const fee of [500, 3000]) {
          const found = live.get(poolKeyId({ token0: USDC, token1: WETH, fee }));
          expect(found?.pool).toBe(pair[String(fee)]?.pool);
          expect(found?.liquidity).toBe(BigInt(pair[String(fee)]?.liquidity ?? '-1'));
          expect(found?.sqrtPriceX96).toBeGreaterThan(0n);
        }
      });

      it('two-hop quote equals QuoterV2 called alone', async () => {
        const hop = expected.twoHop;
        if (!hop) throw new Error('fixture has no twoHop');
        const block = await pinBlock(ctx, chain);
        const path: SwapPath = { tokens: hop.tokens, fees: hop.fees };
        const [quote] = await quotePaths(ctx, chain, [path], BigInt(hop.amountIn), block);
        expect(quote?.amountOut).toBe(BigInt(hop.amountOut));
        expect(quote?.gasEstimate).toBeGreaterThan(0n);
      });

      it('omits a path through a non-existent pool', async () => {
        const block = await pinBlock(ctx, chain);
        const real: SwapPath = { tokens: [WETH, USDC], fees: [500] };
        const ghost: SwapPath = { tokens: [WETH, DEAD], fees: [100] };
        const quotes = await quotePaths(
          ctx,
          chain,
          [ghost, real],
          BigInt(expected.amountIn),
          block,
        );
        expect(quotes.map((q) => q.path)).toEqual([real]);
        expect(quotes[0]?.amountOut).toBe(BigInt(expected.amountOut));
      });

      it('prunes the path through a non-existent pool before quoting', async () => {
        const block = await pinBlock(ctx, chain);
        const real: SwapPath = { tokens: [WETH, USDC], fees: [500] };
        const ghost: SwapPath = { tokens: [WETH, DEAD], fees: [100] };
        const keys = [real, ghost].flatMap((p) => ({
          token0: p.tokens[0] as Address,
          token1: p.tokens[1] as Address,
          fee: p.fees[0] as number,
        }));
        const sorted = keys.map((k) =>
          BigInt(k.token0) < BigInt(k.token1) ? k : { ...k, token0: k.token1, token1: k.token0 },
        );
        const live = await findLivePools(ctx, chain, sorted, block);
        expect(prunePaths([ghost, real], live)).toEqual([real]);
      });
    });
  }
});
