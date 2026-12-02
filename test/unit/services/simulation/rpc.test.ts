import {
  type Address,
  createPublicClient,
  custom,
  encodeAbiParameters,
  type Hex,
  HttpRequestError,
  InvalidRequestRpcError,
  numberToHex,
  RpcRequestError,
  toEventSelector,
  zeroHash,
} from 'viem';
import { describe, expect, it } from 'vitest';
import { CHAINS, type ChainId, NATIVE_ADDRESS } from '../../../../src/chains.js';
import type { AppContext } from '../../../../src/context.js';
import { AppError } from '../../../../src/lib/errors.js';
import {
  createRpcBackend,
  isSimulateUnsupported,
} from '../../../../src/services/simulation/rpc.js';
import type { SimTx } from '../../../../src/services/simulation/types.js';
import { testContext } from '../../../helpers/context.js';

const FROM = '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045' as Address;
const TOKEN = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48' as Address;
const DEAD = '0x000000000000000000000000000000000000dEaD' as Address;
const PSEUDO = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE';
const POLYGON_LOG_TRANSFER = '0x0000000000000000000000000000000000001010';
const TRANSFER = toEventSelector('Transfer(address,address,uint256)');
const UNSUPPORTED = 'Unsupported method: eth_simulateV1 on ETH_MAINNET';
const FREE_TIER =
  'eth_simulateV1 is not available on the Free tier - upgrade to Pay As You Go, or Enterprise for access.';
const LOG_RANGE =
  'Under the Free tier plan, you can make eth_getLogs requests with up to a 10 block range. Based on your parameters, this block range should work: [0x1945aa9, 0x1945ab2]. Upgrade to PAYG for expanded block range.';
const REVERT_DATA =
  '0x08c379a00000000000000000000000000000000000000000000000000000000000000020000000000000000000000000000000000000000000000000000000000000000d4e6f7420656e6f7567682100000000000000000000000000000000000000000000' as Hex;

const NATIVE_PRE = 10n * 10n ** 18n;
const TOKEN_PRE = 1000n;
const SIMULATED_AT = 1234n;

const word = (n: bigint): Hex => encodeAbiParameters([{ type: 'uint256' }], [n]);
const pad32 = (a: Address): Hex => `0x${a.slice(2).toLowerCase().padStart(64, '0')}`;

type RawLog = { address: Address; topics: Hex[]; data: Hex };

const nativeLog: RawLog = {
  address: PSEUDO,
  topics: [TRANSFER, pad32(FROM), pad32(TOKEN)],
  data: word(10n ** 18n),
};
const tokenLog: RawLog = {
  address: TOKEN,
  topics: [TRANSFER, pad32(FROM), pad32(DEAD)],
  data: word(100n),
};

interface Scenario {
  status: '0x1' | '0x0';
  returnData: Hex;
  gasUsed: Hex;
  logs: RawLog[];
  tokenPost: bigint;
  value: bigint;
}

const OK: Scenario = {
  status: '0x1',
  returnData: '0x',
  gasUsed: '0x5208',
  logs: [nativeLog, tokenLog],
  tokenPost: TOKEN_PRE - 100n,
  value: 10n ** 18n,
};
const REVERTED: Scenario = {
  status: '0x0',
  returnData: REVERT_DATA,
  gasUsed: '0x8d15',
  logs: [],
  tokenPost: TOKEN_PRE,
  value: 0n,
};

function rawBlock(number: bigint, calls: unknown[]): Record<string, unknown> {
  return {
    number: numberToHex(number),
    hash: zeroHash,
    parentHash: zeroHash,
    timestamp: '0x1',
    gasLimit: '0x1c9c380',
    gasUsed: '0x0',
    miner: DEAD,
    baseFeePerGas: '0x1',
    transactions: [],
    calls,
  };
}

const okCall = (returnData: Hex, logs: RawLog[] = []) => ({
  status: '0x1',
  returnData,
  gasUsed: '0x5208',
  logs,
});

type Params = readonly unknown[];

