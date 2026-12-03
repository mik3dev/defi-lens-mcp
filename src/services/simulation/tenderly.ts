import { type Address, getAddress, type Hex, toEventSelector } from 'viem';
import { z } from 'zod/v4';
import { CHAINS, type ChainId, NATIVE_ADDRESS } from '../../chains.js';
import type { AppContext } from '../../context.js';
import { pinBlock } from '../../lib/blocks.js';
import { AppError } from '../../lib/errors.js';
import { isBodyTooLarge, requestJson } from '../../lib/http.js';
import { sameAddress, topicAddress } from './addresses.js';
import { normalizeBalanceDiffs } from './normalize.js';
import type {
  BalanceDiff,
  NativeTransfer,
  NormalizedSim,
  SimLog,
  SimTx,
  SimulationBackend,
} from './types.js';

/**
 * Longer than other upstream calls: Tenderly answers a wrong key with 403 only after about 50 s,
 * and a shorter timeout would surface rejected credentials as UPSTREAM_TIMEOUT. Capped by the tool
 * timeout, see tenderlyTimeoutMs.
 */
export const TENDERLY_TIMEOUT_MS = 60_000;
/** Margin by which the Tenderly deadline precedes the tool timeout, so it answers first. */
const TOOL_TIMEOUT_MARGIN_MS = 5_000;
const MIN_TENDERLY_TIMEOUT_MS = 1_000;

/** Tenderly HTTP deadline: TENDERLY_TIMEOUT_MS, but at least 5 s inside the tool timeout (min 1 s). */
export function tenderlyTimeoutMs(toolTimeoutMs: number): number {
  return Math.max(
    MIN_TENDERLY_TIMEOUT_MS,
    Math.min(TENDERLY_TIMEOUT_MS, toolTimeoutMs - TOOL_TIMEOUT_MARGIN_MS),
  );
}
/** Quick-mode responses are about 65 KB. */
const MAX_BODY_BYTES = 2_000_000;
const API = 'https://api.tenderly.co/api/v1';
const NATIVE_STANDARD = 'NativeCurrency';
const ERC20_STANDARD = 'ERC20';
const TRANSFER_TOPIC = toEventSelector('Transfer(address,address,uint256)');
const ERC721_TOPICS = 4;

const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
const hex = z.string().regex(/^0x([0-9a-fA-F]{2})*$/);
const uint = z.string().regex(/^\d+$/);

const assetChange = z.object({
  token_info: z.object({ standard: z.string(), contract_address: address.nullish() }),
  from: address.nullish(),
  to: address.nullish(),
  raw_amount: uint.nullish(),
});

const responseSchema = z.object({
  transaction: z.object({
    status: z.boolean(),
    gas_used: z.number().int().nonnegative(),
    transaction_info: z.object({
      logs: z
        .array(z.object({ raw: z.object({ address, topics: z.array(hex), data: hex }) }))
        .nullish(),
      asset_changes: z.array(assetChange).nullish(),
      balance_diff: z.array(z.object({ address, original: uint, dirty: uint })).nullish(),
      call_trace: z.object({ output: hex.nullish() }).nullish(),
    }),
  }),
});

type TenderlySim = z.infer<typeof responseSchema>['transaction'];
type AssetChange = z.infer<typeof assetChange>;

function toLogs(info: TenderlySim['transaction_info']): SimLog[] {
  return (info.logs ?? []).map(({ raw }) => ({
    address: getAddress(raw.address),
    topics: raw.topics as Hex[],
    data: raw.data as Hex,
  }));
}

function toNativeTransfers(changes: readonly AssetChange[]): NativeTransfer[] {
  return changes.flatMap((c) =>
    c.token_info.standard === NATIVE_STANDARD && c.from && c.to && c.raw_amount != null
      ? [{ from: getAddress(c.from), to: getAddress(c.to), value: BigInt(c.raw_amount) }]
      : [],
  );
}

