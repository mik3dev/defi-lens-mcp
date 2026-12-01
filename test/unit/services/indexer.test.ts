import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  type Address,
  type Chain,
  createPublicClient,
  custom,
  getAddress,
  type PublicClient,
} from 'viem';
import { mainnet, polygon } from 'viem/chains';
import { afterEach, describe, expect, it } from 'vitest';
import { type ChainId, NATIVE_ADDRESS } from '../../../src/chains.js';
import type { AppContext } from '../../../src/context.js';
import { AppError } from '../../../src/lib/errors.js';
import {
  ASSET_TRANSFER_MAX_PAGES,
  DISCOVERY_CANDIDATE_CAP,
  DISCOVERY_PAGE_LIMIT,
  discoverTokens,
  getAssetTransfers,
  hasIndexer,
} from '../../../src/services/indexer.js';
import { testContext } from '../../helpers/context.js';

const OWNER: Address = '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045';
const POL_TOKEN = '0x0000000000000000000000000000000000001010';
const ZERO = `0x${'0'.repeat(64)}`;
const ONE = `0x${'0'.repeat(63)}1`;

interface Entry {
  contractAddress: string;
  tokenBalance: string | null;
}

/** Distinct test token address `i`, away from the low precompile/system range (e.g. 0x…1010). */
const token = (i: number): string => `0xa${i.toString(16).padStart(39, '0')}`;
const entries = (from: number, count: number, balance = ONE): Entry[] =>
  Array.from({ length: count }, (_, k) => ({
    contractAddress: token(from + k),
    tokenBalance: balance,
  }));

interface Scripted {
  client: PublicClient;
  calls: unknown[][];
}

/** An indexer client whose alchemy_getTokenBalances returns `pages` in order, linked by pageKey `p<n>`. */
function scriptedIndexer(pages: Entry[][], chain: Chain = mainnet): Scripted {
  const calls: unknown[][] = [];
  const client = createPublicClient({
    chain,
    transport: custom(
      {
        async request({ method, params }: { method: string; params: unknown[] }) {
          if (method !== 'alchemy_getTokenBalances') throw new Error(`unexpected ${method}`);
          calls.push(params);
          const opts = params[2] as { pageKey?: string } | undefined;
          const index = opts?.pageKey ? Number(opts.pageKey.slice(1)) : 0;
          const next = index + 1 < pages.length ? { pageKey: `p${index + 1}` } : {};
          return { address: params[0], tokenBalances: pages[index], ...next };
        },
      },
      { retryCount: 0 },
    ),
  }) as PublicClient;
  return { client, calls };
}

function failingIndexer(error: Error | (() => unknown)): PublicClient {
  return createPublicClient({
    chain: mainnet,
    transport: custom(
      {
        async request() {
          if (typeof error === 'function') return error();
          throw error;
        },
      },
      { retryCount: 0 },
    ),
  }) as PublicClient;
}

function withIndexer(chain: ChainId, client: PublicClient): AppContext {
  return { ...testContext({}), indexerClients: { [chain]: client } };
}

async function caught(p: Promise<unknown>): Promise<AppError> {
  const e = await p.then(
    () => undefined,
    (err: unknown) => err,
  );
  expect(e).toBeInstanceOf(AppError);
  return e as AppError;
}

describe('hasIndexer', () => {
  it('reports whether a chain has an indexer client', () => {
    const ctx = withIndexer('base', scriptedIndexer([[]]).client);
    expect(hasIndexer(ctx, 'base')).toBe(true);
    expect(hasIndexer(ctx, 'ethereum')).toBe(false);
  });
});