/** What an Alchemy-like node answers to viem's eth_simulateV1 asset-tracing flow. */
function simulateV1(scenario: Scenario, params: Params): unknown[] {
  const [payload, tag] = params as [{ blockStateCalls: { calls: unknown[] }[] }, Hex];
  const base = BigInt(tag);
  const txCall = {
    status: scenario.status,
    returnData: scenario.returnData,
    gasUsed: scenario.gasUsed,
    logs: scenario.logs.map((l, i) => ({ ...l, logIndex: numberToHex(i) })),
  };
  if (payload.blockStateCalls.length === 1) return [rawBlock(base + 1n, [txCall])];
  const symbol = encodeAbiParameters([{ type: 'string' }], ['USDC']);
  return [
    rawBlock(base + 1n, [txCall, okCall('0x')]),
    rawBlock(base + 1n, [okCall(word(NATIVE_PRE - scenario.value))]),
    rawBlock(base + 1n, [okCall(word(scenario.tokenPost))]),
    rawBlock(base + 1n, [okCall(word(6n))]),
    rawBlock(base + 1n, [{ status: '0x0', returnData: '0x', gasUsed: '0x0' }]),
    rawBlock(base + 1n, [okCall(symbol)]),
  ];
}

function ethCall(params: Params): Hex {
  const [call] = params as [{ to?: Address }];
  return word(call.to === undefined ? NATIVE_PRE : TOKEN_PRE);
}

interface Seen {
  method: string;
  params: Params;
}
type Handler = (method: string, params: Params) => unknown;

function scriptedCtx(
  handler: Handler,
  chain: ChainId = 'ethereum',
): { ctx: AppContext; seen: Seen[] } {
  const seen: Seen[] = [];
  const client = createPublicClient({
    chain: CHAINS[chain].viemChain,
    transport: custom(
      {
        request: async ({ method, params }: { method: string; params?: unknown }) => {
          const p = (params ?? []) as Params;
          seen.push({ method, params: p });
          return handler(method, p);
        },
      },
      { retryCount: 0 },
    ),
  });
  return { ctx: { ...testContext({}), clients: { [chain]: client } }, seen };
}

const rpcError = (code: number, message: string, status?: number): RpcRequestError =>
  new RpcRequestError({
    body: { method: 'eth_simulateV1' },
    url: 'https://h/v2/KEY',
    error: { code, message },
    ...(status === undefined ? {} : { status }),
  } as ConstructorParameters<typeof RpcRequestError>[0]);

const unsupportedError = (message = UNSUPPORTED): RpcRequestError => rpcError(-32600, message, 400);

function nodeFor(scenario: Scenario, blockNumber = SIMULATED_AT): Handler {
  return (method, params) => {
    if (method === 'eth_simulateV1') return simulateV1(scenario, params);
    if (method === 'eth_call') return ethCall(params);
    if (method === 'eth_getBlockByNumber') return rawBlock(blockNumber, []);
    throw new Error(`unexpected ${method}`);
  };
}

const tx = (over: Partial<SimTx> = {}): SimTx => ({
  from: FROM,
  to: TOKEN,
  data: '0xa9059cbb',
  value: 10n ** 18n,
  blockNumber: 500n,
  ...over,
});

const count = (seen: Seen[], method: string): number =>
  seen.filter((s) => s.method === method).length;

