import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport, McpServer } from '@modelcontextprotocol/server';
import {
  type Address,
  createPublicClient,
  custom,
  encodeAbiParameters,
  encodeEventTopics,
  getAddress,
  type Hex,
  type PublicClient,
  toHex,
} from 'viem';
import { mainnet } from 'viem/chains';
import { afterEach, describe, expect, it } from 'vitest';
import { NATIVE_ADDRESS } from '../../../src/chains.js';
import type { AppContext } from '../../../src/context.js';
import { FEEDS } from '../../../src/protocols/chainlink/feeds.js';
import { transferEvent } from '../../../src/protocols/erc20/abi.js';
import { computePoolAddress } from '../../../src/protocols/uniswap/pool.js';
import {
  blockTimestamps,
  getLargeMovements,
  type LargeMovementsInput,
  parseMovementQuery,
  register,
} from '../../../src/tools/get-large-movements.js';
import { logIndexOf, scanWarnings } from '../../../src/tools/large-movements-modes.js';
import { testContext } from '../../helpers/context.js';
import { type FakeChain, type FakeContract, startFakeChain } from '../../helpers/fake-chain.js';
import type { RecordedReply } from '../../helpers/rpc-recording.js';
import { fakePool, USDC } from '../../helpers/uniswap-fake.js';

const FOO: Address = getAddress('0x00000000000000000000000000000000000000f1');
const BAR: Address = getAddress('0x00000000000000000000000000000000000000f2');
const NO_CODE: Address = getAddress('0x00000000000000000000000000000000000000f3');
const ALICE: Address = getAddress('0x00000000000000000000000000000000000a11ce');
const BOB: Address = getAddress('0x0000000000000000000000000000000000000b0b');
const LATEST = 21_000_000n;
const BLOCK_TIME = 1_700_000_000n;
const HASH = (n: number): Hex => `0x${n.toString(16).padStart(64, '0')}`;

const invalid = { code: 'INVALID_INPUT' };

describe('parseMovementQuery', () => {
  const token = { chain: 'ethereum', mode: 'token', token: FOO, minAmount: '1' } as const;
  const parse = (fields: Record<string, unknown>) => () =>
    parseMovementQuery({ ...token, ...fields } as LargeMovementsInput);

  it('requires the field matching the mode', () => {
    expect(parse({ token: undefined })).toThrow(expect.objectContaining(invalid));
    expect(parse({ mode: 'pool' })).toThrow(expect.objectContaining(invalid));
    expect(parse({ mode: 'wallet', token: undefined, minAmount: undefined, minUsd: 1 })).toThrow(
      expect.objectContaining(invalid),
    );
  });

  it('rejects the fields of other modes', () => {
    expect(parse({ pool: BAR })).toThrow(expect.objectContaining(invalid));
    expect(parse({ address: ALICE })).toThrow(expect.objectContaining(invalid));
  });

  it('requires exactly one of minUsd and minAmount', () => {
    expect(parse({ minAmount: undefined })).toThrow(expect.objectContaining(invalid));
    expect(parse({ minUsd: 5 })).toThrow(expect.objectContaining(invalid));
  });

  it('accepts only minUsd in wallet mode', () => {
    const wallet = { mode: 'wallet', token: undefined, address: ALICE };
    expect(parse(wallet)).toThrow(expect.objectContaining(invalid));
    expect(parse({ ...wallet, minAmount: undefined, minUsd: 10 })()).toMatchObject({
      subject: { mode: 'wallet', address: ALICE },
      threshold: { minUsd: 10 },
    });
  });

  it('defaults lookbackMinutes to 60 and limit to 20', () => {
    expect(parse({})()).toMatchObject({ lookbackMinutes: 60, limit: 20 });
    expect(parse({ lookbackMinutes: 5, limit: 3 })()).toMatchObject({
      lookbackMinutes: 5,
      limit: 3,
    });
  });

  it.each([
    ['minUsd 0', { minAmount: undefined, minUsd: 0 }],
    ['a negative minUsd', { minAmount: undefined, minUsd: -1 }],
    ['a malformed minAmount', { minAmount: '1e5' }],
    ['lookbackMinutes 0', { lookbackMinutes: 0 }],
    ['lookbackMinutes 1441', { lookbackMinutes: 1441 }],
    ['limit 101', { limit: 101 }],
    ['a fractional limit', { limit: 1.5 }],
    ['an unknown mode', { mode: 'nft' }],
    ['the native token sentinel', { token: NATIVE_ADDRESS }],
  ])('rejects %s', (_name, fields) => {
    expect(parse(fields)).toThrow(expect.objectContaining(invalid));
  });
});

