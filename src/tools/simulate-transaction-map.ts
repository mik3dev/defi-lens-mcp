import { type Address, getAddress } from 'viem';
import { type Amount, toAmount, usdValue } from '../lib/format.js';
import { FALLBACK_SYMBOL } from '../lib/sanitize.js';
import type { TokenInfo } from '../protocols/erc20/tokens.js';
import type {
  ApprovalRecord,
  RiskFlag,
  TransferRecord,
  UsdOf,
} from '../services/simulation/analyze.js';
import type { AbiSource, NormalizedSim } from '../services/simulation/types.js';

export const MAX_LISTED = 100;
const DEGRADED_WARNING =
  'Simulation backend could not trace asset changes: only status and gas are reported.';

export interface DecodedCallInput {
  functionName: string;
  signature: string;
  args: { name: string; type: string; value: string }[];
  abiSource: AbiSource;
}

export interface MapInput {
  sim: NormalizedSim;
  to: Address;
  decodedCall: DecodedCallInput | null;
  revertReason: string | null;
  transfers: TransferRecord[];
  approvals: ApprovalRecord[];
  flags: RiskFlag[];
  /** Readable token descriptors keyed by lowercase address. */
  tokens: Map<string, TokenInfo>;
  /** USD price per lowercase token address; absent or null = unpriced. */
  usd: Map<string, number | null>;
  /** True when the caller pinned a block other than latest. */
  historical: boolean;
}

export interface AssetChange {
  token: TokenInfo;
  diff: Amount;
  usd: number | null;
}

export interface TransferEntry {
  standard: TransferRecord['standard'];
  token: TokenInfo;
  from: Address;
  to: Address;
  amount?: Amount;
  tokenId?: string;
}

export interface ApprovalEntry {
  standard: ApprovalRecord['standard'];
  token: TokenInfo;
  owner: Address;
  spender: Address;
  amount?: Amount;
  tokenId?: string;
  approved?: boolean;
  unlimited: boolean;
}

export interface SimulationData {
  backend: 'rpc' | 'tenderly';
  simulatedAtBlock: string;
  status: 'success' | 'reverted';
  revertReason: string | null;
  gasUsed: string | null;
  decodedCall: ({ contract: Address } & DecodedCallInput) | null;
  assetChanges: AssetChange[] | null;
  transfers: TransferEntry[];
  approvals: ApprovalEntry[];
  riskFlags: RiskFlag[];
}

const lower = (a: Address): string => a.toLowerCase();

/** Descriptor of `address`, or the UNKNOWN placeholder when it could not be read. */
function tokenOf(tokens: Map<string, TokenInfo>, address: Address): TokenInfo {
  const checksummed = getAddress(address);
  return (
    tokens.get(lower(address)) ?? { address: checksummed, symbol: FALLBACK_SYMBOL, decimals: 0 }
  );
}

/**
 * USD value of a balance diff of `token`, or null without a price or without token metadata
 * (placeholder decimals would give a wrong value). Used for assetChanges and for risk flags.
 */
export function usdOfDiff(tokens: Map<string, TokenInfo>, usd: Map<string, number | null>): UsdOf {
  return (token, diff) => {
    const info = tokens.get(lower(token));
    return info === undefined ? null : usdValue(diff, info.decimals, usd.get(lower(token)) ?? null);
  };
}

function amountFields(
  info: TokenInfo,
  record: { amount?: bigint; tokenId?: bigint },
): { amount?: Amount; tokenId?: string } {
  return {
    ...(record.amount !== undefined && { amount: toAmount(record.amount, info.decimals) }),
    ...(record.tokenId !== undefined && { tokenId: record.tokenId.toString() }),
  };
}

function toTransfer(t: TransferRecord, tokens: Map<string, TokenInfo>): TransferEntry {
  const token = tokenOf(tokens, t.token);
  return {
    standard: t.standard,
    token,
    from: getAddress(t.from),
    to: getAddress(t.to),
    ...amountFields(token, t),
  };
}

function toApproval(a: ApprovalRecord, tokens: Map<string, TokenInfo>): ApprovalEntry {
  const token = tokenOf(tokens, a.token);
  return {
    standard: a.standard,
    token,
    owner: getAddress(a.owner),
    spender: getAddress(a.spender),
    ...amountFields(token, a),
    ...(a.approved !== undefined && { approved: a.approved }),
    unlimited: a.unlimited,
  };
}

function toAssetChanges(input: MapInput): AssetChange[] | null {
  const { balanceDiffs } = input.sim;
  if (balanceDiffs === null) return null;
  const usdOf = usdOfDiff(input.tokens, input.usd);
  return balanceDiffs.map((d) => {
    const token = tokenOf(input.tokens, d.token);
    return { token, diff: toAmount(d.diff, token.decimals), usd: usdOf(d.token, d.diff) };
  });
}

function capWarning(kind: string, total: number): string[] {
  return total > MAX_LISTED ? [`Showing the first ${MAX_LISTED} of ${total} ${kind}.`] : [];
}

function warningsOf(input: MapInput): string[] {
  return [
    ...(input.sim.degraded ? [DEGRADED_WARNING] : []),
    ...(input.historical
      ? [
          `Simulated against historical block ${input.sim.blockNumber}; USD values use current prices.`,
        ]
      : []),
    ...capWarning('transfers', input.transfers.length),
    ...capWarning('approvals', input.approvals.length),
  ];
}

/** Pure mapping of the analysed simulation to the tool's `data` and its warnings (no stale-price ones). */
export function toSimulationData(input: MapInput): { data: SimulationData; warnings: string[] } {
  const { sim } = input;
  const data: SimulationData = {
    backend: sim.backend,
    simulatedAtBlock: sim.blockNumber.toString(),
    status: sim.status,
    revertReason: input.revertReason,
    gasUsed: sim.gasUsed === null ? null : sim.gasUsed.toString(),
    decodedCall: input.decodedCall ? { contract: input.to, ...input.decodedCall } : null,
    assetChanges: toAssetChanges(input),
    transfers: input.transfers.slice(0, MAX_LISTED).map((t) => toTransfer(t, input.tokens)),
    approvals: input.approvals.slice(0, MAX_LISTED).map((a) => toApproval(a, input.tokens)),
    riskFlags: [...input.flags],
  };
  return { data, warnings: warningsOf(input) };
}