describe('createRpcBackend', () => {
  it('maps a successful simulation', async () => {
    const { ctx, seen } = scriptedCtx(nodeFor(OK));
    const sim = await createRpcBackend(ctx).simulate('ethereum', tx());
    expect(sim).toEqual({
      backend: 'rpc',
      status: 'success',
      revertData: null,
      gasUsed: 21_000n,
      blockNumber: 500n,
      degraded: false,
      logs: [{ address: TOKEN, topics: tokenLog.topics, data: tokenLog.data }],
      nativeTransfers: [{ from: FROM, to: TOKEN, value: 10n ** 18n }],
      balanceDiffs: [
        { token: TOKEN, diff: -100n },
        { token: NATIVE_ADDRESS, diff: -(10n ** 18n) },
      ],
    });
    expect(count(seen, 'eth_simulateV1')).toBe(2);
    expect(count(seen, 'eth_call')).toBe(2);
  });

  it('returns no balance diffs for a successful zero-value call such as approve', async () => {
    const approve: Scenario = { ...OK, logs: [], tokenPost: TOKEN_PRE, value: 0n };
    const { ctx } = scriptedCtx(nodeFor(approve));
    const sim = await createRpcBackend(ctx).simulate('ethereum', tx({ value: 0n }));
    expect(sim.status).toBe('success');
    expect(sim.balanceDiffs).toEqual([]);
  });

  it('maps a reverted simulation', async () => {
    const { ctx } = scriptedCtx(nodeFor(REVERTED));
    const sim = await createRpcBackend(ctx).simulate('ethereum', tx({ value: 0n }));
    expect(sim.status).toBe('reverted');
    expect(sim.revertData).toBe(REVERT_DATA);
    expect(sim.degraded).toBe(false);
    expect(sim.gasUsed).toBe(0x8d15n);
    expect(sim.balanceDiffs).toEqual([]);
  });

  it('keeps non-native logs of the polygon native transfer, such as LogTransfer', async () => {
    const logTransfer: RawLog = {
      address: POLYGON_LOG_TRANSFER,
      topics: [`0x${'e6'.repeat(32)}`, pad32(PSEUDO), pad32(FROM), pad32(TOKEN)],
      data: '0x',
    };
    const { ctx } = scriptedCtx(nodeFor({ ...OK, logs: [nativeLog, logTransfer] }), 'polygon');
    const sim = await createRpcBackend(ctx).simulate('polygon', tx());
    expect(sim.logs).toEqual([
      { address: POLYGON_LOG_TRANSFER, topics: logTransfer.topics, data: '0x' },
    ]);
    expect(sim.nativeTransfers).toHaveLength(1);
  });

  it('maps the native asset change to NATIVE_ADDRESS on polygon', async () => {
    const { ctx } = scriptedCtx(nodeFor(OK), 'polygon');
    const sim = await createRpcBackend(ctx).simulate('polygon', tx());
    expect(sim.balanceDiffs).toContainEqual({ token: NATIVE_ADDRESS, diff: -(10n ** 18n) });
  });

  it('passes the pinned block when no blockNumber is given', async () => {
    const { ctx, seen } = scriptedCtx(nodeFor(OK, 777n));
    const sim = await createRpcBackend(ctx).simulate('ethereum', tx({ blockNumber: undefined }));
    expect(sim.blockNumber).toBe(777n);
    expect(count(seen, 'eth_blockNumber')).toBe(0);
    const tags = seen.filter((s) => s.method === 'eth_simulateV1').map((s) => s.params[1]);
    expect(tags).toEqual([numberToHex(777n), numberToHex(777n)]);
  });
});

describe('degraded fallback', () => {
  function degradedNode(): Handler {
    return (method) => {
      if (method === 'eth_simulateV1') throw unsupportedError();
      if (method === 'eth_call') return '0x';
      if (method === 'eth_estimateGas') return '0x5208';
      throw new Error(`unexpected ${method}`);
    };
  }

  it('falls back to call + estimateGas when eth_simulateV1 is unsupported', async () => {
    const { ctx } = scriptedCtx(degradedNode());
    const sim = await createRpcBackend(ctx).simulate('ethereum', tx());
    expect(sim).toEqual({
      backend: 'rpc',
      status: 'success',
      revertData: null,
      gasUsed: 21_000n,
      blockNumber: 500n,
      degraded: true,
      logs: null,
      nativeTransfers: null,
      balanceDiffs: null,
    });
  });

  it('reports a revert in the degraded fallback', async () => {
    const handler: Handler = (method) => {
      if (method === 'eth_simulateV1') throw unsupportedError();
      if (method === 'eth_call') {
        throw new RpcRequestError({
          body: { method },
          url: 'https://h',
          error: { code: 3, message: 'execution reverted: Not enough!', data: REVERT_DATA },
        });
      }
      throw new Error(`unexpected ${method}`);
    };
    const { ctx } = scriptedCtx(handler);
    const sim = await createRpcBackend(ctx).simulate('ethereum', tx());
    expect(sim.status).toBe('reverted');
    expect(sim.revertData).toBe(REVERT_DATA);
    expect(sim.degraded).toBe(true);
    expect(sim.gasUsed).toBeNull();
  });

  it('remembers that a chain does not support simulation', async () => {
    const { ctx, seen } = scriptedCtx(degradedNode());
    const backend = createRpcBackend(ctx);
    await backend.simulate('ethereum', tx());
    const before = count(seen, 'eth_simulateV1');
    expect(before).toBe(1);
    const second = await backend.simulate('ethereum', tx());
    expect(second.degraded).toBe(true);
    expect(count(seen, 'eth_simulateV1')).toBe(before);
  });
});

