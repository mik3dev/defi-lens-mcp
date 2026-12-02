import type { Address, Hex } from 'viem';
import type { ChainId } from '../../chains.js';

export type AbiSource = 'builtin' | 'sourcify' | 'etherscan' | 'signature-db';

/** Transaction to simulate; state is the one after `blockNumber` (latest when omitted). */
export interface SimTx {
  from: Address;
  to: Address;
  data: Hex;
  value: bigint;
  gas?: bigint;
  blockNumber?: bigint;
}

export interface SimLog {
  address: Address;
  topics: Hex[];
  data: Hex;
}

export interface NativeTransfer {
  from: Address;
  to: Address;
  value: bigint;
}

export interface BalanceDiff {
  token: Address;
  diff: bigint;
}

export interface NormalizedSim {
  backend: 'rpc' | 'tenderly';
  status: 'success' | 'reverted';
  revertData: Hex | null;
  gasUsed: bigint | null;
  blockNumber: bigint;
  degraded: boolean;
  /** null when degraded */
  logs: SimLog[] | null;
  /** null when degraded */
  nativeTransfers: NativeTransfer[] | null;
  /** Diffs for tx.from; native is NATIVE_ADDRESS; non-zero only, sorted by token; null when degraded */
  balanceDiffs: BalanceDiff[] | null;
}

export interface SimulationBackend {
  readonly name: 'rpc' | 'tenderly';
  simulate(chain: ChainId, tx: SimTx): Promise<NormalizedSim>;
}
