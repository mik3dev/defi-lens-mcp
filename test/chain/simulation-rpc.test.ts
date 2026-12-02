import { type Address, encodeFunctionData, erc20Abi, toEventSelector } from 'viem';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getClient, NATIVE_ADDRESS } from '../../src/chains.js';
import type { AppContext } from '../../src/context.js';
import { createRpcBackend } from '../../src/services/simulation/rpc.js';
import type { SimTx } from '../../src/services/simulation/types.js';
import { PINNED } from '../fixtures/blocks.js';
import { chainEndpoint } from '../helpers/chain-endpoint.js';
import { testContext } from '../helpers/context.js';

/**
 * Ethereum only: anvil serves eth_simulateV1 with asset tracing at and after the fork block
 * (spike Q2). Blocks before PINNED fail with "not available on past forked blocks"; pre-fork
 * history is covered by the live replay suite.
 */
// An EOA holding about 65 million USDC at PINNED.ethereum (publicly labelled, Circle-related).
// The ERC-20 test asserts the balance read at PINNED before simulating.
const HOLDER: Address = '0x55FE002aefF02F77364de339a1292923A15844B8';
const USDC: Address = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';
const DEAD: Address = '0x000000000000000000000000000000000000dEaD';
// USDC blacklists the burn address, so token transfers go to another address.
const RECIPIENT: Address = '0x00000000000000000000000000000000000BeeF0';
const TRANSFER = toEventSelector('Transfer(address,address,uint256)');
const ERROR_STRING = '0x08c379a0';
const ETH_VALUE = 10n ** 15n;
const USDC_AMOUNT = 1_000_000_000n; // 1 000 USDC

describe('RPC simulation backend on ethereum', () => {
  let endpoint: Awaited<ReturnType<typeof chainEndpoint>> | undefined;
  let ctx: AppContext;
  let usdcBalance: bigint;
  const pinned = PINNED.ethereum;

  const transferTx = (amount: bigint): SimTx => ({
    from: HOLDER,
    to: USDC,
    data: encodeFunctionData({
      abi: erc20Abi,
      functionName: 'transfer',
      args: [RECIPIENT, amount],
    }),
    value: 0n,
    blockNumber: pinned,
  });

  beforeAll(async () => {
    endpoint = await chainEndpoint('ethereum', 'simulation-rpc.ethereum');
    ctx = testContext({ ethereum: endpoint.rpcUrl });
    usdcBalance = await getClient(ctx, 'ethereum').readContract({
      address: USDC,
      abi: erc20Abi,
      functionName: 'balanceOf',
      args: [HOLDER],
      blockNumber: pinned,
    });
  }, 120_000);

  afterAll(async () => {
    await endpoint?.stop();
  });

  it('plain ETH transfer', async () => {
    const sim = await createRpcBackend(ctx).simulate('ethereum', {
      from: HOLDER,
      to: DEAD,
      data: '0x',
      value: ETH_VALUE,
      blockNumber: pinned,
    });
    expect(sim.status).toBe('success');
    expect(sim.degraded).toBe(false);
    expect(sim.gasUsed).toBe(21_000n);
    expect(sim.logs).toEqual([]);
    expect(sim.nativeTransfers).toEqual([{ from: HOLDER, to: DEAD, value: ETH_VALUE }]);
    expect(sim.balanceDiffs).toEqual([{ token: NATIVE_ADDRESS, diff: -ETH_VALUE }]);
  });

  it('ERC-20 transfer from a large holder', async () => {
    expect(usdcBalance).toBeGreaterThan(USDC_AMOUNT);
    const sim = await createRpcBackend(ctx).simulate('ethereum', transferTx(USDC_AMOUNT));
    expect(sim.status).toBe('success');
    expect(sim.logs).toHaveLength(1);
    expect(sim.logs?.[0]?.address).toBe(USDC);
    expect(sim.logs?.[0]?.topics[0]).toBe(TRANSFER);
    expect(sim.nativeTransfers).toEqual([]);
    expect(sim.balanceDiffs).toContainEqual({ token: USDC, diff: -USDC_AMOUNT });
    expect(sim.balanceDiffs).toContainEqual({ token: NATIVE_ADDRESS, diff: 0n });
  });

  it('transfer above balance reverts', async () => {
    const sim = await createRpcBackend(ctx).simulate('ethereum', transferTx(usdcBalance + 1n));
    expect(sim.status).toBe('reverted');
    expect(sim.degraded).toBe(false);
    expect(sim.revertData?.startsWith(ERROR_STRING)).toBe(true);
    expect(sim.balanceDiffs).toContainEqual({ token: USDC, diff: 0n });
  });

  it('simulates at an explicit historical block', async () => {
    // Mine last: state at PINNED must stay reachable after the head moves.
    await getClient(ctx, 'ethereum').request({
      method: 'anvil_mine',
      params: ['0x5'],
    } as never);
    const sim = await createRpcBackend(ctx).simulate('ethereum', transferTx(USDC_AMOUNT));
    expect(sim.status).toBe('success');
    expect(sim.blockNumber).toBe(pinned);
  });
});
