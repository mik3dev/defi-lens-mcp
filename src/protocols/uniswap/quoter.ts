import {
  type Address,
  getAddress,
  isAddress,
  isAddressEqual,
  type PublicClient,
  zeroAddress,
} from 'viem';
import { type ChainId, getClient } from '../../chains.js';
import type { AppContext } from '../../context.js';
import type { PinnedBlock } from '../../lib/blocks.js';
import { AppError, toAppError } from '../../lib/errors.js';
import { isBigint, isString, type Outcome, success } from '../../lib/multicall.js';
import { quoterV2Abi, uniswapV3FactoryAbi, uniswapV3PoolAbi } from './abis.js';
import { UNISWAP_V3 } from './addresses.js';
import { encodePath, type PoolKey, poolKeyId, type SwapPath } from './paths.js';
import { isSlot0 } from './pool.js';

export interface LivePool {
  pool: Address;
  key: PoolKey;
  sqrtPriceX96: bigint;
  liquidity: bigint;
}

export interface PathQuote {
  path: SwapPath;
  amountOut: bigint;
  gasEstimate: bigint;
}

/** Paths quoted per multicall. */
export const QUOTE_CHUNK_SIZE = 10;

const FEE_DENOMINATOR = 1_000_000n;
const Q192 = 2n ** 192n;
const IMPACT_SCALE = 1_000_000n; // percent × 10^4, over a ratio: 10^2 × 10^4

type MulticallContracts = Parameters<PublicClient['multicall']>[0]['contracts'];

/**
 * One multicall at the pinned block. `batchSize: 0` keeps it a single eth_call however long the
 * calldata is (viem splits at 1 024 bytes by default).
 */
async function multicall(
  client: PublicClient,
  block: PinnedBlock,
  contracts: MulticallContracts,
): Promise<readonly Outcome[]> {
  try {
    return (await client.multicall({
      allowFailure: true,
      blockNumber: block.number,
      batchSize: 0,
      contracts,
    })) as readonly Outcome[];
  } catch (e) {
    throw toAppError(e); // keeps UPSTREAM_TIMEOUT
  }
}

function unreadable(chain: ChainId, what: string): AppError {
  return new AppError('UPSTREAM_ERROR', `Uniswap v3 ${what} on ${chain} could not be read`);
}

const describeKey = (k: PoolKey): string => `pool of ${k.token0} / ${k.token1} (fee ${k.fee})`;

async function readPoolAddresses(
  client: PublicClient,
  chain: ChainId,
  keys: readonly PoolKey[],
  block: PinnedBlock,
): Promise<(Address | null)[]> {
  const outcomes = await multicall(
    client,
    block,
    keys.map((k) => ({
      address: UNISWAP_V3[chain].factory,
      abi: uniswapV3FactoryAbi,
      functionName: 'getPool',
      args: [k.token0, k.token1, k.fee],
    })),
  );
  return keys.map((k, i) => {
    const pool = success(outcomes[i], isString);
    if (!pool || !isAddress(pool)) throw unreadable(chain, describeKey(k));
    return isAddressEqual(pool, zeroAddress) ? null : getAddress(pool);
  });
}

/**
 * Pools that exist and have liquidity, keyed by `poolKeyId`: one multicall of `factory.getPool` for
 * all keys, then one of `slot0` and `liquidity` for the non-zero pools, both at the pinned block. A
 * sub-call that fails or returns malformed data fails the call with UPSTREAM_ERROR (never a silent
 * partial answer); a transport error keeps its UPSTREAM_* code.
 */
export async function findLivePools(
  ctx: AppContext,
  chain: ChainId,
  keys: PoolKey[],
  block: PinnedBlock,
): Promise<Map<string, LivePool>> {
  if (keys.length === 0) return new Map();
  const client = getClient(ctx, chain);
  const addresses = await readPoolAddresses(client, chain, keys, block);
  const existing = keys.flatMap((key, i) => {
    const pool = addresses[i];
    return pool ? [{ key, pool }] : [];
  });
  if (existing.length === 0) return new Map();
  const outcomes = await multicall(
    client,
    block,
    existing.flatMap(({ pool }) => [
      { address: pool, abi: uniswapV3PoolAbi, functionName: 'slot0' },
      { address: pool, abi: uniswapV3PoolAbi, functionName: 'liquidity' },
    ]),
  );
  const live = existing.flatMap(({ key, pool }, i): [string, LivePool][] => {
    const slot0 = success(outcomes[2 * i], isSlot0);
    const liquidity = success(outcomes[2 * i + 1], isBigint);
    if (!slot0 || liquidity === undefined) throw unreadable(chain, `state of pool ${pool}`);
    return liquidity > 0n
      ? [[poolKeyId(key), { pool, key, sqrtPriceX96: slot0[0], liquidity }]]
      : [];
  });
  return new Map(live);
}

