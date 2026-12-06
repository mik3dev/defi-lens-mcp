import {
  type Address,
  encodeFunctionData,
  getAddress,
  type Hex,
  type PublicClient,
  parseAbi,
  zeroHash,
} from 'viem';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppContext } from '../../../src/context.js';
import { erc20CallAbi } from '../../../src/protocols/erc20/abi.js';
import { swapRouter02Abi } from '../../../src/protocols/uniswap/abis.js';
import { SWAP_ROUTER_02 } from '../../../src/protocols/uniswap/addresses.js';
import { capArgs } from '../../../src/services/abi/format.js';
import { isAbiType, parseAbiValue } from '../../../src/services/abi/schema.js';
import { ETHERSCAN_BACKOFF_MS } from '../../../src/services/abi/sources.js';
import {
  ABI_FETCH_TIMEOUT_MS,
  ARGS_BYTE_CAP,
  decodeCall,
  decodeWithOwnAbi,
  formatArg,
  lookupAbi,
  resolveAbi,
} from '../../../src/services/abi.js';
import { testContext } from '../../helpers/context.js';
import { startFakeChain } from '../../helpers/fake-chain.js';

const TARGET: Address = '0x1111111111111111111111111111111111111111';
const TOKEN: Address = '0x2222222222222222222222222222222222222222';
const ALICE: Address = '0x3333333333333333333333333333333333333333';
const SECRET = 'super-secret-key';
const ERC20_FN = parseErc20();

function parseErc20(): Hex {
  return encodeFunctionData({ abi: erc20CallAbi, functionName: 'transfer', args: [ALICE, 5n] });
}

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status });

function stubClient(code: Hex = '0x6001'): PublicClient {
  return {
    getCode: vi.fn(async () => code),
    getStorageAt: vi.fn(async () => zeroHash),
  } as unknown as PublicClient;
}

