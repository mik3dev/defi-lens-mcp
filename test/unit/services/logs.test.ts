import { HttpRequestError, InvalidRequestRpcError, RpcRequestError } from 'viem';
import { describe, expect, it } from 'vitest';
import {
  isLogRangeError,
  lookbackToFromBlock,
  MAX_LOGS_SCANNED,
  type ScanBudget,
  scanLogs,
} from '../../../src/services/logs.js';

const ALCHEMY_MESSAGE =
  'Under the Free tier plan, you can make eth_getLogs requests with up to a 10 block range. Based on your parameters, this block range should work: [0x1945aa9, 0x1945ab2]. Upgrade to PAYG for expanded block range.';
const UNSUPPORTED_MESSAGE = 'Unsupported method: eth_foo on ETH_MAINNET';
const CU_MESSAGE =
  'Your app has exceeded its compute units per second capacity. If you have retries enabled, you can safely ignore this message.';

const body = { method: 'eth_getLogs' };
const url = 'https://h/v2/KEY';

function rpcError(code: number, message: string, status?: number): RpcRequestError {
  return new RpcRequestError({
    body,
    url,
    error: { code, message },
    ...(status === undefined ? {} : { status }),
  } as ConstructorParameters<typeof RpcRequestError>[0]);
}

function rangeError(): InvalidRequestRpcError {
  return new InvalidRequestRpcError(rpcError(-32600, ALCHEMY_MESSAGE, 400));
}

type Call = [bigint, bigint];

function recorder(impl: (from: bigint, to: bigint, n: number) => number | Error = () => 1): {
  calls: Call[];
  fetch: (from: bigint, to: bigint) => Promise<number[]>;
} {
  const calls: Call[] = [];
  return {
    calls,
    fetch: async (from, to) => {
      calls.push([from, to]);
      const out = impl(from, to, calls.length);
      if (out instanceof Error) throw out;
      return Array.from({ length: out }, (_, i) => i);
    },
  };
}

const range = { fromBlock: 0n, toBlock: 99n };
const budget = (over: Partial<ScanBudget> = {}): ScanBudget => ({
  maxBlockRange: 10,
  maxRequests: 100,
  maxLogs: 1000,
  ...over,
});

describe('lookbackToFromBlock', () => {
  it('counts the window inclusively: 60 minutes at 12 s is 300 blocks ending at latest', () => {
    expect(lookbackToFromBlock(1000n, 60, 12)).toBe(701n);
  });
  it('clamps at genesis', () => {
    expect(lookbackToFromBlock(100n, 60, 12)).toBe(0n);
  });
  it('handles sub-second block times', () => {
    expect(lookbackToFromBlock(1_000_000n, 60, 0.25)).toBe(985_601n);
  });
});

describe('MAX_LOGS_SCANNED', () => {
  it('is 20_000', () => {
    expect(MAX_LOGS_SCANNED).toBe(20_000);
  });
});

describe('isLogRangeError', () => {
  it('matches the Alchemy error as a raw object', () => {
    expect(isLogRangeError({ code: -32600, message: ALCHEMY_MESSAGE })).toBe(true);
    expect(isLogRangeError({ code: -32600, details: ALCHEMY_MESSAGE })).toBe(true);
  });
  it('matches the Alchemy error as viem InvalidRequestRpcError', () => {
    expect(isLogRangeError(rangeError())).toBe(true);
  });
  it('matches RpcRequestError with -32600', () => {
    expect(isLogRangeError(rpcError(-32600, ALCHEMY_MESSAGE, 400))).toBe(true);
  });
  it('matches other providers for any code', () => {
    expect(isLogRangeError(rpcError(-32005, 'query returned more than 10000 results'))).toBe(true);
    expect(isLogRangeError(rpcError(-32000, 'exceeds the max block range'))).toBe(true);
    expect(isLogRangeError(rpcError(-32602, 'Exceeded maximum block range: 2000'))).toBe(true);
    expect(isLogRangeError(rpcError(-32000, 'block range is too large'))).toBe(true);
    expect(isLogRangeError(new Error('block range too wide'))).toBe(true);
  });
  it('rejects -32600 with an unrelated message', () => {
    expect(isLogRangeError({ code: -32600, message: UNSUPPORTED_MESSAGE })).toBe(false);
    expect(isLogRangeError(new InvalidRequestRpcError(rpcError(-32600, UNSUPPORTED_MESSAGE)))).toBe(
      false,
    );
  });
  it('rejects block-range text on a different code for the Alchemy wording', () => {
    expect(isLogRangeError({ code: -32000, message: ALCHEMY_MESSAGE })).toBe(false);
  });
  it('rejects a 429', () => {
    expect(isLogRangeError(rpcError(429, CU_MESSAGE, 429))).toBe(false);
    expect(
      isLogRangeError(new HttpRequestError({ url, status: 429, body, details: CU_MESSAGE })),
    ).toBe(false);
  });
  it('rejects non-errors', () => {
    expect(isLogRangeError(undefined)).toBe(false);
    expect(isLogRangeError(null)).toBe(false);
    expect(isLogRangeError('block range')).toBe(false);
  });
});

