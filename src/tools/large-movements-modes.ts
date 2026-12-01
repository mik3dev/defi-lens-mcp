import type { Address } from 'viem';
import type { ChainId } from '../chains.js';
import type { AppContext } from '../context.js';
import { averageBlockTime, type PinnedBlock } from '../lib/blocks.js';
import { AppError } from '../lib/errors.js';
import { type Amount, parseAmount, toAmount, usdValue } from '../lib/format.js';
import { getUsdPrices, hasUsdFeed, type Price } from '../protocols/chainlink/prices.js';
import { readTokens, type TokenInfo } from '../protocols/erc20/tokens.js';
import { fetchTransferLogs, transferMovements } from '../protocols/erc20/transfers.js';
import { readPoolState } from '../protocols/uniswap/pool.js';
import { fetchSwapLogs, swapMovements } from '../protocols/uniswap/swaps.js';
import { getAssetTransfers, type IndexedTransfer } from '../services/indexer.js';
import {
  lookbackToFromBlock,
  MAX_LOGS_SCANNED,
  type ScanBudget,
  type ScanReport,
  scanLogs,
} from '../services/logs.js';
import type { Movement, Threshold } from './movements.js';

export type MovementSubject =
  | { mode: 'token'; token: Address }
  | { mode: 'pool'; pool: Address }
  | { mode: 'wallet'; address: Address };

export type ThresholdInput = { minUsd: number } | { minAmount: string };

export interface MovementQuery {
  chain: ChainId;
  subject: MovementSubject;
  threshold: ThresholdInput;
  lookbackMinutes: number;
  limit: number;
}

export type SubjectData =
  | { token: TokenInfo }
  | { pool: { address: Address; token0: TokenInfo; token1: TokenInfo; feeTier: number } }
  | { address: Address };

export type ThresholdData = { minUsd: number } | { minAmount: Amount };

/** What one mode found: every candidate movement (unranked) plus what the response reports. */
export interface ModeResult {
  source: 'chain' | 'indexer';
  subject: SubjectData;
  threshold: Threshold;
  thresholdData: ThresholdData;
  movements: Movement[];
  scan: ScanReport;
  prices: Map<Address, Price | null>;
  symbols: Map<Address, string>;
  warnings: string[];
}

const NATIVE_LOG_INDEX = -1;
const LOG_ID = /:log:(\d+)$/;

function invalid(message: string): AppError {
  return new AppError('INVALID_INPUT', message);
}

function noFeed(symbols: string[]): AppError {
  return invalid(`No USD price feed for ${symbols.join(' or ')}: use minAmount`);
}

/** Lookback window ending at the pinned block, in blocks of the chain's measured block time. */
async function scanRange(
  ctx: AppContext,
  q: MovementQuery,
  block: PinnedBlock,
): Promise<{ fromBlock: bigint; toBlock: bigint }> {
  const blockTime = await averageBlockTime(ctx, q.chain, block);
  return {
    fromBlock: lookbackToFromBlock(block.number, q.lookbackMinutes, blockTime),
    toBlock: block.number,
  };
}

function budgetOf(ctx: AppContext): ScanBudget {
  return {
    maxBlockRange: ctx.config.logsMaxBlockRange,
    maxRequests: ctx.config.logsMaxRequests,
    maxLogs: MAX_LOGS_SCANNED,
  };
}

/** Scan-budget warning for a truncated log scan; the advice depends on what stopped it. */
export function scanWarnings(scan: ScanReport): string[] {
  if (!scan.truncated) return [];
  const { fromBlock, toBlock, requestedFromBlock } = scan;
  const scanned = `Scanned blocks ${fromBlock}–${toBlock} of the requested ${requestedFromBlock}–${toBlock}`;
  if (scan.stoppedBy === 'requests') {
    return [`${scanned}: scan budget reached. Shorten lookbackMinutes or raise LOGS_MAX_REQUESTS.`];
  }
  return [`${scanned}: too many logs to scan. Shorten lookbackMinutes.`];
}

/** minAmount in `token` units (must be > 0) or minUsd as given. */
function resolveThreshold(
  input: ThresholdInput,
  token: TokenInfo,
): { threshold: Threshold; thresholdData: ThresholdData } {
  if ('minUsd' in input) return { threshold: input, thresholdData: input };
  const raw = parseAmount(input.minAmount, token.decimals, 'minAmount');
  return {
    threshold: { minAmount: raw },
    thresholdData: { minAmount: toAmount(raw, token.decimals) },
  };
}

/** ERC-20 Transfer logs of the token over the window. */
export async function tokenMode(
  ctx: AppContext,
  q: MovementQuery & { subject: { mode: 'token' } },
  block: PinnedBlock,
): Promise<ModeResult> {
  const { chain } = q;
  const address = q.subject.token;
  const token = (await readTokens(ctx, chain, [address], block)).get(address);
  if (!token) throw invalid(`Token ${address} is not a readable ERC-20 on this chain`);
  const prices = await getUsdPrices(ctx, chain, [token.address], block);
  const price = prices.get(token.address) ?? null;
  if ('minUsd' in q.threshold && !price) throw noFeed([token.symbol]);
  const { threshold, thresholdData } = resolveThreshold(q.threshold, token);
  const fetch = fetchTransferLogs(ctx, chain, token.address);
  const { logs, report } = await scanLogs(fetch, await scanRange(ctx, q, block), budgetOf(ctx));
  return {
    source: 'chain',
    subject: { token },
    threshold,
    thresholdData,
    movements: transferMovements(logs, token, price?.usd ?? null),
    scan: report,
    prices,
    symbols: new Map([[token.address, token.symbol]]),
    warnings: scanWarnings(report),
  };
}

