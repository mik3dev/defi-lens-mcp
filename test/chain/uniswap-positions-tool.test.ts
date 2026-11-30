import { readFileSync } from 'node:fs';
import { type Address, getAddress } from 'viem';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppContext } from '../../src/context.js';
import { getUniswapPositions } from '../../src/tools/get-uniswap-positions.js';
import { PINNED } from '../fixtures/blocks.js';
import { UNISWAP_WALLETS } from '../fixtures/wallets.js';
import { chainEndpoint } from '../helpers/chain-endpoint.js';
import { testContext } from '../helpers/context.js';

// Reading the NFTs, pools, tokens and prices through a cold anvil fork cache can exceed the default
// fork timeout. Replay timing is unchanged.
const COLD_FORK_TIMEOUT_MS = 180_000;
if (process.env.CHAIN_MODE === 'fork') vi.setConfig({ testTimeout: COLD_FORK_TIMEOUT_MS });

/** Raw values from test/fixtures/uniswap-positions.ethereum.json (derived with `cast`, see `commands`). */
interface ExpectedNft {
  tokenId: string;
  token0: Address;
  token1: Address;
  fee: number;
  tickLower: number;
  tickUpper: number;
  open: boolean;
  pool?: Address;
  currentTick?: number;
  inRange?: boolean;
  amount0?: string;
  amount1?: string;
  fees0?: string;
  fees1?: string;
}

const fixture = JSON.parse(
  readFileSync(new URL('../fixtures/uniswap-positions.ethereum.json', import.meta.url), 'utf8'),
) as { totalNfts: number; owner: Address; positions: ExpectedNft[] };

const open = fixture.positions.filter((p) => p.open);

describe('get_uniswap_positions on ethereum', () => {
  let endpoint: Awaited<ReturnType<typeof chainEndpoint>> | undefined;
  let ctx: AppContext;
  const address = UNISWAP_WALLETS.owner.ethereum;

  beforeAll(async () => {
    endpoint = await chainEndpoint('ethereum', 'uniswap-positions-tool.ethereum');
  }, 120_000);

  beforeEach(() => {
    if (!endpoint) throw new Error('No chain endpoint for ethereum');
    ctx = testContext({ ethereum: endpoint.rpcUrl });
  });

  afterAll(async () => {
    await endpoint?.stop();
  });

  it('envelope is pinned and positions are consistent with the position fixture', async () => {
    const out = await getUniswapPositions(ctx, { chain: 'ethereum', address });
    expect(out.chain).toBe('ethereum');
    expect(out.blockNumber).toBe(PINNED.ethereum.toString());
    expect(out.blockTimestamp).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(out.warnings).toEqual([]);
    expect(out.data.address).toBe(fixture.owner);
    expect(out.data.totalNfts).toBe(fixture.totalNfts);
    expect(out.data.positions).toHaveLength(open.length);

    const byId = new Map(out.data.positions.map((p) => [p.tokenId, p]));
    for (const want of open) {
      const row = byId.get(want.tokenId);
      expect(row?.pool).toBe(getAddress(want.pool as Address));
      expect(row?.token0.address).toBe(getAddress(want.token0));
      expect(row?.token1.address).toBe(getAddress(want.token1));
      expect(row?.feeTier).toBe(want.fee);
      expect(row?.tickLower).toBe(want.tickLower);
      expect(row?.tickUpper).toBe(want.tickUpper);
      expect(row?.currentTick).toBe(want.currentTick);
      expect(row?.inRange).toBe(want.inRange);
      expect(row?.amount0.raw).toBe(want.amount0);
      expect(row?.amount1.raw).toBe(want.amount1);
      expect(row?.unclaimedFees0?.raw).toBe(want.fees0);
      expect(row?.unclaimedFees1?.raw).toBe(want.fees1);
      expect(Number(row?.priceLower)).toBeLessThan(Number(row?.priceUpper));
      expect(Number(row?.priceCurrent)).toBeGreaterThan(0);
    }
  });

  it('unpriced positions (token0 has no feed) are null, ordered by tokenId descending, total null', async () => {
    const out = await getUniswapPositions(ctx, { chain: 'ethereum', address });
    expect(out.data.positions.map((p) => p.valueUsd)).toEqual(open.map(() => null));
    expect(out.data.positions.map((p) => p.unclaimedFeesUsd)).toEqual(open.map(() => null));
    expect(out.data.positions.map((p) => p.tokenId)).toEqual(
      open.map((p) => p.tokenId).sort((x, y) => Number(BigInt(y) - BigInt(x))),
    );
    expect(out.data.totalValueUsd).toBeNull();
  });

  it('includeClosed also returns the closed NFT', async () => {
    const out = await getUniswapPositions(ctx, {
      chain: 'ethereum',
      address,
      includeClosed: true,
    });
    expect(out.data.positions).toHaveLength(fixture.positions.length);
  });

  it('maxPositions cuts the list and warns', async () => {
    const out = await getUniswapPositions(ctx, { chain: 'ethereum', address, maxPositions: 1 });
    expect(out.data.positions).toHaveLength(1);
    expect(out.warnings).toContain(`Showing 1 of ${open.length} open positions.`);
  });

  it('address with no positions returns an empty list and a null total', async () => {
    const out = await getUniswapPositions(ctx, {
      chain: 'ethereum',
      address: UNISWAP_WALLETS.emptyEthereum,
    });
    expect(out.data).toEqual({
      address: UNISWAP_WALLETS.emptyEthereum,
      totalNfts: 0,
      positions: [],
      totalValueUsd: null,
    });
    expect(out.warnings).toEqual([]);
  });
});

describe.each(['base', 'arbitrum'] as const)('get_uniswap_positions priced path on %s', (chain) => {
  let endpoint: Awaited<ReturnType<typeof chainEndpoint>> | undefined;
  let ctx: AppContext;

  beforeAll(async () => {
    endpoint = await chainEndpoint(chain, `uniswap-positions-tool.${chain}`);
  }, 120_000);

  beforeEach(() => {
    if (!endpoint) throw new Error(`No chain endpoint for ${chain}`);
    ctx = testContext({ [chain]: endpoint.rpcUrl });
  });

  afterAll(async () => {
    await endpoint?.stop();
  });

  // Both tokens of the reference position have a Chainlink feed (wrapped native + USDC).
  it('prices both tokens: valueUsd and unclaimedFeesUsd are numbers and the total is their sum', async () => {
    const out = await getUniswapPositions(ctx, { chain, address: UNISWAP_WALLETS.owner[chain] });
    expect(out.blockNumber).toBe(PINNED[chain].toString());
    expect(out.data.positions).toHaveLength(1);
    const [row] = out.data.positions;
    expect(typeof row?.valueUsd).toBe('number');
    expect(row?.valueUsd).toBeGreaterThanOrEqual(0);
    expect(typeof row?.unclaimedFeesUsd).toBe('number');
    expect(out.data.totalValueUsd).toBe(row?.valueUsd);
  });
});