describe('upstream failures', () => {
  it('does not degrade on other upstream errors (HTTP 500)', async () => {
    const { ctx, seen } = scriptedCtx((method) => {
      if (method === 'eth_simulateV1') {
        throw new HttpRequestError({ url: 'https://h/v2/KEY', status: 500, body: {} });
      }
      throw new Error(`unexpected ${method}`);
    });
    const failure = createRpcBackend(ctx).simulate('ethereum', tx());
    await expect(failure).rejects.toMatchObject({ code: 'UPSTREAM_ERROR', retryable: true });
    expect(count(seen, 'eth_call')).toBe(0);
  });

  it('does not treat the -32600 log-range text as unsupported', async () => {
    const { ctx, seen } = scriptedCtx((method) => {
      if (method === 'eth_simulateV1') throw unsupportedError(LOG_RANGE);
      throw new Error(`unexpected ${method}`);
    });
    const backend = createRpcBackend(ctx);
    await expect(backend.simulate('ethereum', tx())).rejects.toBeInstanceOf(AppError);
    await expect(backend.simulate('ethereum', tx())).rejects.toMatchObject({
      code: 'UPSTREAM_ERROR',
    });
    // No "unsupported" verdict was cached: the second call asked the node again.
    expect(count(seen, 'eth_simulateV1')).toBe(2);
    expect(count(seen, 'eth_estimateGas')).toBe(0);
  });

  it('reports a block the provider cannot serve', async () => {
    const { ctx } = scriptedCtx((method) => {
      if (method === 'eth_simulateV1') {
        throw rpcError(-32000, 'header not found');
      }
      throw new Error(`unexpected ${method}`);
    });
    await expect(createRpcBackend(ctx).simulate('ethereum', tx())).rejects.toMatchObject({
      code: 'UPSTREAM_ERROR',
      message: 'The RPC provider cannot serve state at block 500.',
    });
  });
});

describe('isSimulateUnsupported', () => {
  it('is true for JSON-RPC -32601', () => {
    expect(
      isSimulateUnsupported(rpcError(-32601, 'the method eth_simulateV1 does not exist')),
    ).toBe(true);
  });
  it('is true for the Alchemy -32600 texts, through the viem error chain', () => {
    expect(isSimulateUnsupported(new InvalidRequestRpcError(unsupportedError()))).toBe(true);
    expect(isSimulateUnsupported(new InvalidRequestRpcError(unsupportedError(FREE_TIER)))).toBe(
      true,
    );
    expect(isSimulateUnsupported({ code: -32600, message: UNSUPPORTED })).toBe(true);
    expect(isSimulateUnsupported({ code: -32600, details: FREE_TIER })).toBe(true);
  });
  it('is false for the eth_getLogs range error, which also uses -32600', () => {
    expect(isSimulateUnsupported(new InvalidRequestRpcError(unsupportedError(LOG_RANGE)))).toBe(
      false,
    );
    expect(isSimulateUnsupported({ code: -32600, message: LOG_RANGE })).toBe(false);
  });
  it('is false for other errors', () => {
    expect(isSimulateUnsupported(new HttpRequestError({ url: 'https://h', status: 500 }))).toBe(
      false,
    );
    expect(isSimulateUnsupported(rpcError(-32000, UNSUPPORTED))).toBe(false);
    expect(isSimulateUnsupported(new Error(UNSUPPORTED))).toBe(false);
    expect(isSimulateUnsupported(undefined)).toBe(false);
  });
});
