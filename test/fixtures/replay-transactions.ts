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
  /** Tenderly adds the OP-stack L1 data fee as a native asset change on this chain (known deviation). */
  tenderlyL1FeeDeviation?: true;
}

const FIRST_TOUCH =
  'no earlier transaction in its block emitted from the same pools or reserves or touched the sender';

/** Mined transactions replayed on top of their parent block (see test/live/simulation-replay.test.ts). */
export const REPLAY_TRANSACTIONS: readonly ReplayTransaction[] = [
  {
    kind: 'swap',
    chain: 'ethereum',
    hash: '0xb81b5195f26097839382140b2c64590282c6963e002c162fac837102123ac5ee',
    block: 26343524,
    index: 245,
    why: `Uniswap SwapRouter02 exactInputSingle from an EOA, value 0 (token to token); ${FIRST_TOUCH}.`,
  },
  {
    kind: 'supply',
    chain: 'ethereum',
    hash: '0x9977aa290083a9692dbec1f91a96663ff364723b1669342ec9bd347abeb3510b',
    block: 26343512,
    index: 208,
    why: `Aave V3 Pool.supply from an EOA with a zero aToken balance before it (aTokens rebase, so a prior balance accrues interest between the two balance reads); ${FIRST_TOUCH}.`,
  },
  {
    kind: 'approve',
    chain: 'ethereum',
    hash: '0xecb073dca577d9513e4b6b5d10b11ffda80ee55f47b0911049d32ed81f5cd78d',
    block: 26343542,
    index: 51,
    why: `ERC-20 approve from an EOA, one Approval event; ${FIRST_TOUCH}.`,
  },
  {
    kind: 'reverted',
    chain: 'ethereum',
    hash: '0x47df8edb12ee130f37e2dbf6e24e7b524eba54d705883c2266eaad5ac38de66b',
    block: 26343540,
    index: 51,
    why: `ERC-20 transfer that reverted on chain (receipt status 0); ${FIRST_TOUCH}.`,
  },
  {
    kind: 'swap',
    chain: 'base',
    hash: '0x1ac7545cc52cf57381d7672cb002fc2d830e7e89cc9b12cc074a8c4332d58cc3',
    block: 64987394,
    index: 4,
    tenderlyL1FeeDeviation: true,
    why: `Uniswap SwapRouter02 exactInputSingle on Base from an EOA, value 0; ${FIRST_TOUCH}.`,
  },
];
