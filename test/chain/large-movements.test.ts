import { readFileSync } from 'node:fs';
import { type Address, getAddress } from 'viem';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ChainId } from '../../src/chains.js';
import type { AppContext } from '../../src/context.js';
import {
  getLargeMovements,
  type LargeMovementsInput,
} from '../../src/tools/get-large-movements.js';
import { PINNED } from '../fixtures/blocks.js';
import { LARGE_MOVEMENTS_WALLET } from '../fixtures/wallets.js';
import { chainEndpoint } from '../helpers/chain-endpoint.js';
import { testContext } from '../helpers/context.js';

interface LogCase {
  lookbackMinutes: number;
  requestedFromBlock: string;
  toBlock: string;
  logsInRange: number;
  minAmount: string;
  minUsd: number;
}

interface TokenCase extends LogCase {
  token: Address;
  expected: { txHash: string; logIndex: number; amount: string }[];
}

interface PoolCase extends LogCase {
  pool: Address;
  expected: { txHash: string; logIndex: number; amount0: string; amount1: string }[];
}

interface WalletCase {
  address: Address;
  lookbackMinutes: number;
  requestedFromBlock: string;
  toBlock: string;
  transfersInRange: number;
  minUsd: number;
  expected: { txHash: string; token: Address; amount: string }[];
}

const readFixture = <T>(name: string): T =>
  JSON.parse(readFileSync(new URL(`../fixtures/${name}.json`, import.meta.url), 'utf8')) as T;

/** Independent filters of `cast logs` / alchemy_getAssetTransfers output (see each `commands`). */
const eth = readFixture<{ block: string; token: TokenCase; pool: PoolCase; wallet: WalletCase }>(
  'large-movements.ethereum',
);
const arb = readFixture<{
  block: string;
  token: Address;
  minAmount: string;
  requestedFromBlock: string;
  fromBlock: string;
  toBlock: string;
  requests: number;
}>('large-movements.arbitrum');

const abs = (raw: string): string => (raw.startsWith('-') ? raw.slice(1) : raw);
const sorted = (keys: string[]): string[] => [...keys].sort();

function contextFor(chain: ChainId, rpcUrl: string): AppContext {
  return testContext({ [chain]: rpcUrl }, {}, { indexerUrls: { [chain]: rpcUrl } });
}

