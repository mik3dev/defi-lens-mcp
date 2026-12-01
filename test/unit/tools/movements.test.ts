import type { Address, Hash } from 'viem';
import { describe, expect, it, vi } from 'vitest';
import type { AppContext } from '../../../src/context.js';
import { transferEvent } from '../../../src/protocols/erc20/abi.js';
import type { TokenInfo } from '../../../src/protocols/erc20/tokens.js';
import {
  fetchTransferLogs,
  type TransferLog,
  transferMovements,
} from '../../../src/protocols/erc20/transfers.js';
import { type Movement, rankMovements } from '../../../src/tools/movements.js';

const A = '0x00000000000000000000000000000000000000a1' as Address;
const B = '0x00000000000000000000000000000000000000b2' as Address;
const USDC: TokenInfo = { address: A, symbol: 'USDC', decimals: 6 };
const hash = (n: number): Hash => `0x${n.toString(16).padStart(64, '0')}`;

function transferLog(over: Partial<TransferLog> = {}): TransferLog {
  return {
    address: A,
    args: { from: A, to: B, value: 2_500000n },
    transactionHash: hash(1),
    blockNumber: 100n,
    logIndex: 3,
    ...over,
  } as TransferLog;
}

function mv(usd: number | null, amount: bigint, blockNumber = 1n, logIndex = 0): Movement {
  return {
    kind: 'transfer',
    txHash: hash(Number(blockNumber) * 100 + logIndex),
    blockNumber,
    logIndex,
    from: A,
    to: B,
    legs: [{ token: USDC, amount }],
    usd,
  };
}

describe('transferMovements', () => {
  it('decodes a Transfer log with its usd value', () => {
    expect(transferMovements([transferLog()], USDC, 1)).toEqual([
      {
        kind: 'transfer',
        txHash: hash(1),
        blockNumber: 100n,
        logIndex: 3,
        from: A,
        to: B,
        legs: [{ token: USDC, amount: 2500000n }],
        usd: 2.5,
      },
    ]);
  });

  it('has null usd without a price', () => {
    expect(transferMovements([transferLog()], USDC, null)[0]?.usd).toBeNull();
  });

  it('skips pending logs', () => {
    const pending = (field: string): TransferLog =>
      ({ ...transferLog(), [field]: null }) as unknown as TransferLog;
    const logs = [pending('transactionHash'), pending('blockNumber'), pending('logIndex')];
    expect(transferMovements(logs, USDC, 1)).toEqual([]);
  });
});

describe('fetchTransferLogs', () => {
  it('queries getLogs by token address, Transfer event and block range', async () => {
    const getLogs = vi.fn().mockResolvedValue([]);
    const ctx = { clients: { ethereum: { getLogs } } } as unknown as AppContext;
    await fetchTransferLogs(ctx, 'ethereum', A)(10n, 20n);
    expect(getLogs).toHaveBeenCalledWith({
      address: A,
      event: transferEvent,
      fromBlock: 10n,
      toBlock: 20n,
      strict: true,
    });
    expect(transferEvent.name).toBe('Transfer');
  });
});

describe('rankMovements', () => {
  it('minUsd drops below-threshold and unpriced, sorts desc, respects limit', () => {
    const input = [mv(99.99, 1n), mv(null, 9n), mv(100, 2n), mv(500, 3n), mv(250, 4n)];
    const out = rankMovements(input, { minUsd: 100 }, 2);
    expect(out.map((m) => m.usd)).toEqual([500, 250]);
    expect(rankMovements(input, { minUsd: 100 }, 10).map((m) => m.usd)).toEqual([500, 250, 100]);
  });

  it('minAmount compares legs[0].amount and sorts by it desc', () => {
    const input = [mv(1, 4n), mv(1, 5n), mv(1, 9n), mv(null, 7n)];
    expect(rankMovements(input, { minAmount: 5n }, 10).map((m) => m.legs[0]?.amount)).toEqual([
      9n,
      7n,
      5n,
    ]);
  });

  it('ties resolve to the newer movement first', () => {
    const input = [mv(10, 1n, 5n, 1), mv(10, 1n, 6n, 0), mv(10, 1n, 5n, 2)];
    const out = rankMovements(input, { minUsd: 1 }, 10);
    expect(out.map((m) => [m.blockNumber, m.logIndex])).toEqual([
      [6n, 0],
      [5n, 2],
      [5n, 1],
    ]);
  });

  it('does not mutate the input array', () => {
    const input = [mv(1, 1n), mv(3, 3n), mv(2, 2n)];
    const snapshot = [...input];
    const out = rankMovements(input, { minUsd: 0 }, 10);
    expect(input).toEqual(snapshot);
    expect(out).not.toBe(input);
  });
});
