import type { BalanceDiff } from './types.js';

/** Non-zero diffs only, sorted by lowercase token address (NATIVE_ADDRESS included). */
export function normalizeBalanceDiffs(diffs: readonly BalanceDiff[]): BalanceDiff[] {
  return diffs
    .filter((d) => d.diff !== 0n)
    .map((d) => ({ d, key: d.token.toLowerCase() }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .map(({ d }) => d);
}
