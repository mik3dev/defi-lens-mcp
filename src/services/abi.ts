import { type Abi, type Address, getAddress, type Hex, isHex, size, zeroAddress } from 'viem';
import { type ChainId, getClient } from '../chains.js';
import type { AppContext } from '../context.js';
import { builtinLookup, isKnownProtocolContract } from './abi/builtin.js';
import { decodeWithAbi, decodeWithSignatures, selectorOf } from './abi/decode.js';
import { etherscanLookup, signatureLookup, sourcifyLookup } from './abi/sources.js';
import type { AbiHit, DecodedCall } from './abi/types.js';
import type { AbiSource } from './simulation/types.js';

export { ARGS_BYTE_CAP, formatArg } from './abi/format.js';
export { ABI_FETCH_TIMEOUT_MS } from './abi/http.js';
export type { DecodedArg, DecodedCall } from './abi/types.js';
export { isKnownProtocolContract };

/** Storage slot of the EIP-1967 implementation address. */
const EIP1967_IMPLEMENTATION_SLOT: Hex =
  '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';
const SELECTOR_BYTES = 4;

type Lookup = (
  ctx: AppContext,
  chain: ChainId,
  address: Address,
  selector?: Hex,
) => Promise<AbiHit | null>;

interface Source {
  source: AbiSource;
  lookup: Lookup;
}

const BUILTIN: Source = { source: 'builtin', lookup: builtinLookup };
const SOURCIFY: Source = { source: 'sourcify', lookup: sourcifyLookup };
const ETHERSCAN: Source = { source: 'etherscan', lookup: etherscanLookup };

/** A failing ABI service is not an error: the next source gets its turn. */
async function safeLookup(
  ctx: AppContext,
  chain: ChainId,
  address: Address,
  { source, lookup }: Source,
  selector?: Hex,
): Promise<AbiHit | null> {
  try {
    return await lookup(ctx, chain, address, selector);
  } catch {
    // Not logged with its message: a service error can echo a URL that carries an API key.
    ctx.logger.debug('ABI source failed', { source, chain });
    return null;
  }
}

export interface AbiLookup {
  resolved: { abi: Abi; source: AbiSource } | null;
  /** Sources that failed (outage, refusal, unusable answer) before an ABI was found. */
  failed: AbiSource[];
}

/**
 * ABI of `address` from the first source that has one (built-in, Sourcify, then Etherscan), with
 * the sources that failed on the way: a null result after a failure is "unknown", not "unverified".
 */
export async function lookupAbi(
  ctx: AppContext,
  chain: ChainId,
  address: Address,
): Promise<AbiLookup> {
  const failed: AbiSource[] = [];
  for (const source of [BUILTIN, SOURCIFY, ETHERSCAN]) {
    try {
      const hit = await source.lookup(ctx, chain, address);
      if (hit) return { resolved: { abi: hit.abi, source: source.source }, failed };
    } catch {
      ctx.logger.debug('ABI source failed', { source: source.source, chain });
      failed.push(source.source);
    }
  }
  return { resolved: null, failed };
}

/** ABI of `address` from the first source that has one: built-in, Sourcify, then Etherscan. */
export async function resolveAbi(
  ctx: AppContext,
  chain: ChainId,
  address: Address,
): Promise<{ abi: Abi; source: AbiSource } | null> {
  return (await lookupAbi(ctx, chain, address)).resolved;
}

interface Attempt {
  decoded: DecodedCall | null;
  implementation: Address | undefined;
}

async function decodeFromSources(
  ctx: AppContext,
  chain: ChainId,
  address: Address,
  data: Hex,
  sources: Source[],
): Promise<Attempt> {
  const selector = selectorOf(data);
  let implementation: Address | undefined;
  for (const source of sources) {
    const hit = await safeLookup(ctx, chain, address, source, selector);
    if (!hit) continue;
    implementation ??= hit.implementation;
    const decoded = decodeWithAbi(hit.abi, data, source.source);
    if (decoded) return { decoded, implementation };
  }
  return { decoded: null, implementation };
}

async function readImplementationSlot(
  ctx: AppContext,
  chain: ChainId,
  proxy: Address,
): Promise<Address | undefined> {
  try {
    const slot = await getClient(ctx, chain).getStorageAt({
      address: proxy,
      slot: EIP1967_IMPLEMENTATION_SLOT,
    });
    if (!slot || !isHex(slot)) return undefined;
    const address = getAddress(`0x${slot.slice(-40)}`);
    return address === zeroAddress ? undefined : address;
  } catch {
    return undefined;
  }
}

/** One proxy level: Sourcify's reported implementation, else the EIP-1967 slot. */
async function decodeViaProxy(
  ctx: AppContext,
  chain: ChainId,
  proxy: Address,
  data: Hex,
  hint: Address | undefined,
): Promise<DecodedCall | null> {
  const implementation = hint ?? (await readImplementationSlot(ctx, chain, proxy));
  if (!implementation || implementation === getAddress(proxy)) return null;
  const attempt = await decodeFromSources(ctx, chain, implementation, data, [SOURCIFY, ETHERSCAN]);
  return attempt.decoded;
}

async function decodeFromSignatureDb(ctx: AppContext, data: Hex): Promise<DecodedCall | null> {
  try {
    return decodeWithSignatures(await signatureLookup(ctx, selectorOf(data)), data);
  } catch {
    ctx.logger.debug('ABI source failed', { source: 'signature-db' });
    return null;
  }
}

/**
 * Decodes calldata with the ABI of `address` itself (built-in, Sourcify, Etherscan): no proxy
 * level, no signature database, no code check. For an EIP-7702 delegate, whose storage is not the
 * one its code runs on, so no implementation slot of it may be followed.
 */
export async function decodeWithOwnAbi(
  ctx: AppContext,
  chain: ChainId,
  address: Address,
  data: Hex,
): Promise<DecodedCall | null> {
  if (!isHex(data) || size(data) < SELECTOR_BYTES) return null;
  return (await decodeFromSources(ctx, chain, address, data, [BUILTIN, SOURCIFY, ETHERSCAN]))
    .decoded;
}

/**
 * Decodes calldata for `to`: built-in ABIs, Sourcify, Etherscan (with a key), one proxy level, then
 * the signature database. Code is read at `blockNumber` (latest when omitted). Empty data or a target without code returns null without any lookup.
 */
export async function decodeCall(
  ctx: AppContext,
  chain: ChainId,
  to: Address,
  data: Hex,
  blockNumber?: bigint,
): Promise<DecodedCall | null> {
  if (!isHex(data) || size(data) < SELECTOR_BYTES) return null;
  const code = await getClient(ctx, chain).getCode({
    address: to,
    ...(blockNumber !== undefined && { blockNumber }),
  });
  if (code === undefined || code === '0x') return null;
  const direct = await decodeFromSources(ctx, chain, to, data, [BUILTIN, SOURCIFY, ETHERSCAN]);
  if (direct.decoded) return direct.decoded;
  const viaProxy = await decodeViaProxy(ctx, chain, to, data, direct.implementation);
  return viaProxy ?? decodeFromSignatureDb(ctx, data);
}
