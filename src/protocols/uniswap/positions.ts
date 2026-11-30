import {
  type Address,
  decodeAbiParameters,
  decodeFunctionResult,
  encodeFunctionData,
  getAddress,
  type Hex,
  isAddress,
  isAddressEqual,
  type PublicClient,
  zeroAddress,
} from 'viem';
import { type ChainId, getClient } from '../../chains.js';
import type { AppContext } from '../../context.js';
import type { PinnedBlock } from '../../lib/blocks.js';
import { AppError, toAppError } from '../../lib/errors.js';
import { isBigint, isNumber, isString, type Outcome, success } from '../../lib/multicall.js';
import { readTokens, type TokenInfo } from '../erc20/tokens.js';
import { positionManagerAbi, uniswapV3FactoryAbi, uniswapV3PoolAbi } from './abis.js';
import { UNISWAP_V3 } from './addresses.js';
import { getAmountsForLiquidity, getSqrtRatioAtTick, isInRange } from './math.js';

/** Most NFTs scanned per call, newest first; older ones are left unscanned and reported as truncation. */
export const POSITION_SCAN_CAP = 200;

const MAX_UINT128 = 2n ** 128n - 1n;

export interface UniPosition {
  tokenId: bigint;
  pool: Address;
  token0: TokenInfo;
  token1: TokenInfo;
  feeTier: number;
  tickLower: number;
  tickUpper: number;
  currentTick: number;
  /** slot0.sqrtPriceX96 of the pool at the pinned block. */
  sqrtPriceX96: bigint;
  liquidity: bigint;
  inRange: boolean;
  amount0: bigint;
  amount1: bigint;
  /** Unclaimed fees, as a simulated `collect` returns them (accrued fees plus tokens owed). */
  fees0: bigint;
  fees1: bigint;
}

export interface PositionsResult {
  positions: UniPosition[];
  /** Position NFTs the owner holds. */
  totalNfts: number;
  /** NFTs read, newest first: min(totalNfts, POSITION_SCAN_CAP). */
  scanned: number;
  /** Scanned NFTs that passed the closed-position filter, before the maxPositions cut. */
  matched: number;
  /** Kept NFTs dropped because token0 or token1 is not a readable ERC-20. */
  skippedUnreadable: number;
  /** NFTs were left unscanned, or more positions matched than maxPositions. */
  truncated: boolean;
}

export interface PositionOptions {
  includeClosed: boolean;
  maxPositions: number;
}

interface RawPosition {
  tokenId: bigint;
  token0: Address;
  token1: Address;
  fee: number;
  tickLower: number;
  tickUpper: number;
  liquidity: bigint;
  owed0: bigint;
  owed1: bigint;
}

interface PoolSnapshot {
  pool: Address;
  sqrtPriceX96: bigint;
  tick: number;
}

/** positions(tokenId): [nonce, operator, token0, token1, fee, tickLower, tickUpper, liquidity, _, _, owed0, owed1]. */
const isPositionRow = (v: unknown): v is readonly unknown[] =>
  Array.isArray(v) &&
  v.length === 12 &&
  isString(v[2]) &&
  isAddress(v[2]) &&
  isString(v[3]) &&
  isAddress(v[3]) &&
  isNumber(v[4]) &&
  isNumber(v[5]) &&
  isNumber(v[6]) &&
  isBigint(v[7]) &&
  isBigint(v[10]) &&
  isBigint(v[11]);

const isSlot0 = (v: unknown): v is readonly [bigint, number, ...unknown[]] =>
  Array.isArray(v) && isBigint(v[0]) && isNumber(v[1]);

function unreadable(chain: ChainId, what: string): AppError {
  return new AppError('UPSTREAM_ERROR', `Uniswap v3 ${what} on ${chain} could not be read`);
}

type MulticallContracts = Parameters<PublicClient['multicall']>[0]['contracts'];

async function multicall(
  client: PublicClient,
  block: PinnedBlock,
  contracts: MulticallContracts,
): Promise<readonly Outcome[]> {
  return (await client.multicall({
    allowFailure: true,
    blockNumber: block.number,
    contracts,
  })) as readonly Outcome[];
}

async function readBalance(
  client: PublicClient,
  chain: ChainId,
  owner: Address,
  block: PinnedBlock,
): Promise<number> {
  const [outcome] = await multicall(client, block, [
    {
      address: UNISWAP_V3[chain].positionManager,
      abi: positionManagerAbi,
      functionName: 'balanceOf',
      args: [owner],
    },
  ]);
  const balance = success(outcome, isBigint);
  if (balance === undefined) throw unreadable(chain, 'position count');
  return Number(balance);
}

