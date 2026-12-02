import { type Address, encodeFunctionData, erc20Abi, maxUint256, parseAbi } from 'viem';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { CHAINS } from '../../src/chains.js';
import type { AppContext } from '../../src/context.js';
import { SWAP_ROUTER_02, UNISWAP_V3 } from '../../src/protocols/uniswap/addresses.js';
import { simulateTransaction } from '../../src/tools/simulate-transaction.js';
import { PINNED } from '../fixtures/blocks.js';
import { chainEndpoint } from '../helpers/chain-endpoint.js';
import { testContext } from '../helpers/context.js';
import { replayFetch } from '../helpers/replay-fetch.js';

// Cold fork: every touched slot is fetched from the upstream.
const COLD_FORK_TIMEOUT_MS = 180_000;
if (process.env.CHAIN_MODE === 'fork') vi.setConfig({ testTimeout: COLD_FORK_TIMEOUT_MS });

// vitalik.eth: a public EOA holding ETH and USDC at the pinned block.
const SENDER: Address = '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045';
const DEAD: Address = '0x000000000000000000000000000000000000dEaD';
const SPENDER: Address = '0x00000000000000000000000000000000000BeeF0';
const USDC: Address = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';
const WETH = CHAINS.ethereum.wrappedNative;
const ETH_VALUE = 10n ** 15n;
const SWAP_VALUE = 10n ** 17n;
const routerAbi = parseAbi([
  'function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96)) payable returns (uint256)',
]);

describe('simulate_transaction on ethereum', () => {
  let endpoint: Awaited<ReturnType<typeof chainEndpoint>> | undefined;
  let ctx: AppContext;
  const run = (fields: { to: Address; data?: string; value?: string }) =>
    simulateTransaction(ctx, { chain: 'ethereum', from: SENDER, ...fields });

  beforeAll(async () => {
    endpoint = await chainEndpoint('ethereum', 'simulate-transaction.ethereum');
    ctx = {
      ...testContext({ ethereum: endpoint.rpcUrl }),
      fetch: replayFetch('simulate-transaction'),
    };
  }, 120_000);

  afterAll(async () => {
    await endpoint?.stop();
  });

  it('plain ETH transfer between EOAs', async () => {
    const { data } = await run({ to: DEAD, value: ETH_VALUE.toString() });
    expect(data.status).toBe('success');
    expect(data.decodedCall).toBeNull();
    expect(data.transfers).toHaveLength(1);
    expect(data.transfers[0]?.standard).toBe('native');
    expect(data.assetChanges).toHaveLength(1);
    expect(data.assetChanges?.[0]?.diff.raw).toBe((-ETH_VALUE).toString());
    expect(data.assetChanges?.[0]?.token.symbol).toBe('ETH');
    expect(data.riskFlags).toEqual(['NET_OUTFLOW_NO_INFLOW']);
  });

  it('ERC-20 approve of max uint', async () => {
    const calldata = encodeFunctionData({
      abi: erc20Abi,
      functionName: 'approve',
      args: [SPENDER, maxUint256],
    });
    const { data } = await run({ to: USDC, data: calldata });
    expect(data.decodedCall?.functionName).toBe('approve');
    expect(data.decodedCall?.abiSource).toBe('builtin');
    expect(data.approvals[0]?.unlimited).toBe(true);
    expect(data.riskFlags).toContain('UNLIMITED_APPROVAL');
  });

  it('ERC-20 transfer above balance', async () => {
    const calldata = encodeFunctionData({
      abi: erc20Abi,
      functionName: 'transfer',
      args: [SPENDER, maxUint256],
    });
    const { data } = await run({ to: USDC, data: calldata });
    expect(data.status).toBe('reverted');
    expect(data.revertReason).not.toBeNull();
    expect(data.riskFlags).toContain('REVERTS');
  });

  it('swap through the Uniswap router from a funded holder', async () => {
    const calldata = encodeFunctionData({
      abi: routerAbi,
      functionName: 'exactInputSingle',
      args: [
        {
          tokenIn: WETH,
          tokenOut: USDC,
          fee: 500,
          recipient: SENDER,
          amountIn: SWAP_VALUE,
          amountOutMinimum: 0n,
          sqrtPriceLimitX96: 0n,
        },
      ],
    });
    const { data } = await run({
      to: SWAP_ROUTER_02.ethereum,
      data: calldata,
      value: SWAP_VALUE.toString(),
    });
    expect(data.status).toBe('success');
    const diffs = data.assetChanges ?? [];
    expect(diffs.some((d) => d.diff.raw.startsWith('-'))).toBe(true);
    expect(diffs.some((d) => !d.diff.raw.startsWith('-'))).toBe(true);
    expect(data.riskFlags).not.toContain('NET_OUTFLOW_NO_INFLOW');
  });

  it('flags a token call whose contract has no verified ABI although the builtin ERC-20 decodes it', async () => {
    const noMatch: typeof fetch = async () => new Response('{}', { status: 404 });
    // Fresh context: the ABI lookups of the other tests are cached per context.
    const unverified = {
      ...testContext({ ethereum: endpoint?.rpcUrl ?? '' }),
      fetch: noMatch,
    };
    const calldata = encodeFunctionData({
      abi: erc20Abi,
      functionName: 'approve',
      args: [SPENDER, 1n],
    });
    const { data } = await simulateTransaction(unverified, {
      chain: 'ethereum',
      from: SENDER,
      to: USDC,
      data: calldata,
    });
    expect(data.decodedCall?.abiSource).toBe('builtin');
    expect(data.riskFlags).toContain('UNVERIFIED_CONTRACT');
  });

  it('does not flag a call to the Uniswap position manager', async () => {
    const calldata = encodeFunctionData({
      abi: erc20Abi,
      functionName: 'balanceOf',
      args: [SENDER],
    });
    const { data } = await run({ to: UNISWAP_V3.ethereum.positionManager, data: calldata });
    expect(data.riskFlags).not.toContain('UNVERIFIED_CONTRACT');
  });

  it('does not flag an approve on a Sourcify-verified token', async () => {
    const calldata = encodeFunctionData({
      abi: erc20Abi,
      functionName: 'approve',
      args: [SPENDER, 1n],
    });
    const { data } = await run({ to: USDC, data: calldata });
    expect(data.riskFlags).not.toContain('UNVERIFIED_CONTRACT');
  });

  it('pins simulatedAtBlock to the fork block when given', async () => {
    const out = await simulateTransaction(ctx, {
      chain: 'ethereum',
      from: SENDER,
      to: DEAD,
      value: '1',
      blockNumber: PINNED.ethereum.toString(),
    });
    expect(out.data.simulatedAtBlock).toBe(PINNED.ethereum.toString());
    expect(out.warnings.some((w) => w.startsWith('Simulated against historical block'))).toBe(true);
  });
});
