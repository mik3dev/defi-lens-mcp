import { readFileSync } from 'node:fs';
import type { Address } from 'viem';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CHAIN_IDS, CHAINS } from '../../src/chains.js';
import type { AppContext } from '../../src/context.js';
import { pinBlock } from '../../src/lib/blocks.js';
import { readTokens } from '../../src/protocols/erc20/tokens.js';
import { chainEndpoint } from '../helpers/chain-endpoint.js';
import { testContext } from '../helpers/context.js';

/** Expected symbol/decimals derived independently with `cast` at the pinned block (see `commands`). */
interface ExpectedHubs {
  block: string;
  tokens: Record<Address, { symbol: string; decimals: number }>;
  commands: string[];
}

describe.each(CHAIN_IDS)('hub tokens on %s', (chain) => {
  const fixture = `hub-tokens.${chain}`;
  const expected = JSON.parse(
    readFileSync(new URL(`../fixtures/${fixture}.json`, import.meta.url), 'utf8'),
  ) as ExpectedHubs;
  let endpoint: Awaited<ReturnType<typeof chainEndpoint>> | undefined;
  let ctx: AppContext;

  beforeAll(async () => {
    endpoint = await chainEndpoint(chain, fixture);
    ctx = testContext({ [chain]: endpoint.rpcUrl });
  }, 120_000);

  afterAll(async () => {
    await endpoint?.stop();
  });

  it('starts with the wrapped native token and has no duplicates', () => {
    const hubs = CHAINS[chain].hubTokens;
    expect(hubs[0]).toBe(CHAINS[chain].wrappedNative);
    expect(new Set(hubs.map((h) => h.toLowerCase())).size).toBe(hubs.length);
  });

  it('every hub is in the fixture and every fixture token is a hub', () => {
    expect([...CHAINS[chain].hubTokens].sort()).toEqual(Object.keys(expected.tokens).sort());
  });

  it('every hub reads as the expected symbol and decimals', async () => {
    const block = await pinBlock(ctx, chain);
    expect(block.number.toString()).toBe(expected.block);
    const hubs = CHAINS[chain].hubTokens;
    const tokens = await readTokens(ctx, chain, hubs, block);
    for (const hub of hubs) {
      const want = expected.tokens[hub];
      expect(tokens.get(hub)).toEqual({ address: hub, ...want });
    }
  });
});