describe('logIndexOf', () => {
  it('reads the log index of an ERC-20 transfer id and gives native transfers -1', () => {
    expect(logIndexOf(`${HASH(1)}:log:617`)).toBe(617);
    expect(logIndexOf(`${HASH(1)}:external`)).toBe(-1);
  });
});

describe('scanWarnings', () => {
  const report = {
    requestedFromBlock: 700n,
    fromBlock: 980n,
    toBlock: 999n,
    requests: 2,
    logsScanned: 20,
    truncated: true,
  };

  it('advises a larger request budget only when the request budget stopped the scan', () => {
    expect(scanWarnings({ ...report, stoppedBy: 'requests' })).toEqual([
      'Scanned blocks 980–999 of the requested 700–999: scan budget reached. Shorten lookbackMinutes or raise LOGS_MAX_REQUESTS.',
    ]);
  });

  it.each(['logs', 'range'] as const)(
    'advises a shorter window when %s stopped the scan',
    (stop) => {
      expect(scanWarnings({ ...report, stoppedBy: stop })).toEqual([
        'Scanned blocks 980–999 of the requested 700–999: too many logs to scan. Shorten lookbackMinutes.',
      ]);
    },
  );

  it('warns about nothing for a complete scan', () => {
    expect(scanWarnings({ ...report, fromBlock: 700n, truncated: false, stoppedBy: null })).toEqual(
      [],
    );
  });
});

describe('blockTimestamps', () => {
  it('fetches each distinct block once, at most 10 at a time, and caches the result', async () => {
    let inFlight = 0;
    let peak = 0;
    const requested: bigint[] = [];
    const client = createPublicClient({
      chain: mainnet,
      transport: custom(
        {
          async request({ method, params }: { method: string; params: unknown[] }) {
            if (method !== 'eth_getBlockByNumber') throw new Error(`unexpected ${method}`);
            const n = BigInt(params[0] as Hex);
            requested.push(n);
            inFlight += 1;
            peak = Math.max(peak, inFlight);
            await new Promise((resolve) => setTimeout(resolve, 5));
            inFlight -= 1;
            return { number: toHex(n), timestamp: toHex(1_700_000_000n + n) };
          },
        },
        { retryCount: 0 },
      ),
    }) as PublicClient;
    const ctx: AppContext = { ...testContext({}), clients: { ethereum: client } };
    const blocks = Array.from({ length: 30 }, (_, i) => 100n + BigInt(i % 25));
    const out = await blockTimestamps(ctx, 'ethereum', blocks);
    expect(peak).toBeLessThanOrEqual(10);
    expect(requested).toHaveLength(25);
    expect(new Set(requested).size).toBe(25);
    expect(out.get(101n)).toBe(new Date((1_700_000_000 + 101) * 1000).toISOString());
    await blockTimestamps(ctx, 'ethereum', blocks);
    expect(requested).toHaveLength(25);
  });
});

describe('get_large_movements registration', () => {
  it('advertises schemas, read-only annotations and the scope statements', async () => {
    const server = new McpServer({ name: 'test', version: '0.0.0' });
    register(server, testContext({}));
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: 'test-client', version: '0.0.0' });
    await client.connect(clientTransport);
    const { tools } = await client.listTools();
    await client.close();
    const tool = tools.find((t) => t.name === 'get_large_movements');
    expect(tool?.inputSchema.type).toBe('object');
    expect(tool?.outputSchema?.type).toBe('object');
    expect(tool?.annotations?.readOnlyHint).toBe(true);
    for (const phrase of [
      'not a live feed',
      'cut short',
      'current',
      'token0',
      'indexer',
      'only tokens with a Chainlink USD feed',
      'top-level',
      'called the pool',
      'measured over the last 1000 blocks',
    ]) {
      expect(tool?.description).toContain(phrase);
    }
  });
});

