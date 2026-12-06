import type { McpServer } from '@modelcontextprotocol/server';
import { type Address, isAddressEqual } from 'viem';
import { z } from 'zod/v4';
import { CHAINS, type ChainId, NATIVE_ADDRESS } from '../chains.js';
import type { AppContext } from '../context.js';
import { type PinnedBlock, pinBlock } from '../lib/blocks.js';
import { AppError } from '../lib/errors.js';
import {
  type Amount,
  assertPlainDecimal,
  formatRatio,
  parseAmount,
  toAmount,
  usdValue,
} from '../lib/format.js';
import { getUsdPrices, type Price, staleWarnings } from '../protocols/chainlink/prices.js';
import { readTokens, type TokenInfo } from '../protocols/erc20/tokens.js';
import { FEE_TIERS } from '../protocols/uniswap/addresses.js';
import {
  enumeratePaths,
  poolKey,
  poolKeyId,
  poolKeysOf,
  type SwapPath,
} from '../protocols/uniswap/paths.js';
import {
  findLivePools,
  type LivePool,
  midPriceOut,
  type PathQuote,
  priceImpactPct,
  prunePaths,
  quotePaths,
} from '../protocols/uniswap/quoter.js';
import {
  addressSchema,
  amountSchema,
  chainSchema,
  checksumAddressSchema,
  envelope,
  ok,
  REPORTING_NOTE,
  runTool,
  type ToolOutput,
  tokenSchema,
  UNTRUSTED_SYMBOLS_NOTE,
} from './shared.js';

const TOOL_NAME = 'get_swap_quote';
const DEFAULT_SLIPPAGE_BPS = 50;
const MAX_SLIPPAGE_BPS = 5000;
const BPS_DENOMINATOR = 10_000n;
const MAX_ALTERNATIVES = 3;
const HIGH_IMPACT_PCT = 5;
const MAX_AMOUNT_LENGTH = 100;

const DESCRIPTION = [
  'Quote for swapping an exact input amount on Uniswap v3 (Uniswap v3 only) at the latest block:',
  "the best single path of at most two hops (through the chain's hub tokens), plus up to 3 ranked",
  'alternatives. Exact input only. The quote is informational, not an executable order: nothing is',
  'signed or sent. Routes are ranked by output amount and the ranking does not subtract gas;',
  'gasEstimate is reported per route. An aggregator or a split route may give a better price.',
  '`amountIn` is a plain decimal in token units (for example "1.5"). Pass the native token',
  'sentinel for either token to quote the wrapped native token instead (wrappedNativeUsed is then',
  'true and tokenIn/tokenOut describe the wrapped token). minAmountOut applies `slippageBps`',
  `(0-${MAX_SLIPPAGE_BPS}, default ${DEFAULT_SLIPPAGE_BPS}) to amountOut.`,
  'executionPrice is tokenOut per tokenIn, decimal-adjusted. priceImpactPct is the shortfall of the',
  "quoted output against the pools' mid-price output (fees excluded from the mid price).",
  'amountInUsd and amountOutUsd use Chainlink USD feeds and are null for a token without a feed.',
  'feeTier is in hundredths of a basis point (500 = 0.05%).',
  'The quote does not account for fee-on-transfer (taxed) tokens: for those the output is overstated.',
  UNTRUSTED_SYMBOLS_NOTE,
  REPORTING_NOTE,
].join(' ');

const inputSchema = z.object({
  chain: chainSchema.describe('Chain to quote on'),
  tokenIn: addressSchema.describe(
    'Token to sell (the native token sentinel is quoted as wrapped native)',
  ),
  tokenOut: addressSchema.describe(
    'Token to buy (the native token sentinel is quoted as wrapped native)',
  ),
  amountIn: z
    .string()
    .max(MAX_AMOUNT_LENGTH)
    .describe('Exact amount to sell, a plain decimal in token units, e.g. "1.5"'),
  slippageBps: z
    .number()
    .int()
    .min(0)
    .max(MAX_SLIPPAGE_BPS)
    .optional()
    .describe(
      `Slippage tolerance in basis points (0-${MAX_SLIPPAGE_BPS}, default ${DEFAULT_SLIPPAGE_BPS})`,
    ),
});

export type SwapQuoteInput = z.input<typeof inputSchema>;
type ParsedInput = z.output<typeof inputSchema>;

