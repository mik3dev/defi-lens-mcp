import {
  BaseError,
  CallExecutionError,
  ContractFunctionRevertedError,
  ExecutionRevertedError,
  HttpRequestError,
  RpcError,
  RpcRequestError,
  SocketClosedError,
  TimeoutError,
  WebSocketRequestError,
} from 'viem';
import { toAppError } from './errors.js';

/** One `allowFailure` multicall result; `result` and `error` are untrusted until checked. */
export interface Outcome {
  status: 'success' | 'failure';
  result?: unknown;
  error?: unknown;
}

/**
 * The request itself failed: timeout, HTTP or socket error, or a JSON-RPC answer with a non-2xx
 * status. The one transport classification, used by `success` and by `isExecutionRevert`.
 */
const isTransportFailure = (e: unknown): boolean =>
  e instanceof TimeoutError ||
  e instanceof HttpRequestError ||
  e instanceof WebSocketRequestError ||
  e instanceof SocketClosedError ||
  (e instanceof RpcRequestError && e.status !== undefined);

// Besides transport failures, errors that only a failed aggregate3 request can carry (a JSON-RPC
// error, or the whole eth_call reverting). viem builds per-call failures locally from each call's
// returnData, so a single token's revert or bad data never contains these.
const isRequestFailure = (e: unknown): boolean =>
  isTransportFailure(e) ||
  e instanceof CallExecutionError ||
  e instanceof RpcRequestError ||
  e instanceof RpcError;

const isRevert = (e: unknown): boolean =>
  e instanceof ExecutionRevertedError || e instanceof ContractFunctionRevertedError;

/**
 * True when an eth_call failed because its execution reverted (viem maps JSON-RPC code 3 and
 * "execution reverted" answers to ExecutionRevertedError), not because the request failed: a
 * transport failure anywhere in the cause chain wins. Check it before `success` to retry a reverted
 * chunk instead of failing the call.
 */
export function isExecutionRevert(e: unknown): boolean {
  if (!(e instanceof BaseError)) return false;
  return e.walk(isTransportFailure) === null && e.walk(isRevert) !== null;
}

/**
 * Throws the upstream AppError when a failed outcome comes from a failed multicall request rather
 * than from its own call. viem marks every call of a failed chunk as a failure wrapped in
 * ContractFunctionExecutionError, and may add a ContractFunctionRevertedError in front when the RPC
 * answered with code 3 or -32603, so only the request-level errors in the cause chain decide.
 */
function assertNotTransportFailure(outcome: Outcome | undefined): void {
  if (outcome?.status !== 'failure' || !(outcome.error instanceof BaseError)) return;
  const { error } = outcome;
  if (error.walk(isRequestFailure) === null) return;
  throw toAppError(error);
}

export const isString = (v: unknown): v is string => typeof v === 'string';
export const isNumber = (v: unknown): v is number => typeof v === 'number';
export const isBigint = (v: unknown): v is bigint => typeof v === 'bigint';

/**
 * The result of a successful call that passes `guard`; undefined when that call itself failed
 * (revert, no code, undecodable data) or returned the wrong type. A failed multicall request
 * (network, HTTP, timeout or JSON-RPC error) throws an UPSTREAM_* AppError instead.
 */
export function success<T>(
  outcome: Outcome | undefined,
  guard: (v: unknown) => v is T,
): T | undefined {
  assertNotTransportFailure(outcome);
  return outcome?.status === 'success' && guard(outcome.result) ? outcome.result : undefined;
}
