import { AsyncLocalStorage } from 'node:async_hooks';
import { createPublicClient, http, type PublicClient } from 'viem';
import { alchemyUrl, CHAIN_IDS, CHAINS, type ChainId } from './chains.js';
import type { Config } from './config.js';
import { TtlCache } from './lib/cache.js';
import { createLimiter } from './lib/limiter.js';
import { createLogger, type Logger } from './lib/logger.js';

export interface AppContext {
  config: Config;
  clients: Partial<Record<ChainId, PublicClient>>;
  indexerClients: Partial<Record<ChainId, PublicClient>>; // empty without ALCHEMY_API_KEY
  cache: TtlCache;
  logger: Logger;
  fetch: typeof fetch; // injectable for contract tests; already behind the upstream limiter
  limitUpstream: UpstreamLimiter; // the one process-wide limiter behind every client and fetch
}

export type UpstreamLimiter = <T>(fn: () => Promise<T>) => Promise<T>;

/** Per-tool-call scope; runTool opens it, the RPC transports count every HTTP request into it. */
export const requestScope = new AsyncLocalStorage<{
  upstreamRequests: number;
  /** Aborted when the tool call times out: no new upstream request starts after that. */
  signal?: AbortSignal;
}>();

const CACHE_MAX_ENTRIES = 10_000;
/** Approximate bytes (serialized length) of cached ABIs; a larger ABI is served but not kept. */
const CACHE_MAX_WEIGHT = 32 * 1024 * 1024;
const RPC_RETRY_COUNT = 2;
const RPC_TIMEOUT_MS = 15_000;

function countUpstreamRequest(): void {
  const store = requestScope.getStore();
  if (store) store.upstreamRequests += 1;
}

/** Runs `base` inside the limiter and refuses to start once the current tool call was aborted. */
function limitedFetch(limit: UpstreamLimiter, base: () => typeof fetch): typeof fetch {
  return (input, init) =>
    limit(async () => {
      requestScope.getStore()?.signal?.throwIfAborted();
      return base()(input, init);
    });
}

/**
 * A chain client with the server's transport settings (no batching, retries, request counting).
 * CCIP-Read is off: an `OffchainLookup` revert from an untrusted contract would otherwise make the
 * server fetch URLs the contract chooses (server-side request forgery).
 */
export function createClient(
  chain: ChainId,
  url: string,
  limit: UpstreamLimiter = (fn) => fn(),
): PublicClient {
  return createPublicClient({
    chain: CHAINS[chain].viemChain,
    ccipRead: false,
    // batch off: one JSON-RPC request per HTTP request, so requests are deterministic and replayable.
    transport: http(url, {
      batch: false,
      retryCount: RPC_RETRY_COUNT,
      timeout: RPC_TIMEOUT_MS,
      fetchFn: limitedFetch(limit, () => globalThis.fetch),
      onFetchRequest: countUpstreamRequest,
    }),
  }) as PublicClient;
}

function clientsFor(
  urls: [ChainId, string][],
  limit: UpstreamLimiter,
): Partial<Record<ChainId, PublicClient>> {
  return Object.fromEntries(urls.map(([chain, url]) => [chain, createClient(chain, url, limit)]));
}

export function createContext(config: Config): AppContext {
  const rpcUrls = Object.entries(config.rpcUrls) as [ChainId, string][];
  const { alchemyApiKey } = config;
  const indexerUrls: [ChainId, string][] = alchemyApiKey
    ? CHAIN_IDS.map((chain) => [chain, alchemyUrl(chain, alchemyApiKey)])
    : [];
  const limitUpstream = createLimiter(config.maxUpstreamConcurrency);
  return {
    config,
    clients: clientsFor(rpcUrls, limitUpstream),
    indexerClients: clientsFor(indexerUrls, limitUpstream),
    cache: new TtlCache(CACHE_MAX_ENTRIES, CACHE_MAX_WEIGHT),
    logger: createLogger(config.logLevel, config.secrets),
    fetch: limitedFetch(limitUpstream, () => globalThis.fetch),
    limitUpstream,
  };
}
