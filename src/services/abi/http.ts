import type { AppContext } from '../../context.js';

/** Time each ABI-service request may take, body included. */
export const ABI_FETCH_TIMEOUT_MS = 5000;
const MAX_BODY_CHARS = 4_000_000;

export interface HttpResult {
  status: number;
  /** Parsed JSON, or undefined when the body is not JSON. Untrusted: validate before use. */
  body: unknown;
}

/**
 * GET `url` through ctx.fetch with a timeout that also covers reading the body. Rejects on network
 * errors, timeouts and oversized bodies; the URL may carry a key, so errors never repeat it.
 */
export async function getJson(ctx: AppContext, url: string): Promise<HttpResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ABI_FETCH_TIMEOUT_MS);
  try {
    const response = await ctx.fetch(url, {
      signal: controller.signal,
      headers: { accept: 'application/json' },
    });
    const text = await response.text();
    if (text.length > MAX_BODY_CHARS) throw new Error('ABI service response too large');
    try {
      return { status: response.status, body: JSON.parse(text) as unknown };
    } catch {
      return { status: response.status, body: undefined };
    }
  } finally {
    clearTimeout(timer);
  }
}
