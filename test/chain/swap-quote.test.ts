import { readFileSync } from 'node:fs';
import { type Address, createPublicClient, getAddress, http, type PublicClient } from 'viem';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { CHAINS, NATIVE_ADDRESS } from '../../src/chains.js';
import type { AppContext } from '../../src/context.js';
import { getSwapQuote, type SwapQuoteInput } from '../../src/tools/get-swap-quote.js';
import { PINNED } from '../fixtures/blocks.js';
import { chainEndpoint } from '../helpers/chain-endpoint.js';
import { testContext } from '../helpers/context.js';

// Quotes execute swaps in the EVM against a cold fork cache; give them more time than the default.
const COLD_FORK_TIMEOUT_MS = 180_000;
if (process.env.CHAIN_MODE === 'fork') vi.setConfig({ testTimeout: COLD_FORK_TIMEOUT_MS });

// A cold fork fetches every touched storage slot from the upstream: a 10-path multicall of
// QuoterV2 swaps can take longer than the server's 15 s RPC timeout. Replay answers instantly.
const FORK_RPC_TIMEOUT_MS = 170_000;

function slowForkClient(url: string): PublicClient {
  return createPublicClient({
    chain: CHAINS.ethereum.viemChain,
    ccipRead: false,
    transport: http(url, { batch: false, retryCount: 0, timeout: FORK_RPC_TIMEOUT_MS }),
  }) as PublicClient;
}

const DEAD: Address = '0x000000000000000000000000000000000000dEaD';
const WETH = CHAINS.ethereum.wrappedNative;

interface FixtureCase {
  tokenIn: Address;
  tokenOut: Address;
  amountIn: string;
  quotes: { path: string; amountOut: string }[];
}

/** Per-path QuoterV2 quotes from `cast call … --block <pinned>` (see each `command`). */
const fixture = JSON.parse(
  readFileSync(new URL('../fixtures/swap-quote.ethereum.json', import.meta.url), 'utf8'),
) as { block: string; wethUsdc: FixtureCase; twoHop: FixtureCase; noLiquidity: FixtureCase };

const maxOut = (c: FixtureCase): bigint =>
  c.quotes.reduce((m, q) => (BigInt(q.amountOut) > m ? BigInt(q.amountOut) : m), 0n);

const toUnits = (raw: string, decimals: number): string => {
  const padded = raw.padStart(decimals + 1, '0');
  const whole = padded.slice(0, padded.length - decimals);
  return `${whole}.${padded.slice(padded.length - decimals)}`;
};

describe('get_swap_quote on ethereum', () => {
  let endpoint: Awaited<ReturnType<typeof chainEndpoint>> | undefined;
  let ctx: AppContext;

  beforeAll(async () => {
    endpoint = await chainEndpoint('ethereum', 'swap-quote.ethereum');
  }, 120_000);

  beforeEach(() => {
    if (!endpoint) throw new Error('No chain endpoint for ethereum');
    const base = testContext({ ethereum: endpoint.rpcUrl });
    ctx = { ...base, clients: { ethereum: slowForkClient(endpoint.rpcUrl) } };
  });

  afterAll(async () => {
    await endpoint?.stop();
  });

  const weth1 = (extra: Partial<SwapQuoteInput> = {}): SwapQuoteInput => ({
    chain: 'ethereum',
    tokenIn: WETH,
    tokenOut: fixture.wethUsdc.tokenOut,
    amountIn: '1',
    ...extra,
  });

  it('best WETH→USDC route equals the best independent quote', async () => {
    const out = await getSwapQuote(ctx, weth1());
    expect(out.blockNumber).toBe(PINNED.ethereum.toString());
    expect(fixture.block).toBe(out.blockNumber);
    expect(out.data.amountIn.raw).toBe(fixture.wethUsdc.amountIn);
    expect(BigInt(out.data.best.amountOut.raw)).toBe(maxOut(fixture.wethUsdc));
    const outs = [out.data.best, ...out.data.alternatives].map((r) => BigInt(r.amountOut.raw));
    expect(out.data.alternatives.length).toBeLessThanOrEqual(3);
    expect(outs).toEqual([...outs].sort((a, b) => (a > b ? -1 : a < b ? 1 : 0)));
    const independent = new Set(fixture.wethUsdc.quotes.map((q) => q.amountOut));
    for (const o of outs) expect(independent.has(o.toString())).toBe(true);
    expect(out.data.routesEvaluated).toBeGreaterThanOrEqual(outs.length);
    expect(out.data.best.priceImpactPct).toBeLessThan(1);
    // 1 WETH in: tokenOut per tokenIn is the best raw output over 10^6 (USDC), trailing zeros trimmed.
    const expectedPrice = toUnits(maxOut(fixture.wethUsdc).toString(), 6).replace(/\.?0+$/, '');
    expect(out.data.best.executionPrice).toBe(expectedPrice);
    expect(out.data.amountInUsd).toBeGreaterThan(0);
    expect(out.data.best.amountOutUsd).toBeGreaterThan(0);
    expect(out.data.wrappedNativeUsed).toBe(false);
  });

  it('native input quotes as wrapped native', async () => {
    const weth = await getSwapQuote(ctx, weth1());
    const native = await getSwapQuote(ctx, weth1({ tokenIn: NATIVE_ADDRESS }));
    expect(native.data.best.amountOut).toEqual(weth.data.best.amountOut);
    expect(native.data.wrappedNativeUsed).toBe(true);
    expect(native.data.tokenIn.address).toBe(WETH);
  });

  it('finds a two-hop route when no direct pool has liquidity', async () => {
    const c = fixture.twoHop;
    const out = await getSwapQuote(ctx, {
      chain: 'ethereum',
      tokenIn: c.tokenIn,
      tokenOut: c.tokenOut,
      amountIn: toUnits(c.amountIn, 18).replace(/\.?0+$/, ''),
    });
    expect(out.data.best.hops).toHaveLength(2);
    expect(out.data.best.hops[0]?.tokenOut.address).toBe(out.data.best.hops[1]?.tokenIn.address);
    expect(BigInt(out.data.best.amountOut.raw)).toBe(maxOut(c));
  });

  it('applies slippage to minAmountOut', async () => {
    const out = await getSwapQuote(ctx, weth1({ slippageBps: 100 }));
    const raw = BigInt(out.data.best.amountOut.raw);
    expect(out.data.slippageBps).toBe(100);
    expect(BigInt(out.data.best.minAmountOut.raw)).toBe((raw * 9900n) / 10000n);
  });

  it('same token in and out → INVALID_INPUT', async () => {
    const sameNative = weth1({ tokenIn: NATIVE_ADDRESS, tokenOut: WETH });
    await expect(getSwapQuote(ctx, sameNative)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(getSwapQuote(ctx, weth1({ tokenOut: WETH }))).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
  });

  it('unreadable token → INVALID_INPUT', async () => {
    await expect(getSwapQuote(ctx, weth1({ tokenOut: DEAD }))).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      message: expect.stringContaining(getAddress(DEAD)),
    });
  });

  it('token with no v3 liquidity → NOT_FOUND', async () => {
    const c = fixture.noLiquidity;
    expect(c.quotes).toEqual([]);
    await expect(
      getSwapQuote(ctx, {
        chain: 'ethereum',
        tokenIn: c.tokenIn,
        tokenOut: c.tokenOut,
        amountIn: '1',
      }),
    ).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: 'No Uniswap v3 route with liquidity from PLR to WETH',
    });
  });
});
