import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport, McpServer } from '@modelcontextprotocol/server';
import {
  type Address,
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionResult,
  type Hex,
  parseAbi,
  zeroAddress,
} from 'viem';
import { afterEach, describe, expect, it } from 'vitest';
import { NATIVE_ADDRESS } from '../../../src/chains.js';
import { FEEDS } from '../../../src/protocols/chainlink/feeds.js';
import { uniswapV3FactoryAbi } from '../../../src/protocols/uniswap/abis.js';
import { UNISWAP_V3 } from '../../../src/protocols/uniswap/addresses.js';
import { MIN_SQRT_RATIO, type PathQuote } from '../../../src/protocols/uniswap/quoter.js';
import {
  getSwapQuote,
  minAmountOut,
  rankQuotes,
  register,
} from '../../../src/tools/get-swap-quote.js';
import { testContext } from '../../helpers/context.js';
import { type FakeChain, type FakeContract, startFakeChain } from '../../helpers/fake-chain.js';
import { startRpcServer } from '../../helpers/rpc-server.js';
import { FACTORY, fakePool, fakeTokens, POOL, USDC, WETH } from '../../helpers/uniswap-fake.js';

const A: Address = '0x00000000000000000000000000000000000000a1';
const B: Address = '0x00000000000000000000000000000000000000b2';

const quote = (amountOut: bigint, hops: number, gas: bigint): PathQuote => ({
  path: {
    tokens: hops === 1 ? [A, B] : [A, USDC, B],
    fees: hops === 1 ? [500] : [500, 500],
  },
  amountOut,
  gasEstimate: gas,
  partialFill: false,
});

describe('minAmountOut', () => {
  it('applies slippage in basis points, rounding down', () => {
    expect(minAmountOut(1_000_000n, 50)).toBe(995_000n);
    expect(minAmountOut(1_000_000n, 0)).toBe(1_000_000n);
    expect(minAmountOut(999n, 50)).toBe(994n);
    expect(minAmountOut(1_000_000n, 5000)).toBe(500_000n);
  });
});

describe('rankQuotes', () => {
  it('orders by amountOut desc, then fewer hops, then lower gas, without mutating', () => {
    const input = [quote(100n, 2, 1n), quote(100n, 1, 9n), quote(200n, 2, 5n), quote(100n, 1, 3n)];
    const snapshot = [...input];
    const ranked = rankQuotes(input);
    expect(ranked.map((q) => [q.amountOut, q.path.fees.length, q.gasEstimate])).toEqual([
      [200n, 2, 5n],
      [100n, 1, 3n],
      [100n, 1, 9n],
      [100n, 2, 1n],
    ]);
    expect(input).toEqual(snapshot);
  });
});

describe('getSwapQuote input rules', () => {
  // No clients configured: a rule that reached the chain would fail with CHAIN_NOT_CONFIGURED.
  const ctx = testContext({});
  const base = { chain: 'ethereum', tokenIn: WETH, tokenOut: USDC, amountIn: '1' } as const;
  const cases: [string, Record<string, unknown>][] = [
    ['slippage above 5000', { slippageBps: 5001 }],
    ['negative slippage', { slippageBps: -1 }],
    ['fractional slippage', { slippageBps: 1.5 }],
    ['a malformed token address', { tokenIn: '0x1234' }],
    ['a missing amount', { amountIn: undefined }],
    ['an unknown chain', { chain: 'solana' }],
  ];

  it.each(cases)('rejects %s with INVALID_INPUT', async (_name, fields) => {
    const input = { ...base, ...fields } as Parameters<typeof getSwapQuote>[1];
    await expect(getSwapQuote(ctx, input)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  });

  it('rejects the same token before touching the chain, native sentinel included', async () => {
    for (const tokenIn of [WETH, WETH.toLowerCase(), NATIVE_ADDRESS]) {
      const input = { ...base, tokenIn, tokenOut: WETH } as Parameters<typeof getSwapQuote>[1];
      await expect(getSwapQuote(ctx, input)).rejects.toMatchObject({
        code: 'INVALID_INPUT',
        message: 'tokenIn and tokenOut are the same token',
      });
    }
  });
});

describe('getSwapQuote amountIn shape', () => {
  const malformed = ['abc', '1e5', '-1', '1,5', ' 1', '0x10', '1.', '.5', '', 'x'.repeat(101)];

  it.each(malformed)(
    'rejects %j with INVALID_INPUT before any upstream request',
    async (amountIn) => {
      let requests = 0;
      const server = await startRpcServer(() => {
        requests += 1;
        return { error: { code: -32601, message: 'unexpected request' } };
      });
      try {
        const ctx = testContext({ ethereum: server.rpcUrl });
        const input = { chain: 'ethereum', tokenIn: WETH, tokenOut: USDC, amountIn } as const;
        await expect(getSwapQuote(ctx, input)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
        expect(requests).toBe(0);
      } finally {
        await server.stop();
      }
    },
  );
});

describe('get_swap_quote registration', () => {
  it('advertises schemas, read-only annotations and the scope statements', async () => {
    const server = new McpServer({ name: 'test', version: '0.0.0' });
    register(server, testContext({}));
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: 'test-client', version: '0.0.0' });
    await client.connect(clientTransport);
    const { tools } = await client.listTools();
    await client.close();
    const tool = tools.find((t) => t.name === 'get_swap_quote');
    expect(tool?.inputSchema.type).toBe('object');
    expect(tool?.outputSchema?.type).toBe('object');
    expect(tool?.annotations?.readOnlyHint).toBe(true);
    for (const phrase of [
      'Uniswap v3 only',
      'at most two hops',
      'Exact input only',
      'not an executable order',
      'does not subtract gas',
      'aggregator',
    ]) {
      expect(tool?.description).toContain(phrase);
    }
  });
});

