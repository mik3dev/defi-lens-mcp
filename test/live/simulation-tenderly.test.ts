import type { Address } from 'viem';
import { describe, expect, it } from 'vitest';
import type { ChainId } from '../../src/chains.js';
import { loadConfig } from '../../src/config.js';
import { createContext } from '../../src/context.js';
import { createTenderlyBackend } from '../../src/services/simulation/tenderly.js';

const LIVE_TIMEOUT_MS = 120_000;
const SENDER: Address = '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045';
const RECEIVER: Address = '0x000000000000000000000000000000000000dEaD';
const ONE_GWEI = 1_000_000_000n;
/** Chains of the carried-forward check: block_number N+1 at the head, seen on base only before. */
const HEAD_CHAINS: ChainId[] = ['ethereum', 'arbitrum', 'polygon'];

const transfer = { from: SENDER, to: RECEIVER, data: '0x', value: ONE_GWEI } as const;

function liveContext(): ReturnType<typeof createContext> {
  return createContext(loadConfig({ ...process.env, SIMULATION_BACKEND: 'tenderly' }));
}

// Free plan: 60 simulations/minute; every test here runs its simulations sequentially.
describe.skipIf(!process.env.LIVE)('Tenderly simulation (live)', () => {
  it(
    'simulates a plain ETH transfer on ethereum',
    async () => {
      const sim = await createTenderlyBackend(liveContext()).simulate('ethereum', transfer);
      expect(sim).toMatchObject({ backend: 'tenderly', status: 'success', degraded: false });
      expect(sim.nativeTransfers).toContainEqual({ from: SENDER, to: RECEIVER, value: ONE_GWEI });
    },
    LIVE_TIMEOUT_MS,
  );

  it(
    'accepts block N+1 on top of the head on every chain',
    async () => {
      const backend = createTenderlyBackend(liveContext());
      for (const chain of HEAD_CHAINS) {
        const sim = await backend.simulate(chain, transfer);
        console.log(`head+1 ${chain}: block ${sim.blockNumber} status ${sim.status}`);
        expect(sim.status).toBe('success');
      }
    },
    LIVE_TIMEOUT_MS * HEAD_CHAINS.length,
  );
});
