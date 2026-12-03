import type { Address, Hex } from 'viem';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NATIVE_ADDRESS } from '../../src/chains.js';
import type { AppContext } from '../../src/context.js';
import type { AppError } from '../../src/lib/errors.js';
import { riskFlags } from '../../src/services/simulation/analyze.js';
import { getBackend } from '../../src/services/simulation/index.js';
import {
  createTenderlyBackend,
  FEE_DISCREPANCY_BOUND_WEI,
  TENDERLY_TIMEOUT_MS,
} from '../../src/services/simulation/tenderly.js';
import type { SimTx } from '../../src/services/simulation/types.js';
import { testContext } from '../helpers/context.js';
import { replayFetch } from '../helpers/replay-fetch.js';

const KEY = 'secret-tenderly-key-123';
const TENDERLY = { account: 'acct', project: 'proj', accessKey: KEY };
const FROM: Address = '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045';
const ROUTER: Address = '0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45';
const USDC: Address = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';
const WETH: Address = '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2';
const SWAP_DATA: Hex =
  '0x04e45aaf000000000000000000000000c02aaa39b223fe8d0a0e5c4f27ead9083c756cc2000000000000000000000000a0b86991c6218b36c1d19d4a2e9eb0ce3606eb4800000000000000000000000000000000000000000000000000000000000001f4000000000000000000000000d8da6bf26964af9d7eed9e03e53415d37aa96045000000000000000000000000000000000000000000000000016345785d8a000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000';
const TX: SimTx = {
  from: FROM,
  to: ROUTER,
  data: SWAP_DATA,
  value: 100000000000000000n,
  gas: 500000n,
  blockNumber: 26499761n,
};

function ctxWith(fetchImpl: typeof fetch, toolTimeoutMs = 30_000): AppContext {
  return {
    ...testContext({}, { simulationBackend: 'tenderly', tenderly: TENDERLY, toolTimeoutMs }),
    fetch: fetchImpl,
  };
}

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status });

/** Records each request and answers with `respond`. */
function stub(respond: () => Response | Promise<Response>): {
  fetch: typeof fetch;
  calls: { url: string; init: RequestInit }[];
} {
  const calls: { url: string; init: RequestInit }[] = [];
  const impl: typeof fetch = async (input, init) => {
    calls.push({ url: String(input), init: init ?? {} });
    return respond();
  };
  return { fetch: impl, calls };
}

async function swapBody(): Promise<Record<string, unknown>> {
  const { default: body } = await import('../../docs/spikes/tenderly-simulate-swap.json', {
    with: { type: 'json' },
  });
  return structuredClone(body) as Record<string, unknown>;
}

async function errorOf(p: Promise<unknown>): Promise<AppError> {
  try {
    await p;
  } catch (e) {
    return e as AppError;
  }
  throw new Error('expected rejection');
}

afterEach(() => vi.useRealTimers());

