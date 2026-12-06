import type { McpServer } from '@modelcontextprotocol/server';
import { type Address, type Hash, isAddressEqual } from 'viem';
import { z } from 'zod/v4';
import { CHAINS, type ChainId, getClient, NATIVE_ADDRESS } from '../chains.js';
import type { AppContext } from '../context.js';
import { type PinnedBlock, pinBlock } from '../lib/blocks.js';
import { AppError } from '../lib/errors.js';
import { type Amount, assertPlainDecimal, toAmount } from '../lib/format.js';
import { createLimiter } from '../lib/limiter.js';
import { staleWarnings } from '../protocols/chainlink/prices.js';
import type { TokenInfo } from '../protocols/erc20/tokens.js';
import {
  type ModeResult,
  type MovementQuery,
  type MovementSubject,
  poolMode,
  type SubjectData,
  type ThresholdData,
  type ThresholdInput,
  tokenMode,
  walletMode,
} from './large-movements-modes.js';
import { type Movement, rankMovements } from './movements.js';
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

export type { MovementQuery, MovementSubject, ThresholdInput } from './large-movements-modes.js';

const TOOL_NAME = 'get_large_movements';
const DEFAULT_LOOKBACK_MINUTES = 60;
const MAX_LOOKBACK_MINUTES = 1440;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const MAX_AMOUNT_LENGTH = 100;
const MAX_MIN_USD = 1e15; // far above any realistic value; keeps the input bounded
const ZERO_DECIMAL = /^0+(\.0+)?$/;
/** Most getBlock calls in flight for one response's timestamps. */
const MAX_TIMESTAMP_REQUESTS = 10;

const DESCRIPTION = [
  'Large token transfers or Uniswap v3 swaps in a bounded recent window ending at the latest block,',
  'largest first. This is an on-demand scan of a recent window, not a live feed.',
  'mode "token": ERC-20 Transfer events of `token`; mode "pool": Swap events of the Uniswap v3',
  '`pool`; both read chain logs (source "chain"). mode "wallet": native and ERC-20 transfers from or',
  'to `address`; wallet mode data comes from an indexer (source "indexer") and needs one configured.',
  'Give exactly one threshold: `minUsd`, or `minAmount` as a plain decimal in token units (token and',
  "pool modes only; in pool mode minAmount refers to the pool's token0).",
  `lookbackMinutes (1-${MAX_LOOKBACK_MINUTES}, default ${DEFAULT_LOOKBACK_MINUTES}) becomes a block`,
  "range through the chain's recent average block time (measured over the last 1000 blocks).",
  'Logs are read newest first under a request budget,',
  'so the window may be cut short: `scan` gives the blocks actually covered (fromBlock-toBlock)',
  'against the requested ones (requestedFromBlock), and truncated says whether it was cut short.',
  'USD values use current Chainlink prices (at the response block) for the whole window, not the',
  "price at each movement's time; usd is null for a token without a feed.",
  `At most \`limit\` movements are returned (1-${MAX_LIMIT}, default ${DEFAULT_LIMIT}).`,
  'Swap legs give each token from the trader side (direction sold or bought).',
  "A swap's `from` is the address that called the pool (usually a router), not necessarily the",
  "trader's wallet.",
  'Wallet mode evaluates only tokens with a Chainlink USD feed; transfers of other tokens are',
  'counted in a warning. Its native transfers are top-level transactions only, so native value',
  'sent by contracts (for example router payouts) is not included.',
  UNTRUSTED_SYMBOLS_NOTE,
  REPORTING_NOTE,
].join(' ');

// Plain object on purpose: the per-mode and threshold rules are checked in parseMovementQuery,
// so the advertised JSON Schema stays a plain object.
const inputSchema = z.object({
  chain: chainSchema.describe('Chain to scan'),
  mode: z.enum(['token', 'pool', 'wallet']).describe('What to scan: token, pool or wallet'),
  token: addressSchema.optional().describe('ERC-20 token (mode "token" only)'),
  pool: addressSchema.optional().describe('Uniswap v3 pool (mode "pool" only)'),
  address: addressSchema.optional().describe('Wallet or contract address (mode "wallet" only)'),
  minUsd: z
    .number()
    .positive()
    .max(MAX_MIN_USD)
    .optional()
    .describe('Minimum USD value. Not with minAmount'),
  minAmount: z
    .string()
    .max(MAX_AMOUNT_LENGTH)
    .optional()
    .describe('Minimum amount in token units, e.g. "1000"; pool mode: token0. Not in wallet mode'),
  lookbackMinutes: z
    .number()
    .int()
    .min(1)
    .max(MAX_LOOKBACK_MINUTES)
    .optional()
    .describe(`Window length in minutes (default ${DEFAULT_LOOKBACK_MINUTES})`),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_LIMIT)
    .optional()
    .describe(`Most movements returned (default ${DEFAULT_LIMIT})`),
});

