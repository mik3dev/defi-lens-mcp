import { AsyncLocalStorage } from 'node:async_hooks';

export interface RequestScope {
  upstreamRequests: number;
  /** Aborted when the tool call times out: no new upstream request starts after that. */
  signal?: AbortSignal;
}

/** Per-tool-call scope; runTool opens it, the RPC transports count every HTTP request into it. */
export const requestScope = new AsyncLocalStorage<RequestScope>();

/**
 * Runs `fn` in the current scope without its abort signal, still counting requests into it. For
 * work several calls share (a cache fill): the abort of the call that started it must not fail the
 * others. Each caller still stops at its own deadline, and the work at the RPC timeout.
 */
export function detached<T>(fn: () => Promise<T>): Promise<T> {
  const store = requestScope.getStore();
  if (store?.signal === undefined) return fn();
  const counter: RequestScope = {
    get upstreamRequests() {
      return store.upstreamRequests;
    },
    set upstreamRequests(n: number) {
      store.upstreamRequests = n;
    },
  };
  return requestScope.run(counter, fn);
}
