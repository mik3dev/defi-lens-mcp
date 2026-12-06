import {
  type Address,
  CallExecutionError,
  ContractFunctionRevertedError,
  ExecutionRevertedError,
  encodeAbiParameters,
  encodeFunctionResult,
  type Hex,
  HttpRequestError,
  type PublicClient,
  RpcRequestError,
  SocketClosedError,
  TimeoutError,
} from 'viem';
import { afterEach, describe, expect, it } from 'vitest';
import { getClient } from '../../../../src/chains.js';
import type { PinnedBlock } from '../../../../src/lib/blocks.js';
import { AppError } from '../../../../src/lib/errors.js';
import { isExecutionRevert } from '../../../../src/lib/multicall.js';
import { positionManagerAbi } from '../../../../src/protocols/uniswap/abis.js';
import { UNISWAP_V3 } from '../../../../src/protocols/uniswap/addresses.js';
import {
  COLLECT_CHUNK_SIZE,
  simulateCollects,
} from '../../../../src/protocols/uniswap/collects.js';
import { testContext } from '../../../helpers/context.js';
import { type FakeChain, startFakeChain } from '../../../helpers/fake-chain.js';
import {
  collectCall,
  collectMulticall,
  fakePositionManager,
} from '../../../helpers/position-fake.js';

const BLOCK: PinnedBlock = { number: 21_000_000n, timestamp: 1_700_000_000n };
const OWNER: Address = '0x2222222222222222222222222222222222222222';
const PM = UNISWAP_V3.ethereum.positionManager;
const URL = 'http://127.0.0.1:1';
const fees = (id: bigint): readonly [bigint, bigint] => [id * 100n, id * 7n];
const ids = (count: number): bigint[] => Array.from({ length: count }, (_, i) => BigInt(count - i));

let chain: FakeChain | undefined;
afterEach(async () => {
  await chain?.stop();
  chain = undefined;
});

async function fakeClient(revertsOf?: (id: bigint) => boolean, failHttp = false) {
  const fake = fakePositionManager({
    balance: 0n,
    tokenIdAt: () => 0n,
    positionOf: () => ({ tickLower: 0, tickUpper: 0, liquidity: 0n }),
    feesOf: fees,
    ...(revertsOf ? { revertsOf } : {}),
  });
  chain = await startFakeChain({
    blockNumber: BLOCK.number,
    contracts: {},
    direct: ({ data }) => {
      if (failHttp) throw new Error('upstream down');
      return fake.direct(data);
    },
  });
  return getClient(testContext({ ethereum: chain.rpcUrl }), 'ethereum');
}

const simulate = (client: PublicClient, tokenIds: readonly bigint[]) =>
  simulateCollects(client, 'ethereum', OWNER, tokenIds, BLOCK);

/** A client whose eth_call throws what `fail` returns for each calldata. */
function stubClient(fail: (data: string) => Error): PublicClient {
  const call = async ({ data }: { data: string }) => {
    throw fail(data);
  };
  return { call } as unknown as PublicClient;
}

const revertError = () =>
  new CallExecutionError(
    new ExecutionRevertedError({
      cause: new RpcRequestError({
        body: {},
        error: { code: 3, message: 'execution reverted' },
        url: URL,
      }),
    }),
    {},
  );

/** Return data of a position manager multicall with `count` zero-fee results. */
const collectMulticallResult = (count: number): Hex =>
  encodeFunctionResult({
    abi: positionManagerAbi,
    functionName: 'multicall',
    result: Array.from({ length: count }, () =>
      encodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }], [0n, 0n]),
    ),
  });

const timeoutError = () => new CallExecutionError(new TimeoutError({ body: {}, url: URL }), {});

describe('isExecutionRevert', () => {
  it('is true for an eth_call that reverted', () => {
    expect(isExecutionRevert(revertError())).toBe(true);
    const reverted = new ContractFunctionRevertedError({
      abi: positionManagerAbi,
      functionName: 'collect',
    });
    expect(isExecutionRevert(reverted)).toBe(true);
  });

  it('is false for transport failures, even when their text mentions a revert', () => {
    expect(isExecutionRevert(timeoutError())).toBe(false);
    const http = new HttpRequestError({ url: URL, status: 500, details: 'execution reverted' });
    expect(isExecutionRevert(new ExecutionRevertedError({ cause: http }))).toBe(false);
    const status = new RpcRequestError({
      body: {},
      error: { code: 3, message: 'execution reverted' },
      status: 503,
      url: URL,
    });
    expect(isExecutionRevert(new ExecutionRevertedError({ cause: status }))).toBe(false);
    // Phase 4 finding 4: the one transport set success() also uses, so a socket failure counts too.
    const socket = new SocketClosedError({ url: URL });
    expect(isExecutionRevert(new ExecutionRevertedError({ cause: socket }))).toBe(false);
  });

  it('is false for errors that are not viem errors', () => {
    expect(isExecutionRevert(new Error('execution reverted'))).toBe(false);
    expect(isExecutionRevert(new AppError('UPSTREAM_ERROR', 'x'))).toBe(false);
    expect(isExecutionRevert('execution reverted')).toBe(false);
  });
});