export type LargeMovementsInput = z.input<typeof inputSchema>;
type ParsedInput = z.output<typeof inputSchema>;

const legSchema = z.object({
  token: tokenSchema,
  amount: amountSchema,
  direction: z.enum(['sold', 'bought']).optional(),
});

const movementSchema = z.object({
  kind: z.enum(['transfer', 'swap']),
  txHash: z.string(),
  blockNumber: z.string(),
  timestamp: z.string(),
  from: checksumAddressSchema,
  to: checksumAddressSchema,
  legs: z.array(legSchema),
  usd: z.number().nullable(),
});

const largeMovementsDataSchema = z.object({
  mode: z.enum(['token', 'pool', 'wallet']),
  source: z.enum(['chain', 'indexer']),
  subject: z.union([
    z.object({ token: tokenSchema }),
    z.object({
      pool: z.object({
        address: checksumAddressSchema,
        token0: tokenSchema,
        token1: tokenSchema,
        feeTier: z.number().int(),
      }),
    }),
    z.object({ address: checksumAddressSchema }),
  ]),
  threshold: z.union([z.object({ minUsd: z.number() }), z.object({ minAmount: amountSchema })]),
  movements: z.array(movementSchema),
  scan: z.object({
    requestedFromBlock: z.string(),
    fromBlock: z.string(),
    toBlock: z.string(),
    requests: z.number().int(),
    logsScanned: z.number().int(),
    truncated: z.boolean(),
  }),
  priceNote: z.string(),
});

export interface MovementLegData {
  token: TokenInfo;
  amount: Amount;
  direction?: 'sold' | 'bought';
}

export interface MovementData {
  kind: 'transfer' | 'swap';
  txHash: Hash;
  blockNumber: string;
  timestamp: string;
  from: Address;
  to: Address;
  legs: MovementLegData[];
  usd: number | null;
}

export interface LargeMovementsData {
  mode: MovementSubject['mode'];
  source: 'chain' | 'indexer';
  subject: SubjectData;
  threshold: ThresholdData;
  movements: MovementData[];
  scan: {
    requestedFromBlock: string;
    fromBlock: string;
    toBlock: string;
    requests: number;
    logsScanned: number;
    truncated: boolean;
  };
  priceNote: string;
}

function invalid(message: string): AppError {
  return new AppError('INVALID_INPUT', message);
}

function describeIssues(error: z.ZodError): string {
  return error.issues
    .map((i) => (i.path.length ? `${i.path.join('.')}: ${i.message}` : i.message))
    .join('; ');
}

const MODE_FIELD = { token: 'token', pool: 'pool', wallet: 'address' } as const;
type SubjectField = (typeof MODE_FIELD)[keyof typeof MODE_FIELD];

/** The address of the field matching `mode`; the other subject fields must be absent. */
function subjectOf(d: ParsedInput): MovementSubject {
  const fields: Record<SubjectField, Address | undefined> = {
    token: d.token,
    pool: d.pool,
    address: d.address,
  };
  const field = MODE_FIELD[d.mode];
  const value = fields[field];
  if (value === undefined) throw invalid(`mode "${d.mode}" requires ${field}`);
  const extra = (Object.keys(fields) as SubjectField[]).filter(
    (k) => k !== field && fields[k] !== undefined,
  );
  if (extra.length > 0) throw invalid(`mode "${d.mode}" does not accept ${extra.join(', ')}`);
  if (d.mode === 'token' && isAddressEqual(value, NATIVE_ADDRESS)) {
    const wrapped = CHAINS[d.chain].wrappedNative;
    throw invalid(`Native transfers have no Transfer events: use wallet mode or ${wrapped}`);
  }
  if (d.mode === 'token') return { mode: 'token', token: value };
  if (d.mode === 'pool') return { mode: 'pool', pool: value };
  return { mode: 'wallet', address: value };
}

/** Exactly one of minUsd / minAmount; minAmount is a positive plain decimal, never in wallet mode. */
function thresholdOf(d: ParsedInput): ThresholdInput {
  if ((d.minUsd === undefined) === (d.minAmount === undefined)) {
    throw invalid('Give exactly one of minUsd and minAmount');
  }
  if (d.minAmount === undefined) return { minUsd: d.minUsd as number };
  if (d.mode === 'wallet') throw invalid('Wallet mode accepts only minUsd');
  assertPlainDecimal(d.minAmount, 'minAmount');
  if (ZERO_DECIMAL.test(d.minAmount)) throw invalid('minAmount must be greater than zero');
  return { minAmount: d.minAmount };
}

