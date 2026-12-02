import { type Address, type Log, parseAbi, parseEventLogs } from 'viem';
import { describe, expect, it } from 'vitest';
import { getClient } from '../../src/chains.js';
import { loadConfig } from '../../src/config.js';
import { type AppContext, createContext } from '../../src/context.js';
import { simulateTransaction } from '../../src/tools/simulate-transaction.js';
import type { SimulationData } from '../../src/tools/simulate-transaction-map.js';
import { REPLAY_TRANSACTIONS, type ReplayTransaction } from '../fixtures/replay-transactions.js';

const LIVE_TIMEOUT_MS = 180_000;
const GAS_TOLERANCE = 0.05;
const NATIVE = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
const BACKENDS = ['rpc', 'tenderly'] as const;

const ERC20_EVENTS = parseAbi([
  'event Transfer(address indexed from, address indexed to, uint256 value)',
  'event Approval(address indexed owner, address indexed spender, uint256 value)',
]);

interface Moved {
  token: string;
  from: string;
  to: string;
  amount: string;
}

interface Granted {
  token: string;
  owner: string;
  spender: string;
  amount: string;
}

interface Expected {
  /** Receipt l1Fee (OP-stack chains), else 0. */
  l1Fee: bigint;
  status: 'success' | 'reverted';
  gasUsed: bigint;
  from: Address;
  transfers: Moved[];
  approvals: Granted[];
  diffs: Record<string, string>;
}

function contextFor(backend: (typeof BACKENDS)[number]): AppContext {
  return createContext(loadConfig({ ...process.env, SIMULATION_BACKEND: backend }));
}

const byJson = <T>(items: T[]): T[] =>
  [...items].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));

/** Net change per token for `from`: ERC-20 transfers in and out, and the native value sent. */
function netDiffs(from: Address, value: bigint, moved: Moved[]): Record<string, string> {
  const net = new Map<string, bigint>([[NATIVE, -value]]);
  const me = from.toLowerCase();
  for (const m of moved) {
    const delta = (m.to === me ? BigInt(m.amount) : 0n) - (m.from === me ? BigInt(m.amount) : 0n);
    net.set(m.token, (net.get(m.token) ?? 0n) + delta);
  }
  return Object.fromEntries(
    [...net].filter(([, d]) => d !== 0n).map(([t, d]) => [t, d.toString()]),
  );
}

async function expectedFor(tx: ReplayTransaction): Promise<{ input: Input; expected: Expected }> {
  const client = getClient(contextFor('rpc'), tx.chain);
  const [mined, receipt] = await Promise.all([
    client.getTransaction({ hash: tx.hash }),
    client.getTransactionReceipt({ hash: tx.hash }),
  ]);
  const me = mined.from.toLowerCase();
  const logs = parseEventLogs({ abi: ERC20_EVENTS, logs: receipt.logs as Log[], strict: false });
  const transfers = logs.flatMap((l) =>
    l.eventName === 'Transfer' && l.args.from && l.args.to && l.args.value !== undefined
      ? [
          {
            token: l.address.toLowerCase(),
            from: l.args.from.toLowerCase(),
            to: l.args.to.toLowerCase(),
            amount: l.args.value.toString(),
          },
        ]
      : [],
  );
  const involving = transfers.filter((t) => t.from === me || t.to === me);
  const approvals = logs.flatMap((l) =>
    l.eventName === 'Approval' && l.args.owner?.toLowerCase() === me && l.args.spender
      ? [
          {
            token: l.address.toLowerCase(),
            owner: me,
            spender: l.args.spender.toLowerCase(),
            amount: (l.args.value ?? 0n).toString(),
          },
        ]
      : [],
  );
  const raw = (await client.request({
    method: 'eth_getTransactionReceipt',
    params: [tx.hash],
  })) as { l1Fee?: string } | null;
  const l1Fee = BigInt(raw?.l1Fee ?? 0);
  const status = receipt.status === 'success' ? 'success' : 'reverted';
  const input = {
    chain: tx.chain,
    from: mined.from,
    to: mined.to as Address,
    data: mined.input,
    value: mined.value.toString(),
    blockNumber: (receipt.blockNumber - 1n).toString(),
  };
  const diffs = status === 'success' ? netDiffs(mined.from, mined.value, involving) : {};
  return {
    input,
    expected: {
      l1Fee,
      status,
      gasUsed: receipt.gasUsed,
      from: mined.from,
      transfers: status === 'success' ? involving : [],
      approvals: status === 'success' ? approvals : [],
      diffs,
    },
  };
}

