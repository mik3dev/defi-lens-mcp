import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport, McpServer } from '@modelcontextprotocol/server';
import type { Address } from 'viem';
import { describe, expect, it } from 'vitest';
import { NATIVE_ADDRESS } from '../../../src/chains.js';
import type { PathQuote } from '../../../src/protocols/uniswap/quoter.js';
import {
  getSwapQuote,
  minAmountOut,
  rankQuotes,
  register,
} from '../../../src/tools/get-swap-quote.js';
import { testContext } from '../../helpers/context.js';
import { USDC, WETH } from '../../helpers/uniswap-fake.js';

const A: Address = '0x00000000000000000000000000000000000000a1';
const B: Address = '0x00000000000000000000000000000000000000b2';

const quote = (amountOut: bigint, hops: number, gas: bigint): PathQuote => ({
  path: {
    tokens: hops === 1 ? [A, B] : [A, USDC, B],
    fees: hops === 1 ? [500] : [500, 500],
  },
  amountOut,
  gasEstimate: gas,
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