/** Schema check plus the cross-field rules; pure, so it runs before any RPC request. */
export function parseMovementQuery(input: LargeMovementsInput): MovementQuery {
  const parsed = inputSchema.safeParse(input);
  if (!parsed.success) throw invalid(`Invalid input: ${describeIssues(parsed.error)}`);
  const d = parsed.data;
  return {
    chain: d.chain,
    subject: subjectOf(d),
    threshold: thresholdOf(d),
    lookbackMinutes: d.lookbackMinutes ?? DEFAULT_LOOKBACK_MINUTES,
    limit: d.limit ?? DEFAULT_LIMIT,
  };
}

/**
 * ISO timestamps of `blocks`: one getBlock per distinct block, at most MAX_TIMESTAMP_REQUESTS at a
 * time, cached forever under `blockts:<chain>:<n>`.
 */
export async function blockTimestamps(
  ctx: AppContext,
  chain: ChainId,
  blocks: bigint[],
): Promise<Map<bigint, string>> {
  const distinct = [...new Set(blocks)];
  const limit = createLimiter(MAX_TIMESTAMP_REQUESTS);
  const seconds = await Promise.all(
    distinct.map((n) =>
      ctx.cache.wrap(`blockts:${chain}:${n}`, 'forever', () =>
        limit(async () => {
          const block = await getClient(ctx, chain).getBlock({ blockNumber: n });
          return Number(block.timestamp);
        }),
      ),
    ),
  );
  return new Map(distinct.map((n, i) => [n, new Date((seconds[i] ?? 0) * 1000).toISOString()]));
}

function toMovementData(m: Movement, timestamps: Map<bigint, string>): MovementData {
  const timestamp = timestamps.get(m.blockNumber);
  if (timestamp === undefined) throw new AppError('INTERNAL', 'Missing block timestamp');
  return {
    kind: m.kind,
    txHash: m.txHash,
    blockNumber: m.blockNumber.toString(),
    timestamp,
    from: m.from,
    to: m.to,
    legs: m.legs.map((leg) => ({
      token: leg.token,
      amount: toAmount(leg.amount, leg.token.decimals),
      ...(leg.direction === undefined ? {} : { direction: leg.direction }),
    })),
    usd: m.usd,
  };
}

function runMode(ctx: AppContext, q: MovementQuery, block: PinnedBlock): Promise<ModeResult> {
  const { subject } = q;
  if (subject.mode === 'token') return tokenMode(ctx, { ...q, subject }, block);
  if (subject.mode === 'pool') return poolMode(ctx, { ...q, subject }, block);
  return walletMode(ctx, { ...q, subject }, block);
}

export async function getLargeMovements(
  ctx: AppContext,
  input: LargeMovementsInput,
  signal?: AbortSignal,
): Promise<ToolOutput<LargeMovementsData>> {
  const q = parseMovementQuery(input);
  const block = await pinBlock(ctx, q.chain);
  signal?.throwIfAborted();
  const result = await runMode(ctx, q, block);
  signal?.throwIfAborted();
  const ranked = rankMovements(result.movements, result.threshold, q.limit);
  const timestamps = await blockTimestamps(
    ctx,
    q.chain,
    ranked.map((m) => m.blockNumber),
  );
  const { scan } = result;
  const data: LargeMovementsData = {
    mode: q.subject.mode,
    source: result.source,
    subject: result.subject,
    threshold: result.thresholdData,
    movements: ranked.map((m) => toMovementData(m, timestamps)),
    scan: {
      requestedFromBlock: scan.requestedFromBlock.toString(),
      fromBlock: scan.fromBlock.toString(),
      toBlock: scan.toBlock.toString(),
      requests: scan.requests,
      logsScanned: scan.logsScanned,
      truncated: scan.truncated,
    },
    priceNote: `USD values use prices at block ${block.number} for the whole window.`,
  };
  const warnings = [...result.warnings, ...staleWarnings(result.prices, result.symbols)];
  return ok(q.chain, block, data, warnings);
}

export function register(server: McpServer, ctx: AppContext): void {
  server.registerTool(
    TOOL_NAME,
    {
      title: 'Large transfers and swaps',
      description: DESCRIPTION,
      inputSchema,
      outputSchema: envelope(largeMovementsDataSchema),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    (args) => runTool(ctx, TOOL_NAME, args.chain, (signal) => getLargeMovements(ctx, args, signal)),
  );
}