describe('createTenderlyBackend', () => {
  it('sends the transaction, network id and block number', async () => {
    const s = stub(async () => json(200, await swapBody()));
    await createTenderlyBackend(ctxWith(s.fetch)).simulate('ethereum', TX);
    expect(s.calls).toHaveLength(1);
    const call = s.calls[0];
    expect(call?.url).toBe('https://api.tenderly.co/api/v1/account/acct/project/proj/simulate');
    expect(call?.init.method).toBe('POST');
    expect({ ...(call?.init.headers as Record<string, string>) }['X-Access-Key']).toBe(KEY);
    expect(JSON.parse(call?.init.body as string)).toEqual({
      network_id: '1',
      from: FROM,
      to: ROUTER,
      input: SWAP_DATA,
      value: '100000000000000000',
      gas: 500000,
      gas_price: '0',
      block_number: 26499762,
      save: false,
      save_if_fails: false,
      simulation_type: 'quick',
    });
  });

  it('omits gas when the transaction has none', async () => {
    const s = stub(async () => json(200, await swapBody()));
    await createTenderlyBackend(ctxWith(s.fetch)).simulate('ethereum', { ...TX, gas: undefined });
    expect(JSON.parse(s.calls[0]?.init.body as string)).not.toHaveProperty('gas');
  });

  it('maps a successful swap simulation', async () => {
    const ctx = ctxWith(replayFetch('tenderly-simulate-swap'));
    const sim = await createTenderlyBackend(ctx).simulate('ethereum', TX);
    expect(sim).toMatchObject({
      backend: 'tenderly',
      status: 'success',
      revertData: null,
      gasUsed: 119771n,
      blockNumber: 26499761n,
      degraded: false,
    });
    expect(sim.logs).toHaveLength(4);
    expect(sim.logs?.[0]).toMatchObject({
      address: USDC,
      topics: expect.arrayContaining([
        '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',
      ]),
    });
    expect(sim.nativeTransfers).toEqual([
      { from: FROM, to: ROUTER, value: 100000000000000000n },
      { from: ROUTER, to: WETH, value: 100000000000000000n },
    ]);
    expect(sim.balanceDiffs).toEqual(
      expect.arrayContaining([
        { token: NATIVE_ADDRESS, diff: -100000000000000000n },
        { token: USDC, diff: 170156845n },
      ]),
    );
    expect(sim.balanceDiffs).toHaveLength(2);
  });

  describe('native diff of the sender', () => {
    const ETH = 10n ** 18n;
    const native = (from: string, to: string, raw: string | null): unknown => ({
      token_info: { standard: 'NativeCurrency', contract_address: null },
      type: 'Transfer',
      from,
      to,
      raw_amount: raw,
    });

    /** Simulates a body whose only asset changes are `changes` and sender balance moves by `delta`. */
    async function nativeDiffFor(
      changes: unknown[],
      delta: bigint | null,
    ): Promise<bigint | undefined> {
      const body = await swapBody();
      const info = (body.transaction as { transaction_info: Record<string, unknown> })
        .transaction_info;
      info.asset_changes = changes;
      info.balance_diff =
        delta === null
          ? []
          : [
              {
                address: FROM,
                original: (10n * ETH).toString(),
                dirty: (10n * ETH + delta).toString(),
              },
            ];
      const s = stub(() => json(200, body));
      const sim = await createTenderlyBackend(ctxWith(s.fetch)).simulate('ethereum', TX);
      return sim.balanceDiffs?.find((d) => d.token === NATIVE_ADDRESS)?.diff;
    }

    const OTHER = '0x1111111111111111111111111111111111111111';

    it('uses the value flow when balance_diff only adds a small fee (L1 data fee)', async () => {
      expect(await nativeDiffFor([native(FROM, ROUTER, ETH.toString())], -ETH - 471320841n)).toBe(
        -ETH,
      );
    });

    it('is -value for a plain value send', async () => {
      expect(await nativeDiffFor([native(FROM, OTHER, '5')], -5n)).toBe(-5n);
    });

    it('uses the value flow when there is no balance_diff entry for the sender', async () => {
      expect(await nativeDiffFor([native(FROM, OTHER, '5')], null)).toBe(-5n);
    });

    it('includes an inbound native flow to the sender (WETH unwrap)', async () => {
      const changes = [
        native(FROM, ROUTER, ETH.toString()),
        native(ROUTER, FROM, (ETH / 4n).toString()),
      ];
      expect(await nativeDiffFor(changes, -ETH + ETH / 4n)).toBe(-ETH + ETH / 4n);
    });

    it('reports the balance change when a native flow is missing', async () => {
      expect(await nativeDiffFor([], -ETH)).toBe(-ETH);
    });

    it('reports the balance change when it exceeds the value flow (a gain)', async () => {
      expect(await nativeDiffFor([native(FROM, OTHER, '5')], 7n)).toBe(7n);
    });

    it('reports the balance change when a flow touching the sender has no amount', async () => {
      expect(await nativeDiffFor([native(FROM, OTHER, null)], -3n)).toBe(-3n);
    });

    it('reports the balance change when the unexplained loss exceeds the bound', async () => {
      const loss = -ETH - FEE_DISCREPANCY_BOUND_WEI - 1n;
      expect(await nativeDiffFor([native(FROM, ROUTER, ETH.toString())], loss)).toBe(loss);
    });
  });

  it('maps a reverted simulation', async () => {
    const body = await swapBody();
    const tx = body.transaction as {
      status: boolean;
      transaction_info: Record<string, unknown>;
    };
    tx.status = false;
    tx.transaction_info = {
      ...tx.transaction_info,
      logs: null,
      asset_changes: null,
      balance_diff: null,
      call_trace: { output: '0x08c379a0' },
    };
    const s = stub(() => json(200, body));
    const sim = await createTenderlyBackend(ctxWith(s.fetch)).simulate('ethereum', TX);
    expect(sim.status).toBe('reverted');
    expect(sim.revertData).toBe('0x08c379a0');
    expect(sim.logs).toEqual([]);
    expect(sim.balanceDiffs).toEqual([]);
  });

  it('returns no balance diffs for a zero-value call and a net-zero in/out token', async () => {
    const body = await swapBody();
    const info = (body.transaction as { transaction_info: Record<string, unknown> })
      .transaction_info;
    const erc20 = (type: string, from: string, to: string): unknown => ({
      token_info: { standard: 'ERC20', contract_address: USDC.toLowerCase() },
      type,
      from,
      to,
      raw_amount: '5',
    });
    info.balance_diff = [];
    info.asset_changes = [
      erc20('Transfer', '0x1111111111111111111111111111111111111111', FROM),
      erc20('Transfer', FROM, '0x1111111111111111111111111111111111111111'),
      { token_info: { standard: 'NativeCurrency', contract_address: null }, raw_amount: '0' },
    ];
    const s = stub(() => json(200, body));
    const sim = await createTenderlyBackend(ctxWith(s.fetch)).simulate('ethereum', TX);
    expect(sim.status).toBe('success');
    expect(sim.balanceDiffs).toEqual([]);
  });

  describe('ERC-721 balance diffs from logs', () => {
    const OTHER = '0x1111111111111111111111111111111111111111';
    const NFT: Address = '0xBC4CA0EdA7647A8aB7C2061c2E118A18a936f13D';
    const pad = (a: string): Hex => `0x${a.slice(2).toLowerCase().padStart(64, '0')}`;
    const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
    const nftLog = (from: string, to: string, id: bigint): unknown => ({
      raw: {
        address: NFT.toLowerCase(),
        topics: [TRANSFER, pad(from), pad(to), pad(`0x${id.toString(16)}`)],
        data: '0x',
      },
    });

    async function diffsFor(logs: unknown[], changes: unknown[] = []) {
      const body = await swapBody();
      const info = (body.transaction as { transaction_info: Record<string, unknown> })
        .transaction_info;
      info.logs = logs;
      info.asset_changes = changes;
      info.balance_diff = [];
      const s = stub(() => json(200, body));
      return createTenderlyBackend(ctxWith(s.fetch)).simulate('ethereum', TX);
    }

    it('counts an NFT leaving the sender as -1 and flags the outflow', async () => {
      const sim = await diffsFor([nftLog(FROM, OTHER, 7n)]);
      expect(sim.balanceDiffs).toEqual([{ token: NFT, diff: -1n }]);
      const flags = riskFlags(sim, FROM, [], { hasCode: true, abiSource: 'builtin' });
      expect(flags).toContain('NET_OUTFLOW_NO_INFLOW');
    });

    it('counts an NFT arriving at the sender as +1 and nets a round trip to nothing', async () => {
      expect((await diffsFor([nftLog(OTHER, FROM, 7n)])).balanceDiffs).toEqual([
        { token: NFT, diff: 1n },
      ]);
      const sim = await diffsFor([nftLog(FROM, OTHER, 7n), nftLog(OTHER, FROM, 7n)]);
      expect(sim.balanceDiffs).toEqual([]);
    });

    it('ignores 4-topic transfers that do not touch the sender', async () => {
      expect((await diffsFor([nftLog(OTHER, OTHER, 7n)])).balanceDiffs).toEqual([]);
    });

    it('does not count 3-topic ERC-20 transfer logs again', async () => {
      const erc20 = {
        raw: {
          address: USDC.toLowerCase(),
          topics: [TRANSFER, pad(FROM), pad(OTHER)],
          data: `0x${'5'.padStart(64, '0')}`,
        },
      };
      expect((await diffsFor([erc20])).balanceDiffs).toEqual([]);
    });
  });

  it('skips an ERC-20 asset change without a token address', async () => {
    const body = await swapBody();
    const info = (body.transaction as { transaction_info: Record<string, unknown> })
      .transaction_info;
    info.logs = [];
    info.balance_diff = [];
    info.asset_changes = [
      { token_info: { standard: 'ERC20' }, from: FROM, to: ROUTER, raw_amount: '5' },
    ];
    const s = stub(() => json(200, body));
    const sim = await createTenderlyBackend(ctxWith(s.fetch)).simulate('ethereum', TX);
    expect(sim.balanceDiffs).toEqual([]);
  });

  it('reports an oversized response as non-retryable', async () => {
    const huge = new Response('x', { status: 200, headers: { 'content-length': '3000000' } });
    const s = stub(() => huge);
    const err = await errorOf(createTenderlyBackend(ctxWith(s.fetch)).simulate('ethereum', TX));
    expect(err).toMatchObject({
      code: 'UPSTREAM_ERROR',
      message: 'Tenderly response too large',
      retryable: false,
    });
  });

  it('maps 401 to SIMULATION_UNAVAILABLE without leaking the key', async () => {
    const s = stub(() => json(401, { error: { message: `bad key ${KEY}` } }));
    const err = await errorOf(createTenderlyBackend(ctxWith(s.fetch)).simulate('ethereum', TX));
    expect(err.code).toBe('SIMULATION_UNAVAILABLE');
    expect(err.message).toBe('Tenderly rejected the configured credentials.');
    expect(`${err.message}${JSON.stringify(err)}${String(err.stack)}`).not.toContain(KEY);
  });

  it('maps 429 to a retryable UPSTREAM_ERROR', async () => {
    const s = stub(() => json(429, { error: { slug: 'rate_limited' } }));
    const err = await errorOf(createTenderlyBackend(ctxWith(s.fetch)).simulate('ethereum', TX));
    expect(err).toMatchObject({ code: 'UPSTREAM_ERROR', retryable: true });
  });

  it('maps other statuses to UPSTREAM_ERROR', async () => {
    const s = stub(() => json(500, { error: { message: KEY } }));
    const err = await errorOf(createTenderlyBackend(ctxWith(s.fetch)).simulate('ethereum', TX));
    expect(err.code).toBe('UPSTREAM_ERROR');
    expect(err.message).not.toContain(KEY);
  });

  it('maps a malformed 200 body to UPSTREAM_ERROR', async () => {
    const s = stub(() => json(200, { transaction: { status: 'yes' } }));
    const err = await errorOf(createTenderlyBackend(ctxWith(s.fetch)).simulate('ethereum', TX));
    expect(err.code).toBe('UPSTREAM_ERROR');
  });

  it('maps a non-JSON 200 body to UPSTREAM_ERROR', async () => {
    const s = stub(() => new Response('<html>', { status: 200 }));
    const err = await errorOf(createTenderlyBackend(ctxWith(s.fetch)).simulate('ethereum', TX));
    expect(err.code).toBe('UPSTREAM_ERROR');
  });

  it('maps a network failure to UPSTREAM_ERROR without the key', async () => {
    const s = stub(() => {
      throw new TypeError(`fetch failed ${KEY}`);
    });
    const err = await errorOf(createTenderlyBackend(ctxWith(s.fetch)).simulate('ethereum', TX));
    expect(err).toMatchObject({ code: 'UPSTREAM_ERROR', retryable: true });
    expect(`${err.message}${JSON.stringify(err)}`).not.toContain(KEY);
  });

  describe('timeout', () => {
    const hang: typeof fetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('x', 'AbortError')));
      });

    async function timeoutAt(toolTimeoutMs: number, expectedMs: number): Promise<void> {
      vi.useFakeTimers();
      const settled = vi.fn();
      const backend = createTenderlyBackend(ctxWith(hang, toolTimeoutMs));
      const p = errorOf(backend.simulate('ethereum', TX)).then(settled);
      await vi.advanceTimersByTimeAsync(expectedMs - 1);
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect((await p) as unknown).toBeUndefined();
      const err = settled.mock.calls[0]?.[0] as AppError;
      expect(err).toMatchObject({
        code: 'SIMULATION_UNAVAILABLE',
        retryable: true,
      });
      expect(err.message).toMatch(/did not answer in time/);
      expect(err.message).toMatch(/TENDERLY_ACCESS_KEY/);
    }

    it('fires 5 seconds before the tool timeout and maps to SIMULATION_UNAVAILABLE', async () => {
      await timeoutAt(30_000, 25_000);
    });

    it('never exceeds TENDERLY_TIMEOUT_MS', async () => {
      await timeoutAt(120_000, TENDERLY_TIMEOUT_MS);
    });

    it('is floored at 1 second', async () => {
      await timeoutAt(1_000, 1_000);
    });
  });

  it('maps a 403 that arrives after 50 seconds to SIMULATION_UNAVAILABLE', async () => {
    vi.useFakeTimers();
    const slow: typeof fetch = () =>
      new Promise((resolve) => {
        setTimeout(
          () => resolve(json(403, { error: { slug: 'insufficient_permissions' } })),
          50_000,
        );
      });
    const p = errorOf(createTenderlyBackend(ctxWith(slow, 120_000)).simulate('ethereum', TX));
    await vi.advanceTimersByTimeAsync(50_000);
    expect((await p).code).toBe('SIMULATION_UNAVAILABLE');
  });
});

describe('getBackend', () => {
  it('returns the backend named by the config', () => {
    const tenderly = getBackend(
      testContext({}, { simulationBackend: 'tenderly', tenderly: TENDERLY }),
    );
    expect(tenderly.name).toBe('tenderly');
    const rpc = getBackend(testContext({}, { simulationBackend: 'rpc' }));
    expect(rpc.name).toBe('rpc');
  });

  it('builds the backend once per context', () => {
    const ctx = testContext({}, { simulationBackend: 'rpc' });
    expect(getBackend(ctx)).toBe(getBackend(ctx));
  });

  it('rejects the tenderly backend without credentials', () => {
    const ctx = testContext({}, { simulationBackend: 'tenderly' });
    expect(() => getBackend(ctx)).toThrow(/credentials/i);
  });
});
