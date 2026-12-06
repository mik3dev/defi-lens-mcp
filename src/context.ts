import { createPublicClient, http, type PublicClient, TimeoutError } from 'viem';
import { alchemyUrl, CHAIN_IDS, CHAINS, type ChainId } from './chains.js';
import type { Config } from './config.js';
import { TtlCache } from './lib/cache.js';
import { createLimiter, type Limiter } from './lib/limiter.js';
import { createLogger, type Logger } from './lib/logger.js';
import { requestScope } from './lib/scope.js';

export { requestScope };

export interface AppContext {
  config: Config;
  clients: Partial<Record<ChainId, PublicClient>>;
  indexerClients: Partial<Record<ChainId, PublicClient>>; // empty without ALCHEMY_API_KEY
  cache: TtlCache;
  logger: Logger;
  fetch: typeof fetch; // injectable for contract tests; already behind the upstream limiter
  limitUpstream: UpstreamLimiter; // the one process-wide limiter behind every client and fetch
}

export type UpstreamLimiter = Limiter;

const CACHE_MAX_ENTRIES = 10_000;
/** Approximate bytes (serialized length) of cached ABIs; a larger ABI is served but not kept. */
const CACHE_MAX_WEIGHT = 32 * 1024 * 1024;
const RPC_RETRY_COUNT = 2;
const RPC_TIMEOUT_MS = 15_000;

function countUpstreamRequest(): void {
  const store = requestScope.getStore();
  if (store) store.upstreamRequests += 1;
}

/**
 * Keeps the slot (and stops the timer) until the body is read to the end, cancelled or fails: the
 * request is in flight until then. Without a body, at once.
 */
function holdUntilBodyEnd(response: Response, done: () => void): Response {
  if (!response.body) {
    done();
    return response;
  }
  const reader = response.body.getReader();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const chunk = await reader.read();
        if (chunk.done) {
          done();
          controller.close();
        } else controller.enqueue(chunk.value);
      } catch (e) {
        done();
        controller.error(e);
      }
    },
    cancel(reason) {
      done();
      return reader.cancel(reason);
    },
  });
  const { status, statusText, headers } = response;
  return new Response(body, { status, statusText, headers });
}

const anySignal = (signals: Array<AbortSignal | null | undefined>): AbortSignal | undefined => {
  const live = signals.filter((s): s is AbortSignal => s instanceof AbortSignal);
  return live.length > 0 ? AbortSignal.any(live) : undefined;
};

/**
 * `base` behind the limiter. Waiting for a slot stops when the request or the tool call is aborted
 * (the waiter leaves the queue), and no request starts once the tool call was aborted. With
 * `timeoutMs`, the timeout starts once the slot is held, so queueing does not count, and covers the
 * body; it fails with viem's TimeoutError, which viem retries like its own.
 */
function limitedFetch(limit: Limiter, base: () => typeof fetch, timeoutMs?: number): typeof fetch {
  return async (input, init) => {
    const scopeSignal = requestScope.getStore()?.signal;
    const release = await limit.acquire(anySignal([init?.signal, scopeSignal]));
    const timeout = new AbortController();
    const timer =
      timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            timeout.abort(new TimeoutError({ body: {}, url: String(input) }));
            release(); // also frees the slot of a body nobody reads
          }, timeoutMs);
    const done = (): void => {
      clearTimeout(timer);
      release();
    };
    try {
      scopeSignal?.throwIfAborted();
      const signal = anySignal([init?.signal, timeout.signal]);
      const response = await base()(input, { ...init, ...(signal && { signal }) });
      return holdUntilBodyEnd(response, done);
    } catch (e) {
      done();
      throw timeout.signal.aborted ? timeout.signal.reason : e;
    }
  };
}

/**
 * A chain client with the server's transport settings (no batching, retries, request counting).
 * CCIP-Read is off: an `OffchainLookup` revert from an untrusted contract would otherwise make the
 * server fetch URLs the contract chooses (server-side request forgery).
 */
export function createClient(
  chain: ChainId,
  url: string,
  limit: UpstreamLimiter = createLimiter(Number.MAX_SAFE_INTEGER),
  timeoutMs = RPC_TIMEOUT_MS,
): PublicClient {
  return createPublicClient({
    chain: CHAINS[chain].viemChain,
    ccipRead: false,
    // batch off: one JSON-RPC request per HTTP request, so requests are deterministic and replayable.
    transport: http(url, {
      batch: false,
      retryCount: RPC_RETRY_COUNT,
      timeout: 0, // ours, started once a slot is held (limitedFetch); viem's would count the queue
      fetchFn: limitedFetch(limit, () => globalThis.fetch, timeoutMs),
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