describe('get_large_movements on ethereum', () => {
  let endpoint: Awaited<ReturnType<typeof chainEndpoint>> | undefined;

  beforeAll(async () => {
    endpoint = await chainEndpoint('ethereum', 'large-movements.ethereum');
  }, 120_000);

  afterAll(async () => {
    await endpoint?.stop();
  });

  const fresh = (): AppContext => {
    if (!endpoint) throw new Error('endpoint not started');
    return contextFor('ethereum', endpoint.rpcUrl);
  };

  const tokenInput = (threshold: Partial<LargeMovementsInput>): LargeMovementsInput => ({
    chain: 'ethereum',
    mode: 'token',
    token: eth.token.token,
    lookbackMinutes: eth.token.lookbackMinutes,
    ...threshold,
  });

  const poolInput = (threshold: Partial<LargeMovementsInput>): LargeMovementsInput => ({
    chain: 'ethereum',
    mode: 'pool',
    pool: eth.pool.pool,
    lookbackMinutes: eth.pool.lookbackMinutes,
    ...threshold,
  });

  it('token mode equals an independent filter of the same logs', async () => {
    const out = await getLargeMovements(fresh(), tokenInput({ minAmount: eth.token.minAmount }));
    expect(out.blockNumber).toBe(PINNED.ethereum.toString());
    expect(eth.block).toBe(out.blockNumber);
    expect(out.data.source).toBe('chain');
    const got = out.data.movements.map((m) => `${m.txHash}:${m.legs[0]?.amount.raw}`);
    const want = eth.token.expected.map((e) => `${e.txHash}:${e.amount}`);
    expect(sorted(got)).toEqual(sorted(want));
    expect(out.data.scan.logsScanned).toBe(eth.token.logsInRange);
    for (const m of out.data.movements) {
      expect(m.kind).toBe('transfer');
      expect(m.usd).toBeGreaterThan(0);
      expect(Date.parse(m.timestamp)).toBeGreaterThan(0);
    }
    const amounts = out.data.movements.map((m) => BigInt(m.legs[0]?.amount.raw ?? '0'));
    expect(amounts).toEqual([...amounts].sort((a, b) => (a > b ? -1 : a < b ? 1 : 0)));
  });

  it('token mode with minUsd selects the same set (DAI near 1 USD)', async () => {
    const out = await getLargeMovements(fresh(), tokenInput({ minUsd: eth.token.minUsd }));
    const got = out.data.movements.map((m) => `${m.txHash}:${m.legs[0]?.amount.raw}`);
    expect(sorted(got)).toEqual(sorted(eth.token.expected.map((e) => `${e.txHash}:${e.amount}`)));
    expect(out.data.threshold).toEqual({ minUsd: eth.token.minUsd });
  });

  it('pool mode equals an independent filter of the same Swap logs', async () => {
    for (const threshold of [{ minAmount: eth.pool.minAmount }, { minUsd: eth.pool.minUsd }]) {
      const out = await getLargeMovements(fresh(), poolInput(threshold));
      const got = out.data.movements.map(
        (m) => `${m.txHash}:${m.legs[0]?.amount.raw}:${m.legs[1]?.amount.raw}`,
      );
      const want = eth.pool.expected.map((e) => `${e.txHash}:${abs(e.amount0)}:${abs(e.amount1)}`);
      expect(sorted(got)).toEqual(sorted(want));
      expect(out.data.scan.logsScanned).toBe(eth.pool.logsInRange);
      // A positive Swap amount is what the pool received: the trader sold that token.
      const side = (signed: string) => (signed.startsWith('-') ? 'bought' : 'sold');
      for (const m of out.data.movements) {
        expect(m.kind).toBe('swap');
        expect(m.legs.map((l) => l.token.symbol)).toEqual(['USDC', 'WETH']);
        const log = eth.pool.expected.find((e) => e.txHash === m.txHash);
        if (!log) throw new Error(`unexpected swap ${m.txHash}`);
        expect(m.legs.map((l) => l.direction)).toEqual([side(log.amount0), side(log.amount1)]);
      }
    }
  });

  it('wallet mode returns the reference wallet transfers above the threshold', async () => {
    expect(getAddress(eth.wallet.address)).toBe(LARGE_MOVEMENTS_WALLET);
    const out = await getLargeMovements(fresh(), {
      chain: 'ethereum',
      mode: 'wallet',
      address: LARGE_MOVEMENTS_WALLET,
      minUsd: eth.wallet.minUsd,
    });
    expect(out.data.source).toBe('indexer');
    expect(out.data.subject).toEqual({ address: LARGE_MOVEMENTS_WALLET });
    const got = out.data.movements.map(
      (m) => `${m.txHash}:${m.legs[0]?.token.address}:${m.legs[0]?.amount.raw}`,
    );
    const want = eth.wallet.expected.map((e) => `${e.txHash}:${e.token}:${e.amount}`);
    expect(sorted(got)).toEqual(sorted(want));
    expect(out.data.scan).toEqual({
      requestedFromBlock: eth.wallet.requestedFromBlock,
      fromBlock: eth.wallet.requestedFromBlock,
      toBlock: eth.wallet.toBlock,
      requests: 2,
      logsScanned: eth.wallet.transfersInRange,
      truncated: false,
    });
    expect(out.warnings).toEqual([]);
  });

  it('reports the scanned range and it lies within the requested range', async () => {
    const out = await getLargeMovements(fresh(), tokenInput({ minAmount: eth.token.minAmount }));
    const { scan } = out.data;
    expect(scan).toEqual({
      requestedFromBlock: eth.token.requestedFromBlock,
      fromBlock: eth.token.requestedFromBlock,
      toBlock: eth.token.toBlock,
      requests: 1,
      logsScanned: eth.token.logsInRange,
      truncated: false,
    });
    expect(BigInt(scan.fromBlock)).toBeGreaterThanOrEqual(BigInt(scan.requestedFromBlock));
    expect(scan.toBlock).toBe(out.blockNumber);
    for (const m of out.data.movements) {
      expect(BigInt(m.blockNumber)).toBeGreaterThanOrEqual(BigInt(scan.fromBlock));
      expect(BigInt(m.blockNumber)).toBeLessThanOrEqual(BigInt(scan.toBlock));
    }
    expect(out.warnings).toEqual([]);
  });
});

describe('get_large_movements on arbitrum', () => {
  let endpoint: Awaited<ReturnType<typeof chainEndpoint>> | undefined;

  beforeAll(async () => {
    endpoint = await chainEndpoint('arbitrum', 'large-movements.arbitrum');
  }, 120_000);

  afterAll(async () => {
    await endpoint?.stop();
  });

  it('token mode with the default lookback is truncated by the budget and says so', async () => {
    if (!endpoint) throw new Error('endpoint not started');
    const out = await getLargeMovements(contextFor('arbitrum', endpoint.rpcUrl), {
      chain: 'arbitrum',
      mode: 'token',
      token: arb.token,
      minAmount: arb.minAmount,
    });
    expect(out.blockNumber).toBe(PINNED.arbitrum.toString());
    expect(arb.block).toBe(out.blockNumber);
    expect(out.data.scan).toMatchObject({
      requestedFromBlock: arb.requestedFromBlock,
      fromBlock: arb.fromBlock,
      toBlock: arb.toBlock,
      requests: arb.requests,
      truncated: true,
    });
    expect(out.warnings).toContain(
      `Scanned blocks ${arb.fromBlock}–${arb.toBlock} of the requested ${arb.requestedFromBlock}–${arb.toBlock}: scan budget reached. Shorten lookbackMinutes or raise LOGS_MAX_REQUESTS.`,
    );
  });
});