const hopSchema = z.object({
  tokenIn: tokenSchema,
  tokenOut: tokenSchema,
  feeTier: z.number().int(),
  pool: checksumAddressSchema,
});

const routeSchema = z.object({
  hops: z.array(hopSchema),
  amountOut: amountSchema,
  minAmountOut: amountSchema,
  amountOutUsd: z.number().nullable(),
  executionPrice: z.string(),
  priceImpactPct: z.number(),
  gasEstimate: z.string(),
});

const swapQuoteDataSchema = z.object({
  tokenIn: tokenSchema,
  tokenOut: tokenSchema,
  amountIn: amountSchema,
  amountInUsd: z.number().nullable(),
  slippageBps: z.number().int(),
  wrappedNativeUsed: z.boolean(),
  routesEvaluated: z.number().int(),
  best: routeSchema,
  alternatives: z.array(routeSchema),
});

export interface Hop {
  tokenIn: TokenInfo;
  tokenOut: TokenInfo;
  feeTier: number;
  pool: Address;
}

export interface Route {
  hops: Hop[];
  amountOut: Amount;
  minAmountOut: Amount;
  amountOutUsd: number | null;
  executionPrice: string;
  priceImpactPct: number;
  gasEstimate: string;
}

export interface SwapQuoteData {
  tokenIn: TokenInfo;
  tokenOut: TokenInfo;
  amountIn: Amount;
  amountInUsd: number | null;
  slippageBps: number;
  wrappedNativeUsed: boolean;
  routesEvaluated: number;
  best: Route;
  alternatives: Route[];
}

/** amountOut × (10 000 − slippageBps) / 10 000, rounded down. */
export function minAmountOut(amountOut: bigint, slippageBps: number): bigint {
  return (amountOut * (BPS_DENOMINATOR - BigInt(slippageBps))) / BPS_DENOMINATOR;
}

/** Quotes by amountOut descending, then fewer hops, then lower gas. New array. */
export function rankQuotes(quotes: PathQuote[]): PathQuote[] {
  return [...quotes].sort((a, b) => {
    if (a.amountOut !== b.amountOut) return a.amountOut > b.amountOut ? -1 : 1;
    if (a.path.fees.length !== b.path.fees.length) return a.path.fees.length - b.path.fees.length;
    if (a.gasEstimate === b.gasEstimate) return 0;
    return a.gasEstimate < b.gasEstimate ? -1 : 1;
  });
}

function parseInput(input: SwapQuoteInput): ParsedInput {
  const parsed = inputSchema.safeParse(input);
  if (parsed.success) {
    assertPlainDecimal(parsed.data.amountIn, 'amountIn'); // shape only: no RPC for garbage
    return parsed.data;
  }
  const issues = parsed.error.issues
    .map((i) => (i.path.length ? `${i.path.join('.')}: ${i.message}` : i.message))
    .join('; ');
  throw new AppError('INVALID_INPUT', `Invalid input: ${issues}`);
}

const isNative = (token: Address): boolean => isAddressEqual(token, NATIVE_ADDRESS);

function describeToken(info: TokenInfo | null | undefined, address: Address): TokenInfo {
  if (!info) {
    throw new AppError('INVALID_INPUT', `Token ${address} is not a readable ERC-20 on this chain`);
  }
  return info;
}

function noRoute(tokenIn: TokenInfo, tokenOut: TokenInfo): AppError {
  return new AppError(
    'NOT_FOUND',
    `No Uniswap v3 route with liquidity from ${tokenIn.symbol} to ${tokenOut.symbol}`,
  );
}

function hopPool(path: SwapPath, i: number, live: Map<string, LivePool>): Address {
  const a = path.tokens[i] as Address;
  const b = path.tokens[i + 1] as Address;
  const pool = live.get(poolKeyId(poolKey(a, b, path.fees[i] as number)));
  if (!pool) throw new AppError('INTERNAL', 'A quoted path has no live pool');
  return pool.pool;
}

interface RouteContext {
  amountIn: bigint;
  tokenIn: TokenInfo;
  tokenOut: TokenInfo;
  slippageBps: number;
  live: Map<string, LivePool>;
  infos: Map<string, TokenInfo>;
  priceOut: Price | null;
}

function infoOf(rc: RouteContext, address: Address): TokenInfo {
  const info = rc.infos.get(address.toLowerCase());
  if (!info) throw new AppError('UPSTREAM_ERROR', `Hub token ${address} could not be read`);
  return info;
}