type Input = Parameters<typeof simulateTransaction>[1];

function observed(
  data: SimulationData,
  from: Address,
): Omit<Expected, 'gasUsed' | 'from' | 'l1Fee'> {
  const me = from.toLowerCase();
  const transfers = data.transfers
    .filter((t) => t.standard === 'erc20')
    .map((t) => ({
      token: t.token.address.toLowerCase(),
      from: t.from.toLowerCase(),
      to: t.to.toLowerCase(),
      amount: t.amount?.raw ?? '',
    }))
    .filter((t) => t.from === me || t.to === me);
  const approvals = data.approvals
    .filter((a) => a.standard === 'erc20' && a.owner.toLowerCase() === me)
    .map((a) => ({
      token: a.token.address.toLowerCase(),
      owner: a.owner.toLowerCase(),
      spender: a.spender.toLowerCase(),
      amount: a.amount?.raw ?? '',
    }));
  const diffs = Object.fromEntries(
    (data.assetChanges ?? []).map((c) => [c.token.address.toLowerCase(), c.diff.raw]),
  );
  return { status: data.status, transfers, approvals, diffs };
}

function expectMatchesReceipt(data: SimulationData, expected: Expected): void {
  const got = observed(data, expected.from);
  expect(got.status).toBe(expected.status);
  expect(byJson(got.transfers)).toEqual(byJson(expected.transfers));
  expect(byJson(got.approvals)).toEqual(byJson(expected.approvals));
  expect(got.diffs).toEqual(expected.diffs);
  if (expected.status === 'reverted') expect(data.riskFlags).toContain('REVERTS');
  const gas = Number(data.gasUsed);
  const receiptGas = Number(expected.gasUsed);
  const drift = Math.abs(gas - receiptGas) / receiptGas;
  console.log(
    `  ${data.backend}: gas ${gas} vs receipt ${receiptGas} (${(drift * 100).toFixed(2)}%)`,
  );
  expect(drift).toBeLessThanOrEqual(GAS_TOLERANCE);
}

/**
 * KNOWN DEVIATION (task 6.6 finding): on OP-stack chains the Tenderly backend reports the L1 data
 * fee as a negative native asset change although asset changes should exclude gas; the rpc backend
 * does not. Bound the extra entry by the receipt's l1Fee and drop it so everything else is compared
 * exactly. Remove this when the Tenderly backend stops reporting it.
 */
function withoutTenderlyL1Fee(data: SimulationData, l1Fee: bigint): SimulationData {
  const changes = data.assetChanges ?? [];
  const native = changes.find((c) => c.token.address.toLowerCase() === NATIVE);
  if (native === undefined) return data;
  const diff = BigInt(native.diff.raw);
  expect(diff).toBeLessThan(0n);
  expect(-diff).toBeLessThanOrEqual(2n * l1Fee);
  return { ...data, assetChanges: changes.filter((c) => c !== native) };
}

// Free Tenderly plan: 60 simulations/minute; the fixtures replay sequentially.
describe.skipIf(!process.env.LIVE)('mined-transaction replay (live)', () => {
  for (const tx of REPLAY_TRANSACTIONS) {
    it(
      `${tx.kind} on ${tx.chain} (${tx.hash}) matches its receipt on both backends`,
      async () => {
        const { input, expected } = await expectedFor(tx);
        const results: SimulationData[] = [];
        for (const backend of BACKENDS) {
          const out = await simulateTransaction(contextFor(backend), input);
          expect(out.data.backend).toBe(backend);
          expect(out.data.simulatedAtBlock).toBe(input.blockNumber);
          const data =
            backend === 'tenderly' && tx.tenderlyL1FeeDeviation
              ? withoutTenderlyL1Fee(out.data, expected.l1Fee)
              : out.data;
          expectMatchesReceipt(data, expected);
          results.push(data);
        }
        const [rpc, tenderly] = results.map((d) => observed(d, expected.from));
        expect(tenderly).toEqual(rpc);
      },
      LIVE_TIMEOUT_MS,
    );
  }
});