/** Non-zero net ERC-20 movement for `owner` per token, in first-seen order. */
function erc20Diffs(changes: readonly AssetChange[], owner: Address): BalanceDiff[] {
  const net = new Map<string, bigint>();
  for (const c of changes) {
    const token = c.token_info.contract_address;
    if (c.token_info.standard !== ERC20_STANDARD || !token || c.raw_amount == null) continue;
    const amount = BigInt(c.raw_amount);
    const delta =
      (sameAddress(c.to, owner) ? amount : 0n) - (sameAddress(c.from, owner) ? amount : 0n);
    net.set(token.toLowerCase(), (net.get(token.toLowerCase()) ?? 0n) + delta);
  }
  return [...net]
    .filter(([, diff]) => diff !== 0n)
    .map(([token, diff]) => ({ token: getAddress(token), diff }));
}

/**
 * Net ERC-721 count movement for `owner` per token contract, from 4-topic Transfer logs (ERC-20
 * Transfers carry 3 topics and come from asset_changes), matching the rpc backend's balanceOf diffs.
 */
function erc721Diffs(logs: readonly SimLog[], owner: Address): BalanceDiff[] {
  const net = new Map<string, bigint>();
  for (const log of logs) {
    const [topic, fromTopic, toTopic] = log.topics;
    if (topic !== TRANSFER_TOPIC || log.topics.length !== ERC721_TOPICS) continue;
    if (fromTopic === undefined || toTopic === undefined) continue;
    const delta =
      (sameAddress(topicAddress(toTopic), owner) ? 1n : 0n) -
      (sameAddress(topicAddress(fromTopic), owner) ? 1n : 0n);
    const key = log.address.toLowerCase();
    net.set(key, (net.get(key) ?? 0n) + delta);
  }
  return [...net].map(([token, diff]) => ({ token: getAddress(token), diff }));
}

/**
 * Largest unexplained native outflow (balance_diff beyond the asset changes) still attributed to
 * fees. ponytail: an L1 data fee above 0.001 ETH shows up as a backend disagreement, because the
 * balance change is then reported as is.
 */
export const FEE_DISCREPANCY_BOUND_WEI = 10n ** 15n;

const touches = (c: AssetChange, owner: Address): boolean =>
  sameAddress(c.from, owner) || sameAddress(c.to, owner);

/**
 * Native diff of `owner`: the net of the NativeCurrency asset changes (value flows, no fees), which
 * matches the rpc backend. It fails closed to the real balance change when a flow is incomplete or
 * the balance moved by more than fees can explain (any gain, or a loss beyond the bound).
 */
function nativeDiffs(
  info: TenderlySim['transaction_info'],
  changes: readonly AssetChange[],
  owner: Address,
): BalanceDiff[] {
  const native = changes.filter((c) => c.token_info.standard === NATIVE_STANDARD);
  let assetNet = 0n;
  for (const c of native) {
    if (c.raw_amount == null) continue;
    const amount = BigInt(c.raw_amount);
    assetNet +=
      (sameAddress(c.to, owner) ? amount : 0n) - (sameAddress(c.from, owner) ? amount : 0n);
  }
  const entry = (info.balance_diff ?? []).find((d) => sameAddress(d.address, owner));
  if (!entry) return [{ token: NATIVE_ADDRESS, diff: assetNet }]; // nothing to cross-check
  const balanceNet = BigInt(entry.dirty) - BigInt(entry.original);
  const incomplete = native.some((c) => c.raw_amount == null && touches(c, owner));
  const gap = balanceNet - assetNet;
  const unexplained = gap > 0n || gap < -FEE_DISCREPANCY_BOUND_WEI;
  return [{ token: NATIVE_ADDRESS, diff: incomplete || unexplained ? balanceNet : assetNet }];
}

