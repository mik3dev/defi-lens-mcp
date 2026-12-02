import type { Hash } from 'viem';
import type { ChainId } from '../../src/chains.js';

export type ReplayKind = 'swap' | 'supply' | 'approve' | 'reverted';

export interface ReplayTransaction {
  kind: ReplayKind;
  chain: ChainId;
  hash: Hash;
  /** Block and index at selection time, for the record; the test reads both from the receipt. */
  block: number;
  index: number;
  /** Why this transaction is safe to replay against the parent block's state. */
  why: string;
}

/** Mined transactions replayed on top of their parent block (see test/live/simulation-replay.test.ts). */
export const REPLAY_TRANSACTIONS: readonly ReplayTransaction[] = [
  {
    kind: 'swap',
    chain: 'ethereum',
    hash: '0xb81b5195f26097839382140b2c64590282c6963e002c162fac837102123ac5ee',
    block: 26343524,
    index: 245,
    why: 'Uniswap SwapRouter02 exactInputSingle from an EOA, value 0 (token to token). Checked all 245 earlier txs in the block: none logged from the pool (0x41a561...) and none has the sender in a log topic.',
  },
  {
    kind: 'swap',
    chain: 'ethereum',
    hash: '0x416e84cce08872e79287d77fdc4cc6b033ceb1634cc8012d2512bd30b2b9797f',
    block: 26343530,
    index: 213,
    why: 'ETH-in exact-input swap: SwapRouter02 exactInputSingle from an EOA with value 264551780745993 wei, so the native diff is non-zero. No ETH returns to the sender (single exact-input hop, no refund or unwrap); the suite expects the native diff to be -value, so txs that return ETH via internal calls are out of its scope. Checked all 213 earlier txs: none logged from the pool (0x4e68cc...) and none has the sender in a log topic.',
  },
  {
    kind: 'supply',
    chain: 'ethereum',
    hash: '0x9977aa290083a9692dbec1f91a96663ff364723b1669342ec9bd347abeb3510b',
    block: 26343512,
    index: 208,
    why: 'Aave V3 Pool.supply from an EOA whose aToken balance was 0 at the parent block (aTokens rebase, so a prior balance accrues interest between the two balance reads). Checked all 208 earlier txs: none logged from the Pool or the aToken, none has the sender in a log topic.',
  },
  {
    kind: 'approve',
    chain: 'ethereum',
    hash: '0xecb073dca577d9513e4b6b5d10b11ffda80ee55f47b0911049d32ed81f5cd78d',
    block: 26343542,
    index: 51,
    why: 'ERC-20 approve from an EOA, one Approval event, no other event. Checked all 51 earlier txs: none has the sender in a log topic.',
  },
  {
    kind: 'reverted',
    chain: 'ethereum',
    hash: '0x47df8edb12ee130f37e2dbf6e24e7b524eba54d705883c2266eaad5ac38de66b',
    block: 26343540,
    index: 51,
    why: 'ERC-20 transfer that reverted on chain (receipt status 0, no logs). Checked all 51 earlier txs: none has the sender in a log topic, so its balance was untouched.',
  },
  {
    kind: 'swap',
    chain: 'base',
    hash: '0x1ac7545cc52cf57381d7672cb002fc2d830e7e89cc9b12cc074a8c4332d58cc3',
    block: 64987394,
    index: 4,
    why: 'Uniswap SwapRouter02 exactInputSingle on Base from an EOA, value 0. Checked all 4 earlier txs: none logged from the pool (0xb73508...) and none has the sender in a log topic.',
  },
];
