import { CHAINS, type ChainId, getClient } from '../chains.js';
import type { AppContext } from '../context.js';

export interface PinnedBlock {
  number: bigint;
  timestamp: bigint;
}

/**
 * Latest block of `chain`, cached per chain for CACHE_TTL_SECONDS (default: the chain's block time).
 * Volatile cache keys include the block number, so a cached value is only reused for its block.
 */
export async function pinBlock(ctx: AppContext, chain: ChainId): Promise<PinnedBlock> {
  const client = getClient(ctx, chain);
  const ttlMs = (ctx.config.cacheTtlSeconds ?? CHAINS[chain].blockTimeSeconds) * 1000;
  return ctx.cache.wrap(`block:${chain}`, ttlMs, async () => {
    const block = await client.getBlock({ blockTag: 'latest' });
    return { number: block.number, timestamp: block.timestamp };
  });
}

/**
 * Blocks between the pinned block and the sample block of averageBlockTime. ponytail: a fixed
 * sample (one extra getBlock) instead of a window sized to each lookback; 1000 blocks span 3.3 min
 * on base and 3.3 h on ethereum, enough to smooth single-block jitter on every supported chain.
 */
export const BLOCK_TIME_SAMPLE = 1000n;
const BLOCK_TIME_TTL_MS = 10 * 60 * 1000;

/**
 * Recent seconds per block of `chain`: the time from block `pinned − 1000` (clamped at genesis) to
 * the pinned block, divided by the block span. Falls back to CHAINS[chain].blockTimeSeconds when
 * the span is zero or the result is not a finite positive number. Cached per chain for 10 minutes.
 */
export async function averageBlockTime(
  ctx: AppContext,
  chain: ChainId,
  block: PinnedBlock,
): Promise<number> {
  const configured = CHAINS[chain].blockTimeSeconds;
  const sample = block.number > BLOCK_TIME_SAMPLE ? block.number - BLOCK_TIME_SAMPLE : 0n;
  const span = block.number - sample;
  if (span <= 0n) return configured;
  return ctx.cache.wrap(`blocktime:${chain}`, BLOCK_TIME_TTL_MS, async () => {
    const past = await getClient(ctx, chain).getBlock({ blockNumber: sample });
    const seconds = Number(block.timestamp - past.timestamp) / Number(span);
    return Number.isFinite(seconds) && seconds > 0 ? seconds : configured;
  });
}