describe('getSwapQuote against a fake chain', () => {
  const quoterAbi = parseAbi(['function quoteExactInput(bytes path, uint256 amountIn)']);
  const quoterOutputs = [
    { name: 'amountOut', type: 'uint256' },
    { name: 'sqrtPriceX96AfterList', type: 'uint160[]' },
    { name: 'initializedTicksCrossedList', type: 'uint32[]' },
    { name: 'gasEstimate', type: 'uint256' },
  ] as const;
  const BLOCK_TIME = 1_700_000_000n;
  // USDC/WETH pool at 1 WETH = 2500 USDC: 1 WETH in has a mid-price output of 2 498 750 000 (fee 500).
  const ONE_WETH = '1';
  const MID_OUT = 2_498_750_000n;

  let chain: FakeChain | undefined;
  afterEach(async () => {
    await chain?.stop();
    chain = undefined;
  });

  const feeOfPath = (path: Hex): number => Number(BigInt(`0x${path.slice(42, 48)}`));

  /** Pools with these fees exist (all at the same fake pool); `out` gives each fee's quote (undefined = revert). */
  async function start(
    fees: number[],
    out: (fee: number) => bigint | undefined,
    extra: Record<Address, FakeContract> = {},
    sqrtAfter = 1n,
  ) {
    const quoter: FakeContract = {
      respond: (data) => {
        const { args } = decodeFunctionData({ abi: quoterAbi, data });
        const amountOut = out(feeOfPath(args[0]));
        if (amountOut === undefined) return undefined;
        return encodeAbiParameters(quoterOutputs, [amountOut, [sqrtAfter], [2], 90_000n]);
      },
    };
    const factory: FakeContract = {
      respond: (data) => {
        const { args } = decodeFunctionData({ abi: uniswapV3FactoryAbi, data });
        const [a, b, fee] = args as [Address, Address, number];
        const direct = [a, b].every((t) => [USDC, WETH].includes(t as Address));
        return encodeFunctionResult({
          abi: uniswapV3FactoryAbi,
          functionName: 'getPool',
          result: direct && fees.includes(fee) ? POOL : zeroAddress,
        });
      },
    };
    chain = await startFakeChain({
      blockNumber: 21_000_000n,
      timestamp: BLOCK_TIME,
      contracts: {
        ...fakeTokens(0n, 0n),
        [FACTORY]: factory,
        [POOL]: fakePool(),
        [UNISWAP_V3.ethereum.quoterV2]: quoter,
        ...extra,
      },
    });
    return testContext({ ethereum: chain.rpcUrl });
  }

  const input = (fields: Record<string, unknown> = {}) =>
    ({
      chain: 'ethereum',
      tokenIn: WETH,
      tokenOut: USDC,
      amountIn: ONE_WETH,
      ...fields,
    }) as Parameters<typeof getSwapQuote>[1];

  it('warns about a price impact above 5%', async () => {
    const ctx = await start([500], () => 2_000_000_000n); // 19.9600% below the mid-price output
    const result = await getSwapQuote(ctx, input());
    expect(result.data.best.priceImpactPct).toBe(19.96);
    expect(result.data.best.executionPrice).toBe('2000'); // 2 000 000 000 raw USDC / 1 WETH
    expect(result.warnings).toEqual(['High price impact: 19.96%.']);
  });

  it('warns that the pool cannot absorb amountIn when the quote stops at the price limit', async () => {
    const ctx = await start([500], () => 1_000_000n, {}, MIN_SQRT_RATIO + 1n);
    const result = await getSwapQuote(ctx, input());
    expect(result.warnings).toContain(
      'Partial fill: the best route runs out of liquidity before swapping all of amountIn. amountOut is for the part swapped; the full amount cannot be filled at any price on this route.',
    );
  });

  it('adds no impact warning at or below 5% and none without a stale feed', async () => {
    const ctx = await start([500], () => MID_OUT);
    const result = await getSwapQuote(ctx, input());
    expect(result.data.best.priceImpactPct).toBe(0);
    expect(result.warnings).toEqual([]);
  });

  it('fails with NOT_FOUND naming the symbols when every quote fails after pruning', async () => {
    const ctx = await start([500, 3000], () => undefined);
    await expect(getSwapQuote(ctx, input())).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: 'No Uniswap v3 route with liquidity from WETH to USDC',
    });
  });

  it('drops a zero-output quote and keeps the others', async () => {
    const ctx = await start([500, 3000], (fee) => (fee === 500 ? 0n : MID_OUT));
    const { data } = await getSwapQuote(ctx, input());
    expect(data.routesEvaluated).toBe(2);
    expect(data.best.hops.map((h) => h.feeTier)).toEqual([3000]);
    expect(data.alternatives).toEqual([]);
  });

  it('warns with the counts when some routes could not be quoted', async () => {
    const ctx = await start([100, 500, 3000], (fee) => (fee === 500 ? MID_OUT : undefined));
    const { data, warnings } = await getSwapQuote(ctx, input());
    expect(data.routesEvaluated).toBe(3);
    expect(warnings).toEqual([
      '2 of 3 candidate routes could not be quoted for this amount and were skipped.',
    ]);
  });

  it('adds no unquoted-routes warning when every route was quoted', async () => {
    const ctx = await start([500, 3000], () => MID_OUT);
    const { warnings } = await getSwapQuote(ctx, input());
    expect(warnings).toEqual([]);
  });

  it('quotes the native sentinel as tokenOut as wrapped native', async () => {
    const ctx = await start([500], () => 400_000_000_000_000n);
    const { data } = await getSwapQuote(
      ctx,
      input({ tokenIn: USDC, tokenOut: NATIVE_ADDRESS, amountIn: '1' }),
    );
    expect(data.wrappedNativeUsed).toBe(true);
    expect(data.tokenOut.address).toBe(WETH);
    expect(data.tokenOut.symbol).toBe('WETH');
    expect(data.best.hops[0]?.tokenOut.address).toBe(WETH);
  });

  it('merges a stale Chainlink price warning into the warnings', async () => {
    const feed = FEEDS.ethereum[WETH.toLowerCase()]?.feed;
    if (!feed) throw new Error('no WETH feed');
    const updatedAt = 1_000n; // far older than heartbeat + grace before the block timestamp
    const round = encodeAbiParameters(
      [
        { type: 'uint80' },
        { type: 'int256' },
        { type: 'uint256' },
        { type: 'uint256' },
        { type: 'uint80' },
      ],
      [1n, 2500_00000000n, updatedAt, updatedAt, 1n],
    );
    const ctx = await start([500], () => 2_000_000_000n, {
      [feed]: { decimals: 8, raw: { '0xfeaf968c': round } },
    });
    const result = await getSwapQuote(ctx, input());
    expect(result.data.amountInUsd).toBe(2500);
    expect(result.warnings).toEqual(['High price impact: 19.96%.', 'price feed stale: WETH']);
  });
});
