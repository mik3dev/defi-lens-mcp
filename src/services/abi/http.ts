import type { AppContext } from '../../context.js';
import { type HttpResult, type RequestLimits, requestJson } from '../../lib/http.js';

/** Time each ABI-service request may take, body included. */
export const ABI_FETCH_TIMEOUT_MS = 5000;
const MAX_BODY_BYTES = 4_000_000;
const ABI_LIMITS: RequestLimits = {
  timeoutMs: ABI_FETCH_TIMEOUT_MS,
  maxBodyBytes: MAX_BODY_BYTES,
};

/** GET `url` as JSON with the ABI-service timeout and size cap. */
export function getJson(ctx: AppContext, url: string): Promise<HttpResult> {
  return requestJson(ctx, url, { headers: { accept: 'application/json' } }, ABI_LIMITS);
}
