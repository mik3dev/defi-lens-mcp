import { type Address, getAddress, type Hash, isAddress, type PublicClient, toHex } from 'viem';
import { z } from 'zod/v4';
import { type ChainId, NATIVE_ADDRESS } from '../chains.js';
import type { AppContext } from '../context.js';
import { AppError, toAppError } from '../lib/errors.js';

/** Most token candidates one discovery returns; the rest are reported as truncated. */
export const DISCOVERY_CANDIDATE_CAP = 400;
/** Most pages one discovery requests, so a provider that keeps returning a pageKey cannot loop. */
export const DISCOVERY_PAGE_LIMIT = 20;

/** ERC-20 interfaces of a chain's native token. The native balance is read separately, so skip them. */
const NATIVE_TOKEN_CONTRACTS: Partial<Record<ChainId, readonly string[]>> = {
  polygon: ['0x0000000000000000000000000000000000001010'],
};

// Response of alchemy_getTokenBalances (docs/spikes/provider-capabilities.md, Q8). Pages hold up to
// 100 entries, can be shorter while a pageKey follows, and include zero balances.
const pageSchema = z.object({
  tokenBalances: z.array(
    z.object({
      contractAddress: z.string().refine((a) => isAddress(a, { strict: false })),
      tokenBalance: z
        .string()
        .regex(/^0x[0-9a-fA-F]{1,64}$/)
        .nullish(),
    }),
  ),
  pageKey: z.string().nullish(),
});

type Page = z.infer<typeof pageSchema>;
type RawRequest = (args: { method: string; params: unknown[] }) => Promise<unknown>;

export interface Discovery {
  tokens: Address[];
  truncated: boolean;
}

export function hasIndexer(ctx: AppContext, chain: ChainId): boolean {
  return ctx.indexerClients[chain] !== undefined;
}

async function fetchPage(client: PublicClient, owner: Address, pageKey?: string): Promise<Page> {
  const params = pageKey === undefined ? [owner, 'erc20'] : [owner, 'erc20', { pageKey }];
  // A provider-specific method outside viem's typed public RPC schema.
  const request = client.request as unknown as RawRequest;
  const parsed = pageSchema.safeParse(
    await request({ method: 'alchemy_getTokenBalances', params }),
  );
  if (!parsed.success) throw new AppError('UPSTREAM_ERROR', 'Unexpected indexer response');
  return parsed.data;
}

/** Lowercase contract addresses on `page` with a non-zero balance that are not excluded. */
function candidatesOf(page: Page, excluded: ReadonlySet<string>): string[] {
  return page.tokenBalances
    .filter((t) => t.tokenBalance != null && BigInt(t.tokenBalance) !== 0n)
    .map((t) => t.contractAddress.toLowerCase())
    .filter((a) => !excluded.has(a));
}

function result(found: ReadonlySet<string>, truncated: boolean): Discovery {
  const tokens = [...found].slice(0, DISCOVERY_CANDIDATE_CAP).map((a) => getAddress(a));
  return { tokens, truncated };
}

async function collect(client: PublicClient, chain: ChainId, owner: Address): Promise<Discovery> {
  const excluded = new Set(NATIVE_TOKEN_CONTRACTS[chain] ?? []);
  const found = new Set<string>();
  let pageKey: string | undefined;
  for (let page = 0; page < DISCOVERY_PAGE_LIMIT; page += 1) {
    const current = await fetchPage(client, owner, pageKey);
    for (const address of candidatesOf(current, excluded)) found.add(address);
    pageKey = current.pageKey ?? undefined;
    // At the cap no further page is requested; more may exist if this page overflowed or has a next.
    if (found.size >= DISCOVERY_CANDIDATE_CAP) {
      return result(found, found.size > DISCOVERY_CANDIDATE_CAP || pageKey !== undefined);
    }
    if (pageKey === undefined) return result(found, false);
  }
  return result(found, true);
}

/**
 * ERC-20 contracts in which `owner` has a non-zero balance, from the chain's indexer, in provider
 * order, at most DISCOVERY_CANDIDATE_CAP of them. alchemy_getTokenBalances reports current state and
 * cannot be pinned to a block, so callers read the balances themselves at their pinned block.
 * Throws AppError('INDEXER_NOT_CONFIGURED') without an indexer client; provider failures become
 * AppErrors through toAppError.
 */