/** Token ids at indices total-1 … total-count (newest first). */
async function readTokenIds(
  client: PublicClient,
  chain: ChainId,
  owner: Address,
  total: number,
  count: number,
  block: PinnedBlock,
): Promise<bigint[]> {
  const outcomes = await multicall(
    client,
    block,
    Array.from({ length: count }, (_, i) => ({
      address: UNISWAP_V3[chain].positionManager,
      abi: positionManagerAbi,
      functionName: 'tokenOfOwnerByIndex',
      args: [owner, BigInt(total - 1 - i)],
    })),
  );
  return outcomes.map((outcome, i) => {
    const id = success(outcome, isBigint);
    if (id === undefined) throw unreadable(chain, `position at index ${total - 1 - i}`);
    return id;
  });
}

async function readRawPositions(
  client: PublicClient,
  chain: ChainId,
  tokenIds: readonly bigint[],
  block: PinnedBlock,
): Promise<RawPosition[]> {
  const outcomes = await multicall(
    client,
    block,
    tokenIds.map((tokenId) => ({
      address: UNISWAP_V3[chain].positionManager,
      abi: positionManagerAbi,
      functionName: 'positions',
      args: [tokenId],
    })),
  );
  return tokenIds.map((tokenId, i) => {
    const row = success(outcomes[i], isPositionRow);
    if (!row) throw unreadable(chain, `position ${tokenId}`);
    return {
      tokenId,
      token0: getAddress(row[2] as string),
      token1: getAddress(row[3] as string),
      fee: row[4] as number,
      tickLower: row[5] as number,
      tickUpper: row[6] as number,
      liquidity: row[7] as bigint,
      owed0: row[10] as bigint,
      owed1: row[11] as bigint,
    };
  });
}

const isClosed = (p: RawPosition): boolean =>
  p.liquidity === 0n && p.owed0 === 0n && p.owed1 === 0n;

const poolKey = (p: Pick<RawPosition, 'token0' | 'token1' | 'fee'>): string =>
  `${p.token0.toLowerCase()}:${p.token1.toLowerCase()}:${p.fee}`;

/** Pool address and current price of every distinct (token0, token1, fee), in two multicalls. */
async function readPools(
  client: PublicClient,
  chain: ChainId,
  positions: readonly RawPosition[],
  block: PinnedBlock,
): Promise<Map<string, PoolSnapshot>> {
  const triples = [...new Map(positions.map((p) => [poolKey(p), p])).values()];
  const found = await multicall(
    client,
    block,
    triples.map((p) => ({
      address: UNISWAP_V3[chain].factory,
      abi: uniswapV3FactoryAbi,
      functionName: 'getPool',
      args: [p.token0, p.token1, p.fee],
    })),
  );
  const pools = triples.map((p, i) => {
    const pool = success(found[i], isString);
    if (!pool || !isAddress(pool) || isAddressEqual(pool, zeroAddress)) {
      throw unreadable(chain, `pool of ${p.token0} / ${p.token1} (fee ${p.fee})`);
    }
    return getAddress(pool);
  });
  const slots = await multicall(
    client,
    block,
    pools.map((address) => ({ address, abi: uniswapV3PoolAbi, functionName: 'slot0' })),
  );
  return new Map(
    triples.map((p, i) => {
      const slot0 = success(slots[i], isSlot0);
      if (!slot0) throw unreadable(chain, `price of pool ${pools[i]}`);
      return [poolKey(p), { pool: pools[i] as Address, sqrtPriceX96: slot0[0], tick: slot0[1] }];
    }),
  );
}

/**
 * Unclaimed fees: one eth_call from the owner to the position manager's own `multicall`, which keeps
 * msg.sender (Multicall3 would not) and so passes collect's authorization check. The state change
 * is only simulated.
 */
async function simulateCollects(
  client: PublicClient,
  chain: ChainId,
  owner: Address,
  tokenIds: readonly bigint[],
  block: PinnedBlock,
): Promise<[bigint, bigint][]> {
  const calls = tokenIds.map((tokenId) =>
    encodeFunctionData({
      abi: positionManagerAbi,
      functionName: 'collect',
      args: [{ tokenId, recipient: owner, amount0Max: MAX_UINT128, amount1Max: MAX_UINT128 }],
    }),
  );
  const data = encodeFunctionData({
    abi: positionManagerAbi,
    functionName: 'multicall',
    args: [calls],
  });
  try {
    const { data: returned } = await client.call({
      account: owner,
      to: UNISWAP_V3[chain].positionManager,
      data,
      blockNumber: block.number,
    });
    if (!returned) throw unreadable(chain, 'unclaimed fees');
    const results = decodeFunctionResult({
      abi: positionManagerAbi,
      functionName: 'multicall',
      data: returned,
    });
    if (results.length !== tokenIds.length) throw unreadable(chain, 'unclaimed fees');
    return results.map((r: Hex) => {
      const [a0, a1] = decodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }], r);
      return [a0, a1];
    });
  } catch (e) {
    if (e instanceof AppError) throw e;
    const cause = toAppError(e);
    throw new AppError(
      'UPSTREAM_ERROR',
      `Uniswap v3 unclaimed fees on ${chain} could not be read`,
      {
        retryable: cause.retryable,
        cause: e,
      },
    );
  }
}

