import {
  type Abi,
  type Address,
  decodeAbiParameters,
  decodeErrorResult,
  type Hex,
  toEventSelector,
} from 'viem';
import { NATIVE_ADDRESS } from '../../chains.js';
import { sanitizeText } from '../../lib/sanitize.js';
import type { AbiSource, NormalizedSim, SimLog } from './types.js';

export interface TransferRecord {
  standard: 'native' | 'erc20' | 'erc721';
  token: Address;
  from: Address;
  to: Address;
  amount?: bigint;
  tokenId?: bigint;
}

export interface ApprovalRecord {
  standard: 'erc20' | 'erc721' | 'all';
  token: Address;
  owner: Address;
  spender: Address;
  amount?: bigint;
  tokenId?: bigint;
  approved?: boolean;
  unlimited: boolean;
}

export type RiskFlag =
  | 'REVERTS'
  | 'UNLIMITED_APPROVAL'
  | 'APPROVAL_FOR_ALL'
  | 'NET_OUTFLOW_NO_INFLOW'
  | 'UNVERIFIED_CONTRACT'
  | 'DEGRADED_SIMULATION';

/** Approvals at or above this are treated as unlimited (covers uint256 and uint96 maxima). */
export const UNLIMITED_THRESHOLD = 2n ** 96n - 1n;

const MAX_REVERT_LENGTH = 256;
const EMPTY_REVERT = 'Reverted with an empty reason';
const ERROR_SELECTOR = '0x08c379a0';
const PANIC_SELECTOR = '0x4e487b71';

const TRANSFER_TOPIC = toEventSelector('Transfer(address,address,uint256)');
const APPROVAL_TOPIC = toEventSelector('Approval(address,address,uint256)');
const APPROVAL_FOR_ALL_TOPIC = toEventSelector('ApprovalForAll(address,address,bool)');

function topicAddress(topic: Hex): Address {
  return `0x${topic.slice(-40)}` as Address;
}

function topicUint(topic: Hex): bigint {
  return BigInt(topic);
}

function decodeUint(data: Hex): bigint | null {
  try {
    const [value] = decodeAbiParameters([{ type: 'uint256' }], data);
    return value;
  } catch {
    return null;
  }
}

function decodeBool(data: Hex): boolean | null {
  try {
    const [value] = decodeAbiParameters([{ type: 'bool' }], data);
    return value;
  } catch {
    return null;
  }
}

function transferFromLog(log: SimLog): TransferRecord | null {
  const [, fromTopic, toTopic, idTopic] = log.topics;
  if (fromTopic === undefined || toTopic === undefined) return null;
  const base = { token: log.address, from: topicAddress(fromTopic), to: topicAddress(toTopic) };
  if (log.topics.length === 4 && idTopic !== undefined) {
    return { standard: 'erc721', ...base, tokenId: topicUint(idTopic) };
  }
  if (log.topics.length !== 3) return null;
  const amount = decodeUint(log.data);
  return amount === null ? null : { standard: 'erc20', ...base, amount };
}

export function extractTransfers(sim: NormalizedSim): TransferRecord[] {
  const native: TransferRecord[] = (sim.nativeTransfers ?? []).map((t) => ({
    standard: 'native',
    token: NATIVE_ADDRESS,
    from: t.from,
    to: t.to,
    amount: t.value,
  }));
  const tokens = (sim.logs ?? [])
    .filter((log) => log.topics[0] === TRANSFER_TOPIC)
    .map(transferFromLog)
    .filter((r): r is TransferRecord => r !== null);
  return [...native, ...tokens];
}

function approvalFromLog(log: SimLog): ApprovalRecord | null {
  const [, ownerTopic, spenderTopic, idTopic] = log.topics;
  if (ownerTopic === undefined || spenderTopic === undefined) return null;
  const base = {
    token: log.address,
    owner: topicAddress(ownerTopic),
    spender: topicAddress(spenderTopic),
  };
  if (log.topics.length === 4 && idTopic !== undefined) {
    return { standard: 'erc721', ...base, tokenId: topicUint(idTopic), unlimited: false };
  }
  if (log.topics.length !== 3) return null;
  const amount = decodeUint(log.data);
  if (amount === null) return null;
  return { standard: 'erc20', ...base, amount, unlimited: amount >= UNLIMITED_THRESHOLD };
}

