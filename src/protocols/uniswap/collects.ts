import {
  type Address,
  BaseError,
  ContractFunctionRevertedError,
  decodeAbiParameters,
  decodeFunctionResult,
  ExecutionRevertedError,
  encodeFunctionData,
  type Hex,
  HttpRequestError,
  type PublicClient,
  RpcRequestError,
  TimeoutError,
} from 'viem';
import type { ChainId } from '../../chains.js';
import type { PinnedBlock } from '../../lib/blocks.js';
import { AppError, toAppError } from '../../lib/errors.js';
import { positionManagerAbi } from './abis.js';
import { UNISWAP_V3 } from './addresses.js';

/** Most collects simulated in one eth_call. */
export const COLLECT_CHUNK_SIZE = 25;

const MAX_UINT128 = 2n ** 128n - 1n;

/** What a simulated collect pays out as [amount0, amount1]; null when the collect reverted. */
export type Fees = readonly [bigint, bigint] | null;

interface CollectTarget {
  client: PublicClient;
  chain: ChainId;
  owner: Address;
  block: PinnedBlock;
}

const isTransportFailure = (e: unknown): boolean =>
  e instanceof TimeoutError ||
  e instanceof HttpRequestError ||
  (e instanceof RpcRequestError && e.status !== undefined);

const isRevert = (e: unknown): boolean =>
  e instanceof ExecutionRevertedError || e instanceof ContractFunctionRevertedError;

/**
 * True when an eth_call failed because its execution reverted (viem maps JSON-RPC code 3 and
 * "execution reverted" answers to ExecutionRevertedError), not because the request failed: a
 * timeout, HTTP error or non-2xx JSON-RPC answer anywhere in the cause chain is a transport failure.
 */
export function isExecutionRevert(e: unknown): boolean {
  if (!(e instanceof BaseError)) return false;
  return e.walk(isTransportFailure) === null && e.walk(isRevert) !== null;
}

function unreadable(chain: ChainId): AppError {
  return new AppError('UPSTREAM_ERROR', `Uniswap v3 unclaimed fees on ${chain} could not be read`);
}

const collectData = (owner: Address, tokenId: bigint): Hex =>
  encodeFunctionData({
    abi: positionManagerAbi,
    functionName: 'collect',
    args: [{ tokenId, recipient: owner, amount0Max: MAX_UINT128, amount1Max: MAX_UINT128 }],
  });

async function call(target: CollectTarget, data: Hex): Promise<Hex> {
  const { data: returned } = await target.client.call({
    account: target.owner,
    to: UNISWAP_V3[target.chain].positionManager,
    data,
    blockNumber: target.block.number,
  });
  if (!returned) throw unreadable(target.chain);
  return returned;
}

/** Fees of every position of `tokenIds`, from one call to the position manager's own multicall. */
async function collectAll(target: CollectTarget, tokenIds: readonly bigint[]): Promise<Fees[]> {
  const calls = tokenIds.map((tokenId) => collectData(target.owner, tokenId));
  const returned = await call(
    target,
    encodeFunctionData({ abi: positionManagerAbi, functionName: 'multicall', args: [calls] }),
  );
  const results = decodeFunctionResult({
    abi: positionManagerAbi,
    functionName: 'multicall',
    data: returned,
  });
  if (results.length !== tokenIds.length) throw unreadable(target.chain);
  return results.map((r: Hex) =>
    decodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }], r),
  );
}

/** Fees of one position; null when its own collect reverts. */
async function collectOne(target: CollectTarget, tokenId: bigint): Promise<Fees> {
  try {
    const returned = await call(target, collectData(target.owner, tokenId));
    return decodeFunctionResult({
      abi: positionManagerAbi,
      functionName: 'collect',
      data: returned,
    });
  } catch (e) {
    if (isExecutionRevert(e)) return null;
    throw toAppError(e);
  }
}

/** One chunk; when the batched call reverts, each position is simulated on its own. */
async function collectChunk(target: CollectTarget, tokenIds: readonly bigint[]): Promise<Fees[]> {
  try {
    return await collectAll(target, tokenIds);
  } catch (e) {
    if (!isExecutionRevert(e)) throw toAppError(e);
    return Promise.all(tokenIds.map((tokenId) => collectOne(target, tokenId)));
  }
}

const chunksOf = (ids: readonly bigint[]): bigint[][] =>
  Array.from({ length: Math.ceil(ids.length / COLLECT_CHUNK_SIZE) }, (_, i) =>
    ids.slice(i * COLLECT_CHUNK_SIZE, (i + 1) * COLLECT_CHUNK_SIZE),
  );

/**
 * Unclaimed fees of each token id, in order: eth_calls from the owner to the position manager's own
 * `multicall` (which keeps msg.sender, unlike Multicall3, and so passes collect's authorization
 * check), at most COLLECT_CHUNK_SIZE collects each, at the pinned block. The state change is only
 * simulated. A chunk that reverts (paused or blacklisting token, gas cap) is retried one collect per
 * position, and a position whose own collect reverts gets null. Transport failures (HTTP, timeout,
 * network) throw the matching UPSTREAM_* AppError.
 */
export async function simulateCollects(
  client: PublicClient,
  chain: ChainId,
  owner: Address,
  tokenIds: readonly bigint[],
  block: PinnedBlock,
): Promise<Fees[]> {
  const target = { client, chain, owner, block };
  const chunks = await Promise.all(chunksOf(tokenIds).map((ids) => collectChunk(target, ids)));
  return chunks.flat();
}
