import { readFileSync } from 'node:fs';
import { type Address, getAddress } from 'viem';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { CHAIN_IDS, type ChainId, getClient } from '../../src/chains.js';
import type { AppContext } from '../../src/context.js';
import { positionManagerAbi } from '../../src/protocols/uniswap/abis.js';
import { UNISWAP_V3 } from '../../src/protocols/uniswap/addresses.js';
import { readPositions, type UniPosition } from '../../src/protocols/uniswap/positions.js';
import { PINNED } from '../fixtures/blocks.js';
import { UNISWAP_WALLETS } from '../fixtures/wallets.js';
import { chainEndpoint } from '../helpers/chain-endpoint.js';
import { testContext } from '../helpers/context.js';

// Reading the NFTs, pools and tokens through a cold anvil fork cache can exceed the default fork
// timeout. Replay timing is unchanged.
const COLD_FORK_TIMEOUT_MS = 180_000;
if (process.env.CHAIN_MODE === 'fork') vi.setConfig({ testTimeout: COLD_FORK_TIMEOUT_MS });

/** Raw values derived independently with `cast call … --block <pinned>` (see `commands`). */
interface ExpectedNft {
  tokenId: string;
  token0: Address;
  token1: Address;
  fee: number;
  tickLower: number;
  tickUpper: number;
  liquidity: string;
  open: boolean;
  pool?: Address;
  sqrtPriceX96?: string;
  currentTick?: number;
  inRange?: boolean;
  amount0?: string;
  amount1?: string;
  fees0?: string;
  fees1?: string;
}

interface ExpectedPositions {
  block: string;
  positionManager: Address;
  owner: Address;
  totalNfts: number;
  /** In wallet index order (oldest first). */
  positions: ExpectedNft[];
}

const OPEN_ONLY = { includeClosed: false, maxPositions: 50 };

function expected(chain: ChainId): ExpectedPositions {
  const url = new URL(`../fixtures/uniswap-positions.${chain}.json`, import.meta.url);
  return JSON.parse(readFileSync(url, 'utf8')) as ExpectedPositions;
}

/** Open NFTs of the fixture, newest first, as readPositions orders them. */
const openNewestFirst = (fixture: ExpectedPositions): ExpectedNft[] =>
  fixture.positions.filter((p) => p.open).reverse();

function expectMatches(actual: UniPosition, want: ExpectedNft): void {
  expect(actual).toMatchObject({
    tokenId: BigInt(want.tokenId),
    pool: getAddress(want.pool as Address),
    feeTier: want.fee,
    tickLower: want.tickLower,
    tickUpper: want.tickUpper,
    currentTick: want.currentTick,
    sqrtPriceX96: BigInt(want.sqrtPriceX96 as string),
    liquidity: BigInt(want.liquidity),
    inRange: want.inRange,
  });
  expect(actual.token0.address).toBe(getAddress(want.token0));
  expect(actual.token1.address).toBe(getAddress(want.token1));
}

