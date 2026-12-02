import { describe, expect, it } from 'vitest';
import { NATIVE_ADDRESS } from '../../../../src/chains.js';
import { normalizeBalanceDiffs } from '../../../../src/services/simulation/normalize.js';

describe('normalizeBalanceDiffs', () => {
  it('drops zero diffs and sorts by lowercase token address, native included', () => {
    const usdc = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';
    const dai = '0x6B175474E89094C44Da98b954EedeAC495271d0F';
    const out = normalizeBalanceDiffs([
      { token: NATIVE_ADDRESS, diff: -1n },
      { token: usdc, diff: 0n },
      { token: usdc, diff: 5n },
      { token: dai, diff: 2n },
    ]);
    expect(out).toEqual([
      { token: dai, diff: 2n },
      { token: usdc, diff: 5n },
      { token: NATIVE_ADDRESS, diff: -1n },
    ]);
  });
});