function approvalForAllFromLog(log: SimLog): ApprovalRecord | null {
  const [, ownerTopic, operatorTopic] = log.topics;
  if (log.topics.length !== 3 || ownerTopic === undefined || operatorTopic === undefined) {
    return null;
  }
  const approved = decodeBool(log.data);
  if (approved === null) return null;
  return {
    standard: 'all',
    token: log.address,
    owner: topicAddress(ownerTopic),
    spender: topicAddress(operatorTopic),
    approved,
    unlimited: approved,
  };
}

export function extractApprovals(sim: NormalizedSim): ApprovalRecord[] {
  const records: ApprovalRecord[] = [];
  for (const log of sim.logs ?? []) {
    const topic = log.topics[0];
    const record =
      topic === APPROVAL_TOPIC
        ? approvalFromLog(log)
        : topic === APPROVAL_FOR_ALL_TOPIC
          ? approvalForAllFromLog(log)
          : null;
    if (record !== null) records.push(record);
  }
  return records;
}

function formatArg(value: unknown): string {
  return typeof value === 'bigint' ? value.toString() : String(value);
}

function decodeCustomError(revertData: Hex, abi: Abi): string | null {
  try {
    const { errorName, args } = decodeErrorResult({ abi, data: revertData });
    if (sanitizeText(errorName, MAX_REVERT_LENGTH) === '') return null;
    const text = `${errorName}(${(args ?? []).map(formatArg).join(', ')})`;
    return sanitizeText(text, MAX_REVERT_LENGTH) || null;
  } catch {
    return null;
  }
}

function decodeBuiltinError(revertData: Hex): string | null {
  const selector = revertData.slice(0, 10).toLowerCase();
  const payload = `0x${revertData.slice(10)}` as Hex;
  try {
    if (selector === ERROR_SELECTOR) {
      const [reason] = decodeAbiParameters([{ type: 'string' }], payload);
      return sanitizeText(reason, MAX_REVERT_LENGTH) || EMPTY_REVERT;
    }
    if (selector === PANIC_SELECTOR) {
      const [code] = decodeAbiParameters([{ type: 'uint256' }], payload);
      return `Panic(0x${code.toString(16)})`;
    }
  } catch {
    return null;
  }
  return null;
}

export function decodeRevert(revertData: Hex | null, abi?: Abi): string | null {
  if (revertData === null || revertData === '0x') return null;
  const builtin = decodeBuiltinError(revertData);
  if (builtin !== null) return builtin;
  const custom = abi === undefined ? null : decodeCustomError(revertData, abi);
  return custom ?? `Custom error ${revertData.slice(0, 10)}`;
}

function sameAddress(a: Address, b: Address): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

function hasNetOutflowOnly(sim: NormalizedSim, valuedTokens?: ReadonlySet<string>): boolean {
  const diffs = sim.balanceDiffs;
  if (diffs === null) return false;
  const countsAsInflow = (d: { token: Address; diff: bigint }): boolean =>
    d.diff > 0n && (valuedTokens === undefined || valuedTokens.has(d.token.toLowerCase()));
  return diffs.some((d) => d.diff < 0n) && !diffs.some(countsAsInflow);
}

/**
 * Risk flags for a simulation. NET_OUTFLOW_NO_INFLOW means `from` loses an asset and no asset
 * with a known USD price comes back: with `valuedTokens` (lowercase addresses, native included)
 * only positive diffs of those tokens count as inflow, so an airdropped worthless token cannot
 * hide an outflow; without it any positive diff counts.
 */
export function riskFlags(
  sim: NormalizedSim,
  from: Address,
  approvals: ApprovalRecord[],
  target: { hasCode: boolean; abiSource: AbiSource | null },
  valuedTokens?: ReadonlySet<string>,
): RiskFlag[] {
  const byFrom = approvals.filter((a) => sameAddress(a.owner, from));
  const flags: Array<[boolean, RiskFlag]> = [
    [sim.status === 'reverted', 'REVERTS'],
    [sim.degraded, 'DEGRADED_SIMULATION'],
    [byFrom.some((a) => a.standard === 'erc20' && a.unlimited), 'UNLIMITED_APPROVAL'],
    [byFrom.some((a) => a.standard === 'all' && a.approved === true), 'APPROVAL_FOR_ALL'],
    [hasNetOutflowOnly(sim, valuedTokens), 'NET_OUTFLOW_NO_INFLOW'],
    [
      target.hasCode && (target.abiSource === null || target.abiSource === 'signature-db'),
      'UNVERIFIED_CONTRACT',
    ],
  ];
  return flags.filter(([on]) => on).map(([, flag]) => flag);
}