function normalize(sim: TenderlySim, tx: SimTx, blockNumber: bigint): NormalizedSim {
  const info = sim.transaction_info;
  const changes = info.asset_changes ?? [];
  const output = info.call_trace?.output;
  const logs = toLogs(info);
  return {
    backend: 'tenderly',
    status: sim.status ? 'success' : 'reverted',
    revertData: !sim.status && output && output !== '0x' ? (output as Hex) : null,
    gasUsed: BigInt(sim.gas_used),
    blockNumber,
    degraded: false,
    logs,
    nativeTransfers: toNativeTransfers(changes),
    balanceDiffs: normalizeBalanceDiffs([
      ...nativeDiffs(info, changes, tx.from),
      ...erc20Diffs(changes, tx.from),
      ...erc721Diffs(logs, tx.from),
    ]),
  };
}

function requestBody(chain: ChainId, tx: SimTx, blockNumber: bigint): string {
  return JSON.stringify({
    network_id: String(CHAINS[chain].chainId),
    from: tx.from,
    to: tx.to,
    input: tx.data,
    value: tx.value.toString(),
    ...(tx.gas === undefined ? {} : { gas: Number(tx.gas) }),
    gas_price: '0',
    // Runs at the start of block_number, i.e. on top of `blockNumber`.
    block_number: Number(blockNumber + 1n),
    save: false,
    save_if_fails: false,
    simulation_type: 'quick',
  });
}

function isAbort(e: unknown): boolean {
  return e instanceof Error && (e.name === 'AbortError' || e.name === 'TimeoutError');
}

/** Errors carry no cause: the request headers hold the access key. */
function transportError(e: unknown): AppError {
  if (isAbort(e)) {
    // Not UPSTREAM_TIMEOUT: this fires before the tool timeout and the caller can switch backend.
    return new AppError(
      'SIMULATION_UNAVAILABLE',
      'Tenderly did not answer in time; try again, or use the rpc simulation backend. If it persists, check TENDERLY_ACCESS_KEY.',
      { retryable: true },
    );
  }
  const tooLarge = isBodyTooLarge(e);
  return new AppError(
    'UPSTREAM_ERROR',
    tooLarge ? 'Tenderly response too large' : 'Tenderly request failed',
    { retryable: !tooLarge },
  );
}

function statusError(status: number): AppError {
  if (status === 401 || status === 403) {
    return new AppError('SIMULATION_UNAVAILABLE', 'Tenderly rejected the configured credentials.');
  }
  if (status === 429) {
    return new AppError('UPSTREAM_ERROR', 'Tenderly rate limit reached', { retryable: true });
  }
  return new AppError('UPSTREAM_ERROR', `Tenderly returned HTTP ${status}`, {
    retryable: status >= 500,
  });
}

async function post(
  ctx: AppContext,
  chain: ChainId,
  tx: SimTx,
  blockNumber: bigint,
): Promise<unknown> {
  const { account, project, accessKey } = ctx.config.tenderly ?? {};
  if (!account || !project || !accessKey) {
    throw new AppError('SIMULATION_UNAVAILABLE', 'Tenderly credentials are not configured.');
  }
  const url = `${API}/account/${encodeURIComponent(account)}/project/${encodeURIComponent(project)}/simulate`;
  const init: RequestInit = {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      'X-Access-Key': accessKey,
    },
    body: requestBody(chain, tx, blockNumber),
  };
  const limits = {
    timeoutMs: tenderlyTimeoutMs(ctx.config.toolTimeoutMs),
    maxBodyBytes: MAX_BODY_BYTES,
  };
  const res = await requestJson(ctx, url, init, limits).catch((e: unknown) => {
    throw transportError(e);
  });
  if (res.status < 200 || res.status >= 300) throw statusError(res.status);
  return res.body;
}

export function createTenderlyBackend(ctx: AppContext): SimulationBackend {
  return {
    name: 'tenderly',
    async simulate(chain, tx) {
      const blockNumber = tx.blockNumber ?? (await pinBlock(ctx, chain)).number;
      const body = await post(ctx, chain, tx, blockNumber);
      const parsed = responseSchema.safeParse(body);
      if (!parsed.success) {
        throw new AppError('UPSTREAM_ERROR', 'Tenderly returned an unexpected response.');
      }
      return normalize(parsed.data.transaction, tx, blockNumber);
    },
  };
}
