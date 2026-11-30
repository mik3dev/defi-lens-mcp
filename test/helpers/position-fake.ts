import {
  type Address,
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionData,
  encodeFunctionResult,
  type Hex,
} from 'viem';
import { positionManagerAbi } from '../../src/protocols/uniswap/abis.js';
import type { DirectReply, FakeContract } from './fake-chain.js';
import { USDC, WETH } from './uniswap-fake.js';

export interface FakePosition {
  tickLower: number;
  tickUpper: number;
  liquidity: bigint;
  owed0?: bigint;
  owed1?: bigint;
  token0?: Address;
  token1?: Address;
  fee?: number;
}

export interface FakePositionManager {
  contract: FakeContract;
  /** Index of every tokenOfOwnerByIndex call, in order. */
  indices: bigint[];
  /**
   * Answers direct eth_calls (not Multicall3) to the position manager: its own multicall of collect
   * calls, or a single collect. A collect of a token in `revertsOf` reverts, and so does any
   * multicall that contains one.
   */
  direct: (data: Hex) => DirectReply;
}

/** JSON-RPC error of an eth_call whose execution reverted, as anvil and geth report it. */
export const EXECUTION_REVERTED = {
  error: { code: 3, message: 'execution reverted', data: '0x' as Hex },
} as const;

const tokenIdOfCollect = (call: Hex): bigint => {
  const { args } = decodeFunctionData({ abi: positionManagerAbi, data: call });
  return ((args?.[0] ?? {}) as { tokenId: bigint }).tokenId;
};

/**
 * A position manager owning `balance` NFTs: index i is token `tokenIdAt(i)`, described by
 * `positionOf`; a simulated collect returns `feesOf(tokenId)`, or reverts when `revertsOf(tokenId)`.
 */
export function fakePositionManager(opts: {
  balance: bigint;
  tokenIdAt: (index: bigint) => bigint;
  positionOf: (tokenId: bigint) => FakePosition;
  feesOf?: (tokenId: bigint) => readonly [bigint, bigint];
  revertsOf?: (tokenId: bigint) => boolean;
}): FakePositionManager {
  const indices: bigint[] = [];
  const respond = (callData: Hex): Hex | undefined => {
    const { functionName, args } = decodeFunctionData({ abi: positionManagerAbi, data: callData });
    if (functionName === 'balanceOf') {
      return encodeFunctionResult({ abi: positionManagerAbi, functionName, result: opts.balance });
    }
    if (functionName === 'tokenOfOwnerByIndex') {
      const index = args[1] as bigint;
      indices.push(index);
      return encodeFunctionResult({
        abi: positionManagerAbi,
        functionName,
        result: opts.tokenIdAt(index),
      });
    }
    if (functionName !== 'positions') return undefined;
    const p = opts.positionOf(args[0] as bigint);
    return encodeFunctionResult({
      abi: positionManagerAbi,
      functionName,
      result: [
        0n,
        '0x0000000000000000000000000000000000000000',
        p.token0 ?? USDC,
        p.token1 ?? WETH,
        p.fee ?? 500,
        p.tickLower,
        p.tickUpper,
        p.liquidity,
        0n,
        0n,
        p.owed0 ?? 0n,
        p.owed1 ?? 0n,
      ],
    });
  };
  const fees = (tokenId: bigint): readonly [bigint, bigint] => opts.feesOf?.(tokenId) ?? [0n, 0n];
  const reverts = (tokenId: bigint): boolean => opts.revertsOf?.(tokenId) ?? false;
  const direct = (data: Hex): DirectReply => {
    const { functionName, args } = decodeFunctionData({ abi: positionManagerAbi, data });
    if (functionName === 'collect') {
      const tokenId = tokenIdOfCollect(data);
      if (reverts(tokenId)) return EXECUTION_REVERTED;
      return encodeFunctionResult({ abi: positionManagerAbi, functionName, result: fees(tokenId) });
    }
    const ids = ((args?.[0] ?? []) as readonly Hex[]).map(tokenIdOfCollect);
    if (ids.some(reverts)) return EXECUTION_REVERTED;
    const results = ids.map((id) =>
      encodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }], fees(id)),
    );
    return encodeFunctionResult({
      abi: positionManagerAbi,
      functionName: 'multicall',
      result: results,
    });
  };
  return { contract: { respond }, indices, direct };
}

const MAX_UINT128 = 2n ** 128n - 1n;

/** Calldata of one `collect` of everything owed on `tokenId`, paid to `owner`. */
export function collectCall(owner: Address, tokenId: bigint): Hex {
  return encodeFunctionData({
    abi: positionManagerAbi,
    functionName: 'collect',
    args: [{ tokenId, recipient: owner, amount0Max: MAX_UINT128, amount1Max: MAX_UINT128 }],
  });
}

/** Calldata of the position manager's `multicall` of one collect per token id. */
export function collectMulticall(owner: Address, tokenIds: readonly bigint[]): Hex {
  const data = tokenIds.map((tokenId) => collectCall(owner, tokenId));
  return encodeFunctionData({ abi: positionManagerAbi, functionName: 'multicall', args: [data] });
}