function toRoute(quote: PathQuote, rc: RouteContext): Route {
  const { path } = quote;
  const hops = path.fees.map((feeTier, i) => ({
    tokenIn: infoOf(rc, path.tokens[i] as Address),
    tokenOut: infoOf(rc, path.tokens[i + 1] as Address),
    feeTier,
    pool: hopPool(path, i, rc.live),
  }));
  const { amountOut } = quote;
  const mid = midPriceOut(path, rc.live, rc.amountIn);
  return {
    hops,
    amountOut: toAmount(amountOut, rc.tokenOut.decimals),
    minAmountOut: toAmount(minAmountOut(amountOut, rc.slippageBps), rc.tokenOut.decimals),
    amountOutUsd: usdValue(amountOut, rc.tokenOut.decimals, rc.priceOut?.usd ?? null),
    executionPrice: formatRatio(
      amountOut * 10n ** BigInt(rc.tokenIn.decimals),
      rc.amountIn * 10n ** BigInt(rc.tokenOut.decimals),
    ),
    priceImpactPct: priceImpactPct(amountOut, mid),
    gasEstimate: quote.gasEstimate.toString(),
  };
}

/** Quoted paths, best first (a quote that pays nothing is not a route), and how many could not be quoted. */
async function quoteRanked(
  ctx: AppContext,
  chain: ChainId,
  paths: SwapPath[],
  amountIn: bigint,
  block: PinnedBlock,
): Promise<{ ranked: PathQuote[]; failed: number }> {
  const { quotes, failed } = await quotePaths(ctx, chain, paths, amountIn, block);
  return { ranked: rankQuotes(quotes.filter((q) => q.amountOut > 0n)), failed };
}

/** Descriptors of every token on the returned routes (hubs included), keyed by lowercase address. */
async function routeTokenInfos(
  ctx: AppContext,
  chain: ChainId,
  shown: PathQuote[],
  base: TokenInfo[],
  block: PinnedBlock,
): Promise<Map<string, TokenInfo>> {
  const extra = [...new Set(shown.flatMap((q) => q.path.tokens))].filter(
    (a) => !base.some((t) => isAddressEqual(t.address, a)),
  );
  const read = extra.length > 0 ? await readTokens(ctx, chain, extra, block) : new Map();
  const found = [...base, ...[...read.values()].filter((t): t is TokenInfo => t !== null)];
  return new Map(found.map((t) => [t.address.toLowerCase(), t]));
}

interface Addresses {
  tokenIn: Address;
  tokenOut: Address;
  wrappedNativeUsed: boolean;
}

interface Selection {
  tokenIn: TokenInfo;
  tokenOut: TokenInfo;
  wrappedNativeUsed: boolean;
}

/** Native sentinel mapped to wrapped native, then the same-token check (before any chain access). */
function resolveAddresses(chain: ChainId, input: ParsedInput): Addresses {
  const { wrappedNative } = CHAINS[chain];
  const tokenIn = isNative(input.tokenIn) ? wrappedNative : input.tokenIn;
  const tokenOut = isNative(input.tokenOut) ? wrappedNative : input.tokenOut;
  if (isAddressEqual(tokenIn, tokenOut)) {
    throw new AppError('INVALID_INPUT', 'tokenIn and tokenOut are the same token');
  }
  return {
    tokenIn,
    tokenOut,
    wrappedNativeUsed: isNative(input.tokenIn) || isNative(input.tokenOut),
  };
}

/** Both descriptors at the pinned block (unreadable: INVALID_INPUT). */
async function selectTokens(
  ctx: AppContext,
  chain: ChainId,
  addresses: Addresses,
  block: PinnedBlock,
): Promise<Selection> {
  const infos = await readTokens(ctx, chain, [addresses.tokenIn, addresses.tokenOut], block);
  return {
    tokenIn: describeToken(infos.get(addresses.tokenIn), addresses.tokenIn),
    tokenOut: describeToken(infos.get(addresses.tokenOut), addresses.tokenOut),
    wrappedNativeUsed: addresses.wrappedNativeUsed,
  };
}