export async function discoverTokens(
  ctx: AppContext,
  chain: ChainId,
  owner: Address,
): Promise<Discovery> {
  const client = ctx.indexerClients[chain];
  if (!client) {
    throw new AppError(
      'INDEXER_NOT_CONFIGURED',
      `Token discovery on ${chain} needs an indexer: set ALCHEMY_API_KEY`,
    );
  }
  try {
    return await collect(client, chain, owner);
  } catch (e) {
    throw toAppError(e);
  }
}

/** Most pages requested per direction (from / to) by one asset-transfer lookup. */
export const ASSET_TRANSFER_MAX_PAGES = 5;

export interface IndexedTransfer {
  txHash: Hash;
  blockNumber: bigint;
  uniqueId: string;
  from: Address;
  to: Address;
  /** NATIVE_ADDRESS for native transfers. */
  token: Address;
  rawAmount: bigint;
}

export interface AssetTransfers {
  transfers: IndexedTransfer[];
  truncated: boolean;
  /** alchemy_getAssetTransfers requests made, both directions. */
  requests: number;
  /**
   * Oldest block whose transfers are complete in both directions: the requested fromBlock unless a
   * direction hit the page cap; then one past the oldest block on that direction's fetched pages
   * (the largest such bound over truncated directions). Transfers older than this are dropped.
   */
  coveredFromBlock: bigint;
}

const hexQuantity = z.string().regex(/^0x[0-9a-fA-F]{1,64}$/);
const addressString = z.string().refine((a) => isAddress(a, { strict: false }));

// Response of alchemy_getAssetTransfers (docs/spikes/provider-capabilities.md, Q8).
const transferPageSchema = z.object({
  transfers: z.array(
    z.object({
      blockNum: hexQuantity,
      uniqueId: z.string(),
      hash: z.string().regex(/^0x[0-9a-fA-F]{64}$/),
      from: addressString,
      to: addressString.nullish(),
      rawContract: z.object({
        value: hexQuantity.nullish(),
        address: addressString.nullish(),
      }),
    }),
  ),
  pageKey: z.string().nullish(),
});

type TransferPage = z.infer<typeof transferPageSchema>;
type Direction = 'fromAddress' | 'toAddress';

interface DirectionResult {
  transfers: IndexedTransfer[];
  truncated: boolean;
  requests: number;
  /** Oldest blockNum on the fetched pages, every entry counted; undefined when they were empty. */
  oldestBlock?: bigint;
}

async function fetchTransferPage(
  client: PublicClient,
  params: Record<string, unknown>,
): Promise<TransferPage> {
  // A provider-specific method outside viem's typed public RPC schema.
  const request = client.request as unknown as RawRequest;
  const parsed = transferPageSchema.safeParse(
    await request({ method: 'alchemy_getAssetTransfers', params: [params] }),
  );
  if (!parsed.success) throw new AppError('UPSTREAM_ERROR', 'Unexpected indexer response');
  return parsed.data;
}

/** Transfers on `page` with a raw amount and a recipient; the rest cannot be reported. */
function transfersOf(page: TransferPage): IndexedTransfer[] {
  return page.transfers.flatMap((t) => {
    if (t.rawContract.value == null || t.to == null) return [];
    return [
      {
        txHash: t.hash as Hash,
        blockNumber: BigInt(t.blockNum),
        uniqueId: t.uniqueId,
        from: getAddress(t.from),
        to: getAddress(t.to),
        token: t.rawContract.address ? getAddress(t.rawContract.address) : NATIVE_ADDRESS,
        rawAmount: BigInt(t.rawContract.value),
      },
    ];
  });
}

