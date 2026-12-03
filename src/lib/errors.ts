import { BaseError, HttpRequestError, RpcRequestError, TimeoutError } from 'viem';
import { UNSAFE } from './sanitize.js';

export const ERROR_CODES = [
  'INVALID_INPUT',
  'CHAIN_NOT_CONFIGURED',
  'NOT_FOUND',
  'INDEXER_NOT_CONFIGURED',
  'SIMULATION_UNAVAILABLE',
  'UPSTREAM_ERROR',
  'UPSTREAM_TIMEOUT',
  'RATE_LIMITED',
  'INTERNAL',
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export class AppError extends Error {
  override readonly name = 'AppError';
  readonly code: ErrorCode;
  readonly retryable: boolean;

  constructor(
    code: ErrorCode,
    message: string,
    opts: { retryable?: boolean; cause?: unknown } = {},
  ) {
    super(message, opts.cause === undefined ? undefined : { cause: opts.cause });
    this.code = code;
    this.retryable = opts.retryable ?? false;
  }
}

const INTERNAL_MESSAGE = 'Internal error';

// No status means no HTTP response arrived (DNS failure, connection refused or reset, fetch failed): transient.
function isRetryableHttp(status: number | undefined): boolean {
  return status === undefined || status === 429 || status >= 500;
}

// Generous memory bound only; the client-facing cap is applied by clientMessage, after redaction.
const MAX_STORED_MESSAGE = 4000;
const MAX_CLIENT_MESSAGE = 200;

// Upstream text is untrusted: drop control characters. Redaction and the length cap happen at
// output (clientMessage), so a cut can never leave part of a secret behind.
function cleanUpstreamMessage(text: string): string {
  return Array.from(text.replace(UNSAFE, '')).slice(0, MAX_STORED_MESSAGE).join('');
}

/** Message for a client: secrets redacted first, then capped by code points. */
export function clientMessage(message: string, secrets: string[]): string {
  return Array.from(redact(message, secrets)).slice(0, MAX_CLIENT_MESSAGE).join('');
}

function fromViem(e: BaseError): AppError {
  if (e.walk((err) => err instanceof TimeoutError) instanceof TimeoutError) {
    return new AppError('UPSTREAM_TIMEOUT', 'Upstream request timed out', {
      retryable: true,
      cause: e,
    });
  }
  const http = e.walk((err) => err instanceof HttpRequestError);
  if (http instanceof HttpRequestError) {
    return new AppError('UPSTREAM_ERROR', cleanUpstreamMessage(e.shortMessage), {
      retryable: isRetryableHttp(http.status),
      cause: e,
    });
  }
  // A JSON-RPC error body on a non-2xx response (e.g. a provider's 429) arrives as RpcRequestError
  // with the HTTP status; without a status it was an HTTP 200 JSON-RPC error, which is not transient.
  const rpc = e.walk((err) => err instanceof RpcRequestError);
  const status = rpc instanceof RpcRequestError ? rpc.status : undefined;
  return new AppError('UPSTREAM_ERROR', cleanUpstreamMessage(e.shortMessage), {
    retryable: status !== undefined && isRetryableHttp(status),
    cause: e,
  });
}

/** Maps any thrown value to an AppError; pass its message through clientMessage before returning it. */
export function toAppError(e: unknown): AppError {
  if (e instanceof AppError) return e;
  if (e instanceof BaseError) return fromViem(e);
  return new AppError('INTERNAL', INTERNAL_MESSAGE, { cause: e });
}

/** Replaces every occurrence of each non-empty secret, longest secret first. */
export function redact(text: string, secrets: string[]): string {
  const ordered = secrets.filter((s) => s.length > 0).sort((a, b) => b.length - a.length);
  return ordered.reduce((acc, s) => acc.split(s).join('[REDACTED]'), text);
}