/** Live, pruned paths between the tokens; NOT_FOUND when none survives. */
async function livePaths(
  ctx: AppContext,
  chain: ChainId,
  sel: Selection,
  block: PinnedBlock,
): Promise<{ paths: SwapPath[]; live: Map<string, LivePool> }> {
  const all = enumeratePaths(
    sel.tokenIn.address,
    sel.tokenOut.address,
    CHAINS[chain].hubTokens,
    FEE_TIERS,
  );
  const live = await findLivePools(ctx, chain, poolKeysOf(all), block);
  const paths = prunePaths(all, live);
  if (paths.length === 0) throw noRoute(sel.tokenIn, sel.tokenOut);
  return { paths, live };
}

const PARTIAL_FILL_WARNING =
  'Partial fill: the best route runs out of liquidity before swapping all of amountIn. amountOut is for the part swapped; the full amount cannot be filled at any price on this route.';

function warningsOf(
  best: Route,
  partialFill: boolean,
  prices: Map<Address, Price | null>,
  sel: Selection,
  unquoted: string[],
): string[] {
  const symbols = new Map([
    [sel.tokenIn.address, sel.tokenIn.symbol],
    [sel.tokenOut.address, sel.tokenOut.symbol],
  ]);
  const impact =
    best.priceImpactPct > HIGH_IMPACT_PCT ? [`High price impact: ${best.priceImpactPct}%.`] : [];
  const partial = partialFill ? [PARTIAL_FILL_WARNING] : [];
  return [...partial, ...impact, ...unquoted, ...staleWarnings(prices, symbols)];
}

export async function getSwapQuote(
  ctx: AppContext,
  input: SwapQuoteInput,
  signal?: AbortSignal,
): Promise<ToolOutput<SwapQuoteData>> {
  const parsed = parseInput(input);
  const chain: ChainId = parsed.chain;
  const addresses = resolveAddresses(chain, parsed);
  const block = await pinBlock(ctx, chain);
  signal?.throwIfAborted();
  const sel = await selectTokens(ctx, chain, addresses, block);
  signal?.throwIfAborted();
  const amountIn = parseAmount(parsed.amountIn, sel.tokenIn.decimals, 'amountIn');
  const { paths, live } = await livePaths(ctx, chain, sel, block);
  signal?.throwIfAborted();
  const { ranked, failed } = await quoteRanked(ctx, chain, paths, amountIn, block);
  signal?.throwIfAborted();
  const shown = ranked.slice(0, 1 + MAX_ALTERNATIVES);
  if (shown.length === 0) throw noRoute(sel.tokenIn, sel.tokenOut);
  const prices = await getUsdPrices(ctx, chain, [sel.tokenIn.address, sel.tokenOut.address], block);
  const slippageBps = parsed.slippageBps ?? DEFAULT_SLIPPAGE_BPS;
  const rc: RouteContext = {
    amountIn,
    tokenIn: sel.tokenIn,
    tokenOut: sel.tokenOut,
    slippageBps,
    live,
    infos: await routeTokenInfos(ctx, chain, shown, [sel.tokenIn, sel.tokenOut], block),
    priceOut: prices.get(sel.tokenOut.address) ?? null,
  };
  const [best, ...alternatives] = shown.map((q) => toRoute(q, rc));
  if (!best) throw noRoute(sel.tokenIn, sel.tokenOut);
  const data: SwapQuoteData = {
    tokenIn: sel.tokenIn,
    tokenOut: sel.tokenOut,
    amountIn: toAmount(amountIn, sel.tokenIn.decimals),
    amountInUsd: usdValue(
      amountIn,
      sel.tokenIn.decimals,
      prices.get(sel.tokenIn.address)?.usd ?? null,
    ),
    slippageBps,
    wrappedNativeUsed: sel.wrappedNativeUsed,
    routesEvaluated: paths.length,
    best,
    alternatives,
  };
  const unquoted =
    failed > 0
      ? [
          `${failed} of ${paths.length} candidate routes could not be quoted for this amount and were skipped.`,
        ]
      : [];
  const partialFill = shown[0]?.partialFill ?? false;
  return ok(chain, block, data, warningsOf(best, partialFill, prices, sel, unquoted));
}

export function register(server: McpServer, ctx: AppContext): void {
  server.registerTool(
    TOOL_NAME,
    {
      title: 'Uniswap v3 swap quote',
      description: DESCRIPTION,
      inputSchema,
      outputSchema: envelope(swapQuoteDataSchema),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    (args) => runTool(ctx, TOOL_NAME, args.chain, (signal) => getSwapQuote(ctx, args, signal)),
  );
}
