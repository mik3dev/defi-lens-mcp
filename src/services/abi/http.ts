import type { AppContext } from '../../context.js';

/** Time each ABI-service request may take, body included. */
export const ABI_FETCH_TIMEOUT_MS = 5000;
const MAX_BODY_BYTES = 4_000_000;
const ABI_LIMITS: RequestLimits = {
  timeoutMs: ABI_FETCH_TIMEOUT_MS,
  maxBodyBytes: MAX_BODY_BYTES,
};

class BodyTooLarge extends Error {
  constructor() {
    super('Upstream response too large');
  }
}

/** True for the error requestJson throws when a body passes the size cap. */
export function isBodyTooLarge(e: unknown): boolean {
  return e instanceof BodyTooLarge;
}

export interface RequestLimits {
  timeoutMs: number;
  maxBodyBytes: number;
}

export interface HttpResult {
  status: number;
  /** Parsed JSON, or undefined when the body is not JSON. Untrusted: validate before use. */
  body: unknown;
}

/** Reads at most `maxBytes` of `response`, failing as soon as the cap is passed. */
async function readCapped(
  response: Response,
  controller: AbortController,
  maxBytes: number,
): Promise<string> {
  const declared = Number(response.headers.get('content-length'));
  const tooLarge = (): never => {
    controller.abort();
    void response.body?.cancel().catch(() => undefined);
    throw new BodyTooLarge();
  };
  if (Number.isFinite(declared) && declared > maxBytes) return tooLarge();
  if (!response.body) return response.text();
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let received = 0;
  let text = '';
  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
    received += chunk.value.byteLength;
    if (received > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return tooLarge();
    }
    text += decoder.decode(chunk.value, { stream: true });
  }
  return text + decoder.decode();
}

/**
 * Requests `url` through ctx.fetch with a timeout that also covers reading the body. Rejects on
 * network errors, timeouts and bodies over the cap (checked while streaming); the URL or headers
 * may carry a key, so errors never repeat them.
 */
export async function requestJson(
  ctx: AppContext,
  url: string,
  init: RequestInit,
  limits: RequestLimits,
): Promise<HttpResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), limits.timeoutMs);
  try {
    const response = await ctx.fetch(url, { ...init, signal: controller.signal });
    const text = await readCapped(response, controller, limits.maxBodyBytes);
    try {
      return { status: response.status, body: JSON.parse(text) as unknown };
    } catch {
      return { status: response.status, body: undefined };
    }
  } finally {
    clearTimeout(timer);
  }
}

/** GET `url` as JSON with the ABI-service timeout and size cap. */
export function getJson(ctx: AppContext, url: string): Promise<HttpResult> {
  return requestJson(ctx, url, { headers: { accept: 'application/json' } }, ABI_LIMITS);
}