interface FakeLog {
  token: Address;
  from: Address;
  to: Address;
  value: bigint;
  block: bigint;
  logIndex: number;
}

function rpcLog(log: FakeLog, i: number) {
  return {
    address: log.token,
    topics: encodeEventTopics({
      abi: [transferEvent],
      eventName: 'Transfer',
      args: { from: log.from, to: log.to },
    }),
    data: encodeAbiParameters([{ type: 'uint256' }], [log.value]),
    blockNumber: toHex(log.block),
    blockHash: HASH(9_000 + i),
    transactionHash: HASH(i + 1),
    transactionIndex: '0x0',
    logIndex: toHex(log.logIndex),
    removed: false,
  };
}

function feedAnswer(usd: bigint): FakeContract {
  const round = encodeAbiParameters(
    [
      { type: 'uint80' },
      { type: 'int256' },
      { type: 'uint256' },
      { type: 'uint256' },
      { type: 'uint80' },
    ],
    [1n, usd * 100_000_000n, BLOCK_TIME, BLOCK_TIME, 1n],
  );
  return { decimals: 8, raw: { '0xfeaf968c': round } };
}

const usdcFeed = FEEDS.ethereum[USDC.toLowerCase()]?.feed as Address;
const ethFeed = FEEDS.ethereum[NATIVE_ADDRESS.toLowerCase()]?.feed as Address;

interface Scripted {
  client: PublicClient;
  calls: unknown[];
}

/**
 * An indexer answering alchemy_getAssetTransfers with `transfers` (fromAddress side only); with
 * `alwaysMore`, the fromAddress side always has a next page, so it hits the page cap.
 */
function scriptedIndexer(transfers: unknown[], alwaysMore = false): Scripted {
  const calls: unknown[] = [];
  const client = createPublicClient({
    chain: mainnet,
    transport: custom(
      {
        async request({ method, params }: { method: string; params: unknown[] }) {
          if (method !== 'alchemy_getAssetTransfers') throw new Error(`unexpected ${method}`);
          calls.push(params[0]);
          const p = params[0] as { fromAddress?: string };
          const more = alwaysMore && p.fromAddress ? { pageKey: 'next' } : {};
          return { transfers: p.fromAddress ? transfers : [], ...more };
        },
      },
      { retryCount: 0 },
    ),
  }) as PublicClient;
  return { client, calls };
}

const indexed = (token: Address | null, value: bigint, id: string, block = LATEST - 1n) => ({
  blockNum: toHex(block),
  uniqueId: id,
  hash: id.slice(0, 66),
  from: ALICE,
  to: BOB,
  rawContract: { value: toHex(value), address: token },
});

