import type { AppContext } from '../../context.js';

/** Time each ABI-service request may take, body included. */
export const ABI_FETCH_TIMEOUT_MS = 5000;
const MAX_BODY_BYTES = 4_000_000;

class BodyTooLarge extends Error {
  constructor() {
    super('ABI service response too large');
  }
}

export interface HttpResult {
  status: number;
  /** Parsed JSON, or undefined when the body is not JSON. Untrusted: validate before use. */
  body: unknown;
}

/** Reads at most MAX_BODY_BYTES of `response`, failing as soon as the cap is passed. */
async function readCapped(response: Response, controller: AbortController): Promise<string> {
  const declared = Number(response.headers.get('content-length'));
  const tooLarge = (): never => {
    controller.abort();
    void response.body?.cancel().catch(() => undefined);
    throw new BodyTooLarge();
  };
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return tooLarge();
  if (!response.body) return response.text();
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let received = 0;
  let text = '';
  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
    received += chunk.value.byteLength;
    if (received > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => undefined);
      return tooLarge();
    }
    text += decoder.decode(chunk.value, { stream: true });
  }
  return text + decoder.decode();
}

/**
 * GET `url` through ctx.fetch with a timeout that also covers reading the body. Rejects on network
 * errors, timeouts and bodies over the cap (checked while streaming); the URL may carry a key, so
 * errors never repeat it.
 */
export async function getJson(ctx: AppContext, url: string): Promise<HttpResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ABI_FETCH_TIMEOUT_MS);
  try {
    const response = await ctx.fetch(url, {
      signal: controller.signal,
      headers: { accept: 'application/json' },
    });
    const text = await readCapped(response, controller);
    try {
      return { status: response.status, body: JSON.parse(text) as unknown };
    } catch {
      return { status: response.status, body: undefined };
    }
  } finally {
    clearTimeout(timer);
  }
}
