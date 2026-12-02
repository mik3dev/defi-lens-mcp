import {
  type Address,
  BaseError,
  ExecutionRevertedError,
  getAddress,
  type Hex,
  isHex,
  type PublicClient,
} from 'viem';
import { simulateCalls } from 'viem/actions';
import { type ChainId, getClient, NATIVE_ADDRESS } from '../../chains.js';
import type { AppContext } from '../../context.js';
import { pinBlock } from '../../lib/blocks.js';
import { AppError, toAppError } from '../../lib/errors.js';
import { normalizeBalanceDiffs } from './normalize.js';
import type { NativeTransfer, NormalizedSim, SimLog, SimTx, SimulationBackend } from './types.js';

const METHOD_NOT_FOUND = -32601;
const INVALID_REQUEST = -32600;
/** Alchemy: `Unsupported method: <m> on <NET>` and `<m> is not available on the Free tier ...`. */
const UNSUPPORTED_TEXT = /Unsupported method|is not available on/i;
/** Providers that cannot serve state at an old block (pruned nodes, anvil before its fork block). */
const BLOCK_UNAVAILABLE_TEXT =
  /header not found|block not found|unknown block|missing trie node|state .*(pruned|unavailable|not available)|not available on past forked blocks/i;
const UNSUPPORTED_TTL_MS = 10 * 60 * 1000;
/** viem labels the native asset and emits native-transfer pseudo-logs from this address. */
const VIEM_NATIVE = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
const WORD = /^0x[0-9a-fA-F]{64}$/;

type Node = Record<string, unknown>;

function asNode(e: unknown): Node | undefined {
  return typeof e === 'object' && e !== null ? (e as Node) : undefined;
}

/** Provider text of one error node: viem keeps it in `details`, plain JSON-RPC errors in `message`. */
function textOf(node: Node): string {
  const { details, message } = node;
  if (typeof details === 'string') return details;
  return typeof message === 'string' ? message : '';
}

function anyNode(e: unknown, test: (node: Node) => boolean): boolean {
  if (e instanceof BaseError) return e.walk((err) => test(err as unknown as Node)) !== null;
  const node = asNode(e);
  return node !== undefined && test(node);
}

function isUnsupportedNode(node: Node): boolean {
  if (node['code'] === METHOD_NOT_FOUND) return true;
  return node['code'] === INVALID_REQUEST && UNSUPPORTED_TEXT.test(textOf(node));
}

/**
 * True when the provider does not serve eth_simulateV1: JSON-RPC -32601, or -32600 whose text
 * says the method is unsupported or not on this plan. The eth_getLogs range error also uses
 * -32600; the text tells them apart.
 */
export function isSimulateUnsupported(e: unknown): boolean {
  return anyNode(e, isUnsupportedNode);
}

function isBlockUnavailable(e: unknown): boolean {
  return anyNode(e, (node) => BLOCK_UNAVAILABLE_TEXT.test(textOf(node)));
}

function failure(e: unknown, blockNumber: bigint): AppError {
  if (isBlockUnavailable(e)) {
    return new AppError(
      'UPSTREAM_ERROR',
      `The RPC provider cannot serve state at block ${blockNumber}.`,
      { cause: e },
    );
  }
  return toAppError(e);
}

function topicAddress(topic: Hex): Address {
  return getAddress(`0x${topic.slice(-40)}`);
}

function toNativeTransfer(log: SimLog): NativeTransfer | null {
  const [, from, to] = log.topics;
  if (from === undefined || to === undefined || !WORD.test(log.data)) return null;
  return { from: topicAddress(from), to: topicAddress(to), value: BigInt(log.data) };
}

interface RawLog {
  address: Address;
  topics: readonly Hex[];
  data: Hex;
}

