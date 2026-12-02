import {
  type Address,
  encodeFunctionData,
  getAddress,
  type Hex,
  multicall3Abi,
  parseAbi,
} from 'viem';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { CHAIN_IDS, type ChainId, getClient } from '../../src/chains.js';
import type { AppContext } from '../../src/context.js';
import { aavePoolCallAbi } from '../../src/protocols/aave/abis.js';
import { resolveMarket } from '../../src/protocols/aave/market.js';
import { SWAP_ROUTER_02 } from '../../src/protocols/uniswap/addresses.js';
import { decodeCall, resolveAbi } from '../../src/services/abi.js';
import { PINNED } from '../fixtures/blocks.js';
import { chainEndpoint } from '../helpers/chain-endpoint.js';
import { testContext } from '../helpers/context.js';
import { replayFetch } from '../helpers/replay-fetch.js';

const MULTICALL3: Address = '0xcA11bde05977b3631167028862bE2a173976CA11';
const USDC: Address = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48'; // ZeppelinOS proxy
const MORPHO: Address = '0x58D97B57BB95320F9a05dC918Aef65434969c2B2'; // EIP-1967 proxy
const MORPHO_IMPL: Address = '0x4364fd2371b6318159366abFA51f190df5C24852';
// A contract Sourcify has no verification for (searched 2026-12-02): decodes only by signature.
const UNVERIFIED: Address = '0x000000000035B5e5ad9019092C665357240f594e';
const ALICE: Address = '0x3333333333333333333333333333333333333333';
const TRANSFER: Hex = encodeFunctionData({
  abi: parseAbi(['function transfer(address to, uint256 amount)']),
  functionName: 'transfer',
  args: [ALICE, 5n],
});
// Verified on Etherscan (checked live 2026-12-02); the test hides its Sourcify match.
const ENS_REGISTRY: Address = '0x00000000000C2E074eC69A0dFb2997BA6C7d2e1e';
const SET_OWNER: Hex = encodeFunctionData({
  abi: parseAbi(['function setOwner(bytes32 node, address owner)']),
  functionName: 'setOwner',
  args: [`0x${'11'.repeat(32)}`, ALICE],
});
// Recording needs the real key; replay never sends it (cleanUrl drops apikey from stored URLs).
const RECORDING = process.env.RECORD === '1' && process.env.LIVE === '1';
const TEST_KEY = (RECORDING ? process.env.ETHERSCAN_API_KEY : undefined) ?? 'test-etherscan-key';

type Endpoint = Awaited<ReturnType<typeof chainEndpoint>>;

/** Wraps `inner`, answering Sourcify requests for `address` with 404 (an unverified proxy). */
function sourcifyForgets(inner: typeof fetch, address: Address): typeof fetch {
  return async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.toLowerCase().includes(`/contract/1/${address.toLowerCase()}`)) {
      return new Response(JSON.stringify({ match: null }), { status: 404 });
    }
    return inner(input, init);
  };
}

describe.each(CHAIN_IDS)('SwapRouter02 deployment on %s', (chain: ChainId) => {
  let endpoint: Endpoint | undefined;
  beforeAll(async () => {
    endpoint = await chainEndpoint(chain, `abi-router.${chain}`);
  }, 120_000);
  afterAll(async () => {
    await endpoint?.stop();
  });

  it('has code at the configured address', async () => {
    if (!endpoint) throw new Error('no endpoint');
    const ctx = testContext({ [chain]: endpoint.rpcUrl });
    const code = await getClient(ctx, chain).getCode({
      address: SWAP_ROUTER_02[chain],
      blockNumber: PINNED[chain],
    });
    expect(code?.length ?? 0).toBeGreaterThan(2);
  });
});

