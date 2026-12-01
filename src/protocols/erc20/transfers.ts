import type { Address, Log } from 'viem';
import { type ChainId, getClient } from '../../chains.js';
import type { AppContext } from '../../context.js';
import { usdValue } from '../../lib/format.js';
import type { Movement } from '../../tools/movements.js';
import { transferEvent } from './abi.js';
import type { TokenInfo } from './tokens.js';

export type TransferLog = Log<bigint, number, false, typeof transferEvent, true>;

/** Closure for `scanLogs`: ERC-20 Transfer logs of `token` in a block range. */
export function fetchTransferLogs(
  ctx: AppContext,
  chain: ChainId,
  token: Address,
): (from: bigint, to: bigint) => Promise<TransferLog[]> {
  return (from, to) =>
    getClient(ctx, chain).getLogs({
      address: token,
      event: transferEvent,
      fromBlock: from,
      toBlock: to,
      strict: true,
    });
}

/** Decoded Transfer logs as movements; pending logs (no hash/block/index) are skipped. */
export function transferMovements(
  logs: TransferLog[],
  token: TokenInfo,
  price: number | null,
): Movement[] {
  return logs.flatMap((log) => {
    const { transactionHash, blockNumber, logIndex } = log;
    if (transactionHash === null || blockNumber === null || logIndex === null) return [];
    const { from, to, value } = log.args;
    return [
      {
        kind: 'transfer' as const,
        txHash: transactionHash,
        blockNumber,
        logIndex,
        from,
        to,
        legs: [{ token, amount: value }],
        usd: usdValue(value, token.decimals, price),
      },
    ];
  });
}