describe('scanLogs', () => {
  it('walks newest first in full windows', async () => {
    const r = recorder();
    const { logs, report } = await scanLogs(r.fetch, range, budget());
    expect(r.calls).toEqual(
      Array.from({ length: 10 }, (_, i): Call => [BigInt(90 - i * 10), BigInt(99 - i * 10)]),
    );
    expect(logs).toHaveLength(10);
    expect(report).toEqual({
      requestedFromBlock: 0n,
      fromBlock: 0n,
      toBlock: 99n,
      requests: 10,
      logsScanned: 10,
      truncated: false,
      stoppedBy: null,
    });
  });

  it('clips the last window to fromBlock', async () => {
    const r = recorder();
    await scanLogs(r.fetch, { fromBlock: 5n, toBlock: 24n }, budget());
    expect(r.calls).toEqual([
      [15n, 24n],
      [5n, 14n],
    ]);
    const r2 = recorder();
    await scanLogs(r2.fetch, { fromBlock: 7n, toBlock: 24n }, budget());
    expect(r2.calls).toEqual([
      [15n, 24n],
      [7n, 14n],
    ]);
  });

  it('stops at the request budget', async () => {
    const r = recorder();
    const { report } = await scanLogs(r.fetch, range, budget({ maxRequests: 3 }));
    expect(r.calls).toEqual([
      [90n, 99n],
      [80n, 89n],
      [70n, 79n],
    ]);
    expect(report.truncated).toBe(true);
    expect(report.fromBlock).toBe(70n);
    expect(report.requests).toBe(3);
    expect(report.stoppedBy).toBe('requests');
  });

  it('is not truncated when the budget is reached exactly as fromBlock is covered', async () => {
    const r = recorder();
    const { report } = await scanLogs(r.fetch, range, budget({ maxRequests: 10 }));
    expect(report.truncated).toBe(false);
    expect(report.fromBlock).toBe(0n);
    expect(report.stoppedBy).toBeNull();
    const r2 = recorder(() => 5);
    const out = await scanLogs(r2.fetch, { fromBlock: 80n, toBlock: 99n }, budget({ maxLogs: 10 }));
    expect(out.report.truncated).toBe(false);
    expect(out.report.fromBlock).toBe(80n);
  });

  it('stops at the log budget', async () => {
    const r = recorder(() => 5);
    const { logs, report } = await scanLogs(r.fetch, range, budget({ maxLogs: 10 }));
    expect(r.calls).toHaveLength(2);
    expect(logs).toHaveLength(10);
    expect(report.logsScanned).toBe(10);
    expect(report.truncated).toBe(true);
    expect(report.fromBlock).toBe(80n);
    expect(report.stoppedBy).toBe('logs');
  });

  it('halves the window on a range error', async () => {
    const r = recorder((_f, _t, n) => (n === 1 ? rangeError() : 1));
    const { report } = await scanLogs(r.fetch, range, budget());
    expect(r.calls.slice(0, 5)).toEqual([
      [90n, 99n],
      [95n, 99n],
      [90n, 94n],
      [85n, 89n],
      [80n, 84n],
    ]);
    expect(report.requests).toBe(r.calls.length);
    expect(report.fromBlock).toBe(0n);
    expect(report.truncated).toBe(false);
  });

  it('counts failed calls against the request budget', async () => {
    const r = recorder((_f, _t, n) => (n === 1 ? rangeError() : 1));
    const { report } = await scanLogs(r.fetch, range, budget({ maxRequests: 3 }));
    expect(r.calls).toHaveLength(3);
    expect(report.requests).toBe(3);
    expect(report.fromBlock).toBe(90n);
    expect(report.truncated).toBe(true);
  });

  it('never shrinks below one block', async () => {
    const r = recorder((from, to) => (to - from + 1n > 1n ? rangeError() : 1));
    const { report } = await scanLogs(
      r.fetch,
      { fromBlock: 0n, toBlock: 2n },
      budget({ maxBlockRange: 4 }),
    );
    expect(r.calls).toEqual([
      [0n, 2n],
      [1n, 2n],
      [2n, 2n],
      [1n, 1n],
      [0n, 0n],
    ]);
    expect(report.truncated).toBe(false);
  });

  it('stops the scan when a single block exceeds the range limit', async () => {
    const r = recorder((from, to) => (from <= 7n && to >= 7n ? rangeError() : 1));
    const { logs, report } = await scanLogs(
      r.fetch,
      { fromBlock: 0n, toBlock: 9n },
      budget({ maxBlockRange: 2 }),
    );
    expect(r.calls).toEqual([
      [8n, 9n],
      [6n, 7n],
      [7n, 7n],
    ]);
    expect(logs).toHaveLength(1);
    expect(report.requests).toBe(3);
    expect(report.truncated).toBe(true);
    expect(report.fromBlock).toBe(8n);
    expect(report.stoppedBy).toBe('range');
  });

  it('propagates other errors', async () => {
    const boom = new Error('boom');
    await expect(scanLogs(recorder(() => boom).fetch, range, budget())).rejects.toBe(boom);
    const limited = new InvalidRequestRpcError(rpcError(-32600, UNSUPPORTED_MESSAGE));
    await expect(scanLogs(recorder(() => limited).fetch, range, budget())).rejects.toBe(limited);
  });

  it('propagates an HTTP 429 compute-units error', async () => {
    const e = rpcError(429, CU_MESSAGE, 429);
    await expect(scanLogs(recorder(() => e).fetch, range, budget())).rejects.toBe(e);
  });

  it('reports requestedFromBlock unchanged', async () => {
    const { report } = await scanLogs(recorder().fetch, range, budget({ maxRequests: 2 }));
    expect(report.requestedFromBlock).toBe(0n);
    expect(report.toBlock).toBe(99n);
  });

  it('does not mutate its inputs and returns fresh arrays', async () => {
    const shared = [1, 2];
    const input = { fromBlock: 0n, toBlock: 19n };
    const b = budget();
    const { logs } = await scanLogs(async () => shared, input, b);
    expect(logs).toEqual([1, 2, 1, 2]);
    expect(logs).not.toBe(shared);
    expect(shared).toEqual([1, 2]);
    expect(input).toEqual({ fromBlock: 0n, toBlock: 19n });
    expect(b).toEqual(budget());
  });
});