function splitLogs(raw: readonly RawLog[]): { logs: SimLog[]; nativeTransfers: NativeTransfer[] } {
  const logs: SimLog[] = [];
  const nativeTransfers: NativeTransfer[] = [];
  for (const l of raw) {
    const log: SimLog = { address: getAddress(l.address), topics: [...l.topics], data: l.data };
    if (l.address.toLowerCase() !== VIEM_NATIVE) {
      logs.push(log);
      continue;
    }
    const transfer = toNativeTransfer(log);
    if (transfer !== null) nativeTransfers.push(transfer);
  }
  return { logs, nativeTransfers };
}

function callParams(tx: SimTx): { to: Address; data: Hex; value: bigint; gas?: bigint } {
  const base = { to: tx.to, data: tx.data, value: tx.value };
  return tx.gas === undefined ? base : { ...base, gas: tx.gas };
}

async function simulatePrimary(
  client: PublicClient,
  tx: SimTx,
  blockNumber: bigint,
): Promise<NormalizedSim> {
  const res = await simulateCalls(client, {
    account: tx.from,
    calls: [callParams(tx)],
    blockNumber,
    traceAssetChanges: true,
    traceTransfers: true,
  });
  const result = res.results[0];
  if (result === undefined)
    throw new AppError('UPSTREAM_ERROR', 'The simulation returned no result.');
  const failed = result.status === 'failure';
  return {
    backend: 'rpc',
    status: failed ? 'reverted' : 'success',
    revertData: failed && result.data !== '0x' ? result.data : null,
    gasUsed: result.gasUsed,
    blockNumber,
    degraded: false,
    ...splitLogs(result.logs ?? []),
    balanceDiffs: normalizeBalanceDiffs(
      res.assetChanges.map((c) => ({
        token:
          c.token.address.toLowerCase() === VIEM_NATIVE
            ? NATIVE_ADDRESS
            : getAddress(c.token.address),
        diff: c.value.diff,
      })),
    ),
  };
}

/** Hex data the node attached to an eth_call revert, from the innermost error. */
function revertDataOf(e: unknown): Hex | null {
  if (!(e instanceof BaseError)) return null;
  const inner = asNode(e.walk());
  const raw = asNode(inner?.['data']) ?? inner;
  const data = raw?.['data'];
  return isHex(data) && data !== '0x' ? data : null;
}

function degradedResult(
  blockNumber: bigint,
  rest: Pick<NormalizedSim, 'status' | 'revertData' | 'gasUsed'>,
): NormalizedSim {
  return {
    backend: 'rpc',
    ...rest,
    blockNumber,
    degraded: true,
    logs: null,
    nativeTransfers: null,
    balanceDiffs: null,
  };
}

async function simulateDegraded(
  client: PublicClient,
  tx: SimTx,
  blockNumber: bigint,
): Promise<NormalizedSim> {
  const request = { account: tx.from, ...callParams(tx), blockNumber };
  try {
    await client.call(request);
  } catch (e) {
    if (e instanceof BaseError && e.walk((err) => err instanceof ExecutionRevertedError)) {
      return degradedResult(blockNumber, {
        status: 'reverted',
        revertData: revertDataOf(e),
        gasUsed: null,
      });
    }
    throw e;
  }
  const gasUsed = await client.estimateGas(request);
  return degradedResult(blockNumber, { status: 'success', revertData: null, gasUsed });
}

export function createRpcBackend(ctx: AppContext): SimulationBackend {
  const unsupportedKey = (chain: ChainId): string => `simunsupported:${chain}`;
  return {
    name: 'rpc',
    async simulate(chain, tx) {
      const client = getClient(ctx, chain);
      let blockNumber = tx.blockNumber;
      try {
        blockNumber ??= (await pinBlock(ctx, chain)).number;
        if (ctx.cache.has(unsupportedKey(chain)))
          return await simulateDegraded(client, tx, blockNumber);
        try {
          return await simulatePrimary(client, tx, blockNumber);
        } catch (e) {
          if (!isSimulateUnsupported(e)) throw e;
          ctx.cache.set(unsupportedKey(chain), true, UNSUPPORTED_TTL_MS);
          return await simulateDegraded(client, tx, blockNumber);
        }
      } catch (e) {
        throw failure(e, blockNumber ?? 0n);
      }
    },
  };
}