function logger(): AppContext['logger'] {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

function ctxWith(fetchFn: typeof fetch, over: Partial<AppContext> = {}): AppContext {
  return {
    ...testContext({}),
    clients: { ethereum: stubClient() },
    logger: logger(),
    fetch: fetchFn,
    ...over,
  };
}

const sigDbReply = (names: string[], selector: Hex): unknown => ({
  ok: true,
  result: { function: { [selector]: names.map((name) => ({ name, filtered: false })) }, event: {} },
});

describe('formatArg', () => {
  it('formats bigint as a decimal string', () => {
    expect(formatArg(10n ** 18n)).toBe('1000000000000000000');
  });

  it('cuts long bytes to 66 characters with a byte count', () => {
    expect(formatArg(`0x${'ab'.repeat(100)}`)).toMatch(/^0x(ab){32}…\(100 bytes\)$/);
    expect(formatArg('0xabcd')).toBe('0xabcd');
  });

  it('sanitizes strings and caps them at 256 characters', () => {
    expect(formatArg('evil\u0000name')).toBe('evilname');
    expect(formatArg('x'.repeat(300))).toHaveLength(256);
  });

  it('checksums addresses', () => {
    expect(formatArg(ALICE.toLowerCase())).toBe(getAddress(ALICE));
  });

  it('formats booleans and numbers', () => {
    expect(formatArg(true)).toBe('true');
    expect(formatArg(7)).toBe('7');
  });

  it('serializes arrays and tuples as JSON of formatted members', () => {
    expect(formatArg([1n, 2n])).toBe('["1","2"]');
    expect(formatArg({ amount: 3n, to: ALICE.toLowerCase() })).toBe(
      JSON.stringify({ amount: '3', to: getAddress(ALICE) }),
    );
  });
});

describe('capArgs', () => {
  const arg = (i: number, value: string): { name: string; type: string; value: string } => ({
    name: `a${i}`,
    type: 'string',
    value,
  });

  it('keeps arguments that fit', () => {
    const args = [arg(0, 'x'), arg(1, 'y')];
    expect(capArgs(args)).toEqual(args);
  });

  it('replaces the arguments beyond 4 KB with one marker entry', () => {
    const args = Array.from({ length: 40 }, (_, i) => arg(i, 'v'.repeat(256)));
    const capped = capArgs(args);
    const marker = capped[capped.length - 1];
    expect(marker?.name).toBe('…');
    expect(marker?.type).toBe('truncated');
    const kept = capped.length - 1;
    expect(marker?.value).toBe(`${40 - kept} more arguments`);
    expect(kept).toBeGreaterThan(0);
    expect(JSON.stringify(capped).length).toBeLessThanOrEqual(ARGS_BYTE_CAP);
  });

  it('drops a single oversized argument entirely', () => {
    const capped = capArgs([arg(0, 'v'.repeat(ARGS_BYTE_CAP * 2))]);
    expect(capped).toEqual([{ name: '…', type: 'truncated', value: '1 more arguments' }]);
  });
});

describe('decodeCall preconditions', () => {
  it('returns null for empty data without any lookup', async () => {
    const fetchFn = vi.fn();
    const ctx = ctxWith(fetchFn as unknown as typeof fetch);
    expect(await decodeCall(ctx, 'ethereum', TARGET, '0x')).toBeNull();
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('returns null for a target with no code without any lookup', async () => {
    const fetchFn = vi.fn();
    const ctx = ctxWith(fetchFn as unknown as typeof fetch, {
      clients: { ethereum: stubClient('0x') },
    });
    expect(await decodeCall(ctx, 'ethereum', TARGET, ERC20_FN)).toBeNull();
    expect(fetchFn).not.toHaveBeenCalled();
  });
});

describe('decodeWithOwnAbi (EIP-7702 delegate)', () => {
  it("decodes with the address's own ABI and reads neither code nor any proxy slot", async () => {
    const client = stubClient();
    const hit = vi.fn(async (input: Parameters<typeof fetch>[0]) =>
      String(input).includes('sourcify.dev/server')
        ? json(200, { abi: erc20CallAbi })
        : json(404, {}),
    );
    const ctx = ctxWith(hit as unknown as typeof fetch, { clients: { ethereum: client } });
    expect((await decodeWithOwnAbi(ctx, 'ethereum', TARGET, ERC20_FN))?.abiSource).toBe('sourcify');
    expect(await decodeWithOwnAbi(ctx, 'ethereum', TARGET, '0x1234')).toBeNull();
    expect(await decodeWithOwnAbi(ctx, 'ethereum', TARGET, '0x12345678')).toBeNull(); // no sig db
    expect(client.getCode).not.toHaveBeenCalled();
    expect(client.getStorageAt).not.toHaveBeenCalled();
  });
});

describe('builtin ABIs', () => {
  it('decodes a standard ERC-20 call on a recognised token', async () => {
    const chain = await startFakeChain({
      blockNumber: 20_000_000n,
      contracts: { [TOKEN]: { symbol: 'TKN', decimals: 18 } },
      methods: { eth_getCode: () => ({ result: '0x6001' }) },
    });
    try {
      const fetchFn = vi.fn();
      const ctx = {
        ...testContext({ ethereum: chain.rpcUrl }),
        fetch: fetchFn as unknown as typeof fetch,
      };
      expect(await decodeCall(ctx, 'ethereum', TOKEN, ERC20_FN)).toEqual({
        functionName: 'transfer',
        signature: 'transfer(address,uint256)',
        args: [
          { name: 'to', type: 'address', value: getAddress(ALICE) },
          { name: 'amount', type: 'uint256', value: '5' },
        ],
        abiSource: 'builtin',
      });
      expect(fetchFn).not.toHaveBeenCalled();
    } finally {
      await chain.stop();
    }
  });

  it('decodes a SwapRouter02 call at its known address', async () => {
    const data = encodeFunctionData({
      abi: swapRouter02Abi,
      functionName: 'exactInputSingle',
      args: [
        {
          tokenIn: TOKEN,
          tokenOut: ALICE,
          fee: 3000,
          recipient: ALICE,
          amountIn: 1000n,
          amountOutMinimum: 1n,
          sqrtPriceLimitX96: 0n,
        },
      ],
    });
    const fetchFn = vi.fn();
    const ctx = ctxWith(fetchFn as unknown as typeof fetch);
    const decoded = await decodeCall(ctx, 'ethereum', SWAP_ROUTER_02.ethereum, data);
    expect(decoded?.abiSource).toBe('builtin');
    expect(decoded?.functionName).toBe('exactInputSingle');
    expect(decoded?.args[0]?.name).toBe('params');
    expect(decoded?.args[0]?.value).toContain('"amountIn":"1000"');
    expect(fetchFn).not.toHaveBeenCalled();
  });
});

describe('untrusted service responses', () => {
  const ERC20_SELECTOR = ERC20_FN.slice(0, 10) as Hex;

  it('ignores a Sourcify body whose abi is malformed and falls through', async () => {
    const fetchFn = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      const url = String(input);
      if (url.includes('sourcify.dev/server')) return json(200, { abi: 'not an abi' });
      return json(200, sigDbReply(['transfer(address,uint256)'], ERC20_SELECTOR));
    });
    const ctx = ctxWith(fetchFn as unknown as typeof fetch);
    const decoded = await decodeCall(ctx, 'ethereum', TARGET, ERC20_FN);
    expect(decoded?.abiSource).toBe('signature-db');
    expect(decoded?.args.map((a) => a.name)).toEqual(['', '']);
  });

  it('ignores a Sourcify abi containing an invalid item', async () => {
    const fetchFn = vi.fn(async (input: Parameters<typeof fetch>[0]) =>
      String(input).includes('sourcify.dev/server')
        ? json(200, { abi: [{ type: 'function' }, { type: 'bogus', name: 'x' }] })
        : json(200, sigDbReply([], ERC20_SELECTOR)),
    );
    const ctx = ctxWith(fetchFn as unknown as typeof fetch);
    expect(await resolveAbi(ctx, 'ethereum', TARGET)).toBeNull();
  });

  it('rejects a signature candidate that does not round-trip', async () => {
    const data = `${ERC20_FN}00` as Hex;
    const fetchFn = vi.fn(async (input: Parameters<typeof fetch>[0]) =>
      String(input).includes('sourcify.dev/server')
        ? json(404, { match: null })
        : json(200, sigDbReply(['transfer(address,uint256)'], ERC20_SELECTOR)),
    );
    const ctx = ctxWith(fetchFn as unknown as typeof fetch);
    expect(await decodeCall(ctx, 'ethereum', TARGET, data)).toBeNull();
  });

  it('takes the first signature candidate that round-trips', async () => {
    const fetchFn = vi.fn(async (input: Parameters<typeof fetch>[0]) =>
      String(input).includes('sourcify.dev/server')
        ? json(404, { match: null })
        : json(
            200,
            sigDbReply(
              ['not a signature', 'wrong(bytes32,bytes32)', 'transfer(address,uint256)'],
              ERC20_SELECTOR,
            ),
          ),
    );
    const ctx = ctxWith(fetchFn as unknown as typeof fetch);
    const decoded = await decodeCall(ctx, 'ethereum', TARGET, ERC20_FN);
    expect(decoded?.signature).toBe('transfer(address,uint256)');
  });
});

describe('Etherscan', () => {
  const abi = [
    {
      type: 'function',
      name: 'transfer',
      stateMutability: 'nonpayable',
      inputs: [
        { name: '_to', type: 'address' },
        { name: '_value', type: 'uint256' },
      ],
      outputs: [],
    },
  ];
  const etherscanUrls: string[] = [];
  const fetchFn = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
    const url = String(input);
    if (url.includes('sourcify.dev/server')) return json(404, { match: null });
    if (url.includes('api.etherscan.io')) {
      etherscanUrls.push(url);
      return json(200, { status: '1', message: 'OK', result: JSON.stringify(abi) });
    }
    return json(200, sigDbReply([], '0x'));
  });

  beforeEach(() => {
    etherscanUrls.length = 0;
    fetchFn.mockClear();
  });

  it('is skipped without a key', async () => {
    const ctx = ctxWith(fetchFn as unknown as typeof fetch);
    await decodeCall(ctx, 'ethereum', TARGET, ERC20_FN);
    expect(etherscanUrls).toEqual([]);
  });

  it('is used with a key, on the V2 endpoint', async () => {
    const ctx = ctxWith(fetchFn as unknown as typeof fetch, {
      config: { ...testContext({}).config, etherscanApiKey: SECRET },
    });
    const decoded = await decodeCall(ctx, 'ethereum', TARGET, ERC20_FN);
    expect(decoded?.abiSource).toBe('etherscan');
    expect(decoded?.args.map((a) => a.name)).toEqual(['_to', '_value']);
    expect(etherscanUrls[0]).toContain('https://api.etherscan.io/v2/api?chainid=1&');
  });

  it('never leaks the key into logs when the request fails', async () => {
    const failing = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      throw new Error(`connect failed ${String(input)}`);
    });
    const log = logger();
    const ctx = ctxWith(failing as unknown as typeof fetch, {
      config: { ...testContext({}).config, etherscanApiKey: SECRET },
      logger: log,
    });
    expect(await decodeCall(ctx, 'ethereum', TARGET, ERC20_FN)).toBeNull();
    const logged = JSON.stringify(
      [log.debug, log.info, log.warn, log.error].map((f) => vi.mocked(f).mock.calls),
    );
    expect(logged).not.toContain(SECRET);
  });

  // Phase 6 finding 4: a refusal (rate limit, bad key) was cached for 10 minutes as "not verified".
  it('does not cache an Etherscan refusal and reports it as a failed source', async () => {
    let calls = 0;
    const limited = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      const url = String(input);
      if (url.includes('sourcify.dev/server')) return json(404, { match: null });
      if (url.includes('api.etherscan.io')) {
        calls += 1;
        return json(200, { status: '0', message: 'NOTOK', result: 'Max rate limit reached' });
      }
      return json(200, sigDbReply([], '0x'));
    });
    const ctx = ctxWith(limited as unknown as typeof fetch, {
      config: { ...testContext({}).config, etherscanApiKey: SECRET },
    });
    const failed = { resolved: null, failed: ['etherscan'] };
    expect(await lookupAbi(ctx, 'ethereum', TARGET)).toEqual(failed);
    // Backoff: while Etherscan refuses, later lookups fail fast without asking it again.
    expect(await lookupAbi(ctx, 'ethereum', TOKEN)).toEqual(failed);
    expect(calls).toBe(1);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + ETHERSCAN_BACKOFF_MS + 1);
      expect(await lookupAbi(ctx, 'ethereum', TARGET)).toEqual(failed);
      expect(calls).toBe(2); // not cached as a miss: asked again after the backoff
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports a Sourcify outage as a failed source, and a definite miss as none', async () => {
    const down = vi.fn(async () => json(503, {}));
    expect(await lookupAbi(ctxWith(down as unknown as typeof fetch), 'ethereum', TARGET)).toEqual({
      resolved: null,
      failed: ['sourcify'],
    });
    const miss = vi.fn(async () => json(404, { match: null }));
    expect(await lookupAbi(ctxWith(miss as unknown as typeof fetch), 'ethereum', TARGET)).toEqual({
      resolved: null,
      failed: [],
    });
  });

  it('caches a not-verified answer as a miss', async () => {
    let calls = 0;
    const unverified = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      const url = String(input);
      if (url.includes('sourcify.dev/server')) return json(404, { match: null });
      if (url.includes('api.etherscan.io')) {
        calls += 1;
        return json(200, {
          status: '0',
          message: 'NOTOK',
          result: 'Contract source code not verified',
        });
      }
      return json(200, sigDbReply([], '0x'));
    });
    const ctx = ctxWith(unverified as unknown as typeof fetch, {
      config: { ...testContext({}).config, etherscanApiKey: SECRET },
    });
    await decodeCall(ctx, 'ethereum', TARGET, ERC20_FN);
    await decodeCall(ctx, 'ethereum', TARGET, ERC20_FN);
    expect(calls).toBe(1);
  });
});