describe('discoverTokens', () => {
  it('merges pages until pageKey is absent', async () => {
    const { client, calls } = scriptedIndexer([entries(0, 3), entries(3, 3)]);
    const result = await discoverTokens(withIndexer('ethereum', client), 'ethereum', OWNER);
    expect(result).toEqual({
      tokens: Array.from({ length: 6 }, (_, i) => getAddress(token(i))),
      truncated: false,
    });
    expect(calls).toEqual([
      [OWNER, 'erc20'],
      [OWNER, 'erc20', { pageKey: 'p1' }],
    ]);
  });

  it('drops zero balances', async () => {
    const page = [
      ...entries(0, 2),
      ...entries(2, 1, ZERO),
      { contractAddress: token(3), tokenBalance: '0x0' },
    ];
    const { client } = scriptedIndexer([page]);
    const { tokens } = await discoverTokens(withIndexer('ethereum', client), 'ethereum', OWNER);
    expect(tokens).toEqual([getAddress(token(0)), getAddress(token(1))]);
  });

  it('drops entries whose balance the provider could not read', async () => {
    const { client } = scriptedIndexer([
      [...entries(0, 1), { contractAddress: token(1), tokenBalance: null }],
    ]);
    const { tokens } = await discoverTokens(withIndexer('ethereum', client), 'ethereum', OWNER);
    expect(tokens).toEqual([getAddress(token(0))]);
  });

  it('excludes the native POL token contract on polygon', async () => {
    const page = [...entries(0, 1), { contractAddress: POL_TOKEN, tokenBalance: ONE }];
    const { client } = scriptedIndexer([page], polygon);
    const { tokens } = await discoverTokens(withIndexer('polygon', client), 'polygon', OWNER);
    expect(tokens).toEqual([getAddress(token(0))]);
  });

  it('keeps 0x…1010 on chains where it is not the native token', async () => {
    const { client } = scriptedIndexer([[{ contractAddress: POL_TOKEN, tokenBalance: ONE }]]);
    const { tokens } = await discoverTokens(withIndexer('ethereum', client), 'ethereum', OWNER);
    expect(tokens).toEqual([getAddress(POL_TOKEN)]);
  });

  it('stops at the candidate cap and reports truncation', async () => {
    const pages = Array.from({ length: 50 }, (_, p) => entries(p * 100, 100));
    const { client, calls } = scriptedIndexer(pages);
    const result = await discoverTokens(withIndexer('ethereum', client), 'ethereum', OWNER);
    expect(DISCOVERY_CANDIDATE_CAP).toBe(400);
    expect(result.tokens).toHaveLength(400);
    expect(result.truncated).toBe(true);
    expect(calls).toHaveLength(4);
  });

  it('cuts a page that crosses the cap and reports truncation without another request', async () => {
    const { client, calls } = scriptedIndexer([entries(0, 350), entries(350, 100)]);
    const result = await discoverTokens(withIndexer('ethereum', client), 'ethereum', OWNER);
    expect(result.tokens).toEqual(Array.from({ length: 400 }, (_, i) => getAddress(token(i))));
    expect(result.truncated).toBe(true);
    expect(calls).toHaveLength(2);
  });

  it('reports no truncation when exactly the cap is found on the last page', async () => {
    const { client } = scriptedIndexer([entries(0, 400)]);
    const result = await discoverTokens(withIndexer('ethereum', client), 'ethereum', OWNER);
    expect(result.tokens).toHaveLength(400);
    expect(result.truncated).toBe(false);
  });

  it('stops after the page limit and reports truncation', async () => {
    const pages = Array.from({ length: DISCOVERY_PAGE_LIMIT + 5 }, (_, p) => entries(p, 1, ZERO));
    const { client, calls } = scriptedIndexer(pages);
    const result = await discoverTokens(withIndexer('ethereum', client), 'ethereum', OWNER);
    expect(result).toEqual({ tokens: [], truncated: true });
    expect(calls).toHaveLength(DISCOVERY_PAGE_LIMIT);
  });

  it('returns each token once', async () => {
    const { client } = scriptedIndexer([entries(0, 2), entries(1, 2)]);
    const { tokens } = await discoverTokens(withIndexer('ethereum', client), 'ethereum', OWNER);
    expect(tokens).toEqual([0, 1, 2].map((i) => getAddress(token(i))));
  });

  it('throws INDEXER_NOT_CONFIGURED without a client', async () => {
    const e = await caught(discoverTokens(testContext({}), 'base', OWNER));
    expect(e.code).toBe('INDEXER_NOT_CONFIGURED');
    expect(e.message).toMatch(/base/);
    expect(e.retryable).toBe(false);
  });

  it('maps a provider error to UPSTREAM_ERROR', async () => {
    const ctx = withIndexer('ethereum', failingIndexer(new Error('provider exploded')));
    const e = await caught(discoverTokens(ctx, 'ethereum', OWNER));
    expect(e.code).toBe('UPSTREAM_ERROR');
  });

  it('maps a malformed provider response to UPSTREAM_ERROR', async () => {
    const ctx = withIndexer(
      'ethereum',
      failingIndexer(() => ({ tokenBalances: 'nope' })),
    );
    const e = await caught(discoverTokens(ctx, 'ethereum', OWNER));
    expect(e.code).toBe('UPSTREAM_ERROR');
    expect(e.message).toMatch(/indexer/i);
  });

  describe('over HTTP', () => {
    let close: (() => Promise<void>) | undefined;
    afterEach(async () => {
      await close?.();
      close = undefined;
    });

    async function serveStatus(status: number): Promise<string> {
      const server = createServer((_req, res) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'busy' } }),
        );
      });
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      close = () => new Promise((r) => server.close(() => r()));
      return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    }

    it('maps an upstream 429 to a retryable UPSTREAM_ERROR', async () => {
      const url = await serveStatus(429);
      const ctx = testContext({}, {}, { indexerUrls: { arbitrum: url } });
      const e = await caught(discoverTokens(ctx, 'arbitrum', OWNER));
      expect(e.code).toBe('UPSTREAM_ERROR');
      expect(e.retryable).toBe(true);
    });
  });
});