describe('getLargeMovements against a fake chain', () => {
  let chain: FakeChain | undefined;
  let getLogsCalls: { fromBlock: string; toBlock: string }[] = [];
  /** Replaces the eth_getLogs answer for a range when set (e.g. a provider range error). */
  let fakeLogs: ((from: bigint, to: bigint) => RecordedReply) | undefined;

  afterEach(async () => {
    await chain?.stop();
    chain = undefined;
    getLogsCalls = [];
    fakeLogs = undefined;
  });

  const POOL_FOO_BAR = computePoolAddress('ethereum', FOO, BAR, 3000);

  async function start(
    logs: FakeLog[] = [],
    extra: Record<Address, FakeContract> = {},
    methods: Record<string, (params: unknown[]) => RecordedReply> = {},
  ) {
    chain = await startFakeChain({
      blockNumber: LATEST,
      timestamp: BLOCK_TIME,
      contracts: {
        [FOO]: { symbol: 'FOO', decimals: 18, balances: {} },
        [BAR]: { symbol: 'BAR', decimals: 6, balances: {} },
        [USDC]: { symbol: 'USDC', decimals: 6, balances: {} },
        [usdcFeed]: feedAnswer(1n),
        [POOL_FOO_BAR]: fakePool({ token0: FOO, token1: BAR, fee: 3000, tickSpacing: 60 }),
        ...extra,
      },
      methods: {
        eth_getLogs: (params) => {
          const filter = params[0] as { fromBlock: Hex; toBlock: Hex };
          getLogsCalls.push({ fromBlock: filter.fromBlock, toBlock: filter.toBlock });
          const [from, to] = [BigInt(filter.fromBlock), BigInt(filter.toBlock)];
          if (fakeLogs) return fakeLogs(from, to);
          return {
            result: logs
              .map(rpcLog)
              .filter((l) => BigInt(l.blockNumber) >= from && BigInt(l.blockNumber) <= to),
          };
        },
        ...methods,
      },
    });
    return chain;
  }

  const ctxFor = (fake: FakeChain, overrides = {}, indexer?: PublicClient): AppContext => {
    const base = testContext({ ethereum: fake.rpcUrl }, overrides);
    return indexer ? { ...base, indexerClients: { ethereum: indexer } } : base;
  };

  it('rejects minUsd on an unpriced token naming the symbol, before scanning', async () => {
    const ctx = ctxFor(await start());
    const input = { chain: 'ethereum', mode: 'token', token: FOO, minUsd: 1000 } as const;
    await expect(getLargeMovements(ctx, input)).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      message: 'No USD price feed for FOO: use minAmount',
    });
    expect(getLogsCalls).toEqual([]);
  });

  it('rejects minUsd on a pool when neither token is priced', async () => {
    const ctx = ctxFor(await start());
    const input = { chain: 'ethereum', mode: 'pool', pool: POOL_FOO_BAR, minUsd: 1 } as const;
    await expect(getLargeMovements(ctx, input)).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      message: 'No USD price feed for FOO or BAR: use minAmount',
    });
    expect(getLogsCalls).toEqual([]);
  });

  it('ranks token transfers by amount with timestamps and an untruncated scan', async () => {
    const logs: FakeLog[] = [
      { token: FOO, from: ALICE, to: BOB, value: 50n * 10n ** 18n, block: LATEST, logIndex: 1 },
      {
        token: FOO,
        from: BOB,
        to: ALICE,
        value: 500n * 10n ** 18n,
        block: LATEST - 2n,
        logIndex: 7,
      },
      { token: FOO, from: ALICE, to: BOB, value: 200n * 10n ** 18n, block: LATEST, logIndex: 3 },
    ];
    const ctx = ctxFor(await start(logs));
    const out = await getLargeMovements(ctx, {
      chain: 'ethereum',
      mode: 'token',
      token: FOO,
      minAmount: '100',
      lookbackMinutes: 1,
    });
    expect(out.data.mode).toBe('token');
    expect(out.data.source).toBe('chain');
    expect(out.data.subject).toEqual({ token: { address: FOO, symbol: 'FOO', decimals: 18 } });
    expect(out.data.threshold).toEqual({
      minAmount: { raw: (100n * 10n ** 18n).toString(), formatted: '100', decimals: 18 },
    });
    expect(
      out.data.movements.map((m) => [m.txHash, m.blockNumber, m.legs[0]?.amount.formatted]),
    ).toEqual([
      [HASH(2), (LATEST - 2n).toString(), '500'],
      [HASH(3), LATEST.toString(), '200'],
    ]);
    const first = out.data.movements[0];
    expect(first).toMatchObject({ kind: 'transfer', from: BOB, to: ALICE, usd: null });
    expect(first?.timestamp).toBe(new Date(Number(BLOCK_TIME) * 1000).toISOString());
    // 1 minute on ethereum = 5 blocks: one request of at most 10 blocks covers LATEST-4..LATEST.
    expect(out.data.scan).toEqual({
      requestedFromBlock: (LATEST - 4n).toString(),
      fromBlock: (LATEST - 4n).toString(),
      toBlock: LATEST.toString(),
      requests: 1,
      logsScanned: 3,
      truncated: false,
    });
    expect(out.data.priceNote).toBe(
      `USD values use prices at block ${LATEST} for the whole window.`,
    );
    expect(out.warnings).toEqual([]);
  });

  it('converts the lookback with the measured block time, not the configured one', async () => {
    // Blocks 2 s apart (ethereum is configured at 12 s): 60 minutes = 1 800 blocks.
    const timestampOf = (n: bigint) => BLOCK_TIME - (LATEST - n) * 2n;
    const getBlock = (params: unknown[]): RecordedReply => {
      const n = params[0] === 'latest' ? LATEST : BigInt(params[0] as Hex);
      return { result: { number: toHex(n), timestamp: toHex(timestampOf(n)) } };
    };
    const ctx = ctxFor(await start([], {}, { eth_getBlockByNumber: getBlock }));
    const out = await getLargeMovements(ctx, {
      chain: 'ethereum',
      mode: 'token',
      token: FOO,
      minAmount: '1',
    });
    expect(out.data.scan.requestedFromBlock).toBe((LATEST - 1799n).toString());
  });

  it('reports a truncated scan and the scan-budget warning with the block numbers', async () => {
    const ctx = ctxFor(await start(), { logsMaxRequests: 2, logsMaxBlockRange: 10 });
    const out = await getLargeMovements(ctx, {
      chain: 'ethereum',
      mode: 'token',
      token: FOO,
      minAmount: '1',
    });
    // 60 minutes = 300 blocks requested (LATEST-299..LATEST); 2 requests of 10 cover LATEST-19..LATEST.
    const [from, requested] = [LATEST - 19n, LATEST - 299n];
    expect(out.data.scan).toMatchObject({
      requestedFromBlock: requested.toString(),
      fromBlock: from.toString(),
      requests: 2,
      truncated: true,
    });
    expect(out.warnings).toEqual([
      `Scanned blocks ${from}–${LATEST} of the requested ${requested}–${LATEST}: scan budget reached. Shorten lookbackMinutes or raise LOGS_MAX_REQUESTS.`,
    ]);
  });

  it('advises a shorter window when one block has more logs than the provider returns', async () => {
    const fake = await start();
    const tooMany = { error: { code: -32000, message: 'block range is too wide' } };
    const ok = { result: [] };
    // Any range that includes LATEST-10 is rejected, down to that single block.
    const ctx = ctxFor(fake);
    fakeLogs = (from, to) => (from <= LATEST - 10n && to >= LATEST - 10n ? tooMany : ok);
    const out = await getLargeMovements(ctx, {
      chain: 'ethereum',
      mode: 'token',
      token: FOO,
      minAmount: '1',
    });
    const [covered, requested] = [LATEST - 9n, LATEST - 299n];
    expect(out.data.scan).toMatchObject({ fromBlock: covered.toString(), truncated: true });
    expect(out.warnings).toEqual([
      `Scanned blocks ${covered}–${LATEST} of the requested ${requested}–${LATEST}: too many logs to scan. Shorten lookbackMinutes.`,
    ]);
  });

  it('fails wallet mode without an indexer with INDEXER_NOT_CONFIGURED', async () => {
    const ctx = ctxFor(await start());
    const input = { chain: 'ethereum', mode: 'wallet', address: ALICE, minUsd: 1 } as const;
    await expect(getLargeMovements(ctx, input)).rejects.toMatchObject({
      code: 'INDEXER_NOT_CONFIGURED',
    });
  });

  it('counts wallet transfers of unpriced or unreadable tokens in a warning', async () => {
    const transfers = [
      indexed(USDC, 5_000_000_000n, `${HASH(1)}:log:617`),
      indexed(USDC, 10_000_000n, `${HASH(2)}:log:3`),
      indexed(FOO, 10n ** 24n, `${HASH(3)}:log:4`),
      indexed(NO_CODE, 10n ** 24n, `${HASH(4)}:log:5`),
    ];
    const { client, calls } = scriptedIndexer(transfers);
    const fake = await start();
    const ctx = ctxFor(fake, {}, client);
    const out = await getLargeMovements(ctx, {
      chain: 'ethereum',
      mode: 'wallet',
      address: ALICE,
      minUsd: 1000,
      lookbackMinutes: 10,
    });
    // Tokens without a Chainlink feed are never read on-chain.
    expect(fake.callTargets).not.toContain(FOO);
    expect(fake.callTargets).not.toContain(NO_CODE);
    expect(out.data.source).toBe('indexer');
    expect(out.data.subject).toEqual({ address: ALICE });
    expect(out.data.movements).toHaveLength(1);
    expect(out.data.movements[0]).toMatchObject({
      kind: 'transfer',
      from: ALICE,
      to: BOB,
      usd: 5000,
      legs: [{ token: { address: USDC, symbol: 'USDC' }, amount: { formatted: '5000' } }],
    });
    expect(out.data.scan).toEqual({
      requestedFromBlock: (LATEST - 49n).toString(),
      fromBlock: (LATEST - 49n).toString(),
      toBlock: LATEST.toString(),
      requests: 2,
      logsScanned: 4,
      truncated: false,
    });
    expect(calls).toHaveLength(2);
    expect(out.warnings).toEqual(['2 transfers of tokens without a USD price were not evaluated.']);
  });

  it('counts transfers of feedless tokens without any on-chain request for them', async () => {
    const spam = [1, 2, 3, 4, 5].map((i) => getAddress(`0x${'5'.repeat(38)}0${i}`));
    const transfers = spam.map((token, i) => indexed(token, 10n ** 24n, `${HASH(i + 1)}:log:${i}`));
    const { client } = scriptedIndexer(transfers);
    const fake = await start();
    const out = await getLargeMovements(ctxFor(fake, {}, client), {
      chain: 'ethereum',
      mode: 'wallet',
      address: ALICE,
      minUsd: 1,
    });
    expect(out.data.movements).toEqual([]);
    expect(fake.callTargets).toEqual([]); // no metadata or price multicall at all
    expect(out.warnings).toEqual(['5 transfers of tokens without a USD price were not evaluated.']);
  });

  it('returns a priced native transfer with the native token descriptor', async () => {
    const native = indexed(null, 15n * 10n ** 17n, `${HASH(7)}:external`);
    const { client } = scriptedIndexer([native]);
    const fake = await start([], { [ethFeed]: feedAnswer(2000n) });
    const out = await getLargeMovements(ctxFor(fake, {}, client), {
      chain: 'ethereum',
      mode: 'wallet',
      address: ALICE,
      minUsd: 1000,
    });
    expect(out.data.movements).toHaveLength(1);
    expect(out.data.movements[0]).toMatchObject({
      kind: 'transfer',
      txHash: HASH(7),
      from: ALICE,
      to: BOB,
      usd: 3000,
      legs: [
        {
          token: { address: NATIVE_ADDRESS, symbol: 'ETH', decimals: 18 },
          amount: { raw: (15n * 10n ** 17n).toString(), formatted: '1.5', decimals: 18 },
        },
      ],
    });
    expect(out.warnings).toEqual([]);
  });

  it('reports the blocks covered when the indexer page limit cut the transfers short', async () => {
    const transfers = [
      indexed(USDC, 5_000_000_000n, `${HASH(1)}:log:1`, LATEST - 1n),
      indexed(USDC, 6_000_000_000n, `${HASH(2)}:log:2`, LATEST - 10n),
    ];
    const { client } = scriptedIndexer(transfers, true);
    const ctx = ctxFor(await start(), {}, client);
    const out = await getLargeMovements(ctx, {
      chain: 'ethereum',
      mode: 'wallet',
      address: ALICE,
      minUsd: 1,
    });
    // The capped direction's last page ends at LATEST-10; that block may be split, so it is dropped.
    const [covered, requested] = [LATEST - 9n, LATEST - 299n];
    expect(out.data.scan).toMatchObject({
      requestedFromBlock: requested.toString(),
      fromBlock: covered.toString(),
      toBlock: LATEST.toString(),
      truncated: true,
    });
    expect(out.data.movements.map((m) => m.blockNumber)).toEqual([(LATEST - 1n).toString()]);
    expect(out.warnings).toEqual([
      `More transfers exist than the indexer page limit: evaluated blocks ${covered}–${LATEST} of the requested ${requested}–${LATEST}.`,
    ]);
  });
});