describe('timeouts', () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }));
  afterEach(() => vi.useRealTimers());

  it('returns null when every source never answers, aborting each request after the timeout', async () => {
    const signals: AbortSignal[] = [];
    const hanging = vi.fn(
      (_input: Parameters<typeof fetch>[0], init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          if (!signal) throw new Error('no signal passed');
          signals.push(signal);
          signal.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    );
    const ctx = ctxWith(hanging as unknown as typeof fetch, {
      config: { ...testContext({}).config, etherscanApiKey: SECRET },
    });
    const result = decodeCall(ctx, 'ethereum', TARGET, ERC20_FN);
    for (let i = 0; i < 4; i += 1) await vi.advanceTimersByTimeAsync(ABI_FETCH_TIMEOUT_MS);
    expect(await result).toBeNull();
    expect(signals.length).toBeGreaterThanOrEqual(3);
    expect(signals.every((s) => s.aborted)).toBe(true);
  });
});

describe('caching', () => {
  it('serves a found ABI from the cache on the second call', async () => {
    const abi = [
      {
        type: 'function',
        name: 'ping',
        stateMutability: 'nonpayable',
        inputs: [{ name: 'n', type: 'uint256' }],
        outputs: [],
      },
    ];
    const fetchFn = vi.fn(async () => json(200, { abi }));
    const ctx = ctxWith(fetchFn as unknown as typeof fetch);
    const data = encodeFunctionData({
      abi: parseAbi(['function ping(uint256 n)']),
      functionName: 'ping',
      args: [1n],
    });
    expect((await decodeCall(ctx, 'ethereum', TARGET, data))?.abiSource).toBe('sourcify');
    expect((await decodeCall(ctx, 'ethereum', TARGET, data))?.functionName).toBe('ping');
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('caches a Sourcify miss', async () => {
    const fetchFn = vi.fn(async (input: Parameters<typeof fetch>[0]) =>
      String(input).includes('sourcify.dev/server')
        ? json(404, { match: null })
        : json(200, sigDbReply([], '0x')),
    );
    const ctx = ctxWith(fetchFn as unknown as typeof fetch);
    await decodeCall(ctx, 'ethereum', TARGET, ERC20_FN);
    const first = fetchFn.mock.calls.length;
    await decodeCall(ctx, 'ethereum', TARGET, ERC20_FN);
    expect(fetchFn.mock.calls.length).toBe(first);
  });
});

const fn = (name: string): unknown => ({
  type: 'function',
  name,
  stateMutability: 'nonpayable',
  inputs: [
    { name: 'to', type: 'address' },
    { name: 'amount', type: 'uint256' },
  ],
  outputs: [],
});

function sourcifyThenSigDb(abi: unknown): typeof fetch {
  const ERC20_SELECTOR = ERC20_FN.slice(0, 10) as Hex;
  return vi.fn(async (input: Parameters<typeof fetch>[0]) =>
    String(input).includes('sourcify.dev/server')
      ? json(200, { abi })
      : json(200, sigDbReply(['transfer(address,uint256)'], ERC20_SELECTOR)),
  ) as unknown as typeof fetch;
}

describe('ABI text validation', () => {
  it('accepts only strict Solidity types', () => {
    for (const ok of ['address', 'uint256', 'int8', 'bytes32', 'bytes', 'tuple[]', 'uint8[3][]']) {
      expect(isAbiType(ok)).toBe(true);
    }
    for (const bad of ['uint7', 'bytes33', 'uint257', 'foo', 'address)', 'uint256[', 'a\u0000']) {
      expect(isAbiType(bad)).toBe(false);
    }
  });

  it('drops items with bad names or types and keeps the rest', () => {
    const abi = parseAbiValue([fn('good'), fn('bad\u0000name'), fn('x)'), fn('a(b')]);
    expect(abi).toHaveLength(1);
    const badParam = { ...(fn('p') as object), inputs: [{ name: 'a b', type: 'uint256' }] };
    const badType = { ...(fn('q') as object), inputs: [{ name: 'a', type: 'uint7' }] };
    expect(parseAbiValue([badParam, badType])).toBeUndefined();
  });

  it('falls through when the transfer item has a control-character name', async () => {
    const ctx = ctxWith(sourcifyThenSigDb([fn('transfer\u0000')]));
    const decoded = await decodeCall(ctx, 'ethereum', TARGET, ERC20_FN);
    expect(decoded?.abiSource).toBe('signature-db');
    expect(JSON.stringify(decoded)).not.toMatch(/\p{C}/u);
  });

  it('falls through on a malformed name like "x)" without rejecting or caching it', async () => {
    const fetchFn = sourcifyThenSigDb([fn('x)'), fn('transfer(')]);
    const ctx = ctxWith(fetchFn);
    const decoded = await decodeCall(ctx, 'ethereum', TARGET, ERC20_FN);
    expect(decoded?.abiSource).toBe('signature-db');
    expect(await resolveAbi(ctx, 'ethereum', TARGET)).toBeNull();
  });

  it('sanitizes tuple keys', () => {
    const value = JSON.parse(formatArg({ 'a\u0000b': 1n }));
    expect(Object.keys(value)).toEqual(['ab']);
  });
});

describe('response size cap', () => {
  const ERC20_SELECTOR = ERC20_FN.slice(0, 10) as Hex;
  const fallback = (): Response =>
    json(200, sigDbReply(['transfer(address,uint256)'], ERC20_SELECTOR));
  const MB = 1024 * 1024;

  it('fails a source whose streamed body passes the cap, and stops reading', async () => {
    let pulls = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        controller.enqueue(new Uint8Array(MB));
      },
    });
    const fetchFn = vi.fn(async (input: Parameters<typeof fetch>[0]) =>
      String(input).includes('sourcify.dev/server') ? new Response(stream) : fallback(),
    );
    const ctx = ctxWith(fetchFn as unknown as typeof fetch);
    expect((await decodeCall(ctx, 'ethereum', TARGET, ERC20_FN))?.abiSource).toBe('signature-db');
    expect(pulls).toBeLessThan(10);
  });

  it('rejects a Content-Length over the cap without reading the body', async () => {
    let pulls = 0;
    const stream = new ReadableStream<Uint8Array>(
      {
        pull() {
          pulls += 1;
        },
      },
      { highWaterMark: 0 },
    );
    const fetchFn = vi.fn(async (input: Parameters<typeof fetch>[0]) =>
      String(input).includes('sourcify.dev/server')
        ? new Response(stream, { headers: { 'content-length': String(100 * MB) } })
        : fallback(),
    );
    const ctx = ctxWith(fetchFn as unknown as typeof fetch);
    expect((await decodeCall(ctx, 'ethereum', TARGET, ERC20_FN))?.abiSource).toBe('signature-db');
    expect(pulls).toBe(0);
  });
});