interface RawTransfer {
  blockNum: string;
  uniqueId: string;
  hash: string;
  from: string;
  to: string | null;
  category: string;
  rawContract: { value: string | null; address: string | null; decimal?: string | null };
}

const OTHER: Address = '0x1111111111111111111111111111111111111111';
const TOKEN_ADDR = '0x2b591e99afe9f32eaa6214f7b7629768c40eeb39';
const hash = (i: number): string => `0x${i.toString(16).padStart(64, '0')}`;

function raw(i: number, over: Partial<RawTransfer> = {}): RawTransfer {
  return {
    blockNum: `0x${(1000 + i).toString(16)}`,
    uniqueId: `${hash(i)}:log:${i}`,
    hash: hash(i),
    from: OWNER.toLowerCase(),
    to: OTHER.toLowerCase(),
    category: 'erc20',
    rawContract: { value: '0x5f5e100', address: TOKEN_ADDR, decimal: '0x8' },
    ...over,
  };
}

interface ScriptedTransfers {
  client: PublicClient;
  calls: Record<string, unknown>[];
}

/** Indexer whose alchemy_getAssetTransfers returns `from`/`to` pages in order, linked by pageKey `p<n>`. */
function scriptedTransfers(
  script: { from?: RawTransfer[][]; to?: RawTransfer[][] },
  chain: Chain = mainnet,
): ScriptedTransfers {
  const calls: Record<string, unknown>[] = [];
  const client = createPublicClient({
    chain,
    transport: custom(
      {
        async request({ method, params }: { method: string; params: unknown[] }) {
          if (method !== 'alchemy_getAssetTransfers') throw new Error(`unexpected ${method}`);
          const p = params[0] as Record<string, unknown>;
          calls.push(p);
          const pages = (p.fromAddress ? script.from : script.to) ?? [[]];
          const index = typeof p.pageKey === 'string' ? Number(p.pageKey.slice(1)) : 0;
          const next = index + 1 < pages.length ? { pageKey: `p${index + 1}` } : {};
          return { transfers: pages[index], ...next };
        },
      },
      { retryCount: 0 },
    ),
  }) as PublicClient;
  return { client, calls };
}