describe('simulateCollects', () => {
  it('reads every fee from one multicall as the owner at the pinned block', async () => {
    const client = await fakeClient();
    expect(await simulate(client, [2n, 1n])).toEqual([fees(2n), fees(1n)]);
    const calls = chain?.directCalls ?? [];
    expect(calls.map((c) => [c.from?.toLowerCase(), c.to.toLowerCase(), c.data])).toEqual([
      [OWNER.toLowerCase(), PM.toLowerCase(), collectMulticall(OWNER, [2n, 1n])],
    ]);
    expect(chain?.callBlocks).toEqual([BLOCK.number]);
  });

  it(`sends at most ${COLLECT_CHUNK_SIZE} collects per call`, async () => {
    const client = await fakeClient();
    const tokenIds = ids(60);
    expect(await simulate(client, tokenIds)).toEqual(tokenIds.map(fees));
    expect(COLLECT_CHUNK_SIZE).toBe(25);
    expect(chain?.directCalls.map((c) => c.data).sort()).toEqual(
      [
        collectMulticall(OWNER, tokenIds.slice(0, 25)),
        collectMulticall(OWNER, tokenIds.slice(25, 50)),
        collectMulticall(OWNER, tokenIds.slice(50)),
      ].sort(),
    );
  });

  it('falls back to one collect per position of a reverting chunk; a reverting one is null', async () => {
    const client = await fakeClient((id) => id === 27n);
    const tokenIds = ids(30);
    const result = await simulate(client, tokenIds);
    expect(result).toEqual(tokenIds.map((id) => (id === 27n ? null : fees(id))));
    const collectSelector = collectCall(OWNER, 0n).slice(0, 10);
    const singles = chain?.directCalls.filter((c) => c.data.startsWith(collectSelector));
    expect(singles?.map((c) => c.data).sort()).toEqual(
      tokenIds
        .slice(0, 25)
        .map((id) => collectCall(OWNER, id))
        .sort(),
    );
    expect(singles?.every((c) => c.from?.toLowerCase() === OWNER.toLowerCase())).toBe(true);
    expect(chain?.directCalls).toHaveLength(2 + 25);
    expect(chain?.callBlocks.every((b) => b === BLOCK.number)).toBe(true);
  });

  it('passes an HTTP failure through as a retryable UPSTREAM_ERROR without falling back', async () => {
    const client = await fakeClient(undefined, true);
    await expect(simulate(client, [1n])).rejects.toMatchObject({
      code: 'UPSTREAM_ERROR',
      retryable: true,
    });
    const data = chain?.directCalls.map((c) => c.data) ?? [];
    expect(data.length).toBeGreaterThan(0);
    expect(data.every((d) => d === collectMulticall(OWNER, [1n]))).toBe(true);
  });

  it('passes a JSON-RPC error that is not a revert through as UPSTREAM_ERROR', async () => {
    chain = await startFakeChain({
      blockNumber: BLOCK.number,
      contracts: {},
      direct: () => ({ error: { code: -32601, message: 'method not found' } }),
    });
    const client = getClient(testContext({ ethereum: chain.rpcUrl }), 'ethereum');
    await expect(simulate(client, [1n])).rejects.toMatchObject({
      code: 'UPSTREAM_ERROR',
      retryable: false,
    });
    expect(chain.directCalls).toHaveLength(1);
  });

  it.each([
    ['empty return data', '0x'],
    ['a result count that does not match', collectMulticallResult(2)],
    // Phase 3 finding 4: undecodable data surfaced viem's decode message instead of the fixed one.
    ['return data that does not decode as multicall', '0x1234'],
    [
      'a multicall item that does not decode as two amounts',
      encodeAbiParameters([{ type: 'bytes[]' }], [['0x1234']]),
    ],
  ] as const)('fails with UPSTREAM_ERROR on %s', async (_, reply) => {
    chain = await startFakeChain({ blockNumber: BLOCK.number, contracts: {}, direct: () => reply });
    const client = getClient(testContext({ ethereum: chain.rpcUrl }), 'ethereum');
    await expect(simulate(client, [1n])).rejects.toMatchObject({
      code: 'UPSTREAM_ERROR',
      message: 'Uniswap v3 unclaimed fees on ethereum could not be read',
    });
  });

  it('passes a timeout through as a retryable UPSTREAM_TIMEOUT', async () => {
    await expect(simulate(stubClient(timeoutError), [1n])).rejects.toMatchObject({
      code: 'UPSTREAM_TIMEOUT',
      retryable: true,
    });
  });

  it('passes a timeout of a fallback collect through as UPSTREAM_TIMEOUT', async () => {
    const multicall = collectMulticall(OWNER, [1n]);
    const client = stubClient((data) => (data === multicall ? revertError() : timeoutError()));
    await expect(simulate(client, [1n])).rejects.toMatchObject({
      code: 'UPSTREAM_TIMEOUT',
      retryable: true,
    });
  });
});