describe.each(CHAIN_IDS)('uniswap v3 positions on %s', (chain) => {
  let endpoint: Awaited<ReturnType<typeof chainEndpoint>> | undefined;
  let ctx: AppContext;
  const block = { number: PINNED[chain], timestamp: 0n };
  const fixture = expected(chain);
  const owner = UNISWAP_WALLETS.owner[chain];

  beforeAll(async () => {
    endpoint = await chainEndpoint(chain, `uniswap-positions.${chain}`);
  }, 120_000);

  // A fresh context (and cache) per test: no test depends on reads another test cached.
  beforeEach(() => {
    if (!endpoint) throw new Error(`No chain endpoint for ${chain}`);
    ctx = testContext({ [chain]: endpoint.rpcUrl });
  });

  afterAll(async () => {
    await endpoint?.stop();
  });

  it('fixture matches the pinned block, the position manager and the reference wallet', async () => {
    expect(fixture.block).toBe(PINNED[chain].toString());
    expect(fixture.positionManager).toBe(UNISWAP_V3[chain].positionManager);
    expect(fixture.owner).toBe(owner);
    const [nfts, holder] = await Promise.all([
      getClient(ctx, chain).readContract({
        address: UNISWAP_V3[chain].positionManager,
        abi: positionManagerAbi,
        functionName: 'balanceOf',
        args: [owner],
        blockNumber: block.number,
      }),
      getClient(ctx, chain).readContract({
        address: UNISWAP_V3[chain].positionManager,
        abi: positionManagerAbi,
        functionName: 'ownerOf',
        args: [BigInt(fixture.positions[0]?.tokenId ?? '0')],
        blockNumber: block.number,
      }),
    ]);
    expect(nfts).toBe(BigInt(fixture.totalNfts));
    expect(holder).toBe(owner);
  });

  it('amounts equal a simulated full decreaseLiquidity', async () => {
    const result = await readPositions(ctx, chain, owner, block, OPEN_ONLY);
    const want = openNewestFirst(fixture);
    expect(result.totalNfts).toBe(fixture.totalNfts);
    expect(result.scanned).toBe(fixture.totalNfts);
    expect(result.positions).toHaveLength(want.length);
    result.positions.forEach((position, i) => {
      const nft = want[i] as ExpectedNft;
      expectMatches(position, nft);
      expect([position.amount0, position.amount1]).toEqual([
        BigInt(nft.amount0 as string),
        BigInt(nft.amount1 as string),
      ]);
    });
  });

  it('fees equal a simulated collect', async () => {
    const result = await readPositions(ctx, chain, owner, block, OPEN_ONLY);
    const want = openNewestFirst(fixture);
    expect(result.positions.map((p) => [p.fees0, p.fees1])).toEqual(
      want.map((n) => [BigInt(n.fees0 as string), BigInt(n.fees1 as string)]),
    );
  });

  it('reports the NFTs that passed the closed filter and drops nothing else', async () => {
    const result = await readPositions(ctx, chain, owner, block, OPEN_ONLY);
    expect(result).toMatchObject({
      matched: openNewestFirst(fixture).length,
      skippedUnreadable: 0,
      truncated: false,
    });
  });

  if (chain === 'ethereum') {
    it('flags range status from the pool tick', async () => {
      const result = await readPositions(ctx, chain, owner, block, OPEN_ONLY);
      const inRange = result.positions.filter((p) => p.inRange);
      const outOfRange = result.positions.filter((p) => !p.inRange);
      expect(inRange.length).toBeGreaterThanOrEqual(1);
      expect(outOfRange.length).toBeGreaterThanOrEqual(1);
      for (const p of outOfRange) {
        expect([p.amount0, p.amount1].filter((a) => a === 0n)).toHaveLength(1);
      }
      for (const p of result.positions) {
        expect(p.inRange).toBe(p.tickLower <= p.currentTick && p.currentTick < p.tickUpper);
      }
    });

    it('includeClosed also returns the closed NFT with zero amounts and fees', async () => {
      const result = await readPositions(ctx, chain, owner, block, {
        includeClosed: true,
        maxPositions: 50,
      });
      expect(result.positions.map((p) => p.tokenId)).toEqual(
        [...fixture.positions].reverse().map((p) => BigInt(p.tokenId)),
      );
      const closed = result.positions.filter((p) => p.liquidity === 0n);
      expect(closed).toHaveLength(fixture.positions.filter((p) => !p.open).length);
      for (const p of closed) {
        expect([p.amount0, p.amount1, p.fees0, p.fees1]).toEqual([0n, 0n, 0n, 0n]);
      }
    });

    it('address with no positions returns an empty list', async () => {
      const result = await readPositions(
        ctx,
        chain,
        UNISWAP_WALLETS.emptyEthereum,
        block,
        OPEN_ONLY,
      );
      expect(result).toEqual({
        positions: [],
        totalNfts: 0,
        scanned: 0,
        matched: 0,
        skippedUnreadable: 0,
        truncated: false,
      });
    });
  }
});