const run = (client: PublicClient, from = 100n, to = 200n) =>
  getAssetTransfers(withIndexer('ethereum', client), 'ethereum', OWNER, from, to);

describe('getAssetTransfers', () => {
  it('queries both directions and merges without duplicates', async () => {
    const self = raw(1, { from: OWNER.toLowerCase(), to: OWNER.toLowerCase() });
    const { client, calls } = scriptedTransfers({
      from: [[self, raw(2)]],
      to: [[self, raw(3, { from: OTHER.toLowerCase(), to: OWNER.toLowerCase() })]],
    });
    const result = await run(client);
    expect(calls).toHaveLength(2);
    expect(calls.filter((c) => c.fromAddress === OWNER)).toHaveLength(1);
    expect(calls.filter((c) => c.toAddress === OWNER)).toHaveLength(1);
    expect(result.transfers.map((t) => t.uniqueId)).toEqual([
      raw(3).uniqueId,
      raw(2).uniqueId,
      raw(1).uniqueId,
    ]);
    expect(result).toMatchObject({ truncated: false, requests: 2 });
  });

  it('requests native and ERC-20 categories within the block range, newest first', async () => {
    const { client, calls } = scriptedTransfers({});
    await run(client, 255n, 4096n);
    for (const c of calls) {
      expect(c).toMatchObject({
        category: ['external', 'erc20'],
        order: 'desc',
        fromBlock: '0xff',
        toBlock: '0x1000',
        excludeZeroValue: true,
        withMetadata: false,
      });
      expect(c).not.toHaveProperty('maxCount');
    }
  });

  it('orders the merged list by block descending, then uniqueId', async () => {
    const a = raw(5, { blockNum: '0x70', uniqueId: 'b' });
    const b = raw(6, { blockNum: '0x70', uniqueId: 'a' });
    const c = raw(7, { blockNum: '0x80', uniqueId: 'z' });
    const { client } = scriptedTransfers({ from: [[a, b]], to: [[c]] });
    const { transfers } = await run(client);
    expect(transfers.map((t) => t.uniqueId)).toEqual(['z', 'a', 'b']);
  });

  it('follows pageKey up to the page cap per direction and reports truncation', async () => {
    // Newest first, one transfer per page in blocks 200, 199, … like the provider's desc order.
    const pages = Array.from({ length: ASSET_TRANSFER_MAX_PAGES + 3 }, (_, i) => [
      raw(i, { blockNum: `0x${(200 - i).toString(16)}` }),
    ]);
    const { client, calls } = scriptedTransfers({ from: pages });
    const result = await run(client);
    expect(ASSET_TRANSFER_MAX_PAGES).toBe(5);
    expect(calls.filter((c) => c.fromAddress)).toHaveLength(5);
    expect(calls.filter((c) => c.toAddress)).toHaveLength(1);
    expect(result.requests).toBe(6);
    expect(result.truncated).toBe(true);
    // The last fetched page ends at block 196; a page boundary can split it, so 196 is not covered.
    expect(result.coveredFromBlock).toBe(197n);
    expect(result.transfers.map((t) => t.blockNumber)).toEqual([200n, 199n, 198n, 197n]);
  });

  it('covers the whole range when no direction is truncated', async () => {
    const { client } = scriptedTransfers({ from: [[raw(1, { blockNum: '0x64' })]] });
    const result = await run(client, 100n, 200n);
    expect(result.truncated).toBe(false);
    expect(result.coveredFromBlock).toBe(100n);
    expect(result.transfers).toHaveLength(1);
  });

  it('drops transfers older than the truncated direction covers, from both directions', async () => {
    const block = (i: number, n: number) => raw(i, { blockNum: `0x${n.toString(16)}` });
    const sent = [190, 180, 170, 160, 150, 140].map((n, i) => [block(i, n)]);
    const received = [[block(20, 175), block(21, 151), block(22, 150), block(23, 120)]];
    const { client } = scriptedTransfers({ from: sent, to: received });
    const result = await run(client, 100n, 200n);
    expect(result.truncated).toBe(true);
    expect(result.coveredFromBlock).toBe(151n);
    expect(result.transfers.map((t) => t.blockNumber)).toEqual([
      190n,
      180n,
      175n,
      170n,
      160n,
      151n,
    ]);
  });

  it('is not truncated when the last allowed page has no pageKey', async () => {
    const pages = Array.from({ length: ASSET_TRANSFER_MAX_PAGES }, (_, i) => [raw(i)]);
    const { client } = scriptedTransfers({
      from: pages,
      to: pages.map((p) => p.map((t) => ({ ...t, uniqueId: `t${t.uniqueId}` }))),
    });
    const result = await run(client);
    expect(result.truncated).toBe(false);
    expect(result.requests).toBe(10);
  });

  it('maps a native transfer to NATIVE_ADDRESS', async () => {
    const native = raw(1, {
      uniqueId: `${hash(1)}:external`,
      category: 'external',
      rawContract: { value: '0xde0b6b3a7640000', address: null, decimal: '0x12' },
    });
    const { client } = scriptedTransfers({ from: [[native]] });
    const { transfers } = await run(client);
    expect(transfers).toEqual([
      {
        txHash: hash(1),
        blockNumber: 1001n,
        uniqueId: native.uniqueId,
        from: OWNER,
        to: OTHER,
        token: NATIVE_ADDRESS,
        rawAmount: 10n ** 18n,
      },
    ]);
  });

  it('checksums addresses and parses the raw amount of an ERC-20 transfer', async () => {
    const { client } = scriptedTransfers({ from: [[raw(1)]] });
    const [t] = (await run(client)).transfers;
    expect(t?.token).toBe(getAddress(TOKEN_ADDR));
    expect(t?.rawAmount).toBe(0x5f5e100n);
  });

  it('skips entries with no raw value', async () => {
    const noValue = raw(2, { rawContract: { value: null, address: TOKEN_ADDR } });
    const { client } = scriptedTransfers({ from: [[raw(1), noValue]] });
    const { transfers } = await run(client);
    expect(transfers.map((t) => t.uniqueId)).toEqual([raw(1).uniqueId]);
  });

  it('skips entries with no recipient', async () => {
    const creation = raw(2, { to: null });
    const { client } = scriptedTransfers({ from: [[raw(1), creation]] });
    const { transfers } = await run(client);
    expect(transfers.map((t) => t.uniqueId)).toEqual([raw(1).uniqueId]);
  });

  it('maps a malformed raw value to UPSTREAM_ERROR', async () => {
    const bad = raw(1, { rawContract: { value: 'not-hex', address: TOKEN_ADDR } });
    const { client } = scriptedTransfers({ from: [[bad]] });
    const e = await caught(run(client));
    expect(e.code).toBe('UPSTREAM_ERROR');
    expect(e.message).toMatch(/indexer/i);
  });

  it('maps a malformed response to UPSTREAM_ERROR', async () => {
    const ctx = withIndexer(
      'ethereum',
      failingIndexer(() => ({ transfers: 'nope' })),
    );
    const e = await caught(getAssetTransfers(ctx, 'ethereum', OWNER, 1n, 2n));
    expect(e.code).toBe('UPSTREAM_ERROR');
    expect(e.message).toMatch(/indexer/i);
  });

  it('maps a provider error to UPSTREAM_ERROR', async () => {
    const ctx = withIndexer('ethereum', failingIndexer(new Error('provider exploded')));
    const e = await caught(getAssetTransfers(ctx, 'ethereum', OWNER, 1n, 2n));
    expect(e.code).toBe('UPSTREAM_ERROR');
  });

  it('throws INDEXER_NOT_CONFIGURED without a client', async () => {
    const e = await caught(getAssetTransfers(testContext({}), 'base', OWNER, 1n, 2n));
    expect(e.code).toBe('INDEXER_NOT_CONFIGURED');
    expect(e.message).toBe('Wallet movements on base need an indexer: set ALCHEMY_API_KEY');
    expect(e.retryable).toBe(false);
  });
});