describe('ABI resolution on ethereum', () => {
  let endpoint: Endpoint | undefined;
  const http = replayFetch('abi');

  beforeAll(async () => {
    endpoint = await chainEndpoint('ethereum', 'abi.ethereum');
  }, 120_000);
  afterAll(async () => {
    await endpoint?.stop();
  });

  function ctxOf(fetchFn: typeof fetch = http, etherscanApiKey?: string): AppContext {
    if (!endpoint) throw new Error('no endpoint');
    const base = testContext({ ethereum: endpoint.rpcUrl }, { etherscanApiKey });
    return { ...base, fetch: fetchFn };
  }

  it('decodes with a Sourcify ABI', async () => {
    const data = encodeFunctionData({
      abi: multicall3Abi,
      functionName: 'aggregate3',
      args: [[{ target: USDC, allowFailure: true, callData: '0x18160ddd' }]],
    });
    const decoded = await decodeCall(ctxOf(), 'ethereum', MULTICALL3, data);
    expect(decoded?.abiSource).toBe('sourcify');
    expect(decoded?.functionName).toBe('aggregate3');
    expect(decoded?.signature).toBe('aggregate3((address,bool,bytes)[])');
    expect(decoded?.args[0]?.name).toBe('calls');
    expect(decoded?.args[0]?.value).toContain(getAddress(USDC));
  });

  it('decodes builtin Aave pool calls at the resolved pool', async () => {
    const ctx = ctxOf();
    const { pool } = await resolveMarket(ctx, 'ethereum', {
      number: PINNED.ethereum,
      timestamp: 0n,
    });
    const data = encodeFunctionData({
      abi: aavePoolCallAbi,
      functionName: 'supply',
      args: [USDC, 100n, ALICE, 0],
    });
    const decoded = await decodeCall(ctx, 'ethereum', pool, data);
    expect(decoded?.abiSource).toBe('builtin');
    expect(decoded?.functionName).toBe('supply');
    expect(decoded?.args.map((a) => a.name)).toEqual([
      'asset',
      'amount',
      'onBehalfOf',
      'referralCode',
    ]);
  });

  it('falls back to the signature database when no ABI is published', async () => {
    const fetchFn = vi.fn(http);
    const ctx = ctxOf(fetchFn as unknown as typeof fetch);
    const decoded = await decodeCall(ctx, 'ethereum', UNVERIFIED, TRANSFER);
    expect(decoded).toEqual({
      functionName: 'transfer',
      signature: 'transfer(address,uint256)',
      args: [
        { name: '', type: 'address', value: getAddress(ALICE) },
        { name: '', type: 'uint256', value: '5' },
      ],
      abiSource: 'signature-db',
    });
    expect(fetchFn.mock.calls.some(([u]) => String(u).includes('etherscan'))).toBe(false);
  });

  it('skips Etherscan without a key and uses it with one', async () => {
    const etherscan = replayFetch('abi-etherscan');
    const urls: string[] = [];
    const routed = (async (input, init) => {
      const url = String(input);
      urls.push(url);
      return url.includes('api.etherscan.io') ? etherscan(input, init) : http(input, init);
    }) as typeof fetch;
    const forgetful = sourcifyForgets(routed, ENS_REGISTRY);
    const without = await decodeCall(ctxOf(forgetful), 'ethereum', ENS_REGISTRY, SET_OWNER);
    expect(without?.abiSource).toBe('signature-db');
    expect(urls.some((u) => u.includes('etherscan'))).toBe(false);
    const withKey = await decodeCall(
      ctxOf(forgetful, TEST_KEY),
      'ethereum',
      ENS_REGISTRY,
      SET_OWNER,
    );
    expect(withKey?.abiSource).toBe('etherscan');
    expect(withKey?.functionName).toBe('setOwner');
    expect(withKey?.args.map((a) => a.name)).toEqual(['node', 'owner']);
    expect(urls.some((u) => u.includes('api.etherscan.io/v2/api?chainid=1'))).toBe(true);
  });

  it('falls through to the signature database when Etherscan has no verified source', async () => {
    const etherscan = replayFetch('abi-etherscan');
    const routed = (async (input, init) =>
      String(input).includes('api.etherscan.io')
        ? etherscan(input, init)
        : http(input, init)) as typeof fetch;
    const decoded = await decodeCall(ctxOf(routed, TEST_KEY), 'ethereum', UNVERIFIED, TRANSFER);
    expect(decoded?.abiSource).toBe('signature-db');
    expect(
      (await resolveAbi(ctxOf(routed, TEST_KEY), 'ethereum', UNVERIFIED))?.source,
    ).toBeUndefined();
  });

  it('resolves through an EIP-1967 proxy', async () => {
    const data = encodeFunctionData({
      abi: parseAbi(['function delegate(address newDelegatee)']),
      functionName: 'delegate',
      args: [ALICE],
    });
    const ctx = ctxOf(sourcifyForgets(http, MORPHO));
    const decoded = await decodeCall(ctx, 'ethereum', MORPHO, data);
    expect(decoded?.abiSource).toBe('sourcify');
    expect(decoded?.functionName).toBe('delegate');
    expect(decoded?.args[0]).toEqual({
      name: 'newDelegatee',
      type: 'address',
      value: getAddress(ALICE),
    });
    expect((await resolveAbi(ctx, 'ethereum', MORPHO_IMPL))?.source).toBe('sourcify');
  });

  it('resolves a ZeppelinOS proxy through Sourcify proxyResolution', async () => {
    const data = encodeFunctionData({
      abi: parseAbi(['function blacklist(address _account)']),
      functionName: 'blacklist',
      args: [ALICE],
    });
    const decoded = await decodeCall(ctxOf(), 'ethereum', USDC, data);
    expect(decoded?.abiSource).toBe('sourcify');
    expect(decoded?.functionName).toBe('blacklist');
    expect(decoded?.args[0]?.value).toBe(getAddress(ALICE));
  });

  it('rejects a signature candidate that does not round-trip', async () => {
    const ctx = ctxOf();
    const exact = await decodeCall(ctx, 'ethereum', UNVERIFIED, '0xdeadbeef');
    expect(exact?.signature).toBe('CodeIsLawZ95677371()');
    const padded = await decodeCall(ctxOf(), 'ethereum', UNVERIFIED, `0xdeadbeef${'00'.repeat(4)}`);
    expect(padded).toBeNull();
  });

  it('caches a found ABI', async () => {
    const fetchFn = vi.fn(http);
    const ctx = ctxOf(fetchFn as unknown as typeof fetch);
    const data = encodeFunctionData({
      abi: multicall3Abi,
      functionName: 'aggregate3',
      args: [[]],
    });
    await decodeCall(ctx, 'ethereum', MULTICALL3, data);
    const first = fetchFn.mock.calls.length;
    expect(first).toBeGreaterThan(0);
    await decodeCall(ctx, 'ethereum', MULTICALL3, data);
    expect(fetchFn.mock.calls.length).toBe(first);
  });
});
