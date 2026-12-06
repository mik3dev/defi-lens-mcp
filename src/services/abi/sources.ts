import { type Address, getAddress, type Hex, isAddress } from 'viem';
import { z } from 'zod/v4';
import { CHAINS, type ChainId } from '../../chains.js';
import type { AppContext } from '../../context.js';
import { getJson } from './http.js';
import { parseAbiValue } from './schema.js';
import type { AbiHit } from './types.js';

const MISS_TTL_MS = 10 * 60 * 1000;
/** After an Etherscan refusal (rate limit, bad key), Etherscan is skipped for this long, uncached. */
export const ETHERSCAN_BACKOFF_MS = 30 * 1000;
// ponytail: one backoff for the whole key (Etherscan limits per key), not per chain or address.
const ETHERSCAN_BACKOFF_KEY = 'abi:etherscan:backoff';
const SOURCIFY_URL = 'https://sourcify.dev/server/v2/contract';
const ETHERSCAN_URL = 'https://api.etherscan.io/v2/api';
const SIGNATURE_DB_URL = 'https://api.4byte.sourcify.dev/signature-database/v1/lookup';

/** A service answered, but not with something usable. Carries no URL: it may hold a key. */
class UnusableResponse extends Error {}

/** Approximate memory of a cached lookup: its serialized length. */
function weigh(value: unknown): number {
  return value === null ? 0 : JSON.stringify(value).length;
}

/**
 * Cached lookup: a found value lives forever, a miss (null) 10 minutes. A thrown failure is not
 * cached. Concurrent callers share one in-flight lookup.
 */
async function cachedLookup<T>(
  ctx: AppContext,
  key: string,
  fn: () => Promise<T | null>,
): Promise<T | null> {
  const value = await ctx.cache.wrap<T | null>(key, 'forever', fn, weigh);
  if (value === null) ctx.cache.set(key, null, MISS_TTL_MS);
  return value;
}

const sourcifyBody = z.looseObject({
  abi: z.unknown(),
  proxyResolution: z.unknown().optional(),
});
const implementationsBody = z.object({
  implementations: z.array(z.object({ address: z.string() })).min(1),
});

function implementationOf(proxyResolution: unknown): Address | undefined {
  const parsed = implementationsBody.safeParse(proxyResolution);
  const address = parsed.success ? parsed.data.implementations[0]?.address : undefined;
  return address !== undefined && isAddress(address, { strict: false })
    ? getAddress(address)
    : undefined;
}

async function fetchSourcify(
  ctx: AppContext,
  chain: ChainId,
  address: Address,
): Promise<AbiHit | null> {
  const url = `${SOURCIFY_URL}/${CHAINS[chain].chainId}/${getAddress(address)}?fields=abi,proxyResolution`;
  const { status, body } = await getJson(ctx, url);
  if (status === 404) return null;
  if (status !== 200) throw new UnusableResponse(`Sourcify answered ${status}`);
  const parsed = sourcifyBody.safeParse(body);
  const abi = parsed.success ? parseAbiValue(parsed.data.abi) : undefined;
  if (!parsed.success || !abi) throw new UnusableResponse('Sourcify body has no valid ABI');
  const implementation = implementationOf(parsed.data.proxyResolution);
  return implementation ? { abi, implementation } : { abi };
}

/** Sourcify's verified ABI for (chain, address); null when not verified. Throws on failure. */
export function sourcifyLookup(
  ctx: AppContext,
  chain: ChainId,
  address: Address,
): Promise<AbiHit | null> {
  const key = `abi:sourcify:${chain}:${address.toLowerCase()}`;
  return cachedLookup(ctx, key, () => fetchSourcify(ctx, chain, address));
}

const etherscanBody = z.object({ status: z.string(), result: z.string() });
/** Etherscan's `result` text for an address without verified source. */
const NOT_VERIFIED_TEXT = /not verified/i;

async function fetchEtherscan(
  ctx: AppContext,
  chain: ChainId,
  address: Address,
  apiKey: string,
): Promise<AbiHit | null> {
  const query = new URLSearchParams({
    chainid: String(CHAINS[chain].chainId),
    module: 'contract',
    action: 'getabi',
    address: getAddress(address),
    apikey: apiKey,
  });
  const { status, body } = await getJson(ctx, `${ETHERSCAN_URL}?${query.toString()}`);
  const parsed = etherscanBody.safeParse(body);
  if (status !== 200 || !parsed.success) throw new UnusableResponse('Etherscan response unusable');
  if (parsed.data.status === '0') {
    // "NOTOK" covers not-verified, rate limits and bad keys alike. Only not-verified is a miss (cached
    // briefly); a refusal is a failure, so it is neither cached nor read as "not verified".
    if (NOT_VERIFIED_TEXT.test(parsed.data.result)) return null;
    ctx.cache.set(ETHERSCAN_BACKOFF_KEY, true, ETHERSCAN_BACKOFF_MS);
    throw new UnusableResponse('Etherscan refused the request');
  }
  let raw: unknown;
  try {
    raw = JSON.parse(parsed.data.result);
  } catch {
    throw new UnusableResponse('Etherscan ABI is not JSON');
  }
  const abi = parseAbiValue(raw);
  if (!abi) throw new UnusableResponse('Etherscan ABI is malformed');
  return { abi };
}

/** Etherscan V2's verified ABI; null when not verified or no key is configured. Throws on failure. */
export function etherscanLookup(
  ctx: AppContext,
  chain: ChainId,
  address: Address,
): Promise<AbiHit | null> {
  const apiKey = ctx.config.etherscanApiKey;
  if (!apiKey) return Promise.resolve(null);
  if (ctx.cache.has(ETHERSCAN_BACKOFF_KEY)) {
    return Promise.reject(new UnusableResponse('Etherscan backing off after a refusal'));
  }
  const key = `abi:etherscan:${chain}:${address.toLowerCase()}`;
  return cachedLookup(ctx, key, () => fetchEtherscan(ctx, chain, address, apiKey));
}

const signatureBody = z.object({
  ok: z.literal(true),
  result: z.object({
    function: z.record(z.string(), z.array(z.looseObject({ name: z.string() })).nullable()),
  }),
});

const MAX_CANDIDATES = 10;

async function fetchSignatures(ctx: AppContext, selector: Hex): Promise<string[] | null> {
  const { status, body } = await getJson(
    ctx,
    `${SIGNATURE_DB_URL}?function=${selector}&filter=true`,
  );
  const parsed = signatureBody.safeParse(body);
  if (status !== 200 || !parsed.success) throw new UnusableResponse('Signature database unusable');
  const entry = Object.entries(parsed.data.result.function).find(
    ([key]) => key.toLowerCase() === selector.toLowerCase(),
  );
  const names = (entry?.[1] ?? []).map((c) => c.name).slice(0, MAX_CANDIDATES);
  return names.length > 0 ? names : null;
}

/** Text signatures the signature database lists for `selector` (empty when none). Throws on failure. */
export async function signatureLookup(ctx: AppContext, selector: Hex): Promise<string[]> {
  const key = `abi:sigdb:${selector.toLowerCase()}`;
  return (await cachedLookup(ctx, key, () => fetchSignatures(ctx, selector))) ?? [];
}