/** The pools of `path`, one key per hop, in hop order. */
function hopKeys(path: SwapPath): { key: string; tokenIn: Address }[] {
  return path.fees.flatMap((fee, i) => {
    const a = path.tokens[i];
    const b = path.tokens[i + 1];
    if (a === undefined || b === undefined) return [];
    const [token0, token1] = BigInt(a) < BigInt(b) ? [a, b] : [b, a];
    return [{ key: poolKeyId({ token0, token1, fee }), tokenIn: a }];
  });
}

/** The paths all of whose pools are live, in input order. */
export function prunePaths(paths: SwapPath[], live: Map<string, LivePool>): SwapPath[] {
  return paths.filter((path) => hopKeys(path).every((hop) => live.has(hop.key)));
}

const isQuote = (v: unknown): v is readonly [bigint, unknown, unknown, bigint] =>
  Array.isArray(v) && v.length === 4 && isBigint(v[0]) && isBigint(v[3]);

async function quoteChunk(
  client: PublicClient,
  chain: ChainId,
  chunk: readonly SwapPath[],
  amountIn: bigint,
  block: PinnedBlock,
): Promise<PathQuote[]> {
  const outcomes = await multicall(
    client,
    block,
    chunk.map((path) => ({
      address: UNISWAP_V3[chain].quoterV2,
      abi: quoterV2Abi,
      functionName: 'quoteExactInput',
      args: [encodePath(path), amountIn],
    })),
  );
  return chunk.flatMap((path, i) => {
    const quote = success(outcomes[i], isQuote);
    return quote ? [{ path, amountOut: quote[0], gasEstimate: quote[3] }] : [];
  });
}

/**
 * QuoterV2 `quoteExactInput` for each path at the pinned block, in multicalls of QUOTE_CHUNK_SIZE
 * issued one after the other. A path whose sub-call fails is omitted (QuoterV2 reverts on a path it
 * cannot fill, which is expected); a transport error of a chunk fails the call with its UPSTREAM_*
 * code. Results keep the input order.
 */
export async function quotePaths(
  ctx: AppContext,
  chain: ChainId,
  paths: SwapPath[],
  amountIn: bigint,
  block: PinnedBlock,
): Promise<PathQuote[]> {
  const client = getClient(ctx, chain);
  const quotes: PathQuote[] = [];
  for (let i = 0; i < paths.length; i += QUOTE_CHUNK_SIZE) {
    const chunk = paths.slice(i, i + QUOTE_CHUNK_SIZE);
    quotes.push(...(await quoteChunk(client, chain, chunk, amountIn, block)));
  }
  return quotes;
}

/**
 * `amountIn` converted hop by hop at each pool's current price (slot0), with each hop's fee applied
 * and the result floored at every hop (integer math). No slippage: price impact against this value
 * excludes the pool fee. A hop whose input is the pool's token0 multiplies by the price
 * (sqrtPriceX96² / 2^192), otherwise divides by it. Throws if a pool of the path is not in `live`
 * (prune first).
 */
export function midPriceOut(path: SwapPath, live: Map<string, LivePool>, amountIn: bigint): bigint {
  return hopKeys(path).reduce((amount, hop) => {
    const pool = live.get(hop.key);
    if (!pool) throw new Error(`No live pool ${hop.key} on the path`);
    const price = pool.sqrtPriceX96 * pool.sqrtPriceX96;
    const converted = isAddressEqual(hop.tokenIn, pool.key.token0)
      ? (amount * price) / Q192
      : (amount * Q192) / price;
    return (converted * (FEE_DENOMINATOR - BigInt(pool.key.fee))) / FEE_DENOMINATOR;
  }, amountIn);
}

/**
 * Shortfall of `amountOut` against the mid-price output `midOut`, in percent: (1 − amountOut /
 * midOut) × 100, rounded half away from zero to 4 decimals and floored at 0 (an output at or above
 * the mid-price output has no impact). A zero `midOut` has no defined impact and returns 0.
 */
export function priceImpactPct(amountOut: bigint, midOut: bigint): number {
  if (midOut <= 0n || amountOut >= midOut) return 0;
  const shortfall = (midOut - amountOut) * IMPACT_SCALE;
  const scaled = (2n * shortfall + midOut) / (2n * midOut);
  return Number(scaled) / 10_000;
}