async function collectDirection(
  client: PublicClient,
  direction: Direction,
  address: Address,
  fromBlock: bigint,
  toBlock: bigint,
): Promise<DirectionResult> {
  const base = {
    fromBlock: toHex(fromBlock),
    toBlock: toHex(toBlock),
    [direction]: address,
    category: ['external', 'erc20'],
    order: 'desc',
    excludeZeroValue: true,
    withMetadata: false,
  };
  const transfers: IndexedTransfer[] = [];
  let pageKey: string | undefined;
  let oldestBlock: bigint | undefined;
  for (let requests = 1; requests <= ASSET_TRANSFER_MAX_PAGES; requests += 1) {
    const page = await fetchTransferPage(
      client,
      pageKey === undefined ? base : { ...base, pageKey },
    );
    transfers.push(...transfersOf(page));
    oldestBlock = oldestOf(page, oldestBlock);
    pageKey = page.pageKey ?? undefined;
    if (pageKey === undefined) return { transfers, truncated: false, requests, oldestBlock };
  }
  return { transfers, truncated: true, requests: ASSET_TRANSFER_MAX_PAGES, oldestBlock };
}

/** Smallest blockNum on `page` and `current`, counting entries transfersOf skips. */
function oldestOf(page: TransferPage, current: bigint | undefined): bigint | undefined {
  return page.transfers.reduce<bigint | undefined>((oldest, t) => {
    const n = BigInt(t.blockNum);
    return oldest === undefined || n < oldest ? n : oldest;
  }, current);
}

/**
 * First block both directions cover. A capped direction covers only the blocks after the oldest on
 * its fetched pages (a page boundary can split that block); with no entry at all it covers nothing.
 */
function coveredFrom(
  results: readonly DirectionResult[],
  fromBlock: bigint,
  toBlock: bigint,
): bigint {
  let covered = fromBlock;
  for (const r of results.filter((d) => d.truncated)) {
    const bound = r.oldestBlock === undefined ? toBlock + 1n : r.oldestBlock + 1n;
    if (bound > covered) covered = bound;
  }
  return covered;
}

/** Newest block first, then uniqueId for a stable order. */
function byRecency(a: IndexedTransfer, b: IndexedTransfer): number {
  if (a.blockNumber !== b.blockNumber) return a.blockNumber > b.blockNumber ? -1 : 1;
  return a.uniqueId < b.uniqueId ? -1 : a.uniqueId > b.uniqueId ? 1 : 0;
}

function merge(results: readonly DirectionResult[], coveredFromBlock: bigint): AssetTransfers {
  const unique = new Map<string, IndexedTransfer>();
  for (const t of results.flatMap((r) => r.transfers)) unique.set(t.uniqueId, t);
  return {
    transfers: [...unique.values()]
      .filter((t) => t.blockNumber >= coveredFromBlock)
      .sort(byRecency),
    truncated: results.some((r) => r.truncated),
    requests: results.reduce((sum, r) => sum + r.requests, 0),
    coveredFromBlock,
  };
}

/**
 * Native and ERC-20 transfers from or to `address` in blocks fromBlock..toBlock, newest first, from
 * the chain's indexer. Each direction is read for at most ASSET_TRANSFER_MAX_PAGES pages; `truncated`
 * is set when either still had a next page. Then only blocks coveredFromBlock..toBlock are complete:
 * coveredFromBlock is one past the oldest block on a capped direction's fetched pages (the largest
 * such bound), and transfers of both directions older than it are dropped, so the result never
 * mixes a complete direction with a partial one. A self-transfer appears once. Throws
 * AppError('INDEXER_NOT_CONFIGURED') without an indexer client; provider failures become AppErrors
 * through toAppError.
 */
export async function getAssetTransfers(
  ctx: AppContext,
  chain: ChainId,
  address: Address,
  fromBlock: bigint,
  toBlock: bigint,
): Promise<AssetTransfers> {
  const client = ctx.indexerClients[chain];
  if (!client) {
    throw new AppError(
      'INDEXER_NOT_CONFIGURED',
      `Wallet movements on ${chain} need an indexer: set ALCHEMY_API_KEY`,
    );
  }
  try {
    const directions: Direction[] = ['fromAddress', 'toAddress'];
    const results = await Promise.all(
      directions.map((d) => collectDirection(client, d, address, fromBlock, toBlock)),
    );
    return merge(results, coveredFrom(results, fromBlock, toBlock));
  } catch (e) {
    throw toAppError(e);
  }
}