function assemble(
  raw: RawPosition,
  tokens: readonly [TokenInfo, TokenInfo],
  pool: PoolSnapshot,
  fees: readonly [bigint, bigint],
): UniPosition {
  const { amount0, amount1 } = getAmountsForLiquidity(
    pool.sqrtPriceX96,
    getSqrtRatioAtTick(raw.tickLower),
    getSqrtRatioAtTick(raw.tickUpper),
    raw.liquidity,
  );
  return {
    tokenId: raw.tokenId,
    pool: pool.pool,
    token0: tokens[0],
    token1: tokens[1],
    feeTier: raw.fee,
    tickLower: raw.tickLower,
    tickUpper: raw.tickUpper,
    currentTick: pool.tick,
    sqrtPriceX96: pool.sqrtPriceX96,
    liquidity: raw.liquidity,
    inRange: isInRange(pool.tick, raw.tickLower, raw.tickUpper),
    amount0,
    amount1,
    fees0: fees[0],
    fees1: fees[1],
  };
}

interface Readable {
  raw: RawPosition;
  tokens: readonly [TokenInfo, TokenInfo];
}

/** Keeps the positions whose two tokens are readable ERC-20s; the rest are counted by the caller. */
async function withTokens(
  ctx: AppContext,
  chain: ChainId,
  kept: readonly RawPosition[],
  block: PinnedBlock,
): Promise<Readable[]> {
  const addresses = [...new Set(kept.flatMap((p) => [p.token0, p.token1]))];
  const infos = await readTokens(ctx, chain, addresses, block);
  return kept.flatMap((raw) => {
    const t0 = infos.get(raw.token0);
    const t1 = infos.get(raw.token1);
    return t0 && t1 ? [{ raw, tokens: [t0, t1] as const }] : [];
  });
}

const EMPTY: PositionsResult = {
  positions: [],
  totalNfts: 0,
  scanned: 0,
  matched: 0,
  skippedUnreadable: 0,
  truncated: false,
};

/**
 * The owner's Uniswap v3 positions on `chain` at `block`, newest NFT first. Scans at most
 * POSITION_SCAN_CAP NFTs; unless `includeClosed`, positions with no liquidity and nothing owed are
 * dropped, and at most `maxPositions` are returned. A position whose token metadata is unreadable is
 * dropped and counted; any unreadable chain read fails the call with UPSTREAM_ERROR.
 */
export async function readPositions(
  ctx: AppContext,
  chain: ChainId,
  owner: Address,
  block: PinnedBlock,
  opts: PositionOptions,
): Promise<PositionsResult> {
  const client = getClient(ctx, chain);
  const totalNfts = await readBalance(client, chain, owner, block);
  if (totalNfts === 0) return EMPTY;
  const scanned = Math.min(totalNfts, POSITION_SCAN_CAP);
  const tokenIds = await readTokenIds(client, chain, owner, totalNfts, scanned, block);
  const all = await readRawPositions(client, chain, tokenIds, block);
  const matches = opts.includeClosed ? all : all.filter((p) => !isClosed(p));
  const kept = matches.slice(0, Math.max(0, opts.maxPositions));
  const truncated = scanned < totalNfts || matches.length > kept.length;
  const base = { totalNfts, scanned, matched: matches.length, truncated };
  const readable = await withTokens(ctx, chain, kept, block);
  const skippedUnreadable = kept.length - readable.length;
  if (readable.length === 0) return { ...base, positions: [], skippedUnreadable };
  const raws = readable.map((r) => r.raw);
  const [pools, fees] = await Promise.all([
    readPools(client, chain, raws, block),
    simulateCollects(
      client,
      chain,
      owner,
      raws.map((r) => r.tokenId),
      block,
    ),
  ]);
  const positions = readable.map(({ raw, tokens }, i) =>
    assemble(raw, tokens, pools.get(poolKey(raw)) as PoolSnapshot, fees[i] as [bigint, bigint]),
  );
  return { ...base, positions, skippedUnreadable };
}
