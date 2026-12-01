import { BaseError } from 'viem';

export const MAX_LOGS_SCANNED = 20_000;

export interface ScanBudget {
  maxBlockRange: number;
  maxRequests: number;
  maxLogs: number;
}

export interface ScanReport {
  requestedFromBlock: bigint;
  /** Oldest block actually covered. */
  fromBlock: bigint;
  toBlock: bigint;
  requests: number;
  logsScanned: number;
  truncated: boolean;
  /**
   * Why the scan stopped short (null when it covered the range): the request budget, the log
   * budget, or a single block whose logs the provider refuses to return in one request.
   */
  stoppedBy: ScanStop | null;
}

export type ScanStop = 'requests' | 'logs' | 'range';

const INVALID_REQUEST_CODE = -32600;
const ALCHEMY_RANGE_TEXT = /block range/i;
const PROVIDER_RANGE_TEXTS: readonly RegExp[] = [
  /query returned more than \d+ results/i,
  /exceed(s|ed)? (the )?max(imum)? block range/i,
  /block range (is )?too (large|wide)/i,
];

/**
 * First block of the lookback window ending at `latest`, clamped at genesis. The window is
 * inclusive: `blocks` blocks (at least one) from the result through `latest`.
 */
export function lookbackToFromBlock(
  latest: bigint,
  lookbackMinutes: number,
  blockTimeSeconds: number,
): bigint {
  const raw = BigInt(Math.floor((lookbackMinutes * 60) / blockTimeSeconds));
  const blocks = raw > 0n ? raw : 1n;
  return latest >= blocks ? latest - blocks + 1n : 0n;
}

function asRecord(e: unknown): Record<string, unknown> | undefined {
  return typeof e === 'object' && e !== null ? (e as Record<string, unknown>) : undefined;
}

function textOf(node: Record<string, unknown>): string {
  return ['details', 'message']
    .map((k) => node[k])
    .filter((v): v is string => typeof v === 'string')
    .join('\n');
}

function isRangeNode(e: unknown): boolean {
  const node = asRecord(e);
  if (node === undefined) return false;
  const text = textOf(node);
  if (node['code'] === INVALID_REQUEST_CODE && ALCHEMY_RANGE_TEXT.test(text)) return true;
  return PROVIDER_RANGE_TEXTS.some((re) => re.test(text));
}

/** True when the provider rejected an eth_getLogs span as too wide or too large. */
export function isLogRangeError(e: unknown): boolean {
  if (e instanceof BaseError) return e.walk((err) => isRangeNode(err)) !== null;
  return isRangeNode(e);
}

/**
 * Fetches logs newest-first in windows of `maxBlockRange` blocks, halving the window on range
 * errors, until the range is covered or a request/log budget is exhausted.
 */
export async function scanLogs<T>(
  fetchRange: (fromBlock: bigint, toBlock: bigint) => Promise<T[]>,
  range: { fromBlock: bigint; toBlock: bigint },
  budget: ScanBudget,
): Promise<{ logs: T[]; report: ScanReport }> {
  let logs: T[] = [];
  let requests = 0;
  let window = BigInt(Math.max(1, Math.floor(budget.maxBlockRange)));
  let cursor = range.toBlock; // newest block not yet covered
  let stoppedBy: ScanStop | null = null;
  while (cursor >= range.fromBlock) {
    if (logs.length >= budget.maxLogs) {
      stoppedBy = 'logs';
      break;
    }
    if (requests >= budget.maxRequests) {
      stoppedBy = 'requests';
      break;
    }
    const from = cursor - window + 1n > range.fromBlock ? cursor - window + 1n : range.fromBlock;
    requests += 1;
    try {
      logs = [...logs, ...(await fetchRange(from, cursor))];
      cursor = from - 1n;
    } catch (e) {
      if (!isLogRangeError(e)) throw e;
      if (from === cursor) {
        stoppedBy = 'range'; // a single block is over the limit: halving cannot help
        break;
      }
      window = window > 1n ? window / 2n : 1n;
    }
  }
  const covered = cursor + 1n;
  return {
    logs,
    report: {
      requestedFromBlock: range.fromBlock,
      fromBlock: covered,
      toBlock: range.toBlock,
      requests,
      logsScanned: logs.length,
      truncated: covered > range.fromBlock,
      stoppedBy,
    },
  };
}