/** Uniswap v3 Swap logs of the pool over the window; minAmount refers to token0. */
export async function poolMode(
  ctx: AppContext,
  q: MovementQuery & { subject: { mode: 'pool' } },
  block: PinnedBlock,
): Promise<ModeResult> {
  const { chain } = q;
  const state = await readPoolState(ctx, chain, q.subject.pool, block);
  const { token0, token1 } = state;
  const prices = await getUsdPrices(ctx, chain, [token0.address, token1.address], block);
  const [price0, price1] = [prices.get(token0.address) ?? null, prices.get(token1.address) ?? null];
  if ('minUsd' in q.threshold && !price0 && !price1) {
    throw noFeed([token0.symbol, token1.symbol]);
  }
  const { threshold, thresholdData } = resolveThreshold(q.threshold, token0);
  const fetch = fetchSwapLogs(ctx, chain, state.pool);
  const { logs, report } = await scanLogs(fetch, await scanRange(ctx, q, block), budgetOf(ctx));
  return {
    source: 'chain',
    subject: { pool: { address: state.pool, token0, token1, feeTier: state.feeTier } },
    threshold,
    thresholdData,
    movements: swapMovements(logs, state, price0?.usd ?? null, price1?.usd ?? null),
    scan: report,
    prices,
    symbols: new Map([
      [token0.address, token0.symbol],
      [token1.address, token1.symbol],
    ]),
    warnings: scanWarnings(report),
  };
}

/** Log index from an indexer uniqueId (`<hash>:log:<n>`); native transfers have none. */
export function logIndexOf(uniqueId: string): number {
  const match = LOG_ID.exec(uniqueId);
  return match?.[1] === undefined ? NATIVE_LOG_INDEX : Number(match[1]);
}

const lower = (a: Address): string => a.toLowerCase();

interface Priced {
  info: TokenInfo;
  usd: number;
}

/**
 * Readable, priced tokens of `transfers` by lowercase address, plus the price map for warnings. Only
 * tokens with a Chainlink feed are read: wallet mode needs a USD value, and an indexer result can
 * hold thousands of spam tokens that would otherwise each cost a metadata read.
 */
async function pricedTokens(
  ctx: AppContext,
  chain: ChainId,
  transfers: IndexedTransfer[],
  block: PinnedBlock,
): Promise<{ priced: Map<string, Priced>; prices: Map<Address, Price | null> }> {
  const withFeed = transfers.filter((t) => hasUsdFeed(chain, t.token));
  const unique = [...new Map(withFeed.map((t) => [lower(t.token), t.token])).values()];
  if (unique.length === 0) return { priced: new Map(), prices: new Map() };
  const infos = await readTokens(ctx, chain, unique, block);
  const readable = [...infos.values()].filter((i): i is TokenInfo => i !== null);
  const prices = await getUsdPrices(
    ctx,
    chain,
    readable.map((i) => i.address),
    block,
  );
  const priced = readable.flatMap((info) => {
    const usd = prices.get(info.address)?.usd;
    return usd === undefined ? [] : [[lower(info.address), { info, usd }] as const];
  });
  return { priced: new Map(priced), prices };
}

function toMovement(t: IndexedTransfer, p: Priced): Movement {
  return {
    kind: 'transfer',
    txHash: t.txHash,
    blockNumber: t.blockNumber,
    logIndex: logIndexOf(t.uniqueId),
    from: t.from,
    to: t.to,
    legs: [{ token: p.info, amount: t.rawAmount }],
    usd: usdValue(t.rawAmount, p.info.decimals, p.usd),
  };
}

/** Native and ERC-20 transfers from or to the address, from the indexer; minUsd only. */
export async function walletMode(
  ctx: AppContext,
  q: MovementQuery & { subject: { mode: 'wallet' } },
  block: PinnedBlock,
): Promise<ModeResult> {
  if (!('minUsd' in q.threshold)) throw invalid('Wallet mode accepts only minUsd');
  const { chain } = q;
  const range = await scanRange(ctx, q, block);
  const found = await getAssetTransfers(
    ctx,
    chain,
    q.subject.address,
    range.fromBlock,
    range.toBlock,
  );
  const { priced, prices } = await pricedTokens(ctx, chain, found.transfers, block);
  const evaluable = found.transfers.filter((t) => priced.has(lower(t.token)));
  const skipped = found.transfers.length - evaluable.length;
  const movements = evaluable.map((t) => toMovement(t, priced.get(lower(t.token)) as Priced));
  // Only blocks coveredFromBlock..toBlock are complete when the page cap was hit.
  const scan: ScanReport = {
    requestedFromBlock: range.fromBlock,
    fromBlock: found.coveredFromBlock,
    toBlock: range.toBlock,
    requests: found.requests,
    logsScanned: found.transfers.length,
    truncated: found.truncated,
    stoppedBy: found.truncated ? 'requests' : null, // the per-direction page cap
  };
  return {
    source: 'indexer',
    subject: { address: q.subject.address },
    threshold: q.threshold,
    thresholdData: q.threshold,
    movements,
    scan,
    prices,
    symbols: new Map([...priced.values()].map((p) => [p.info.address, p.info.symbol])),
    warnings: walletWarnings(scan, skipped),
  };
}

function walletWarnings(scan: ScanReport, skipped: number): string[] {
  const { fromBlock, toBlock, requestedFromBlock } = scan;
  const pageLimit = scan.truncated
    ? [
        'More transfers exist than the indexer page limit: evaluated blocks ' +
          `${fromBlock}–${toBlock} of the requested ${requestedFromBlock}–${toBlock}.`,
      ]
    : [];
  const unpriced =
    skipped > 0 ? [`${skipped} transfers of tokens without a USD price were not evaluated.`] : [];
  return [...pageLimit, ...unpriced];
}
