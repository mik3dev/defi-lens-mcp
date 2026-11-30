import {
  type Address,
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionData,
  encodeFunctionResult,
  type Hex,
} from 'viem';
import { positionManagerAbi } from '../../src/protocols/uniswap/abis.js';
import type { FakeContract } from './fake-chain.js';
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
  /** Answers the position manager's own multicall of collect calls (eth_call, not Multicall3). */
  direct: (data: Hex) => Hex;
}

/**
 * A position manager owning `balance` NFTs: index i is token `tokenIdAt(i)`, described by
 * `positionOf`; a simulated collect returns `feesOf(tokenId)`.
 */
export function fakePositionManager(opts: {
  balance: bigint;
  tokenIdAt: (index: bigint) => bigint;
  positionOf: (tokenId: bigint) => FakePosition;
  feesOf?: (tokenId: bigint) => readonly [bigint, bigint];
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
  const direct = (data: Hex): Hex => {
    const { args } = decodeFunctionData({ abi: positionManagerAbi, data });
    const calls = (args?.[0] ?? []) as readonly Hex[];
    const results = calls.map((call) => {
      const { args: collectArgs } = decodeFunctionData({ abi: positionManagerAbi, data: call });
      const { tokenId } = (collectArgs?.[0] ?? {}) as { tokenId: bigint };
      const [a0, a1] = opts.feesOf?.(tokenId) ?? [0n, 0n];
      return encodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }], [a0, a1]);
    });
    return encodeFunctionResult({
      abi: positionManagerAbi,
      functionName: 'multicall',
      result: results,
    });
  };
  return { contract: { respond }, indices, direct };
}

/** Calldata of the position manager's `multicall` of one collect per token id. */
export function collectMulticall(owner: Address, tokenIds: readonly bigint[]): Hex {
  const max = 2n ** 128n - 1n;
  const data = tokenIds.map((tokenId) =>
    encodeFunctionData({
      abi: positionManagerAbi,
      functionName: 'collect',
      args: [{ tokenId, recipient: owner, amount0Max: max, amount1Max: max }],
    }),
  );
  return encodeFunctionData({ abi: positionManagerAbi, functionName: 'multicall', args: [data] });
}
