import { BaseError, HttpRequestError, RpcRequestError, TimeoutError } from 'viem';

export type ErrorCode =
  | 'INVALID_INPUT'
  | 'CHAIN_NOT_CONFIGURED'
  | 'NOT_FOUND'
  | 'INDEXER_NOT_CONFIGURED'
  | 'SIMULATION_UNAVAILABLE'
  | 'UPSTREAM_ERROR'
  | 'UPSTREAM_TIMEOUT'
  | 'RATE_LIMITED'
  | 'INTERNAL';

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

const MAX_UPSTREAM_MESSAGE = 200;

// Upstream text is untrusted: drop control characters, redact secrets, then cap the length by code
// points. Redacting before truncating means a cut can never leave half a secret in the message.
function cleanUpstreamMessage(text: string, secrets: string[]): string {
  const redacted = redact(text.replace(/\p{C}/gu, ''), secrets);
  return Array.from(redacted).slice(0, MAX_UPSTREAM_MESSAGE).join('');
}

function fromViem(e: BaseError, secrets: string[]): AppError {
  if (e.walk((err) => err instanceof TimeoutError) instanceof TimeoutError) {
    return new AppError('UPSTREAM_TIMEOUT', 'Upstream request timed out', {
      retryable: true,
      cause: e,
    });
  }
  const http = e.walk((err) => err instanceof HttpRequestError);
  if (http instanceof HttpRequestError) {
    return new AppError('UPSTREAM_ERROR', cleanUpstreamMessage(e.shortMessage, secrets), {
      retryable: isRetryableHttp(http.status),
      cause: e,
    });
  }
  // A JSON-RPC error body on a non-2xx response (e.g. a provider's 429) arrives as RpcRequestError
  // with the HTTP status; without a status it was an HTTP 200 JSON-RPC error, which is not transient.
  const rpc = e.walk((err) => err instanceof RpcRequestError);
  const status = rpc instanceof RpcRequestError ? rpc.status : undefined;
  return new AppError('UPSTREAM_ERROR', cleanUpstreamMessage(e.shortMessage, secrets), {
    retryable: status !== undefined && isRetryableHttp(status),
    cause: e,
  });
}

/**
 * Maps any thrown value to an AppError whose message is safe to return to clients; upstream text
 * is redacted of `secrets` before it is capped.
 */
export function toAppError(e: unknown, secrets: string[] = []): AppError {
  if (e instanceof AppError) return e;
  if (e instanceof BaseError) return fromViem(e, secrets);
  return new AppError('INTERNAL', INTERNAL_MESSAGE, { cause: e });
}

/** Replaces every occurrence of each non-empty secret, longest secret first. */
export function redact(text: string, secrets: string[]): string {
  const ordered = secrets.filter((s) => s.length > 0).sort((a, b) => b.length - a.length);
  return ordered.reduce((acc, s) => acc.split(s).join('[REDACTED]'), text);
}
